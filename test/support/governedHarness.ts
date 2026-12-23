// Rig for governed OpenCode: a real sea-forge-server, the real bubblewrap and OpenCode binaries, the real
// Workbench server, and a scripted OpenAI-compatible model (no model is ever called).
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@godspeedai/cognate-client";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { LOCAL_OPERATOR, startServer, type AppServer } from "../../src/server.ts";
import { externalAuthorityFromEnv } from "../../src/capabilities/governance.ts";
import type { ContainmentConfig } from "../../src/capabilities/containedWorkspace.ts";
import { HARNESS_SPAWN_CAPABILITY, prepareHarnessLaunch } from "../../src/agents/harness/governed/launch.ts";
import type { GovernedHarnessLimits } from "../../src/capabilities/harnessGoverned.ts";
import { assertDomainforgeLockstep, DOMAINFORGE_BIN as DF } from "./domainforge.ts";

export const OPENCODE = process.env.COGNATE_OPENCODE_BIN ?? join(homedir(), ".opencode/bin/opencode");

export type PatchRule = "approval" | "allow" | "deny";

const policy = (digest: string | undefined, patch: PatchRule): string => `version: "0.1"
rules:
${digest ? `  - name: harness-profile
    verdict: allow
    actor_role: service
    operation_kind: cognate_capability
    resources: ["${HARNESS_SPAWN_CAPABILITY}"]
    disposition: boundary
    boundary_constraints:
      execution_profile: ["${digest}"]
` : `  - name: harness-profile
    verdict: deny
    actor_role: service
    operation_kind: cognate_capability
    resources: ["${HARNESS_SPAWN_CAPABILITY}"]
`}  - name: harness-patch
    verdict: ${patch === "deny" ? "deny" : "allow"}
${patch === "approval" ? "    requires_approval: true\n" : ""}    actor_role: service
    operation_kind: cognate_capability
    resources: ["harness.patch.apply"]
  - { name: workbench-capabilities, verdict: allow, actor_role: service, operation_kind: cognate_capability }
  - { name: workbench-actions, verdict: allow, actor_role: service, operation_kind: cognate_action }
  - { name: operator-approves, verdict: allow, actor_role: operator, operation_kind: approval_resolution }
`;

export interface ModelServer {
  readonly port: number;
  readonly requests: { headers: Record<string, string>; body: { model: string; messages: { role: string; content: unknown }[] } }[];
  /** Tool results the sandbox sent back to the model. */
  readonly toolResults: string[];
  stop(): void;
}

/** `[[cmd:<base64>]]` in the latest user message makes the model run that shell command once. */
export const command = (text: string): string => `[[cmd:${Buffer.from(text).toString("base64")}]]`;

export function scriptedModel(): ModelServer {
  const requests: ModelServer["requests"] = [];
  const toolResults: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const body = (await request.json()) as ModelServer["requests"][number]["body"] & { tools?: { function: { name: string } }[] };
      requests.push({ headers: Object.fromEntries(request.headers), body });
      const last = body.messages.at(-1)!;
      const user = [...body.messages].reverse().find((m) => m.role === "user");
      const script = /\[\[cmd:([A-Za-z0-9+/=]+)\]\]/.exec(JSON.stringify(user?.content ?? ""));
      const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      let out: string;
      const shell = body.tools?.find((t) => t.function.name === "shell" || t.function.name === "bash")?.function.name;
      if (last.role === "tool") {
        toolResults.push(typeof last.content === "string" ? last.content : JSON.stringify(last.content));
        out = chunk({ role: "assistant", content: "Finished." }) + chunk({}, "stop");
      } else if (script && shell) {
        out = chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID().slice(0, 8)}`, type: "function", function: { name: shell, arguments: JSON.stringify({ command: Buffer.from(script[1]!, "base64").toString(), description: "run" }) } }] }) + chunk({}, "tool_calls");
      } else out = chunk({ role: "assistant", content: "Title" }) + chunk({}, "stop");
      const usage = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })}\n\n`;
      return new Response(`${out}${usage}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream", "set-cookie": "leak=1" } });
    },
  });
  return { port: server.port!, requests, toolResults, stop: () => server.stop(true) };
}

export interface Rig {
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
  readonly model: ModelServer;
  readonly socket: string;
  app: AppServer;
  client: ReturnType<typeof createClient>;
  restart(): Promise<void>;
  session(): Promise<{ sessionId: string; workspaceId: string }>;
  turn(session: { sessionId: string; workspaceId: string }, message: string): Promise<string>;
  waitFor(runId: string, statuses: readonly string[], ms?: number): Promise<string>;
  decide(runId: string, resolution: "approved" | "rejected"): Promise<void>;
  events(runId: string): Promise<{ eventType: string; payload: Record<string, unknown> }[]>;
  answer(runId: string): Promise<string>;
  stop(): Promise<void>;
}

export async function governedRig(options: { patch: PatchRule; approveProfile?: boolean; limits?: GovernedHarnessLimits; apiKey?: string }): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "gov-harness-"));
  const home = join(root, "state", "home");
  const workspace = join(root, "ws");
  const binDir = join(root, "bin");
  const userHome = join(root, "user");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(join(workspace, "src"), { recursive: true }), mkdir(binDir), mkdir(userHome), mkdir(join(root, "sea/worlds"), { recursive: true })]);
  await writeFile(join(workspace, "src/greet.ts"), "export const greet = () => \"Hello\";\n");
  await symlink(OPENCODE, join(binDir, "opencode"));
  const containment = JSON.parse(await readFile(process.env.COGNATE_BWRAP_TEST_ATTESTATION!, "utf8")) as ContainmentConfig;
  const prepared = await prepareHarnessLaunch({ launcher: containment.executablePath, cli: OPENCODE, ...(containment.bunExecutable ? { runtime: containment.bunExecutable } : {}), ...(options.limits?.sandbox ? { limits: options.limits.sandbox } : {}) });
  const digest = prepared.profileDigest;
  prepared.close();

  const cell = join(root, "sea");
  const socket = join(tmpdir(), `gov-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  await copyFile(join(import.meta.dir, "../../.sea/interaction/interaction-model.sea"), join(cell, "worlds/interaction-model.sea"));
  assertDomainforgeLockstep(DF);
  const envelope = Bun.spawnSync([DF, "envelope", "--emit", "cep", "--world-name", "workbench", "interaction-model.sea"], { cwd: join(cell, "worlds") });
  if (envelope.exitCode !== 0) throw new Error(envelope.stderr.toString());
  const worldRef = JSON.parse(envelope.stdout.toString()).scope.world_ref as string;
  const uid = process.getuid!();
  await writeFile(join(cell, "policy.yaml"), policy(options.approveProfile === false ? undefined : digest, options.patch));
  await writeFile(join(cell, "server.yaml"), JSON.stringify({
    socket_path: socket, root: cell,
    identity: { bindings: [{ uid, actor_id: "cognate-service", roles: ["service"] }, { actor_id: "operator", roles: ["operator"] }] },
    gateway: { uid, actor: "cognate-service", delegable_actors: ["operator"] },
    cep_authority: { enabled: true, policy: "policy.yaml", worlds: [{ name: "workbench", base: "worlds", entry: "interaction-model.sea", files: ["interaction-model.sea"] }] },
  }));
  const sea = Bun.spawn([process.env.SEA_FORGE_SERVER_BIN!], { env: { ...process.env, SEA_FORGE_ROOT: cell, SEA_FORGE_SOCKET: socket }, stdout: "ignore", stderr: process.env.WB_GOV_LOG ? Bun.file(process.env.WB_GOV_LOG) : "ignore" });
  for (let i = 0; !existsSync(socket); i++) {
    if (sea.exitCode !== null || i > 600) throw new Error("sea-forge-server did not start");
    await Bun.sleep(50);
  }

  const model = scriptedModel();
  const boot = async (): Promise<{ app: AppServer; client: ReturnType<typeof createClient> }> => {
    const externalAuthority = externalAuthorityFromEnv({ COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: socket, COGNATE_WORLD_REF: worldRef, COGNATE_SEA_FORGE_OPERATOR: "operator" });
    const app = await startServer({ devAuth: true, port: 0, home, containmentConfig: structuredClone(containment), externalAuthority, harnessHost: { env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: userHome }, homeDir: userHome }, ...(options.limits ? { governedHarness: options.limits } : {}) });
    const service = createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR));
    return { app, client: createClient({ service, caller: LOCAL_OPERATOR }) };
  };

  const rig: Rig = {
    root, home, workspace, model, socket,
    ...(await boot()),
    async restart() {
      await rig.client.close();
      await rig.app.stop();
      Object.assign(rig, await boot());
    },
    async session() {
      const { workspaceId } = (await rig.client.invoke("workspace.contained.select", { path: workspace } as never)) as { workspaceId: string };
      const { sessionId } = (await rig.client.invoke("session.create", { workspaceId, requestId: randomUUID() } as never)) as { sessionId: string };
      await rig.app.runtime.idle();
      await rig.client.invoke("session.harness.bind", { sessionId, harnessId: "opencode" } as never);
      await rig.app.runtime.idle();
      return { sessionId, workspaceId };
    },
    async turn(session, message) {
      const view = await rig.client.startRun("agent.harness", { ...session, message } as never, { idempotencyKey: randomUUID(), correlationId: `session:${session.sessionId}` });
      return view.runId;
    },
    async waitFor(runId, statuses, ms = 90_000) {
      const end = Date.now() + ms;
      for (;;) {
        const run = await rig.app.runtime.service.getRun(LOCAL_OPERATOR, { runId });
        if (statuses.includes(run.status)) return run.status;
        if (["completed", "failed", "cancelled"].includes(run.status) || Date.now() > end) throw new Error(`run is ${run.status}: ${JSON.stringify((await rig.events(runId)).filter((e) => /failed/.test(e.eventType)).map((e) => e.payload)).slice(0, 1500)}`);
        await Bun.sleep(100);
      }
    },
    async decide(runId, resolution) {
      const wait = (await rig.app.runtime.service.listContinuations(LOCAL_OPERATOR, { runId, status: "OPEN" }))[0]!;
      await rig.client.invoke("governance.approval.resolve", { approvalId: (wait.condition as { approvalId: string }).approvalId, resolution } as never);
    },
    async events(runId) {
      const out: { eventType: string; payload: Record<string, unknown> }[] = [];
      for await (const e of rig.app.runtime.service.events(LOCAL_OPERATOR, { runId })) out.push(e as never);
      return out;
    },
    async answer(runId) {
      return String((await rig.events(runId)).find((e) => e.eventType === "message.completed")?.payload.text ?? "");
    },
    async stop() {
      await rig.client.close().catch(() => {});
      await rig.app.stop().catch(() => {});
      model.stop();
      sea.kill();
      await sea.exited;
      await rm(socket, { force: true });
      await rm(root, { recursive: true, force: true });
    },
  };
  await rig.client.invoke("model.configure", { providerId: "scripted", baseURL: `http://127.0.0.1:${model.port}/v1`, protocol: "openai-compatible", model: "scripted-model", apiKey: options.apiKey ?? "", prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } as never);
  return rig;
}

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
