// HarnessSessionHost: the live-process side of a harness turn, keyed by run id.
//
// Why a host object and a recorded "advance" capability (see capabilities/harness.ts): Cognate agent
// code must be deterministic and all I/O recorded. The CLI process itself is live state that cannot
// be replayed, so the agent drives it through ONE recorded capability, `harness.turn.advance`,
// invoked repeatedly: each invocation runs the CLI until the next point the agent must act on (a
// batch of tool events, a permission request, or the end of the turn) and returns the normalized
// events. On replay the recorded results are returned and NO process is spawned. If a run resumes
// after the server restarted mid-turn there is no live process to continue: the next advance fails
// with a readable "session lost" error and the turn fails (an interrupted `start` is additionally
// held for operator reconciliation by the runtime's `ambiguousSteps: "wait"`).
import { forExternalAgent } from "../../surfaceCatalog.ts";
import { EffectRefusedError, turnQuestion, type MayAct } from "../../effectGate.ts";
import { findHarness, type HarnessCatalogEntry, type HarnessPermissionMode } from "./catalog.ts";
import { buildHarnessEnv, type HarnessDetector } from "./detect.ts";
import { HostProcess } from "./hostProcess.ts";
import type { GovernedHarness, GovernedTurnOutcome } from "./governed/host.ts";
import { AcpDriver } from "./adapters/acp.ts";
import { ClaudeDriver } from "./adapters/claude.ts";
import { CodexDriver } from "./adapters/codex.ts";
import type { DriverIo, HarnessDriver, HarnessEvent, TurnConfig } from "./types.ts";

export type AdvanceInput =
  | {
      readonly runId: string;
      readonly op: "start";
      readonly harnessId: string;
      readonly cwd: string;
      readonly message: string;
      readonly mode: HarnessPermissionMode;
      readonly model?: string;
      readonly resumeId?: string;
      readonly instructions?: string;
      /** Set under SEA-Forge governance: run in the sandbox, on a copy. */
      readonly governed?: { readonly sessionId: string; readonly workspaceId: string };
    }
  | { readonly runId: string; readonly op: "respond"; readonly responses: readonly { readonly requestId: string; readonly approved: boolean }[] }
  | { readonly runId: string; readonly op: "continue" | "stop" };

export type AdvanceStop = "yield" | "permission" | "completed" | "failed" | "cancelled";

export interface AdvanceResult {
  readonly events: readonly HarnessEvent[];
  readonly stop: AdvanceStop;
  readonly stopReason?: string;
  readonly error?: { readonly code: "AUTH_REQUIRED" | "RATE_LIMITED" | "CRASHED" | "FAILED" | "READ_ONLY" | "SESSION_LOST"; readonly message: string };
}

export interface AdvanceHooks {
  readonly signal?: AbortSignal;
  /** Live text for the transcript (`run.invocation.progress`, kind "text"). */
  readonly progress?: (payload: { kind: "text"; text: string }) => Promise<void>;
}

interface Live {
  readonly runId: string;
  readonly entry: HarnessCatalogEntry;
  readonly proc: AgentProcess;
  /** Governed turns: end the sandbox and turn what changed into events. */
  readonly finish?: (outcome: GovernedTurnOutcome, signal?: AbortSignal) => Promise<HarnessEvent[]>;
  /** Set for a sandboxed turn. */
  readonly sessionId?: string;
  readonly driver: HarnessDriver;
  queue: HarnessEvent[];
  terminal: { kind: "completed"; stopReason: string } | { kind: "failed"; message: string; code?: "READ_ONLY" } | undefined;
  wake: (() => void) | undefined;
  busy: boolean;
  awaiting: Set<string>;
  lastActivity: number;
  gotFrame: boolean;
  /** How the turn now driving this process asks whether it may still be sent anything. */
  ask: MayAct | undefined;
}

/** What a turn needs of the CLI process, on the host or in the sandbox. */
export interface AgentProcess {
  readonly pid: number;
  readonly exited: Promise<number | null>;
  readonly stderrTail: string;
  readonly frameTooLarge: boolean;
  /** Why the host stopped it, when it did. */
  readonly stopReason?: string | undefined;
  write(frame: unknown): void;
  subscribe(onLine: (line: string) => void, onClose: () => void): void;
  terminate(graceMs?: number): Promise<void>;
}

const YIELD_DEBOUNCE_MS = 30;
const PROGRESS_FLUSH_MS = 40;
const STARTUP_TIMEOUT_MS = 60_000;
// Long enough to leave a question open over a meeting or an afternoon.
const APPROVAL_TTL_MS = 8 * 60 * 60_000;
const CANCEL_GRACE_MS = 3000;
const RATE_LIMIT = /rate.?limit|usage limit|quota|too many requests|\b429\b|overloaded|credit balance/i;

function createDriver(config: TurnConfig, io: DriverIo): HarnessDriver {
  switch (config.entry.protocol) {
    case "claude-stream-json": return new ClaudeDriver(config, io);
    case "codex-app-server": return new CodexDriver(config, io);
    case "acp": return new AcpDriver(config, io);
  }
}

export function classifyFailure(entry: HarnessCatalogEntry, message: string, stderr: string): NonNullable<AdvanceResult["error"]> {
  const haystack = `${message}\n${stderr}`;
  if (entry.authPatterns.some((p) => p.test(haystack))) {
    return { code: "AUTH_REQUIRED", message: `${entry.label} is not signed in. ${entry.signInHint}` };
  }
  if (RATE_LIMIT.test(haystack)) return { code: "RATE_LIMITED", message: `${entry.label} reported a rate or usage limit: ${message || stderr.trim().slice(-300)}`.slice(0, 600) };
  return { code: "FAILED", message: (message || `${entry.label} failed`).slice(0, 800) };
}

// No adapter can hold its CLI to reading only: each has a mode that asks for that, but what runs without
// asking is decided by the CLI and the person's own configuration of it. So Read Only reaches none of them.
const readOnlyRefusal = (label: string) => ({
  code: "READ_ONLY" as const,
  message: `This session is Read Only, and Workbench cannot guarantee that ${label} would change no file and run no command, so nothing was sent to it. To use it, change the access mode; or keep Read Only and use the built-in agent.`,
});

class TurnRefusedError extends Error {
  constructor(readonly label: string) {
    super(readOnlyRefusal(label).message);
  }
}

export class HarnessSessionHost {
  private readonly live = new Map<string, Live>();
  private reaper: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly detector: HarnessDetector, private readonly governed?: GovernedHarness) {}

  /** Start the idle reaper. `statusOf` returns a run's status; a finished run's process is killed. */
  startReaper(statusOf: (runId: string) => Promise<string | undefined>, intervalMs = 3000): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => void this.reap(statusOf), intervalMs);
    this.reaper.unref?.();
  }

  private async reap(statusOf: (runId: string) => Promise<string | undefined>): Promise<void> {
    for (const live of [...this.live.values()]) {
      if (live.busy) continue; // an advance is watching its own signal
      let status: string | undefined;
      try { status = await statusOf(live.runId); } catch { continue; }
      const finished = status === "cancelled" || status === "failed" || status === "completed";
      if (finished || Date.now() - live.lastActivity > APPROVAL_TTL_MS) await this.discard(live);
    }
  }

  async shutdown(): Promise<void> {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = undefined;
    await Promise.all([...this.live.values()].map((l) => this.discard(l)));
  }

  /** Number of live harness processes (tests and diagnostics). */
  get liveCount(): number {
    return this.live.size;
  }

  pidFor(runId: string): number | undefined {
    return this.live.get(runId)?.proc.pid;
  }

  private async discard(live: Live): Promise<void> {
    this.live.delete(live.runId);
    await live.proc.terminate(500);
    await live.finish?.("cancelled").catch(() => []);
  }

  async advance(input: AdvanceInput, hooks: AdvanceHooks = {}): Promise<AdvanceResult> {
    let live: Live;
    const ask = turnQuestion();
    if (input.op === "start") {
      // A session runs one turn at a time, so a process still held for it belongs to a turn that is over.
      const session = input.governed?.sessionId;
      for (const stale of [...this.live.values()]) if (stale.runId === input.runId || (session && stale.sessionId === session)) await this.discard(stale);
      try {
        live = await this.spawn(input, ask, hooks.signal);
      } catch (error) {
        if (error instanceof TurnRefusedError) return { events: [], stop: "failed", error: readOnlyRefusal(error.label) };
        if (error instanceof EffectRefusedError) return { events: [], stop: "failed", error: readOnlyRefusal(findHarness(input.harnessId)?.label ?? input.harnessId) };
        throw error;
      }
    } else {
      const found = this.live.get(input.runId);
      if (!found) {
        return { events: [], stop: "failed", error: { code: "SESSION_LOST", message: "The agent stopped when Workbench restarted, or its process ended. Its last step may be unfinished. Earlier changes are still in your files." } };
      }
      live = found;
      if (input.op === "stop") {
        await this.discard(live);
        return { events: [], stop: "cancelled" };
      }
      live.ask = ask;
      // A CLI that is already running is stopped, not left to carry on.
      if (ask && !(await ask())) {
        await this.discard(live);
        return { events: [], stop: "failed", error: readOnlyRefusal(live.entry.label) };
      }
      if (input.op === "respond") {
        for (const r of input.responses) {
          live.awaiting.delete(r.requestId);
          live.driver.respond(r.requestId, r.approved);
        }
      }
    }
    live.busy = true;
    live.lastActivity = Date.now();
    try {
      return await this.collect(live, hooks);
    } finally {
      live.busy = false;
      live.lastActivity = Date.now();
    }
  }

  private async spawn(input: Extract<AdvanceInput, { op: "start" }>, ask: MayAct | undefined, signal?: AbortSignal): Promise<Live> {
    const entry = findHarness(input.harnessId);
    if (!entry) throw new Error(`unknown harness ${input.harnessId}`);
    const assertMayStart = async (): Promise<void> => { if (ask && !(await ask())) throw new TurnRefusedError(entry.label); };
    // Finding the CLI can run it to read its help, and takes long enough for the choice to change.
    await assertMayStart();
    const launch = await this.detector.launchFor(entry.id, assertMayStart);
    if (!launch) throw new Error(`${entry.label} is not installed on this machine. Install: ${entry.installHint.command ?? entry.installHint.url}`);
    const ctx = { mode: input.mode, ...(input.model ? { model: input.model } : {}), ...(input.resumeId ? { resumeId: input.resumeId } : {}), ...(input.instructions ? { instructions: input.instructions } : {}), ...(launch.acpFlag ? { acpFlag: launch.acpFlag } : {}) };
    let proc: AgentProcess;
    let finish: Live["finish"];
    let notice: string | undefined;
    const message = forExternalAgent(input.message);
    let turn: TurnConfig = { entry, cwd: input.cwd, message, mode: input.mode, ...(input.model ? { model: input.model } : {}), ...(input.resumeId ? { resumeId: input.resumeId } : {}), ...(input.instructions ? { instructions: input.instructions } : {}) };
    if (input.governed) {
      if (!this.governed) throw new Error("This Workbench cannot run a governed agent yet. Set up the sandbox in Settings, then restart Workbench.");
      await assertMayStart();
      const sandbox = await this.governed.start({ runId: input.runId, ...input.governed, root: input.cwd, cli: launch.path, message, signal });
      proc = sandbox.proc;
      finish = sandbox.finish;
      const left = (what: string, paths: readonly string[]): string => {
        if (!paths.length) return "";
        const more = paths.length - 20;
        return `${what}: ${paths.slice(0, 20).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
      };
      notice = [
        left("Not shown to the agent, because the name suggests a secret", sandbox.withheld),
        left("Not shown to the agent, because the name is not valid text", sandbox.unnamed),
        left("Dependency folders not shown to the agent, because they could not be checked for secrets", sandbox.unmounted),
      ].filter(Boolean).join("\n") || undefined;
      // The sandbox picks the model (the operator's configured one), so none is asked of the CLI.
      const { model: _model, ...rest } = turn;
      turn = { ...rest, cwd: "/workspace", message: sandbox.message, contained: true };
    } else {
      const env = buildHarnessEnv(entry, this.detector.hostEnv, entry.buildEnv?.(ctx) ?? {});
      await assertMayStart();
      proc = HostProcess.spawn({ argv: [...launch.prefix, ...entry.buildArgv(ctx)], cwd: input.cwd, env });
    }
    // `live` is assigned right after the driver exists; IO callbacks close over it.
    const state: { live?: Live } = {};
    const wake = (): void => { const w = state.live?.wake; if (w) { state.live!.wake = undefined; w(); } };
    // The message itself goes out only after the CLI has answered the opening frames, so each frame asks.
    let sending: Promise<void> = Promise.resolve();
    const send = (frame: unknown): void => {
      if (!state.live?.ask) return proc.write(frame);
      sending = sending.then(async () => {
        const live = state.live!;
        if (await live.ask!()) return proc.write(frame);
        if (live.terminal) return;
        live.terminal = { kind: "failed", ...readOnlyRefusal(entry.label) };
        wake();
        await proc.terminate(500);
      }).catch((error) => io.fail(error instanceof Error ? error.message : String(error)));
    };
    const io: DriverIo = {
      write: send,
      push: (event) => { state.live?.queue.push(event); wake(); },
      finish: (stopReason) => { if (state.live && !state.live.terminal) { state.live.terminal = { kind: "completed", stopReason }; wake(); } },
      fail: (message) => { if (state.live && !state.live.terminal) { state.live.terminal = { kind: "failed", message }; wake(); } },
    };
    const driver = createDriver(turn, io);
    const live: Live = { runId: input.runId, ...(input.governed ? { sessionId: input.governed.sessionId } : {}), entry, proc, ...(finish ? { finish } : {}), driver, queue: notice ? [{ kind: "notice", text: notice }] : [], terminal: undefined, wake: undefined, busy: false, awaiting: new Set(), lastActivity: Date.now(), gotFrame: false, ask };
    state.live = live;
    this.live.set(input.runId, live);
    proc.subscribe(
      (line) => {
        live.gotFrame = true;
        let frame: unknown;
        try { frame = JSON.parse(line); } catch { return; } // non-JSON chatter (banners, logs) is ignored
        if (frame && typeof frame === "object" && !Array.isArray(frame)) {
          try { void driver.onFrame(frame as Record<string, unknown>); } catch (error) { io.fail(`adapter error: ${error instanceof Error ? error.message : String(error)}`); }
        }
      },
      () => {
        if (live.terminal) return;
        const tail = proc.stderrTail.trim();
        void proc.exited.then((exit) => {
          if (live.terminal) return;
          const reason = proc.frameTooLarge ? "sent a frame larger than the 4 MiB limit" : exit === 0 ? "ended without finishing the turn" : `exited with code ${exit ?? "signal"}`;
          live.terminal = { kind: "failed", message: proc.stopReason ?? `${entry.label} ${reason}.${tail ? ` ${tail.slice(-400)}` : ""}` };
          wake();
        });
      },
    );
    driver.begin();
    // A CLI that never answers its opening frames must not hold the run forever.
    setTimeout(() => {
      if (!live.gotFrame && !live.terminal && this.live.get(live.runId) === live) {
        live.terminal = { kind: "failed", message: `${entry.label} did not respond within ${STARTUP_TIMEOUT_MS / 1000} seconds. Check its installation and sign-in.` };
        wake();
      }
    }, STARTUP_TIMEOUT_MS).unref?.();
    return live;
  }

  private async collect(live: Live, hooks: AdvanceHooks): Promise<AdvanceResult> {
    const out: HarnessEvent[] = [];
    let textPending = "";
    let lastFlush = 0;
    let firstNonText = 0;
    let aborted = false;
    let escalating: Promise<void> | undefined;

    const flushText = async (force: boolean): Promise<void> => {
      if (!textPending) return;
      if (!force && Date.now() - lastFlush < PROGRESS_FLUSH_MS) return;
      const text = textPending;
      textPending = "";
      lastFlush = Date.now();
      try { await hooks.progress?.({ kind: "text", text }); } catch { /* progress is best-effort */ }
    };
    const drain = (): void => {
      for (const event of live.queue.splice(0)) {
        if (event.kind === "text") {
          textPending += event.text;
          const last = out[out.length - 1];
          if (last?.kind === "text") out[out.length - 1] = { kind: "text", text: last.text + event.text };
          else out.push(event);
        } else {
          if (!firstNonText) firstNonText = Date.now();
          if (event.kind === "approval") live.awaiting.add(event.requestId);
          out.push(event);
        }
      }
    };
    const onAbort = (): void => {
      if (aborted) return;
      aborted = true;
      live.driver.interrupt();
      escalating = (async () => {
        await Promise.race([Bun.sleep(CANCEL_GRACE_MS), new Promise<void>((resolve) => { const t = setInterval(() => { if (live.terminal) { clearInterval(t); resolve(); } }, 25); })]);
        if (live.finish) await live.proc.terminate(500);
        else await this.discard(live);
        live.terminal ??= { kind: "failed", message: "cancelled" };
        live.wake?.();
      })();
    };
    if (hooks.signal?.aborted) onAbort();
    hooks.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        drain();
        await flushText(false);
        if (live.terminal) break;
        if (aborted) { await escalating; break; }
        if (live.awaiting.size > 0 && out.some((e) => e.kind === "approval")) {
          await flushText(true);
          return { events: out, stop: "permission" };
        }
        if (firstNonText && Date.now() - firstNonText >= YIELD_DEBOUNCE_MS) {
          await flushText(true);
          return { events: out, stop: "yield" };
        }
        await new Promise<void>((resolve) => {
          live.wake = resolve;
          const timer = setTimeout(resolve, firstNonText ? YIELD_DEBOUNCE_MS : PROGRESS_FLUSH_MS);
          timer.unref?.();
        });
        live.wake = undefined;
      }
      drain();
      await flushText(true);
      const terminal = live.terminal!;
      if (live.finish) {
        const cancelled = aborted || (terminal.kind === "completed" && terminal.stopReason === "cancelled");
        this.live.delete(live.runId);
        out.push(...(await live.finish(cancelled ? "cancelled" : terminal.kind, hooks.signal)));
      }
      if (aborted) {
        await escalating;
        return { events: out, stop: "cancelled" };
      }
      const stderr = live.proc.stderrTail;
      // The turn is over either way; the one-shot process is not reused.
      if (!live.finish) void this.discard(live);
      if (terminal.kind === "completed") return terminal.stopReason === "cancelled" ? { events: out, stop: "cancelled", stopReason: terminal.stopReason } : { events: out, stop: "completed", stopReason: terminal.stopReason };
      const error = terminal.code ? { code: terminal.code, message: terminal.message }
        : live.proc.stopReason ? { code: "FAILED" as const, message: live.proc.stopReason }
        : classifyFailure(live.entry, terminal.message, stderr);
      return { events: out, stop: "failed", error };
    } finally {
      hooks.signal?.removeEventListener("abort", onAbort);
    }
  }
}
