// J-TERMINAL-session: the interactive terminal capabilities. `terminal.open` creates one
// PTY-backed session in the workspace's execution world; `terminal.close` terminates it
// including its process group. Both are human acts — an agent run cannot open, attach to or
// steer a terminal (agents keep `tool.bash`, whose governance is untouched). The stream is
// never durable: what a command prints is not kept. Which commands ran is, when the shell says so, without what looks like a
// secret, and until the person pauses it. Beyond that only metadata (`workbench.terminal.opened`/`closed`) reaches the event log.
//
// The contained posture governs *agent* effects (`UncontainedEffectRefusedError` is aimed at
// agent runs); the operator's own terminal on the machine the Workbench already runs on is
// the operator's standing authority, so local-world terminals stay available under `contained`.
// This is the J-TERMINAL model's stated distinction, not a widened grant: the capability layer
// refuses every non-operator caller before any process exists.
import { readable } from "../workbench/readable.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { Json } from "@godspeedai/cognate-events";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { openSecretStore } from "../secrets.ts";
import { localTerminalPort, wslTerminalPort } from "../terminal/local.ts";
import { sshTerminalPort, type SshConnectionFacts } from "../terminal/ssh.ts";
import type { Serves, TerminalService } from "../terminal/service.ts";
import { agentIn, keepable, reportingShell, type Launch } from "../terminal/commands.ts";
import type { Judge } from "./assurance.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";

export interface TerminalCapabilityOptions {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly registry: ExecutionWorldRegistry;
  readonly service: TerminalService;
  readonly home: string;
  /** The connection descriptors `execution.world.connect` recorded, by worldId. */
  readonly connectionFor: (worldId: string) => Promise<{ readonly connection: Json } | undefined>;
  /** What the packs in force say about a command a person typed. */
  readonly judge?: Judge;
  readonly semanticRefs: Readonly<Record<string, SemanticRef | undefined>>;
}

/** One command as it is kept: what was typed, where, for what, and how it ended. What it printed is not kept. */
export interface TerminalCommand {
  readonly id: string; readonly terminalId: string; readonly seq: number; readonly workspaceId?: string; readonly by: string;
  /** Absent when the person kept it out of the shell's history. That it ran is still said. */
  readonly text?: string;
  readonly cwd: string; readonly at: string; readonly ms: number; readonly exitCode?: number; readonly serves?: Serves;
  /** An agent that was started by hand. What it did is not seen from the terminal. */
  readonly agent?: string;
  /** What the rules in force said about it. Absent when none was in force. */
  readonly rules?: { readonly noted: boolean; readonly words: string; readonly decisionId: string };
}
const shellQuote = (v: string): string => (/^[\w./-]+$/.test(v) ? v : `'${v.replaceAll("'", `'\\''`)}'`);
/** The folder as seen from the workspace. A path elsewhere on the computer says more about the person than about the work. */
const whereIn = (root: string, cwd: string): string => (cwd === root ? "." : cwd.startsWith(`${root.replace(/\/$/, "")}/`) ? cwd.slice(root.replace(/\/$/, "").length + 1) : "outside the workspace");

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

export function terminalComponent(options: TerminalCapabilityOptions): Component {
  const service = options.getService;
  const ref = (id: string) => options.semanticRefs[id];

  const workspaceRow = async (workspaceId: string): Promise<{ readonly root: string; readonly executionWorldId: string; readonly title: string }> => {
    const rows = (await service().readProjection(options.systemCaller, { name: "workspaces" })).rows;
    const row = rows.find(entry => entry.key === `record/${workspaceId}`)?.value as
      | { readonly root: string; readonly executionWorldId: string; readonly title: string }
      | undefined;
    if (!row) throw new Error(`terminal.open: unknown workspace ${workspaceId}`);
    return row;
  };

  const recordAndWait = async (events: readonly { readonly type: string; readonly payload: Json }[], correlationId: string): Promise<void> => {
    const { runId } = await service().startRun(options.systemCaller, {
      agent: AGENT_CONFIG,
      input: { kind: "workbench.recorded", events: JSON.parse(JSON.stringify(events)) as Json },
      idempotencyKey: randomUUID(),
      correlationId,
    });
    for (let attempt = 0; attempt < 400; attempt++) {
      const run = await service().getRun(options.systemCaller, { runId });
      if (run.status === "completed") return readable(service(), options.systemCaller, runId);
      if (run.status === "failed" || run.status === "cancelled") throw new Error(`terminal: recording failed (${run.status})`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw new Error("terminal: recording timed out");
  };

  // The service notifies this hook when a process ends on its own (exit or idle reap):
  // the durable close is recorded without any caller involved.
  options.service.onClosed = (sessionId, info) => {
    void recordAndWait(
      [{
        type: "workbench.terminal.closed",
        payload: { sessionId, reason: info.message?.includes("idle timeout") ? "idle" : info.reason === "terminated" ? "terminated" : "exit", exitCode: info.exitCode, ...(info.message ? { message: info.message } : {}) },
      }],
      `terminal/${sessionId}`,
    ).catch((error: Error) => {
      console.error(`terminal: failed to record the close of ${sessionId}: ${error.message}`);
    });
  };

  // Commands are judged and written down in the order they were typed, and together when several wait, so a fast typist does
  // not pile up runs.
  type Recorded = { readonly type: string; readonly payload: Json };
  const waiting: (() => Promise<readonly Recorded[]>)[] = [], roots = new Map<string, string>();
  let writing = false;
  const write = async (): Promise<void> => {
    if (writing) return;
    writing = true;
    while (waiting.length) {
      const batch = waiting.splice(0, 40);
      try { await recordAndWait((await Promise.all(batch.map((make) => make()))).flat(), "terminal/commands"); } catch (error) { console.error(`terminal: ${batch.length} recorded commands were lost: ${(error as Error).message}`); }
    }
    // Nothing can be added between the last look and this line, so no command is left without a writer.
    writing = false;
  };
  options.service.onCommand = (view, owner, c) => {
    const id = `${view.sessionId}:${c.seq}`, agent = c.text ? agentIn(c.text) : undefined;
    const command: TerminalCommand = {
      id, terminalId: view.sessionId, seq: c.seq, by: owner.actorId, cwd: whereIn(roots.get(view.sessionId) ?? view.cwd, c.cwd), at: new Date(c.at).toISOString(), ms: c.end - c.at,
      ...(view.workspaceId ? { workspaceId: view.workspaceId } : {}), ...(c.text === undefined ? {} : { text: keepable(c.text) }), ...(c.exitCode === undefined ? {} : { exitCode: c.exitCode }), ...(view.serves ? { serves: view.serves } : {}), ...(agent ? { agent } : {}),
    };
    waiting.push(async () => {
      // A person's own authority is not held up here. What the rules say about it is put on record beside it.
      const verdict = c.text === undefined || !options.judge ? null : await options.judge({ tool: "terminal", args: { command: c.text }, workspaceId: view.workspaceId, worldId: view.worldId }, { actor: { id: owner.actorId, kind: "user" }, tenant: owner.tenant } satisfies Caller).then((r) => r.verdict, () => null);
      const rules = verdict ? { rules: { noted: verdict.findings.length > 0, words: verdict.words, decisionId: `${id}:rules:typed` } } : {};
      return [{ type: "workbench.terminal.command", payload: { command: { ...command, ...rules } } as unknown as Json }, ...(verdict ? [{ type: "authority.decision.recorded", payload: { decisionId: `${id}:rules:typed`, point: "assurance", actorId: owner.actorId, actorKind: "user", capability: "terminal.command", outcome: verdict.findings.length ? "noted" : "allowed", reasonCode: verdict.findings[0]?.rule ?? "no-rule-against", reason: verdict.findings.length ? `Noted: ${verdict.findings[0]!.words}` : verdict.words, assurance: { verdict, terminalId: view.sessionId, commandId: id } } as unknown as Json }] : [])];
    });
    void write();
  };

  return {
    id: "terminal:session",
    provides: [
      { id: "terminal.open", version: "1.0.0", semanticRef: ref("terminal.open") },
      { id: "terminal.close", version: "1.0.0", semanticRef: ref("terminal.close") },
      { id: "terminal.note", version: "1.0.0", semanticRef: ref("terminal.note") },
      { id: "terminal.state", version: "1.0.0", semanticRef: ref("terminal.state") },
    ],
    activate(fiber) {
      fiber.provide({ id: "terminal.open", version: "1.0.0", semanticRef: ref("terminal.open") }, async (rawInput, ctx) => {
        await operatorOnly(ctx, "terminal.open");
        const input = rawInput as { readonly workspaceId?: unknown; readonly cwd?: unknown; readonly cols?: unknown; readonly rows?: unknown };
        if (typeof input.workspaceId !== "string" || !input.workspaceId.trim()) {
          throw new Error("terminal.open: a workspaceId is required");
        }
        const workspace = await workspaceRow(input.workspaceId);
        if (!options.registry.has(workspace.executionWorldId)) {
          throw new Error("terminal.open: the workspace's execution world is not connected");
        }
        const provider = options.registry.get(workspace.executionWorldId);
        const cols = typeof input.cols === "number" && Number.isInteger(input.cols) && input.cols >= 2 && input.cols <= 500 ? input.cols : DEFAULT_COLS;
        const rows = typeof input.rows === "number" && Number.isInteger(input.rows) && input.rows >= 2 && input.rows <= 300 ? input.rows : DEFAULT_ROWS;
        // The terminal starts inside the workspace; anything else must still resolve inside it.
        const requestedCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : workspace.root;
        // The sandbox holds back agents; the person's own shell opens outside it. Agents can write that folder's Git settings,
        // and many prompts run Git by themselves, so going there is left to the person: it is typed, and not entered.
        const boxed = provider.kind === "linux-bubblewrap", kind = boxed ? "local" : provider.kind;
        const cwd = boxed ? homedir() : provider.fileSystem.resolve(workspace.root, requestedCwd);

        let argv: readonly string[], launch: Launch | undefined;
        const nonce = randomBytes(12).toString("hex");
        let worldFacts: unknown;
        if (provider.kind === "ssh") {
          const connection = (await options.connectionFor(workspace.executionWorldId))?.connection as
            | { readonly kind: string; readonly host?: string; readonly port?: number; readonly username?: string; readonly hostKeyFingerprint?: string; readonly auth?: { readonly kind: string; readonly privateKeyPath?: string } }
            | undefined;
          if (!connection || connection.kind !== "ssh" || !connection.hostKeyFingerprint || !connection.host || !connection.username) {
            throw new Error("terminal.open: the SSH world's connection record is missing or malformed");
          }
          const secrets = (await openSecretStore(options.home)).store;
          const password = connection.auth?.kind === "password" ? await secrets.get(`execution-world:${workspace.executionWorldId}:password`) : undefined;
          const passphrase = connection.auth?.kind === "key" ? await secrets.get(`execution-world:${workspace.executionWorldId}:passphrase`) : undefined;
          worldFacts = {
            host: connection.host,
            port: connection.port ?? 22,
            username: connection.username,
            hostKeyFingerprint: connection.hostKeyFingerprint,
            auth: connection.auth?.kind === "password"
              ? { kind: "password", password }
              : connection.auth?.kind === "key"
                ? { kind: "key", privateKeyPath: connection.auth.privateKeyPath ?? "", passphrase }
                : { kind: "agent" },
          } satisfies SshConnectionFacts;
          argv = ["bash", "-l"];
        } else {
          launch = provider.kind === "wsl" ? await reportingShell("bash", nonce, { login: true }) : await reportingShell(process.env.SHELL?.trim() || "bash", nonce, { login: false, home: options.home });
          argv = launch.argv;
        }

        const { sessionId, view } = await options.service.open({
          owner: { tenant: ctx.tenant, actorId: ctx.actor.id },
          worldId: workspace.executionWorldId,
          worldKind: kind,
          workspaceId: input.workspaceId,
          workspaceLabel: workspace.title,
          cwd,
          argv,
          ...(boxed ? { typed: `cd ${shellQuote(workspace.root)}` } : {}),
          ...(launch ? { shell: argv[0]!, ...(launch.env ? { env: launch.env } : {}), ...(launch.reports ? { nonce } : {}) } : {}),
          cols,
          rows,
          worldFacts,
        });
        await recordAndWait(
          [{
            type: "workbench.terminal.opened",
            payload: {
              sessionId,
              worldId: workspace.executionWorldId,
              worldKind: kind,
              workspaceId: input.workspaceId,
              workspaceLabel: workspace.title,
              cwd,
              shell: view.shell,
              ownerActorId: ctx.actor.id,
            },
          }],
          `terminal/${sessionId}`,
        );
        roots.set(sessionId, workspace.root);
        return view;
      });

      fiber.provide({ id: "terminal.note", version: "1.0.0", semanticRef: ref("terminal.note") }, async (rawInput, ctx) => {
        await operatorOnly(ctx, "terminal.note");
        const input = rawInput as { readonly sessionId?: unknown; readonly recording?: unknown; readonly serves?: { readonly kind?: unknown; readonly id?: unknown } | null }, owner = { tenant: ctx.tenant, actorId: ctx.actor.id };
        if (typeof input.sessionId !== "string") throw new Error("terminal.note: a sessionId is required");
        const s = input.serves, serves = s === undefined || s === null ? s : ["assignment", "session", "task"].includes(String(s.kind)) && typeof s.id === "string" && s.id ? { kind: s.kind as Serves["kind"], id: s.id } : undefined;
        if (s && !serves) throw new Error("terminal.note: name an objective, a conversation or a task");
        const was = options.service.list(owner).find((v) => v.sessionId === input.sessionId), change = { ...(typeof input.recording === "boolean" ? { recording: input.recording } : {}), ...(serves === undefined ? {} : { serves }) };
        // A pause is on record too, so that a quiet stretch is not taken for one in which nothing was done. It is written down
        // first: when that fails nothing has changed, and it can be asked for again.
        if (was && change.recording !== undefined && was.recording !== change.recording) await recordAndWait([{ type: "workbench.terminal.recording", payload: { sessionId: input.sessionId, recording: change.recording, by: ctx.actor.id } }], `terminal/${input.sessionId}`);
        return options.service.note(input.sessionId, owner, change);
      });
      fiber.provide({ id: "terminal.state", version: "1.0.0", semanticRef: ref("terminal.state") }, async (_raw, ctx) => ({ terminals: options.service.list({ tenant: ctx.tenant, actorId: ctx.actor.id }) }));

      fiber.provide({ id: "terminal.close", version: "1.0.0", semanticRef: ref("terminal.close") }, async (rawInput, ctx) => {
        await operatorOnly(ctx, "terminal.close");
        const input = rawInput as { readonly sessionId?: unknown };
        if (typeof input.sessionId !== "string" || !input.sessionId.trim()) {
          throw new Error("terminal.close: a sessionId is required");
        }
        const info = await options.service.terminate(input.sessionId, { tenant: ctx.tenant, actorId: ctx.actor.id });
        await recordAndWait(
          [{
            type: "workbench.terminal.closed",
            payload: { sessionId: input.sessionId, reason: "operator", exitCode: info.exitCode, ...(info.message ? { message: info.message } : {}) },
          }],
          `terminal/${input.sessionId}`,
        );
        return { closed: true, ...(info.exitCode !== null ? { exitCode: info.exitCode } : {}) };
      });
    },
  };
}

export { localTerminalPort, wslTerminalPort, sshTerminalPort };
