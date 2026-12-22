// Governed agent sessions: what joins the private copy, the launch profile, the SEA-Forge approval of
// that profile, the model relay and the patch. Everything about a session lives under one private
// directory, so an undecided change set is still there after a restart.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { homedir } from "node:os";
import type { HarnessEvent } from "../types.ts";
import { syncCopy, type Snapshot } from "./copy.ts";
import { prepareHarnessLaunch, type HarnessLimits } from "./launch.ts";
import { applyPatch, computePatch, conflicts, loadPatch, PatchRefused, readJournal, reconcile, writeJournal, type Patch, type PatchLimits } from "./patch.ts";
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
  readonly credential: (providerId: string) => Promise<string | null | undefined>;
  readonly billing: (identity: { readonly runId: string; readonly sessionId: string }, route: RelayRoute) => RelayBilling;
  readonly limits?: { readonly sandbox?: Partial<HarnessLimits>; readonly relay?: Partial<RelayLimits>; readonly patch?: Partial<PatchLimits> };
}

export interface GovernedTurn {
  readonly proc: SandboxProcess;
  readonly message: string;
  readonly finish: (outcome: GovernedTurnOutcome) => Promise<HarnessEvent[]>;
}

export interface PatchRequest { readonly sessionId: string; readonly patchId: string; readonly patchDigest: string; readonly baseDigest: string }
export interface ApplyResult {
  readonly outcome: "applied" | "conflict" | "interrupted" | "refused";
  /** After an interruption: what the files show. */
  readonly state?: "applied" | "not applied" | "partly applied";
  readonly files: readonly string[];
  readonly detail?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const within = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("/"));
};
const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
const readJson = <T>(path: string): T | undefined => { try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; } };
const writeJson = (path: string, value: unknown): void => { writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 }); renameSync(`${path}.tmp`, path); };

export class GovernedHarness {
  /** One sandbox or apply at a time per session: they share the copy. */
  private readonly busy = new Set<string>();

  constructor(private readonly options: GovernedHarnessOptions) {}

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

  async start(input: { readonly runId: string; readonly sessionId: string; readonly workspaceId: string; readonly root: string; readonly cli: string; readonly message: string }): Promise<GovernedTurn> {
    const root = this.assertRoot(input.root);
    const route = await this.options.route();
    if (!route) throw new Error("No model is configured. Choose one in model settings; the sandboxed agent uses it.");
    if (this.busy.has(input.sessionId)) throw new Error("This session already has a sandbox running.");
    this.busy.add(input.sessionId);
    const dir = this.sessionDir(input.sessionId);
    let proc: SandboxProcess | undefined;
    try {
      const copy = join(dir, "copy");
      const state = join(dir, "state");
      mkdirSync(state, { recursive: true, mode: 0o700 });
      const note = this.lastNote(dir);
      const previous = readJson<{ root: string; snapshot: Snapshot }>(join(dir, "snapshot.json"));
      if (previous && previous.root !== root) rmSync(copy, { recursive: true, force: true });
      const synced = syncCopy(root, copy, previous?.root === root ? previous.snapshot : {});
      writeJson(join(dir, "snapshot.json"), { root, snapshot: synced.snapshot });
      const launch = await prepareHarnessLaunch({ launcher: this.options.launcher, launcherSha256: this.options.launcherSha256, ...(this.options.runtime ? { runtime: this.options.runtime } : {}), cli: input.cli, ...(this.options.limits?.sandbox ? { limits: this.options.limits.sandbox } : {}) });
      try { await this.options.authorize(launch.profileDigest, input.runId); }
      catch (error) {
        launch.close();
        throw new Error(`SEA-Forge has not approved this sandbox, so the agent was not started. Profile ${launch.profileDigest}. ${error instanceof Error ? error.message : String(error)}`);
      }
      proc = SandboxProcess.spawn(launch, { copy, state, readOnly: synced.listing.readOnly.map((path) => ({ source: join(root, path), path })) });
      const sandbox = proc;
      const relay = await serveRelay({
        fd: sandbox.relayFd, route,
        credential: () => this.options.credential(route.providerId),
        billing: this.options.billing({ runId: input.runId, sessionId: input.sessionId }, route),
        ...(this.options.limits?.relay ? { limits: this.options.limits.relay } : {}),
        onFatal: (message) => sandbox.stop(message),
      });
      let finished: Promise<HarnessEvent[]> | undefined;
      const finish = (outcome: GovernedTurnOutcome): Promise<HarnessEvent[]> => finished ??= (async () => {
        try {
          await sandbox.terminate();
          await relay.close();
          // A cancelled turn offers nothing; the copy is reset at the next one.
          if (outcome === "cancelled") return [];
          if (sandbox.residualPids.length) throw new PatchRefused("A process from the sandbox is still running, so its changes were not read.");
          const computed = computePatch({ root, copy, snapshot: synced.snapshot, readOnly: synced.listing.readOnly, git: synced.listing.git, store: join(dir, "patches"), identity: { runId: input.runId, sessionId: input.sessionId, workspaceId: input.workspaceId }, ...(this.options.limits?.patch ? { limits: this.options.limits.patch } : {}) });
          if (!computed) return [];
          const { patch, diffs } = computed;
          writeJson(join(dir, "last.json"), { patchId: patch.id });
          if (patch.changes.length === 0) writeJournal(join(dir, "patches", patch.id), "refused", `nothing could be applied: ${patch.leftOut.map((l) => `${l.path} (${l.reason})`).join(", ")}`.slice(0, 500));
          return [patchEvent(patch, diffs)];
        } catch (error) {
          if (!(error instanceof PatchRefused)) return [{ kind: "patch.refused", reason: `The agent's changes could not be read: ${error instanceof Error ? error.message : String(error)}` }];
          return [{ kind: "patch.refused", reason: error.message }];
        } finally {
          this.busy.delete(input.sessionId);
        }
      })();
      return { proc: sandbox, message: note ? `${note}\n\n${input.message}` : input.message, finish };
    } catch (error) {
      await proc?.terminate();
      this.busy.delete(input.sessionId);
      throw error;
    }
  }

  private patchDir(sessionId: string, patchId: string): string {
    if (!UUID.test(patchId)) throw new Error("unknown change set");
    return join(this.sessionDir(sessionId), "patches", patchId);
  }

  /** Apply one decided change set. The caller has SEA-Forge's allow for exactly these digests. */
  apply(request: PatchRequest, runId: string, root: string): ApplyResult {
    const dir = this.patchDir(request.sessionId, request.patchId);
    const patch = loadPatch(dir);
    if (patch.runId !== runId || patch.sessionId !== request.sessionId || patch.patchDigest !== request.patchDigest || patch.baseDigest !== request.baseDigest || patch.root !== real(root)) {
      throw new Error("The decision is not for this change set, so nothing was applied.");
    }
    const files = patch.changes.map((c) => c.path);
    const journal = readJournal(dir);
    if (journal.state === "applied") return { outcome: "applied", files };
    if (journal.state === "conflict" || journal.state === "refused") return { outcome: journal.state, files, ...(journal.detail ? { detail: journal.detail } : {}) };
    // Interrupted between "applying" and "applied": report what the files show. Never apply again.
    if (journal.state === "applying") return this.interrupted(dir, patch, files);
    const stale = conflicts(patch);
    if (stale.length) {
      const detail = `the files changed since the agent saw them: ${stale.slice(0, 20).join(", ")}`;
      writeJournal(dir, "conflict", detail);
      return { outcome: "conflict", files: stale, detail };
    }
    writeJournal(dir, "applying", "the apply did not finish");
    try { applyPatch(dir, patch); }
    catch { return this.interrupted(dir, patch, files); }
    writeJournal(dir, "applied");
    return { outcome: "applied", files };
  }

  private interrupted(dir: string, patch: Patch, files: string[]): ApplyResult {
    const state = reconcile(patch);
    if (state === "applied") writeJournal(dir, "applied");
    return { outcome: "interrupted", state, files };
  }

  /** SEA-Forge refused it (or the person rejected it): it is never applied. */
  refuse(sessionId: string, patchId: string, reason: string): void {
    const dir = this.patchDir(sessionId, patchId);
    if (readJournal(dir).state === "proposed") writeJournal(dir, "refused", reason.slice(0, 500));
  }

  /** The session's latest change set, for the person deciding it. */
  latest(sessionId: string): { readonly patchId: string; readonly state: string; readonly detail?: string; readonly files: readonly { path: string; op: string; binary: boolean; diff?: string }[] } | undefined {
    const dir = this.sessionDir(sessionId);
    const last = readJson<{ patchId: string }>(join(dir, "last.json"));
    if (!last || !UUID.test(last.patchId)) return undefined;
    const patchDir = join(dir, "patches", last.patchId);
    const patch = loadPatch(patchDir);
    const diffs = readJson<Record<string, string>>(join(patchDir, "diffs.json")) ?? {};
    const journal = readJournal(patchDir);
    return { patchId: patch.id, state: journal.state, ...(journal.detail ? { detail: journal.detail } : {}), files: patch.changes.map((c) => ({ path: c.path, op: c.op, binary: c.binary, ...(diffs[c.path] ? { diff: diffs[c.path]! } : {}) })) };
  }
}

function patchEvent(patch: Patch, diffs: ReadonlyMap<string, string>): HarnessEvent {
  return {
    kind: "patch", patchId: patch.id, patchDigest: patch.patchDigest, baseDigest: patch.baseDigest,
    // The event is recorded, so it carries what a person reads, not every byte.
    files: patch.changes.slice(0, 200).map((c) => ({ path: c.path, op: c.op, binary: c.binary, ...(diffs.has(c.path) ? { diff: diffs.get(c.path)!.slice(0, 20_000) } : {}) })),
    leftOut: patch.leftOut,
  };
}

