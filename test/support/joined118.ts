// Shared rig for J-JOINED-118 (SEA-Forge#118 slice 2): one bounded, read-only recursive investigation, joined end to end.
//
// REAL hops (nothing below is stubbed unless it is named STUB):
//   - a real sea-forge-server on a temp socket + temp ledger, over a real DomainForge snapshot / registered World Reference
//     (the Workbench interaction model, `startLiveCell`), with real RealityTrace corroboration;
//   - the real Workbench server (`startServer`), with SEA-Forge governance on and the contained spawn port registered;
//   - a governed `rlm.invoke` (parent Assignment -> Child Run): admission is a committed SEA-Forge allow;
//   - the contained launch is bound, before any sandbox starts, to a committed SEA-Forge BOUNDARY allow for exactly the
//     execution profile the host will enforce (`containedProfileAuthority.ts`); the sandbox is REAL bubblewrap;
//   - the Child Run's model requests go through the host-metered egress path (`containedEgress.ts`) to ONE destination, and the
//     cumulative spend is read from the meter (the Experts billing ledger), never from the payload;
//   - the deterministic model for the parent is the existing fake provider (`expert-helpers.ts`); the destination is a local
//     fixture endpoint (STUB: a deterministic local model endpoint, named as such below).
// See the "JOINED_GAPS" block at the end of this file for the hops that do not exist on main (with file:line).
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "bun:test";
import type { Json } from "@godspeedai/cognate-events";
import type { InvocationView, RlmProvider } from "@godspeedai/cognate-runtime-api";
import { LOCAL_OPERATOR } from "../../src/server.ts";
import { containedStdioSpawnPort } from "../../src/capabilities/containedStdioPort.ts";
import type { ContainedStdioPortConfig } from "../../src/capabilities/containedLaunch.ts";
import { CONTAINED_SPAWN_CAPABILITY } from "../../src/capabilities/containedProfileAuthority.ts";
import { EXPERTS_BILLING_THREAD, isBillingState } from "../../src/experts/billing.ts";
import { collaborationResponder, type FakeResponder } from "../expert-helpers.ts";
import { SETTLEMENT_POLICY, type LiveCell } from "../liveSettlement.ts";
const sha = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

// ---- the deterministic recursive investigation -------------------------------------------------------------------------

/** The parent's deterministic model plan: one `rlm_delegate` call (parent -> Child Run), then a fixed closing message. */
export const cases: Record<string, readonly { id: string; args: Record<string, Json> }[]> = {};
export const responder: FakeResponder = async (route, request) => {
  if (route.model !== "pm-model") return collaborationResponder(route, request);
  const name = /CASE:([a-z0-9-]+)/.exec(JSON.stringify(request.messages))?.[1];
  const planned = name ? cases[name] : undefined;
  if (planned && !request.messages.some((m) => m.role === "tool")) {
    return { message: { role: "assistant", content: "" }, toolCalls: planned.map((c) => ({ id: c.id, name: "rlm_delegate", arguments: c.args })), finishReason: "tool_calls", model: route.model };
  }
  return { message: { role: "assistant", content: "Reconciled after the child run." }, toolCalls: [], finishReason: "stop", model: route.model };
};

/** The contained Child Run's whole program: two read-only model requests on the one host-metered fd (5), then report. */
const CHILD_SCRIPT = [
  "import socket,json,time,sys",
  "started=time.time()",
  "s=socket.socket(fileno=5)",
  "out={'started':started,'replies':[]}",
  "for i in ('r1','r2'):",
  " s.sendall(json.dumps({'id':i,'messages':[{'role':'user','content':'investigate '+i}],'max_tokens':1}).encode()+b'\\n')",
  " buf=b''",
  " while b'\\n' not in buf:",
  "  c=s.recv(4096)",
  "  if not c: break",
  "  buf+=c",
  " out['replies'].append(json.loads(buf) if buf.strip() else {'denied':True})",
  "print(json.dumps(out),flush=True)",
].join("\n");

export interface Rig {
  readonly root: string;
  readonly ws: string;
  readonly slot: string;
  readonly python: string;
  readonly launcher: string;
  readonly policy: ModelPolicy;
  readonly config: ContainedStdioPortConfig;
  readonly spawnSpec: { argv: string[]; cwd: string; env: Record<string, string>; restrictions: Record<string, unknown> };
  readonly digest: string;
  readonly upstream: { calls: { destination: string; model: string; body: string }[]; readonly baseURL: string };
  stop(): Promise<void>;
}
interface ModelPolicy { destination: string; model: string; prices: { inputUsdPerMillion: number; outputUsdPerMillion: number }; maxInputTokens: number; maxOutputTokens: number; maxRequests: number; maxRequestBytes: number; maxTotalBytes: number; maxResponseBytes: number }

/** Everything the policy needs BEFORE the SEA-Forge cell starts: the profile digest the host will enforce. */
export async function buildRig(attestationPath: string, script: string = CHILD_SCRIPT): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "j118-"));
  const ws = join(root, "ws"); await mkdir(ws);
  const slot = join(root, "slot.sock");
  const listener = createNetServer();
  await new Promise<void>((resolve) => listener.listen(slot, resolve));
  const calls: { destination: string; model: string; body: string }[] = [];
  // STUB (named): a deterministic local model endpoint; it never leaves the host and needs no credential.
  const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const text = await request.text();
    const body = JSON.parse(text) as { model: string };
    calls.push({ destination: request.url, model: body.model, body: text });
    return Response.json({ id: `chatcmpl-${calls.length}`, model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  } });
  const baseURL = `http://127.0.0.1:${endpoint.port}/v1`;
  const policy: ModelPolicy = { destination: `${baseURL}/chat/completions`, model: "pm-model", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, maxInputTokens: 4000, maxOutputTokens: 8, maxRequests: 2, maxRequestBytes: 4096, maxTotalBytes: 8192, maxResponseBytes: 4096 };
  const python = await realpath("/usr/bin/python3");
  const executablePath = (JSON.parse(await readFile(attestationPath, "utf8")) as { executablePath: string }).executablePath;
  const launcher = await realpath(executablePath);
  await writeFile(join(ws, "child.py"), script);
  const config: ContainedStdioPortConfig = {
    authorize: async () => {},
    launcher: { path: launcher, sha256: sha(await readFile(launcher)) },
    executables: [{ path: python, sha256: sha(await readFile(python)) }],
    workspaceRoot: ws, writableRoots: [root], hostSocket: slot, modelEgress: policy,
  };
  const spawnSpec = { argv: [python, "/workspace/child.py"], cwd: ws, env: {}, restrictions: { network: { outbound: [`host-socket:${slot}`] } } };
  const probe = containedStdioSpawnPort(config);
  const digest = (await probe.executionProfile(spawnSpec as never)).digest;
  await probe.dispose();
  return {
    root, ws, slot, python, launcher, policy, config, spawnSpec, digest,
    upstream: { calls, baseURL },
    async stop() { endpoint.stop(true); await new Promise<void>((resolve) => listener.close(() => resolve())); await rm(root, { recursive: true, force: true }); },
  };
}

/** The operator policy: the boundary rule for exactly this profile digest FIRST, then the settlement cell's rules. */
export const jointPolicy = (digest: string | undefined): string => {
  const head = digest === undefined ? "" : `  - name: contained-profile
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
    resources: ["${CONTAINED_SPAWN_CAPABILITY}"]
    disposition: boundary
    boundary_constraints:
      execution_profile: ["${digest}"]
`;
  return SETTLEMENT_POLICY.replace("rules:\n", `rules:\n${head}`);
};

export const egressGovernance = (destination: string) => ({ world: "contained-streaming", reach: { filesystem: "workspace-ro", network: "host-mediated", process: "group-kill", lifetime: "parent-death" }, evidence: "process-ledger", egress: { via: "unix-socket", destinations: [destination] } }) as const;

export interface ChildLog { readonly spawnAskedAt: number[]; readonly spawnRefusals: string[]; readonly lines: string[]; readonly invokes: number }

/** The Child Run's provider: spawns the contained program through the governed spawn port and reads what it prints. */
export function childProvider(rig: Rig): { provider: RlmProvider; log: { spawnAskedAt: number[]; spawnRefusals: string[]; lines: string[]; invokes: number } } {
  const log = { spawnAskedAt: [] as number[], spawnRefusals: [] as string[], lines: [] as string[], invokes: 0 };
  const views = new Map<string, InvocationView>();
  const provider: RlmProvider = {
    id: "j118-child",
    async probe() { return { capabilities: { maxDepth: 2, contextDecomposition: true, providerInternalSubagents: false, streaming: true, isolation: "process", resultDelivery: "return", cancellation: "process", paymentMetering: "unreported" }, toolPolicy: "contained", executable: { version: "1", sha256: "a".repeat(64) } }; },
    async invoke(_req, spawn, ctx) {
      log.invokes++;
      try {
        log.spawnAskedAt.push(Date.now() / 1000);
        const child = await spawn.spawn(rig.spawnSpec as never, { intentId: ctx.runId, runId: ctx.runId });
        await spawn.readLines(child.id, (line) => log.lines.push(line));
        await (spawn as unknown as { exited?: (id: string) => Promise<unknown> }).exited?.(child.id);
        views.set(ctx.runId, { status: "completed", evidence: ["j118:child-completed"], payment: { currency: "money", spent: "unknown", basis: "unmeasured" }, isolation: "process", lastEventAt: new Date().toISOString(), resultRef: "j118:result" });
      } catch (error) {
        log.spawnRefusals.push(error instanceof Error ? error.message : String(error));
        views.set(ctx.runId, { status: "failed", evidence: ["j118:spawn-refused"], payment: { currency: "money", spent: "unknown", basis: "unmeasured" }, isolation: "process", lastEventAt: new Date().toISOString() });
      }
      return { runId: ctx.runId };
    },
    async inspect(id) { return views.get(id)!; },
    async cancel() {},
  };
  return { provider, log };
}

export async function ledgerRows(cell: LiveCell): Promise<Record<string, unknown>[]> {
  const path = join(cell.root, "ledgers", "cognate-authority", "entries.jsonl");
  let text: string;
  try { text = await cell.readText(path); } catch { return []; }
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
}

export async function meterEntries(app: { runtime: { service: import("@godspeedai/cognate-runtime-api").RuntimeService } }): Promise<{ id: string; value: Record<string, unknown> }[]> {
  const ledger = await app.runtime.service.readSharedState({ actor: { id: "system", kind: "system" }, tenant: LOCAL_OPERATOR.tenant }, { threadId: EXPERTS_BILLING_THREAD });
  expect(isBillingState(ledger.state)).toBe(true);
  const reservations = (ledger.state as unknown as { reservations: Record<string, Record<string, unknown>> }).reservations;
  return Object.entries(reservations).filter(([, v]) => v.kind === "rlm-egress").map(([id, value]) => ({ id, value }));
}


// ---- settlement through the governed path (real RealityTrace verifier + real SEA-Forge) -------------------------------

import { SeaForgeAuthority } from "@godspeedai/cognate-runtime-bun";
import { evidencePacketEnvelope } from "@godspeedai/cognate-realitytrace";
import { RealityTraceCli } from "../../src/settlement/realitytrace.ts";
import { containedVerifierLauncher } from "../../src/settlement/launcher.ts";
import type { ContainmentConfig } from "../../src/capabilities/containedWorkspace.ts";
import { gitWorkspace } from "../liveSettlement.ts";

export interface OperationRef { readonly operationId: string; readonly decisionEnvelopeId: string; readonly worldRef: string }

/** The investigation's report: what the host observed (never what the child claimed), bound to the operation. */
export interface Report {
  readonly operationId: string; readonly decisionRef: string; readonly worldRef: string; readonly traceId: string;
  readonly childRunId: string; readonly spawnDecisionRef: string; readonly profileDigest: string;
  readonly destination: string; readonly requests: number; readonly bookedNanodollars: string;
}

/** The declared read-only proof, run by RealityTrace under the read-only containment: it re-reads the report and checks
 *  every binding literal, so a report that names another operation, decision, world or spend fails it. */
export const proofScript = (r: Report): string => [
  "import json,sys",
  "r=json.load(open('report.json'))",
  `want=${JSON.stringify(r)}`,
  "bad=[k for k in want if r.get(k)!=want[k]]",
  "sys.exit(1 if bad or set(r)!=set(want) else 0)",
].join("\n");

export interface Verified { readonly row: unknown; readonly question: unknown; readonly repoId: string; readonly exitCode: number | null; readonly evidenceId: string }

export async function verifyReport(cell: LiveCell, containment: ContainmentConfig, name: string, report: Report, proof: string = proofScript(report)): Promise<{ root: string; verified: Verified }> {
  const root = join(cell.scratch, name);
  await gitWorkspace(root, { "report.json": `${JSON.stringify(report)}\n` });
  const launcher = await containedVerifierLauncher(containment, root);
  const verified = await new RealityTraceCli(cell.realitytrace).verify({ root, snapshot: `workbench:${name}`, proof: { argv: ["/usr/bin/python3", "-c", proof], cwd: ".", timeoutS: 30 }, launcher });
  return { root, verified: verified as unknown as Verified };
}

export const seaClient = (cell: LiveCell): SeaForgeAuthority => new SeaForgeAuthority({ socketPath: cell.socket, actor: { actor_id: "cognate-service", role: "service" }, timeoutMs: 20_000 });

export const packetFor = (op: OperationRef, v: Verified, question: unknown = v.question): Record<string, unknown> =>
  evidencePacketEnvelope({ worldRef: op.worldRef, authority: { operationId: op.operationId, decisionEnvelopeId: op.decisionEnvelopeId }, question: question as never, rows: [v.row as never] }) as Record<string, unknown>;

// ---- settlement through the PRODUCTION orchestrator and the dedicated receipt relay (SEA-Forge#117/#118) ------------------------

import { chmod } from "node:fs/promises";
import { createSettlementOrchestrator } from "../../src/settlement/orchestrator.ts";
import type { ReceiptRelaySettings } from "../../src/settlement/receiptRelay.ts";
import { recordWorkbenchEvents } from "../../src/capabilities/settlement.ts";

/** The workspace proof declared BEFORE the run: the read-only check RealityTrace runs after it. It passes only when the report the host
 *  observed (`report.json`: from the committed ledger rows and the meter) equals what the run itself bound (`expected.json`: from the
 *  run's events, the spawn authorization and the destination). Two sources, one comparison; a report naming another operation,
 *  decision, world, profile, destination or spend fails it. */
export const COMPARE_PROOF = ["import json,sys", "r=json.load(open('report.json'))", "e=json.load(open('expected.json'))", "sys.exit(0 if r and r==e else 1)"].join("\n");
export const compareProofArgv = ["/usr/bin/python3", "-c", COMPARE_PROOF] as const;

/** Write (or rewrite) the workspace's report.json/expected.json as one new commit, so RealityTrace judges exactly this operation. */
export async function refreshWorkspace(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, text] of Object.entries(files)) await writeFile(join(dir, path), text);
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "operation"]]) {
    const done = Bun.spawnSync(["git", ...args], { cwd: dir });
    expect(done.exitCode, done.stderr.toString()).toBe(0);
  }
}

/** The relay settings the production server would read from COGNATE_RECEIPT_*: the pinned CLI, the cell socket, the server's uid, and
 *  a ledger-trust pin that lives in the Workbench's own directory (never in the server's). */
export const relaySettings = (cell: LiveCell, bin: string, pinDir: string): ReceiptRelaySettings =>
  ({ bin, socket: cell.socket, serverUid: cell.serverUid, ledgerTrust: { publishedPath: cell.ledgerTrustPath, pinPath: join(pinDir, "ledger-trust.pin.json") } });

/** The relay as a test-seams CLI that "crashes" after the settlement is committed and before the receipt is delivered
 *  (SEA_FORGE_RELAY_TEST_FAULT=drop_before_delivery). Only the first call (settle) faults; `--recover` is the real retrieval. The wrapper
 *  logs each invocation so the test can state exactly what ran. Returns the wrapper path and a reader of its log. */
export async function faultingRelay(dir: string, seamsBin: string): Promise<{ readonly path: string; calls(): Promise<string[]>; recoveredBytes(): Promise<string> }> {
  const path = join(dir, "relay-fault.sh");
  const log = join(dir, "relay-fault.log");
  await writeFile(path, `#!/bin/sh\ncase "$*" in\n  *--recover*) echo recover >> '${log}'; '${seamsBin}' "$@" | tee '${log}.recovered'; exit 0 ;;\n  *) echo settle-faulted >> '${log}'; SEA_FORGE_RELAY_TEST_FAULT=drop_before_delivery exec '${seamsBin}' "$@" ;;\nesac\n`);
  await chmod(path, 0o755);
  return { path, async recoveredBytes() { return existsSync(`${log}.recovered`) ? readFile(`${log}.recovered`, "utf8") : ""; }, async calls() { return existsSync(log) ? (await readFile(log, "utf8")).split("\n").filter(Boolean) : []; } };
}

export function productionOrchestrator(t: { app: { runtime: { service: import("@godspeedai/cognate-runtime-api").RuntimeService } } }, cell: LiveCell, relay: ReceiptRelaySettings) {
  const system = { actor: { id: "system", kind: "system" as const }, tenant: LOCAL_OPERATOR.tenant };
  return createSettlementOrchestrator({
    authority: cell.externalAuthority, realitytrace: cell.realitytrace, containment: cell.containmentConfig,
    getService: () => t.app.runtime.service, systemCaller: system,
    record: (events, correlationId) => recordWorkbenchEvents(t.app.runtime.service, system, events, correlationId),
    receiptRelay: relay,
  });
}
