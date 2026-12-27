import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ServiceError } from "@godspeedai/cognate-runtime-api";
import { containedStdioSpawnPort } from "../src/capabilities/containedStdioPort.ts";
import { runInContainedLease } from "../src/capabilities/containedRunContext.ts";
import { prepareHostEgress } from "../src/capabilities/containedEgress.ts";
import { gatedTest } from "./support/bwrapGate.ts";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

gatedTest({ attestation: false })("real bwrap gives the child only its metered fd and denies new sockets", async () => {
  const base = await mkdtemp(join(tmpdir(), "rlm-egress-proof-"));
  const workspace = join(base, "workspace"); await mkdir(workspace);
  const endpoint = join(base, "slot.sock"); let pathnameConnections = 0; const listener = createServer(() => { pathnameConnections++; });
  await new Promise<void>(resolve => listener.listen(endpoint, resolve));
  const launcher = await realpath(process.env.COGNATE_BWRAP_PATH ?? Bun.which("bwrap")!); const python = await realpath("/usr/bin/python3");
  const childScript = `import os,socket,json\ns=socket.socket(fileno=5)\ns.sendall(json.dumps({'id':'one','messages':[{'role':'user','content':'probe'}],'max_tokens':1}).encode()+b'\\n')\nr=b''\nwhile b'\\n' not in r: r+=s.recv(4096)\ntry: socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); denied=False\nexcept PermissionError: denied=True\nt=socket.socket(socket.AF_INET,socket.SOCK_STREAM); t.settimeout(1)\ntry: t.connect(('127.0.0.1',12345)); inet_denied=False\nexcept OSError: inet_denied=True\nt.close()\nfds=[]\nfor n in os.listdir('/proc/self/fd'):\n try:\n  target=os.readlink('/proc/self/fd/'+n)\n  if int(n)>2 and int(n)!=5: fds.append([int(n),target])\n except FileNotFoundError: pass\nprint(json.dumps({'reply':json.loads(r),'unix_denied':denied,'inet_denied':inet_denied,'secret':os.environ.get('MODEL_SECRET'),'extra_fds':fds}),flush=True)`;
  await writeFile(join(workspace, "egress-proof-115.py"), childScript);
  const policy = { destination: "http://127.0.0.1:12345/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 1024, maxOutputTokens: 4, maxRequests: 2, maxRequestBytes: 1024, maxTotalBytes: 4096, maxResponseBytes: 1024 };
  const admission = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "op", limitUsd: 1, contextTokens: 1032, maxOutputTokens: 8, prices: policy.prices, route: { providerId: "p", baseURL: "http://127.0.0.1:12345/v1", protocol: "openai-compatible" as const, model: "m", auth: "bearer" as const } };
  let version=0; let state: unknown; let calls=0;
  const service = { async readSharedState() { return { version, state: structuredClone(state) }; }, async readProjection() { return { rows: [] }; }, async updateSharedState(_c: unknown,x: {expectedVersion:number;update:{snapshot:unknown}}) { if (x.expectedVersion!==version) throw new ServiceError("failed_precondition","moved"); state=structuredClone(x.update.snapshot);version++; } } as never;
  let attachmentStarted!: () => void; let unblock!: () => void; let closed = 0;
  const started = new Promise<void>(resolve => { attachmentStarted = resolve; });
  const ready = new Promise<void>(resolve => { unblock = resolve; });
  const port = containedStdioSpawnPort({ launcher: { path: launcher, sha256: sha(await readFile(launcher)) }, executables: [{ path: python, sha256: sha(await readFile(python)) }], workspaceRoot: workspace, writableRoots: [base], hostSocket: endpoint, modelEgress: policy,
    authorize: async () => "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    prepareEgress: async (p,a,run) => { const session = await prepareHostEgress({ release: async () => {}, policy:p, admission:a, runId:run.runId, active:()=>run.active, service, caller:{actor:{id:"s",kind:"system"},tenant:"t"}, credential:async()=>"fixture-secret", fetch:(async()=>{calls++;return Response.json({choices:[]});}) as unknown as typeof fetch }); return { close: () => { closed++; session.close(); }, async attach(...args) { attachmentStarted(); await ready; await session.attach(...args); } }; },
  });
  try {
    const lines: string[] = [];
    const launchesBefore = port.__debug().launcherCalls;
    const running = runInContainedLease({ runId:"r", reach:"host-socket", egress:admission }, async () => {
      const { id } = await port.spawn({ argv:[python,"/workspace/egress-proof-115.py"], cwd:workspace, env:{}, restrictions:{network:{outbound:[`host-socket:${endpoint}`]}} } as never,{runId:"r",intentId:"i"});
      await port.readLines(id, line=>lines.push(line)); return await port.exited(id);
    });
    await started;
    await Bun.sleep(250);
    const commands = await Promise.all((await readdir("/proc")).filter(x => /^\d+$/.test(x)).map(async pid => { try { return (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0"); } catch { return []; } }));
    const childStartedEarly = commands.some(args => /python/.test(args[0] ?? "") && args.includes("/workspace/egress-proof-115.py"));
    const launchedBeforeAttachment = port.__debug().launcherCalls - launchesBefore;
    unblock();
    const result = await running;
    expect(childStartedEarly).toBe(false);
    expect(launchedBeforeAttachment).toBe(1); // namespace preflight only
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(lines[0]!)).toMatchObject({ reply:{id:"one",result:{choices:[]}}, unix_denied:true, inet_denied:true, secret:null, extra_fds:[] });
    expect(calls).toBe(1);
    expect(pathnameConnections).toBe(0);
    expect(closed).toBe(1);
    expect(JSON.stringify(state)).not.toContain("fixture-secret");
    expect(JSON.stringify(state)).not.toContain("probe");
  } finally { await port.dispose(); await new Promise<void>(resolve=>listener.close(()=>resolve())); await rm(base,{recursive:true,force:true}); }
}, 30_000);

gatedTest({ attestation: false })("an attachment failure refuses before the sandboxed executable starts", async () => {
  const { closeSync } = await import("node:fs");
  const base = await mkdtemp(join(tmpdir(), "rlm-egress-refuse-")); const workspace = join(base, "workspace"); await mkdir(workspace);
  const launcher = await realpath(process.env.COGNATE_BWRAP_PATH ?? Bun.which("bwrap")!); const python = await realpath("/usr/bin/python3");
  const policy = { destination: "https://example.test/v1/chat/completions", model: "m", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 1024, maxOutputTokens: 4, maxRequests: 2, maxRequestBytes: 1024, maxTotalBytes: 4096, maxResponseBytes: 1024 };
  const binding = { root: { key: `sha256:${"c".repeat(64)}`, limitUsd: 10000, lineage: "root:1" }, operation: "op", limitUsd: 1, contextTokens: 1032, maxOutputTokens: 8, prices: policy.prices, route: { providerId: "p", baseURL: "https://example.test/v1", protocol: "openai-compatible" as const, model: "m" } };
  let closes = 0;
  const port = containedStdioSpawnPort({ launcher: { path: launcher, sha256: sha(await readFile(launcher)) }, executables: [{ path: python, sha256: sha(await readFile(python)) }], workspaceRoot: workspace, writableRoots: [base], hostSocket: "/absent-logical-slot", modelEgress: policy, authorize: async () => "01ARZ3NDEKTSV4RRFFQ69G5FAV", prepareEgress: async () => ({ async attach(fd) { closeSync(fd); throw new Error("fixture attachment failure"); }, close() { closes++; } }) });
  try {
    const before = port.__debug().launcherCalls;
    await expect(runInContainedLease({ runId: "r", reach: "host-socket", egress: binding }, () => port.spawn({ argv: [python, "-c", "print('must-not-run')"], cwd: workspace, env: {}, restrictions: { network: { outbound: ["host-socket:/absent-logical-slot"] } } } as never, { runId: "r", intentId: "i" }))).rejects.toThrow(/egress/);
    expect(port.__debug().launcherCalls - before).toBe(1); // namespace preflight only; no workload launch
    expect(closes).toBe(1);
  } finally { await port.dispose(); await rm(base, { recursive: true, force: true }); }
}, 30_000);
