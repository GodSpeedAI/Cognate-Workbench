// Governed agent sessions: what joins the private copy, the launch profile, the SEA-Forge approval of
// that profile, the model relay and the patch. Everything about a session lives under one private
// directory, so an undecided change set is still there after a restart.
import { assertMayAct } from "../../../effectGate.ts";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { homedir } from "node:os";
import type { HarnessEvent } from "../types.ts";
import { applyPatch, conflicts, reconcile, recover } from "./apply.ts";
import { Dir, segments } from "./beneath.ts";
import { runJob } from "./jobsClient.ts";
import { prepareHarnessLaunch, type HarnessLimits, type PreparedLaunch } from "./launch.ts";
import { modeNote, loadPatch, PatchRefused, readJournal, writeJournal, type Patch, type PatchLimits } from "./patch.ts";
import { serveRelay, type RelayBilling, type RelayLimits, type RelayRoute } from "./relay.ts";
import { SandboxProcess } from "./sandbox.ts";

export type GovernedTurnOutcome = "completed" | "failed" | "cancelled";

export interface GovernedHarnessOptions {
  /** The private directory for sessions (inside the Workbench home). */
  readonly directory: string;
  readonly launcher: string;
  readonly launcherSha256?: string | undefined;
  readonly runtime?: string | undefined;
  /** Directories no sandbox may ever see (the Workbench home, its secrets). */
  readonly protected: readonly string[];
  /** Ask SEA-Forge to approve this launch profile; throws when it does not. */
  readonly authorize: (profileDigest: string, runId: string) => Promise<void>;
  /** The operator's configured model route. */
  readonly route: () => Promise<RelayRoute | undefined>;
  readonly credential: (route: { readonly providerId: string; readonly baseURL: string }) => Promise<string | null | undefined>;
  readonly billing: (identity: { readonly runId: string; readonly sessionId: string }, route: RelayRoute) => RelayBilling;
  /** Asked before each model request leaves for the provider. */
  readonly release: (route: RelayRoute, content: unknown, runId: string) => Promise<void>;
  readonly limits?: { readonly sandbox?: Partial<HarnessLimits>; readonly relay?: Partial<RelayLimits>; readonly patch?: Partial<PatchLimits> };
}

export interface GovernedTurn {
  readonly proc: SandboxProcess;
  /** Files of the workspace the agent was not given, because their names suggest a secret. */
  readonly withheld: readonly string[];
  /** Left out because their names are not valid text. */
  readonly unnamed: readonly string[];
  /** Dependency folders that could not be checked for secrets, so they are not there. */
  readonly unmounted: readonly string[];
  readonly message: string;
  readonly finish: (outcome: GovernedTurnOutcome, signal?: AbortSignal) => Promise<HarnessEvent[]>;
}

export interface PatchRequest { readonly sessionId: string; readonly patchId: string; readonly patchDigest: string; readonly baseDigest: string }
export interface ApplyResult {
  readonly outcome: "applied" | "conflict" | "interrupted" | "refused";
  /** After an interruption: what the files show. */
  readonly state?: "applied" | "not applied" | "partly applied";
  readonly files: readonly string[];
  readonly detail?: string;
  /** Where the replaced and deleted originals are kept; Workbench never removes them. */
  readonly recovery?: readonly string[];
  /** After a conflict part way through: how many files were applied before it. */
  readonly applied?: number;
}

const CLOSING_WAIT_MS = 15_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const within = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("/"));
};
const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
const readJson = <T>(path: string): T | undefined => { try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; } };

/** What the agent has to know about its copy; sent ahead of every message. */
export const STANDING_NOTE = "[Workbench: you are working on a copy of the workspace. Workbench does not apply symbolic links: if your change set creates one or changes where one points, none of it is applied, so ask the person to create it instead. Of file permissions, only whether a file is executable is applied.]";

export class GovernedHarness {
  /** One sandbox or apply at a time per session: they share the copy. */
  private readonly busy = new Map<string, { readonly released: Promise<void>; readonly release: () => void }>();
  /** One apply at a time per workspace. */
  private readonly applying = new Map<string, Promise<unknown>>();
  /** Applies the last run of the server did not finish are cleaned up before anything else happens. */
  readonly recovered: Promise<void>;

  private readonly options: GovernedHarnessOptions;

  constructor(options: GovernedHarnessOptions) {
    // Held directories are opened by their real path, and the home may be reached through a link.
    mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    this.options = { ...options, directory: realpathSync(options.directory) };
    this.recovered = this.recoverInterrupted();
  }

  private async recoverInterrupted(): Promise<void> {
    const entries = (path: string): string[] => { try { return readdirSync(path); } catch { return []; } };
    for (const session of entries(this.options.directory)) {
      for (const id of entries(join(this.options.directory, session, "patches"))) {
        const dir = join(this.options.directory, session, "patches", id);
        try {
          if (readJournal(dir).state === "applying") await this.settleInterrupted(dir, loadPatch(dir));
        } catch { /* unreadable or its workspace is gone: stays "applying", so it is never applied */ }
      }
    }
  }

  /** Runs once for a crashed apply: the journal then says it is finished. */
  private async settleInterrupted(dir: string, patch: Patch, why?: string): Promise<ApplyResult> {
    const { restored, kept, recovery } = await recover(dir, patch);
    const state = await reconcile(patch);
    const list = (label: string, paths: readonly string[]): string => paths.length ? `${label}: ${paths.slice(0, 20).join(", ")}` : "";
    const detail = [why ?? "", list("put back", restored), list("earlier versions not put back for", kept.length ? patch.changes.map((c) => c.path) : [])].filter(Boolean).join("; ");
    writeJournal(dir, state === "applied" ? "applied" : "interrupted", detail || undefined);
    return { outcome: "interrupted", state, files: patch.changes.map((c) => c.path), ...(detail ? { detail } : {}), ...(recovery.length ? { recovery } : {}) };
  }

  private sessionDir(sessionId: string): string {
    return join(this.options.directory, createHash("sha256").update(sessionId).digest("hex").slice(0, 32));
  }

  private assertRoot(root: string): string {
    const path = real(root);
    if (path === "/" || within(path, real(homedir()))) throw new Error("A governed agent cannot run on your home folder or above it. Choose a project folder.");
    for (const secret of [...this.options.protected, this.options.directory]) {
      const hidden = real(secret);
      if (within(path, hidden) || within(hidden, path)) throw new Error("This folder holds Workbench's own data, so a governed agent cannot run on it.");
    }
    return path;
  }

  /** Why the previous change set of this session is not in the files, for the agent's next turn. */
  private lastNote(dir: string): string | undefined {
    const last = readJson<{ patchId: string }>(join(dir, "last.json"));
    if (!last || !UUID.test(last.patchId)) return undefined;
    try {
      const journal = readJournal(join(dir, "patches", last.patchId));
      if (journal.state === "applied") return undefined;
      const why = journal.detail ?? (journal.state === "proposed" ? "not yet decided" : journal.state);
      return `[Workbench: your previous changes were not applied to the workspace (${why}). Your copy of the workspace has been reset to the real files.]`;
    } catch { return undefined; }
  }

  async start(input: { readonly runId: string; readonly sessionId: string; readonly workspaceId: string; readonly root: string; readonly cli: string; readonly message: string; readonly signal?: AbortSignal | undefined }): Promise<GovernedTurn> {
    await this.recovered;
    const root = this.assertRoot(input.root);
    const route = await this.options.route();
    if (!route) throw new Error("No model is configured. Choose one in model settings; the sandboxed agent uses it.");
    // A cancelled turn may still be closing its sandbox: wait for it rather than refuse the next message.
    const closing = this.busy.get(input.sessionId);
    if (closing) await Promise.race([closing.released, Bun.sleep(CLOSING_WAIT_MS)]);
    input.signal?.throwIfAborted();
    if (this.busy.has(input.sessionId)) throw new Error("This session already has a sandbox running.");
    let release!: () => void;
    this.busy.set(input.sessionId, { released: new Promise<void>((resolve) => { release = resolve; }), release });
    const dir = this.sessionDir(input.sessionId);
    let proc: SandboxProcess | undefined;
    let launch: PreparedLaunch | undefined;
    const held: Dir[] = [];
    try {
      const state = join(dir, "state");
      mkdirSync(state, { recursive: true, mode: 0o700 });
      const note = this.lastNote(dir);
      const copyInfo = await runJob("sync", { root, session: dir }, input.signal);
      // Held from before the approval: what is mounted afterwards must still be these very folders.
      const workspace = Dir.root(root);
      held.push(workspace);
      const folders = copyInfo.readOnly.flatMap((path) => {
        const folder = workspace.down(segments(path));
        if (folder) held.push(folder);
        return folder ? [{ path, folder }] : [];
      });
      launch = await prepareHarnessLaunch({ launcher: this.options.launcher, launcherSha256: this.options.launcherSha256, ...(this.options.runtime ? { runtime: this.options.runtime } : {}), cli: input.cli, ...(this.options.limits?.sandbox ? { limits: this.options.limits.sandbox } : {}) });
      try { await this.options.authorize(launch.profileDigest, input.runId); }
      catch (error) {
        throw new Error(`SEA-Forge has not approved this sandbox, so the agent was not started. Profile ${launch.profileDigest}. ${error instanceof Error ? error.message : String(error)}`);
      }
      input.signal?.throwIfAborted();
      const identity = (handle: Dir): string => `${handle.stat().dev}:${handle.stat().ino}`;
      for (const { path, folder } of folders) {
        const now = workspace.down(segments(path));
        const same = now !== undefined && identity(now) === identity(folder);
        now?.close();
        if (!same) throw new Error(`${path} was replaced while the sandbox was being approved, so the agent was not started. Send the message again.`);
      }
      // Looked at now, right before the start, so secrets added since the copy are hidden too.
      const { mounted, masks } = await runJob("masks", { folders: folders.map(({ path, folder }) => ({ path, descriptor: folder.descriptor })) }, input.signal);
      // Mounted by descriptor, so bubblewrap does not look the paths up again.
      const readOnly = folders.filter((f) => mounted.includes(f.path)).map((f) => ({ fd: f.folder.descriptor, path: f.path }));
      // Preparing the copy and the decision take long enough for the conversation to have become Read Only.
      await assertMayAct("agent");
      proc = SandboxProcess.spawn(launch, { copy: join(dir, "copy"), state, readOnly, masks });
      const sandbox = proc;
      const relay = await serveRelay({
        fd: sandbox.relayFd, route,
        credential: () => this.options.credential(route),
        billing: this.options.billing({ runId: input.runId, sessionId: input.sessionId }, route),
        release: (to, content) => this.options.release(to, content, input.runId),
        ...(this.options.limits?.relay ? { limits: this.options.limits.relay } : {}),
        onFatal: (message) => sandbox.stop(message),
      });
      let finished: Promise<HarnessEvent[]> | undefined;
      const finish = (outcome: GovernedTurnOutcome, signal?: AbortSignal): Promise<HarnessEvent[]> => finished ??= (async () => {
        try {
          await sandbox.terminate();
          await relay.close();
          // A cancelled turn offers nothing; the copy is reset at the next one.
          if (outcome === "cancelled") return [];
          if (sandbox.residualPids.length) throw new PatchRefused("A process from the sandbox is still running, so its changes were not read.");
          const event = await runJob("compute", { root, session: dir, copyInfo, identity: { runId: input.runId, sessionId: input.sessionId, workspaceId: input.workspaceId }, ...(this.options.limits?.patch ? { limits: this.options.limits.patch } : {}) }, signal);
          return event ? [event] : [];
        } catch (error) {
          if (!(error instanceof PatchRefused)) return [{ kind: "patch.refused", reason: `The agent's changes could not be read: ${error instanceof Error ? error.message : String(error)}` }];
          return [{ kind: "patch.refused", reason: error.message }];
        } finally {
          this.release(input.sessionId);
        }
      })();
      return { proc: sandbox, withheld: copyInfo.withheld, unnamed: copyInfo.unnamed, unmounted: folders.map((f) => f.path).filter((path) => !mounted.includes(path)), message: [STANDING_NOTE, note, input.message].filter(Boolean).join("\n\n"), finish };
    } catch (error) {
      await proc?.terminate();
      this.release(input.sessionId);
      throw error;
    } finally {
      // Whatever did not reach the sandbox; a spawn has already closed them.
      launch?.close();
      for (const dir of held) dir.close();
    }
  }

  private release(sessionId: string): void {
    this.busy.get(sessionId)?.release();
    this.busy.delete(sessionId);
  }

  private patchDir(sessionId: string, patchId: string): string {
    if (!UUID.test(patchId)) throw new Error("unknown change set");
    return join(this.sessionDir(sessionId), "patches", patchId);
  }

  /** Apply one decided change set. The caller has SEA-Forge's allow for exactly these digests. */
  async apply(request: PatchRequest, runId: string, root: string): Promise<ApplyResult> {
    await this.recovered;
    const dir = this.patchDir(request.sessionId, request.patchId);
    const patch = loadPatch(dir);
    if (patch.runId !== runId || patch.sessionId !== request.sessionId || patch.patchDigest !== request.patchDigest || patch.baseDigest !== request.baseDigest || patch.root !== real(root)) {
      throw new Error("The decision is not for this change set, so nothing was applied.");
    }
    const turn = (this.applying.get(patch.root) ?? Promise.resolve()).then(() => this.applyNow(dir, patch));
    this.applying.set(patch.root, turn.catch(() => {}));
    return turn;
  }

  private async applyNow(dir: string, patch: Patch): Promise<ApplyResult> {
    const files = patch.changes.map((c) => c.path);
    const journal = readJournal(dir);
    if (journal.state === "applied") return { outcome: "applied", files };
    if (journal.state === "conflict" || journal.state === "refused") return { outcome: journal.state, files, ...(journal.detail ? { detail: journal.detail } : {}) };
    // Interrupted between "applying" and "applied": report what the files show. Never apply again.
    if (journal.state === "applying") return this.settleInterrupted(dir, patch);
    if (journal.state === "interrupted") return { outcome: "interrupted", state: await reconcile(patch), files, ...(journal.detail ? { detail: journal.detail } : {}) };
    const stale = await conflicts(patch);
    if (stale.length) {
      const detail = `the files changed since the agent saw them: ${stale.slice(0, 20).join(", ")}`;
      writeJournal(dir, "conflict", detail);
      return { outcome: "conflict", files: stale, detail };
    }
    // Approval may have taken a while: a conversation made Read Only since then changes nothing.
    await assertMayAct("file");
    writeJournal(dir, "applying", "the apply did not finish");
    let done;
    try { done = await applyPatch(dir, patch); }
    catch (error) { return this.settleInterrupted(dir, patch, error instanceof PatchRefused ? error.message : undefined); }
    if (done.conflict) {
      const { path, kept, why } = done.conflict;
      const before = done.applied.length;
      const detail = why ?? `${path} changed while the changes were being applied${kept ? " (the other version is kept)" : ""}${before ? `; ${before} other file${before === 1 ? " was" : "s were"} already applied` : ""}`;
      writeJournal(dir, "conflict", detail);
      return { outcome: "conflict", files: [path], detail, applied: before, ...(done.recovery ? { recovery: done.recovery } : {}) };
    }
    writeJournal(dir, "applied");
    return { outcome: "applied", files, ...(done.recovery ? { recovery: done.recovery } : {}) };
  }

  /** SEA-Forge refused it (or the person rejected it): it is never applied. */
  refuse(sessionId: string, patchId: string, reason: string): void {
    const dir = this.patchDir(sessionId, patchId);
    if (readJournal(dir).state === "proposed") writeJournal(dir, "refused", reason.slice(0, 500));
  }

  /** The session's latest change set, for the person deciding it. */
  latest(sessionId: string): { readonly patchId: string; readonly state: string; readonly detail?: string; readonly files: readonly { path: string; op: string; binary: boolean; note?: string; diff?: string }[] } | undefined {
    const dir = this.sessionDir(sessionId);
    const last = readJson<{ patchId: string }>(join(dir, "last.json"));
    if (!last || !UUID.test(last.patchId)) return undefined;
    const patchDir = join(dir, "patches", last.patchId);
    const patch = loadPatch(patchDir);
    const diffs = readJson<Record<string, string>>(join(patchDir, "diffs.json")) ?? {};
    const journal = readJournal(patchDir);
    return { patchId: patch.id, state: journal.state, ...(journal.detail ? { detail: journal.detail } : {}), files: patch.changes.map((c) => ({ path: c.path, op: c.op, binary: c.binary, ...(modeNote(c) ? { note: modeNote(c)! } : {}), ...(diffs[c.path] ? { diff: diffs[c.path]! } : {}) })) };
  }
}
