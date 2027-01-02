// Standing responsibilities. A mandate is a person's approval, given once and bounded, for one institution to open cases by
// itself when something it watches for happens. It is not a running agent: between two cases nothing runs and nothing is read
// but one index record. Each case is an ordinary one, settled by the institution's own rules, so whoever did the work never
// settles it here either. `ScheduleEvaluator` calls `evaluate`; there is no second timer.
import { randomUUID } from "node:crypto";
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import { canonicalJson } from "../canonicalJson.ts";
import { mandateBookedTokens, readBillingState } from "../experts/billing.ts";
import { isUnfinished } from "../experts/types.ts";
import { text } from "../experts/state.ts";
import { nextOccurrenceAfter } from "../schedules/evaluator.ts";
import { recurrence } from "../schedules/service.ts";
import type { ScheduleRecurrence } from "../schedules/types.ts";
import { runGit } from "../workbench/gitOps.ts";
import { review } from "./burden.ts";
import { sendKey } from "./cells.ts";
import { Changes, ALLOWS, type Allow } from "./changes.ts";
import { compare, parseCondition } from "./conditions.ts";
import { reworded, bindingsOf, Conflicts, type Decider, goesAhead, holderOf, idOf, isAuthorizedDecider, isTime, readable, type Effect, type Reliance, type Window } from "./conflicts.ts";
import { identity, readFacts, sha256, words } from "./manifest.ts";
import { caseAcceptanceState, casePermissionState, type CaseSettlementState } from "../domain/workStates.ts";
import { decisionDigest, MAX_CHAIN, tokensOf, type InstitutionsService } from "./service.ts";
import { caseThread, institutionThread, DUTY_SHARDS, dueThread, dutiesThread, listedThread, mandateHistoryThread, mandateThread, resourcesThread, signalThread, unheardThread, dispositionThread, workThread } from "./store.ts";
import type { Facts, Institution, InstitutionCase } from "./types.ts";
import type { Dispatch } from "../experts/types.ts";
import { recordedSettlement, settlementShown, type Doubt } from "./authority.ts";
import { allowPayment, allowTokens, countPaid, finish, ownerLeave, ownerOf, renew, rest, rewrite, setToWork, type Leave } from "./rights.ts";

type Input = Record<string, unknown>;
export type Watch =
  | { readonly kind: "calendar"; readonly recurrence: ScheduleRecurrence }
  /** Something reported by `mandate.observe`, or how a case of another institution ended (source `institution:<id>`). */
  | { readonly kind: "event"; readonly source: string; readonly type: string; readonly when: string | null }
  /** A new commit in the folder the work is done in. */
  | { readonly kind: "repository"; readonly everyMinutes: number };
export interface Claim { readonly resource: string; readonly amount: number }
interface Pending { readonly key: string; readonly why: string; readonly facts: Facts; readonly chain: readonly string[]; readonly since: string }
export interface SignalDisposition {
  readonly mandateId: string;
  readonly outcome: "queued" | "skipped_cycle" | "skipped_depth" | "skipped_inactive" | "skipped_duplicate" | "skipped_no_match";
  readonly at: string;
  readonly reason?: string;
}
export interface PendingDisposition {
  readonly key: string;
  readonly why: string;
  readonly outcome: "opened" | "cancelled_mandate_ended" | "declined_by_person" | "already_resolved";
  readonly at: string;
  readonly caseId?: string;
  readonly reason?: string;
}
interface Episode { readonly caseId: string; /** What was allowed to be paid, by the case that pays it: the one it was opened for, and any that another team does for it. */ each?: Record<string, number>; readonly why: string; readonly at: string; status: "open" | "done" | "settled" | "stopped" | "rejected"; awaitingSettlement?: true; endedAt?: string; tokens: number; /** What it says it pays. */ late?: readonly string[]; paid?: number }
export interface Terms {
  readonly title: string; readonly direction: string; readonly serves: { readonly kind: "policy" | "measure" | "step"; readonly name: string }; readonly owner: string;
  readonly watches: readonly Watch[]; readonly doneWhen: readonly string[]; readonly facts: Facts; readonly workspaceId: string; readonly startNow: boolean;
  /** `payment`: how much its cases may pay in all, counted by the fact `payment` each of them names. Explicit 0 means nothing. */
  readonly limits: { readonly open: number; readonly perDay: number; readonly tokens: number; readonly payment: number }; readonly failuresBeforePause: number;
  readonly claims: readonly Claim[]; readonly priority: number; readonly expiresAt: string;
  /** What it moves, counts on and needs at certain times, in the names of the approved model. */
  readonly effects?: readonly Effect[]; readonly relies?: readonly Reliance[]; readonly windows?: readonly Window[];
  /** When a person is asked before a case goes on, when all of it is over, and what evidence is required for settlement: one comparison each. */
  readonly intervene: string; readonly endWhen: string; readonly evidence: string;
  /** What the team may do to itself without asking. It never covers more than narrowing, ending and a team for a while. */
  readonly allows?: readonly Allow[];
}
export interface Mandate {
  readonly schema: 1; readonly mandateId: string; readonly institutionId: string; readonly terms: Terms; readonly by: string; readonly at: string;
  /** Changed in `rights.ts` only. */
  readonly status: "proposed" | "active" | "paused" | "ended"; readonly paused: { readonly why: "failures" | "tokens" | "payment" | "expired" | "owner" | "person"; readonly words: string; readonly at: string } | null;
  next: Record<string, string>; commits: Record<string, string>; pending: Pending[]; heard: string[];
  /** Individual recorded dispositions for pending events that were opened, declined, or cleared on mandate end (NERV-2). */
  dispositions?: PendingDisposition[]; dispositionPages?: number;
  failures: number; used: number; readonly allowed: number; readonly expiresAt: string; opened: { day: string; count: number }; episodes: Episode[]; completed?: number; settled: number; stopped: number;
  /** Mandates a person said this one goes before. Kept, so that the same two never ask twice. */
  before: string[];
  /** Durable multi-record resource contention resolution in progress, replayed on restart recovery (VER-1-05). */
  pendingResolution?: { readonly kind: "after"; readonly resource: string; readonly others: readonly string[]; readonly revision?: number; readonly rivalRevisions?: Readonly<Record<string, number>> } | null;
  /** What it waits for because the two get in each other's way: the other duty, or the question itself. */
  against?: Readonly<Record<string, { readonly conflict: string; readonly how: "open" | "behind"; readonly subject: string; readonly more?: readonly { readonly conflict: string; readonly how: "open" | "behind"; readonly subject: string }[] }>>;
  /** Questions with another team it may still settle itself. */
  talks?: string[];
  /** How often its terms were changed, the terms before (recent inline + archived pages), and up to which version it was compared with the others. */
  revision?: number; history?: { readonly revision: number; readonly terms: Terms; readonly until: string; readonly by: string; readonly why: string }[]; historyPages?: number; checked?: number;
  /** The duty this one took over from, why it ended, and when it ended. */
  follows?: string; over?: string; endedAt?: string;
  /** Paid by its cases so far, and how much more than its terms a person allowed. */
  readonly paid?: number; readonly morePay?: number;
  /** Who approved activating these exact terms, when, and under which digest (IMP-4). */
  approvedBy?: string; approvedAt?: string; approvedDigest?: string;
  wait: { readonly kind: "unset" | "too-little" | "contested" | "behind" | "conflict"; readonly resource: string; readonly amount: number; readonly others: readonly string[]; readonly at: string } | null;
}
interface OpenCase { readonly institutionId: string; status: InstitutionCase["status"]; settlement?: CaseSettlementState; moving: boolean; auto: boolean; confirmed?: true; readonly by: string; readonly mandateId?: string; readonly cell?: string; readonly permission?: string; readonly requestId?: string; readonly remote?: readonly { readonly host: string; readonly requestId: string }[]; readonly parent?: string; readonly claims?: readonly Claim[]; readonly tokens?: number;
  /** The next moment a step given out runs past the time agreed for it. */ late?: string; /** One has, and nobody took that up. */ overdue?: true }
interface Signal { readonly key: string; readonly source: string; readonly type: string; readonly facts: Facts; readonly chain: readonly string[]; readonly at: string; /** Who has it already, while others still wait for it. */ readonly had?: readonly string[];
  /** The case whose end this is. Its mandate is told before anybody else. */
  readonly ended?: string; readonly dispositions?: readonly SignalDisposition[] }
/** `due`: for each shard of duties the earliest time something in it is to be looked at. `asks`: mandates a person owes an answer. */
export interface Work { readonly schema: 1; open: Record<string, OpenCase>; due: Record<string, string>; asks: Record<string, true>; signals: Record<string, Signal>;
  /** Earliest steady dueAt across all shards (per-shard map lives in `dueThread` so `workThread` stays O(1) as teams scale). */ nextDue?: string;
  /** Mandates with pending work ready to start (or retry tomorrow when daily limit is hit), stored separately from duty shards for O(1) writes. */ ready?: Record<string, string>;
  /** Conflicts and changes that wait for an answer, and changes that were agreed to and are not done yet. */ matters?: Record<string, "conflict" | "change" | "approved">;
  /** When teams made for a while are over. */ ends?: Record<string, string>;
  /** Mandates written before their index entry finished updating, so restart recovery reconciles only those. */ dirtyMandates?: Record<string, true>;
  /** Institutions mid-retirement or status change so restart recovery restores their tied() entries. */ dirtyInstitutions?: Record<string, true>;
  /** Set once legacy duty shards and active-institution indexes have been synchronized on this store. */ dutiesSynced?: true;
  tiedBackfilled?: true }
interface Duties { readonly schema: 1; mandates: Record<string, { institutionId: string; status: Mandate["status"]; dueAt: string | null }> }
interface DueIndex { readonly schema: 1; shards: Record<string, string> }
const emptyDue = (): DueIndex => ({ schema: 1, shards: {} });
interface Listed { readonly schema: 1; ids: string[] }
export interface Resources { readonly schema: 1; readonly capacity: Record<string, { readonly amount: number; readonly why: string; readonly by: string; readonly at: string }> }
export interface Choice { readonly id: string; readonly label: string; readonly then: string }
/** One matter a person has to settle. The digest covers what they were shown; an answer to anything else is refused. */
export interface AttentionItem {
  readonly id: string; readonly kind: "step" | "stopped" | "paused" | "resource" | "change" | "conflict" | "authority" | "ended"; readonly at: string; readonly since: string;
  /** Who may answer, what hangs on it, and what happens while nobody does. */
  readonly who: { readonly institution: string; readonly holder: string }; readonly stake: string; readonly ifNothing: string;
  /** Every served fact declares whether it is declared, observed, inferred or hypothetical. */
  readonly standing: "declared" | "observed" | "inferred" | "hypothetical";
  /** Others just like it, answered together with this one. */
  readonly count?: number; readonly alike?: readonly { readonly id: string; readonly caseId: string | null; readonly title: string; readonly digest: string }[]; readonly title: string; readonly asks: string; readonly because: string;
  readonly institutionId: string; readonly institution: string; readonly worldRef: string; readonly mandateId: string | null; readonly caseId: string | null; readonly step: string | null;
  /** The role that is asked, and what is known about the case: nobody can judge what they are not shown. */
  readonly role: string | null; readonly facts: Facts;
  readonly choices: readonly Choice[]; readonly recommend: { readonly choice: string; readonly because: string } | null;
  readonly evidence: readonly { readonly step: string; readonly by: string; readonly verdict: "holds" | "fails" | null; readonly output: string; readonly assignmentId: string | null }[]; readonly digest: string;
  /** For a change: its exact words, and what the records answered. */
  readonly proposed?: Readonly<Record<string, unknown>>;
  /** For an aggregated contested-resource matter: the exact digest-validated contender mandate IDs shown to the person. */
  readonly contenders?: readonly string[];
  /** Full actor-bound decider record for current-binding authorization checks (VER-1-04). */
  readonly decider?: Decider;
}

const LOOK_BACK = 20, MAX_WATCHES = 8, HISTORY_PAGE = 20, KEEP_EPISODES = 50, KEEP_HEARD = 100, MAX_WAITING = 500, MAX_WAITING_CHARS = 400_000, MAX_UNDELIVERED = 100, MAX_BEFORE = 1_000, RECHECK_MS = 60_000, KEEP_DISPOSITIONS = 1_000, DISPOSITION_PAGE = 500, MAX_YEARS_MS = 366 * 86_400_000;
const NAME = /^[A-Za-z0-9][\w.:/-]{0,119}$/;
const hash = (v: unknown): string => sha256(v).slice(7, 47);
const whole = (v: unknown, what: string, min: number, max: number): number => { if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new Error(`${what} is a whole number from ${min} to ${max}`); return v as number; };
const object = (v: unknown, what: string): Input => { if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} cannot be read`); return v as Input; };
const list = (v: unknown, what: string, max: number): unknown[] => { if (v === undefined) return []; if (!Array.isArray(v) || v.length > max) throw new Error(`${what} is a list of at most ${max}`); return v; };
const name = (v: unknown, what: string): string => { if (typeof v !== "string" || !NAME.test(v)) throw new Error(`${what} needs a short name`); return v; };
const asPerson = (tenant: string, id: string): HandlerContext => ({ tenant, actor: { id, kind: "user" } }) as unknown as HandlerContext;
const hears = (t: Terms): string[] => t.watches.flatMap((w) => (w.kind === "event" ? [`${w.source}\n${w.type}`] : []));

/** The commit a folder stands at, read through the app's one door for Git. */
export const headIn = (world: ExecutionWorldProvider) => async (folder: string): Promise<string | null> => {
  const said = await runGit(world, folder, ["rev-parse", "--verify", "--quiet", "HEAD"], { limitBytes: 4096, timeoutMs: 10_000, env: { GIT_OPTIONAL_LOCKS: "0" } }).catch(() => undefined), commit = said?.ok ? said.stdout.trim() : "";
  return /^[0-9a-f]{40,64}$/.test(commit) ? commit : null;
};

export class StandingWork {
  constructor(readonly institutions: InstitutionsService, readonly now: () => number = Date.now, readonly head: (folder: string) => Promise<string | null> = async () => null) {}
  iso(at = this.now()): string { return new Date(at).toISOString(); }
  /** Tenants whose records are known to agree, and when each was last gone over. */
  readonly #agreed = new Set<string>(); readonly #tied = new Set<string>(); readonly #doubted = new Set<string>(); readonly #checked = new Map<string, number>();
  readonly conflicts = new Conflicts(this); readonly changes = new Changes(this);

  // ── after a stop ──
  /**
   * One change here touches several records, and a stop can fall between any two of them. So the first turn after a start, and
   * after any error, goes over what is open and sets the index right from the cases and mandates themselves. Every step of it
   * may be done twice. Then it passes on what was taken in and not yet delivered, in order.
   */
  private async settle(tenant: string, must = false): Promise<void> {
    if (!this.#agreed.has(tenant) && (must || this.now() - (this.#checked.get(tenant) ?? -Infinity) >= RECHECK_MS)) {
      this.#checked.set(tenant, this.now()); this.#agreed.add(tenant);
      const doubted = this.#doubted.delete(tenant);
      const work = await this.work(tenant);
      const needFullDuties = doubted || !work.dutiesSynced;
      let allDutiesOk = true;
      if (needFullDuties) {
        for (const [id] of await this.duties(tenant)) {
          let ok = false;
          await this.alone(tenant, id, async () => {
            await this.entered(tenant, (await this.mandate(tenant, id)).record, true);
            const latest = await this.mandate(tenant, id);
            if (latest.record.pendingResolution) await this.applyPendingResolution(tenant, latest.record, latest.version);
            ok = true;
          });
          if (!ok) allDutiesOk = false;
        }
      } else {
        for (const id of Object.keys(work.dirtyMandates ?? {})) {
          await this.alone(tenant, id, async () => {
            const got = await this.institutions.read<Mandate>(tenant, mandateThread(id));
            if (!got.record) {
              await this.index(tenant, (w) => {
                if (!w.dirtyMandates) return;
                delete w.dirtyMandates[id];
                if (Object.keys(w.dirtyMandates).length === 0) delete w.dirtyMandates;
              });
              return;
            }
            await this.entered(tenant, got.record, true);
            const latest = await this.institutions.read<Mandate>(tenant, mandateThread(id));
            if (latest.record?.pendingResolution) await this.applyPendingResolution(tenant, latest.record, latest.version);
          });
        }
      }
      for (const id of Object.keys(work.dirtyInstitutions ?? {})) {
        await this.alone(tenant, id, async () => {
          const got = await this.institutions.read<Institution>(tenant, institutionThread(id));
          if (got.record) await this.tied(tenant, got.record, got.record.status === "active");
          await this.index(tenant, (w) => {
            if (!w.dirtyInstitutions) return;
            delete w.dirtyInstitutions[id];
            if (Object.keys(w.dirtyInstitutions).length === 0) delete w.dirtyInstitutions;
          });
        });
      }
      for (const [id, open] of Object.entries(work.open)) await this.alone(tenant, id, () => this.recheck(tenant, id, open));
      // Teams started before there were such lists are put on them once per store; thereafter only newly activated teams call tied() and interrupted retirements use dirtyInstitutions.
      let didBackfillTied = false;
      if (!this.#tied.has(tenant)) {
        if (work.tiedBackfilled) {
          this.#tied.add(tenant);
        } else {
          let all = true;
          for (const id of await this.institutions.registryIds(tenant)) {
            const i = (await this.institutions.read<Institution>(tenant, institutionThread(id))).record;
            if (i?.status === "active") {
              let ok = false;
              await this.alone(tenant, id, async () => { await this.tied(tenant, i, true); ok = true; });
              if (!ok) all = false;
            }
          }
          if (all) { this.#tied.add(tenant); didBackfillTied = true; }
        }
      }
      const markDutiesSynced = !work.dutiesSynced && allDutiesOk;
      if (markDutiesSynced || didBackfillTied) {
        await this.index(tenant, (w) => {
          if (markDutiesSynced) w.dutiesSynced = true;
          if (didBackfillTied) w.tiedBackfilled = true;
        });
      }
    }
    const post = await this.work(tenant);
    for (const s of Object.values(post.signals)) await this.alone(tenant, s.key, () => this.deliver(tenant, s));
    if (must) return;
    // A stop can fall between an answer, or a finding, and what follows from it.
    for (const [id, kind] of Object.entries(post.matters ?? {})) if (kind === "conflict") await this.alone(tenant, id, () => this.conflicts.finish(tenant, id));
    // What was agreed to and is not done yet, because of a stop or because it could not be, is done now.
    for (const [id, kind] of Object.entries(post.matters ?? {})) if (kind === "approved") await this.alone(tenant, id, () => this.changes.resume(tenant, id, (by) => asPerson(tenant, by)));
  }
  /** The index may no longer say what the records say. */
  doubt(tenant: string): void { this.#agreed.delete(tenant); this.#doubted.add(tenant); }
  /** One thing that cannot be done never keeps the others waiting. */
  async alone(tenant: string, what: string, fn: () => Promise<unknown>): Promise<void> {
    try { await fn(); } catch (error) { this.#agreed.delete(tenant); this.#doubted.add(tenant); console.warn(`[standing] ${what}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  private async recheck(tenant: string, caseId: string, open: OpenCase): Promise<void> {
    const got = await this.institutions.read<InstitutionCase>(tenant, caseThread(caseId)), c = got.record;
    // Named, but never opened — or its confirmed record was lost. Notify any remote peer only for confirmed accepted cases so unfinished openings stay retryable.
    if (!c) {
      if (open.confirmed === true) await this.institutions.cells?.lost(caseId, open);
      return this.index(tenant, (w) => { delete w.open[caseId]; });
    }
    const ctx = asPerson(tenant, open.by), unwanted = await this.unwanted(tenant, open);
    if (unwanted) return this.close(tenant, caseId, unwanted, ctx);
    if (c.status === "stopped" && c.origin?.kind === "mandate") await this.ended(tenant, c, "stopped");
    const { record: there, version } = await this.institutions.institution(tenant, c.institutionId);
    await this.institutions.enrol(tenant, there, version, caseId);
    if (c.status === "running" && there.status === "active") return this.institutions.advance(there, c, got.version, ctx, canonicalJson(c));
    return this.moved(there, c, ctx);
  }
  /** Why work asked for by others is no longer to be done, when that is so. */
  private async unwanted(tenant: string, open: OpenCase): Promise<string | undefined> {
    if (open.parent && (await this.institutions.read<InstitutionCase>(tenant, caseThread(open.parent))).record?.closed) return "The team that asked for this no longer wants it";
    if (open.cell && this.institutions.cells && !(await this.institutions.cells.mayAsk(open))) return "The cell that asked for this may no longer ask";
    return undefined;
  }
  /** Gives a case up, with what is still being done for it here: its Teams, and the cases other teams opened for it. */
  async close(tenant: string, caseId: string, reason: string, ctx: HandlerContext): Promise<void> {
    const got = await this.institutions.read<InstitutionCase>(tenant, caseThread(caseId)), c = got.record;
    if (!c || c.status === "done") return;
    // Closed already, but perhaps stopped before the rest was told: what follows may be done twice.
    const { assignments } = await this.institutions.experts.state(tenant);
    for (const run of Object.values(c.runs)) { const a = run.assignmentId ? assignments[run.assignmentId] : undefined; if (a && isUnfinished(a)) await this.institutions.experts.command("team.cancel", { assignmentId: a.id, attempt: a.attempt, requestId: `case-closed:${a.id}` }, ctx); }
    if (!c.closed) { c.status = "stopped"; c.closed = true; c.reason = reason; await this.institutions.write(tenant, caseThread(caseId), c, got.version); }
    await this.closeChildren(tenant, caseId, "The team that asked for this no longer wants it", ctx);
    await this.moved((await this.institutions.institution(tenant, c.institutionId)).record, c, ctx);
  }
  async closeChildren(tenant: string, caseId: string, why: string, ctx: HandlerContext): Promise<void> { for (const [id, open] of Object.entries((await this.work(tenant)).open)) if (open.parent === caseId) await this.alone(tenant, id, () => this.close(tenant, id, why, ctx)); }
  /** Named in the index before its record exists, so that a case can never be on record and followed by nobody. */
  async opening(tenant: string, c: InstitutionCase): Promise<void> { await this.index(tenant, (w) => { w.open[c.caseId] ??= { ...entryOf(c), status: "running", moving: true, auto: c.origin !== undefined }; }); }

  // ── records ──
  async change<T, R>(tenant: string, thread: string, empty: () => T, change: (record: T) => R): Promise<R> {
    const got = await this.institutions.read<T>(tenant, thread), record = got.record ?? empty(), before = canonicalJson(record), result = change(record);
    if (canonicalJson(record) !== before) await this.institutions.write(tenant, thread, record, got.version);
    return result;
  }
  async work(tenant: string): Promise<Work> { return (await this.institutions.read<Work>(tenant, workThread)).record ?? emptyWork(); }
  index<R>(tenant: string, change: (work: Work) => R): Promise<R> { return this.change(tenant, workThread, emptyWork, change); }
  async resources(tenant: string): Promise<Resources["capacity"]> { return (await this.institutions.read<Resources>(tenant, resourcesThread)).record?.capacity ?? {}; }
  async mandate(tenant: string, raw: unknown): Promise<{ record: Mandate; version: number }> {
    const got = await this.institutions.read<Mandate>(tenant, mandateThread(text(raw, "mandateId", 100)));
    if (!got.record) throw new Error("Standing responsibility not found");
    return { record: got.record, version: got.version };
  }
  /** Saves a mandate and what the index needs of it: when to look at it next, and what it listens for. */
  async keep(tenant: string, m: Mandate, version: number): Promise<void> {
    // Past the limit the oldest move to their own page first. Entries are only ever added, so a repeat writes the same page.
    while ((m.dispositions?.length ?? 0) > KEEP_DISPOSITIONS) {
      const page = m.dispositionPages ?? 0, thread = dispositionThread(m.mandateId, page);
      await this.institutions.write(tenant, thread, { entries: m.dispositions!.slice(0, DISPOSITION_PAGE) }, (await this.institutions.read(tenant, thread)).version);
      m.dispositionPages = page + 1;
      m.dispositions = m.dispositions!.slice(DISPOSITION_PAGE);
    }
    await this.index(tenant, (work) => { (work.dirtyMandates ??= {})[m.mandateId] = true; });
    await this.institutions.write(tenant, mandateThread(m.mandateId), m, version);
    await this.entered(tenant, m);
  }
  private async entered(tenant: string, m: Mandate, again = false): Promise<void> {
    const steadyDue = m.status !== "active" ? null : [...Object.values(m.next), m.expiresAt].sort()[0] ?? null;
    const readyAt = m.status === "active" && m.pending.length ? this.dueAgain(m) : null;
    const shard = shardOf(m.mandateId);
    const { was, first, changed: updatedShard } = await this.change(tenant, dutiesThread(shard), emptyDuties, (d) => {
      const prev = d.mandates[m.mandateId];
      const changed = m.status === "ended"
        ? prev !== undefined
        : !prev || prev.institutionId !== m.institutionId || prev.status !== m.status || prev.dueAt !== steadyDue;
      if (m.status === "ended") delete d.mandates[m.mandateId];
      else d.mandates[m.mandateId] = { institutionId: m.institutionId, status: m.status, dueAt: steadyDue };
      return {
        was: prev?.status,
        changed,
        first: changed || again ? Object.values(d.mandates).flatMap((x) => (x.status === "active" && x.dueAt ? [x.dueAt] : [])).sort()[0] : undefined,
      };
    });
    const repairDue = updatedShard || again;
    let minDue: string | undefined;
    if (repairDue) {
      minDue = await this.change(tenant, dueThread, emptyDue, (d) => {
        if (first) d.shards[shard] = first; else delete d.shards[shard];
        return Object.values(d.shards).sort()[0];
      });
    }
    const needsEnlist = again || was !== m.status;
    await this.index(tenant, (work) => {
      if (repairDue) {
        delete work.due[shard];
        if (minDue) work.nextDue = minDue; else delete work.nextDue;
      }
      if (readyAt !== null) (work.ready ??= {})[m.mandateId] = readyAt;
      else if (work.ready) {
        delete work.ready[m.mandateId];
        if (Object.keys(work.ready).length === 0) delete work.ready;
      }
      if ((m.status === "paused" && m.paused?.why !== "person") || (m.status === "active" && m.wait && m.wait.kind !== "behind" && m.wait.kind !== "conflict")) work.asks[m.mandateId] = true; else delete work.asks[m.mandateId];
      if (!needsEnlist && !m.pendingResolution && work.dirtyMandates) {
        delete work.dirtyMandates[m.mandateId];
        if (Object.keys(work.dirtyMandates).length === 0) delete work.dirtyMandates;
      }
    });
    if (needsEnlist) {
      for (const h of new Set(hears(m.terms))) await this.enlist(tenant, h, m.mandateId, m.status === "active");
      if (m.status !== "proposed") { await this.enlist(tenant, await this.purpose(tenant, m), m.mandateId, m.status !== "ended"); await this.enlist(tenant, `of\n${m.institutionId}`, m.mandateId, m.status !== "ended"); await this.conflicts.enrol(tenant, m, m.status !== "ended"); }
      const looksOk = await this.looks(tenant, m);
      if (m.status === "ended") { await this.enlist(tenant, ENDED, m.mandateId, true); await this.conflicts.outdated(tenant, m, new Set()); }
      if (looksOk) {
        await this.index(tenant, (work) => {
          if (!m.pendingResolution && work.dirtyMandates) {
            delete work.dirtyMandates[m.mandateId];
            if (Object.keys(work.dirtyMandates).length === 0) delete work.dirtyMandates;
          }
        });
      }
    }
  }
  /** Syncs governed tools (overview for all members; team_member/team_ask for the orchestrator only) while an active duty allows them. */
  private async looks(tenant: string, m: Mandate): Promise<boolean> {
    const terms = [m.terms, ...(await this.historyOf(tenant, m)).map((h) => h.terms)];
    const specs = [
      { allow: "organization.overview" as const, tool: "organization_overview" as const, orchestratorOnly: false },
      { allow: "team.staff" as const, tool: "team_member" as const, orchestratorOnly: true },
      { allow: "case.open" as const, tool: "team_ask" as const, orchestratorOnly: true },
    ].filter((s) => terms.some((t) => t.allows?.includes(s.allow)));
    if (m.status === "proposed" || specs.length === 0) return true;
    let ok = false;
    await this.alone(tenant, m.mandateId, async () => {
      const { record } = await this.institutions.institution(tenant, m.institutionId);
      if (record.status === "active") {
        for (const s of specs) {
          const on = await this.lets(tenant, m.institutionId, s.allow);
          if (s.tool === "organization_overview") await this.institutions.mayLook(tenant, record, on, asPerson(tenant, m.by));
          else await this.institutions.syncTeamTool(tenant, record, s.tool, on, asPerson(tenant, m.by), s.orchestratorOnly);
        }
      }
      ok = true;
    });
    return ok;
  }
  async enlist(tenant: string, key: string, id: string, on: boolean): Promise<void> {
    await this.change<Listed, void>(tenant, listedThread(hash(key)), () => ({ schema: 1, ids: [] }), (l) => { l.ids = on ? [...new Set([...l.ids, id])] : l.ids.filter((x) => x !== id); });
  }
  async listed(tenant: string, key: string): Promise<readonly string[]> { return (await this.institutions.read<Listed>(tenant, listedThread(hash(key)))).record?.ids ?? []; }
  private async purpose(tenant: string, m: Mandate): Promise<string> { return purposeOf((await this.institutions.read<Institution>(tenant, institutionThread(m.institutionId))).record!, m.terms); }
  async duties(tenant: string, shards: readonly (string | number)[] = Array.from({ length: DUTY_SHARDS }, (_, n) => n)): Promise<[string, Duties["mandates"][string]][]> {
    return (await Promise.all(shards.map(async (s) => Object.entries((await this.institutions.read<Duties>(tenant, dutiesThread(s))).record?.mandates ?? {})))).flat();
  }
  /** Something is waiting to start: at once, or tomorrow when today's number is used up. */
  private dueAgain(m: Mandate): string {
    const today = this.iso().slice(0, 10);
    return m.opened.day === today && m.opened.count >= m.terms.limits.perDay ? `${new Date(Date.parse(today) + 86_400_000).toISOString()}` : this.iso();
  }

  // ── what a person does ──
  terms(input: Input, institution: Institution): Terms {
    const serves = object(input.serves, "What this serves"), kind = serves.kind, called = words(serves.name, "What this serves", 200), m = institution.manifest;
    if (kind !== "policy" && kind !== "measure" && kind !== "step") throw new Error("A standing responsibility serves a policy, a measure or a step of the approved organization");
    const known = kind === "policy" ? m.policies.some((p) => p.name === called) : kind === "measure" ? (m.measures ?? []).some((x) => x.name === called) : m.interactions.some((i) => i.id === called);
    if (!known) throw new Error(`The approved organization has no ${kind} called ${called}`);
    const owner = words(input.owner, "owner", 100);
    if (!m.roles.some((r) => r.name === owner)) throw new Error(`The approved organization has no role called ${owner}`);
    const watches = list(input.watches, "watches", MAX_WATCHES).map((raw): Watch => {
      const w = object(raw, "What to watch");
      if (w.kind === "calendar") { const r = recurrence(w.recurrence); return { kind: "calendar", recurrence: r }; }
      if (w.kind === "repository") return { kind: "repository", everyMinutes: whole(w.everyMinutes, "How often to look", 1, 10_080) };
      if (w.kind !== "event") throw new Error("Watch a calendar, a repository or an event");
      const when = w.when === undefined || w.when === null || w.when === "" ? null : words(w.when, "when", 200);
      if (when !== null && !parseCondition(when)) throw new Error(`This condition cannot be read: ${when}`);
      return { kind: "event", source: name(w.source, "source"), type: name(w.type, "type"), when };
    });
    if (!watches.length) throw new Error("Say what should set this off");
    const limits = object(input.limits, "limits"), expiresAt = words(input.expiresAt, "expiresAt", 40), until = Date.parse(expiresAt);
    if (!Number.isFinite(until) || until <= this.now() || until > this.now() + MAX_YEARS_MS) throw new Error("Say when this ends or is looked at again, at most a year ahead");
    const doneWhen = list(input.doneWhen, "doneWhen", 12).map((d) => words(d, "doneWhen", 500));
    if (!doneWhen.length) throw new Error("Say how anyone can tell that a case went well");
    const claims = list(input.claims, "claims", 8).map((raw) => { const c = object(raw, "A claim"); return { resource: name(c.resource, "A resource"), amount: whole(c.amount, "The amount", 1, 1_000_000) }; });
    if (new Set(claims.map((c) => c.resource)).size !== claims.length) throw new Error("A resource is claimed twice");
    if (limits.payment === undefined || limits.payment === null) throw new Error("Say how much its cases may pay in all (0 for nothing)");
    const payment = limits.payment;
    if (typeof payment !== "number" || !Number.isFinite(payment) || !(payment >= 0 && payment <= 1_000_000_000)) throw new Error("What its cases may pay in all is a number, 0 or more");
    const requiredRule = (v: unknown, what: string): string => { if (v === undefined || v === null || (typeof v === "string" && !v.trim())) throw new Error(`Say ${what}`); const said = words(v, what, 200); if (!parseCondition(said)) throw new Error(`This condition cannot be read: ${said}`); return said; };
    const effects = list(input.effects, "effects", 12).map((raw): Effect => {
      const e = object(raw, "An effect"), subject = words(e.subject, "What it moves", 200), change = e.change as Effect["change"];
      if (!["raise", "lower", "keep", "set"].includes(change)) throw new Error("An effect raises, lowers, keeps or sets something");
      if (change === "set" && !["string", "number", "boolean"].includes(typeof e.value)) throw new Error(`Say what ${subject} is set to`);
      return { subject, change, ...(change === "set" ? { value: typeof e.value === "string" ? words(e.value, "The value", 200) : e.value as number | boolean } : {}) };
    });
    const relies = list(input.relies, "relies", 12).map((raw): Reliance => { const r = object(raw, "What it counts on"), subject = words(r.subject, "What it counts on", 200), expects = words(r.expects, `What ${subject} is to be`, 200); if (!readable(expects)) throw new Error(`This cannot be read: ${expects}. Say "unchanged", a value, or a comparison such as <= 200`); return { subject, expects }; });
    const windows = list(input.windows, "windows", 12).map((raw): Window => {
      const w = object(raw, "A time"), subject = words(w.subject, "What is needed or held back", 200), from = words(w.from, "from", 40), to = words(w.to, "to", 40);
      if (w.use !== "needs" && w.use !== "blocks") throw new Error("In a time something is needed or held back");
      if (!isTime(from) || !isTime(to) || (from.length > 5) !== (to.length > 5) || from === to) throw new Error("Give two times of day, such as 09:00 and 11:30 in UTC, or two moments");
      return { subject, from, to, use: w.use };
    });
    return {
      title: words(input.title, "title", 100), direction: words(input.direction, "direction", 2_000), serves: { kind, name: called }, owner, watches, doneWhen, facts: readFacts(input.facts),
      workspaceId: text(input.workspaceId, "workspaceId", 200), startNow: input.startNow === true,
      limits: { open: whole(limits.open, "Cases open at once", 1, 5), perDay: whole(limits.perDay, "Cases a day", 1, 200), tokens: whole(limits.tokens, "Tokens in all", 1_000, 1_000_000_000), payment },
      failuresBeforePause: whole(input.failuresBeforePause ?? 2, "Failures before it pauses", 1, 10), claims, priority: whole(input.priority ?? 0, "Priority", 0, 9), expiresAt: new Date(until).toISOString(),
      effects, relies, windows, intervene: requiredRule(input.intervene, "when a person is asked before a case goes on"), endWhen: requiredRule(input.endWhen, "when this standing responsibility ends"), evidence: requiredRule(input.evidence, "what evidence is required for settlement"),
      allows: [...new Set(list(input.allows, "allows", ALLOWS.length).map((a) => { if (!ALLOWS.includes(a as Allow)) throw new Error(`A team can be allowed: ${ALLOWS.join(", ")}`); return a as Allow; }))],
    };
  }

  /** Who already looks after the same thing: the same purpose of the same model, or the same event. */
  async overlaps(tenant: string, institution: Institution, terms: Terms): Promise<{ mandateId: string; title: string; institution: string; same: string }[]> {
    const mine = hears(terms), found: { mandateId: string; title: string; institution: string; same: string }[] = [];
    const serving = await this.listed(tenant, purposeOf(institution, terms)), hearing = await Promise.all(mine.map(async (h) => [h, await this.listed(tenant, h)] as const));
    for (const id of new Set([...serving, ...hearing.flatMap(([, ids]) => ids)])) {
      const m = (await this.mandate(tenant, id)).record, same = serving.includes(id), heard = hearing.find(([, ids]) => ids.includes(id))?.[0];
      if (m.status !== "active" && m.status !== "paused") continue;
      const there = (await this.institutions.read<Institution>(tenant, institutionThread(m.institutionId))).record;
      found.push({ mandateId: id, title: m.terms.title, institution: there?.title ?? "", same: same ? `Both serve ${terms.serves.name}` : `Both act on ${heard!.replace("\n", " ")}` });
    }
    return found;
  }
  /** What a person approves: the exact words, who holds the roles, and what stands in its way as they were shown it. */
  private digest(m: Mandate, institution: Institution, overlaps: readonly { mandateId: string }[], conflicts: readonly { readonly id: string }[]): string { return sha256({ institutionId: m.institutionId, revision: institution.revision, terms: m.terms, overlaps: overlaps.map((o) => o.mandateId).sort(), ...(conflicts.length ? { conflicts: conflicts.map((c) => c.id).sort() } : {}) }); }
  /** What these terms would run into, as a person or an Expert may see it before anything is approved. */
  /** Predicted conflicts on unapproved or supposed terms carry `"hypothetical"` standing by default (TWIN-3), never `"observed"`. */
  async wouldMeet(tenant: string, m: Mandate, overlaps: readonly { mandateId: string; same: string }[], standing: "observed" | "hypothetical" = "hypothetical") { return Promise.all((await this.conflicts.find(tenant, m, overlaps)).map((f) => this.conflicts.shown(tenant, f, standing, undefined, [m]))); }
  /** A mandate that is only words so far. */
  draft(institutionId: string, terms: Terms, by: string, mandateId = `mandate-${randomUUID()}`): Mandate {
    return { schema: 1, mandateId, institutionId, terms, by, at: this.iso(), status: "proposed", paused: null, next: {}, commits: {}, pending: [], heard: [], failures: 0, used: 0, allowed: terms.limits.tokens, expiresAt: terms.expiresAt, opened: { day: "", count: 0 }, episodes: [], settled: 0, stopped: 0, before: [], revision: 1, wait: null };
  }

  async propose(input: Input, ctx: HandlerContext) {
    const { record: institution } = await this.institutions.institution(ctx.tenant, input.institutionId);
    if (institution.status !== "active") throw new Error("Start the organization before giving it a standing responsibility");
    const terms = this.terms(input, institution);
    await this.folder(ctx.tenant, terms.workspaceId);
    const m = this.draft(institution.institutionId, terms, ctx.actor.id), overlaps = await this.overlaps(ctx.tenant, institution, terms), conflicts = await this.wouldMeet(ctx.tenant, m, overlaps);
    await this.keep(ctx.tenant, m, 0);
    return { mandateId: m.mandateId, status: m.status, digest: this.digest(m, institution, overlaps, conflicts), overlaps, conflicts };
  }

  async activate(input: Input, ctx: HandlerContext) {
    const { record: m, version } = await this.mandate(ctx.tenant, input.mandateId);
    if (m.status !== "proposed") throw new Error(`This standing responsibility is already ${m.status}`);
    const { record: institution } = await this.institutions.institution(ctx.tenant, m.institutionId), overlaps = await this.overlaps(ctx.tenant, institution, m.terms);
    if (input.expectedDigest !== this.digest(m, institution, overlaps, await this.wouldMeet(ctx.tenant, m, overlaps))) throw new Error("This is not what you were shown: the terms, who holds the roles, or who else looks after the same thing, have changed. Look again; nothing was started");
    if (overlaps.length && input.alongside !== true) throw new Error(`${overlaps[0]!.institution} already looks after this (${overlaps[0]!.title}). Say that both should, or give it to them`);
    setToWork(m, ownerLeave(institution, m.terms, ctx.actor.id));
    m.approvedBy = ctx.actor.id;
    m.approvedAt = this.iso();
    m.approvedDigest = String(input.expectedDigest);
    if (m.terms.startNow) m.pending.push({ key: "start", why: "It was given this responsibility", facts: {}, chain: [], since: this.iso() });
    await this.setNext(ctx.tenant, m);
    await this.keep(ctx.tenant, m, version);
    await this.check(ctx.tenant, m.mandateId);
    return { mandateId: m.mandateId, status: m.status, next: Object.values(m.next).sort()[0] ?? null };
  }
  /**
   * Compares the terms in force with the few duties that speak of the same things, and writes down what is in the way. Done
   * when a duty starts and when its terms change, and again before its first case if a stop came in between.
   */
  async check(tenant: string, id: string): Promise<void> {
    // Two that want more than there is are asked about when it really happens (`room`), and the same duty twice was asked already.
    const found = await this.conflicts.find(tenant, (await this.mandate(tenant, id)).record);
    for (const f of found) if (f.class !== "competing-resource") await this.conflicts.raise(tenant, f);
    await this.conflicts.outdated(tenant, (await this.mandate(tenant, id)).record, new Set(found.map(idOf)));
    const { record: m, version } = await this.mandate(tenant, id);
    m.checked = m.revision ?? 1;
    await this.institutions.write(tenant, mandateThread(id), m, version);
  }
  /** A duty a person said yes to, from a proposal whose exact words they were shown. */
  async begins(tenant: string, d: { readonly institutionId: string; readonly mandateId: string; readonly terms: Input; readonly by: string; readonly follows?: string; readonly over?: string }, leave: Leave, ctx: HandlerContext): Promise<void> {
    const { record: institution } = await this.institutions.institution(tenant, d.institutionId), there = (await this.institutions.read<Mandate>(tenant, mandateThread(d.mandateId))).record;
    // A stop may have come between this one being written and the one before being ended.
    if (there) { if (d.follows) await this.end(tenant, d.follows, d.over ?? "Somebody else looks after this"); return this.check(tenant, d.mandateId); }
    const terms = this.terms(d.terms, institution), m = this.draft(d.institutionId, terms, d.by, d.mandateId);
    await this.folder(tenant, terms.workspaceId); this.ownerOf(institution, terms);
    setToWork(m, leave);
    // What was answered about the one before was answered about its words, not these.
    if (d.follows) m.follows = d.follows;
    await this.setNext(ctx.tenant, m);
    await this.keep(tenant, m, 0);
    // The one it takes over from ends only once this one is there, so that it is never nobody's.
    if (d.follows) await this.end(tenant, d.follows, d.over ?? "Somebody else looks after this");
    await this.check(tenant, m.mandateId);
  }
  /**
   * The one check every case under a duty goes through before room is looked for (`room`): its state, its time, the numbers
   * open and per day, the tokens and the payment. `later`: what is going may still need what is left.
   */
  private async bar(tenant: string, m: Mandate, facts: Facts): Promise<{ readonly why: "rest" | "limit" | "later" | "tokens" | "payment"; readonly words: string } | undefined> {
    const today = this.iso().slice(0, 10), name = JSON.stringify(m.terms.title), no = (why: "rest" | "limit" | "later" | "tokens" | "payment", words: string) => ({ why, words });
    if (m.status !== "active" || m.expiresAt <= this.iso()) return no("rest", `${name} is not at work`);
    const running = m.episodes.filter((e) => e.status === "open").length;
    if (running >= m.terms.limits.open) return no("limit", `${name} has as many cases open as it was allowed`);
    if (m.opened.day === today && m.opened.count >= m.terms.limits.perDay) return no("limit", `${name} opened as many cases today as it was allowed`);
    const most = Math.max(0, ...m.episodes.map((e) => e.tokens)), spent = await this.spent(tenant, m);
    if (spent + most >= m.allowed) return no("tokens", `The tokens allowed for ${name} are used up: ${spent} of ${m.allowed} tokens are used, and a case has taken up to ${most}`);
    if (running && spent + most * (running + 1) >= m.allowed) return no("later", `The tokens left for ${name} may all be needed by the work that is going`);
    const pays = paymentOf(facts), may = (m.terms.limits.payment ?? 0) + (m.morePay ?? 0);
    return pays > 0 && (m.paid ?? 0) + pays > may ? no("payment", `The next case is to pay ${pays}. ${m.paid ?? 0} of the ${may} you allowed is paid`) : undefined;
  }
  /** Why a duty may open no further case now, inside what a person allowed it. */
  async noPlace(tenant: string, id: string, facts: Facts = {}): Promise<string | undefined> {
    return (await this.bar(tenant, (await this.mandate(tenant, id)).record, facts))?.words;
  }
  /** One more case under a duty, in its own team or in one it made, counted with all its others. */
  async openUnder(tenant: string, id: string, institutionId: string, key: string, said: string, facts: Facts, ctx: HandlerContext): Promise<string> {
    const caseId = `case-${hash({ mandate: id, key })}`, today = this.iso().slice(0, 10);
    if (!(await this.mandate(tenant, id)).record.episodes.some((e) => e.caseId === caseId)) await this.settled(tenant, (await this.mandate(tenant, id)).record);
    const { record: m, version } = await this.mandate(tenant, id);
    let fits = true;
    if (!m.episodes.some((e) => e.caseId === caseId)) {
      const full = (await this.bar(tenant, m, facts))?.words, pays = paymentOf(facts);
      if (full) throw new Error(full);
      fits = await this.room(tenant, m, new Map());
      if (!fits) throw new Error(`What ${JSON.stringify(m.terms.title)} needs is not free`);
      if (m.opened.day !== today) m.opened = { day: today, count: 0 };
      m.wait = null; m.opened.count++;
      this.counted(m, { caseId, why: said.split("\n")[0]!.slice(0, 200), at: this.iso(), status: "open", tokens: 0, ...(pays ? { paid: pays } : {}) });
      await this.institutions.write(tenant, mandateThread(id), m, version);
    }
    await this.index(tenant, (w) => { w.open[caseId] ??= { institutionId, status: "running", moving: true, auto: true, by: m.by, mandateId: id, ...(m.terms.claims.length && fits ? { claims: m.terms.claims } : {}) }; });
    const { record, version: at } = await this.institutions.institution(tenant, institutionId);
    await this.institutions.open(record, at, { caseId, facts, text: said, doneWhen: m.terms.doneWhen, evidence: m.terms.evidence, workspaceId: m.terms.workspaceId, origin: { kind: "mandate", id, chain: [id] }, duty: m.revision ?? 1, ...(m.terms.claims.length && fits ? { claims: m.terms.claims } : {}) }, asPerson(tenant, m.by));
    return caseId;
  }
  /**
   * What a case came to pay that nobody allowed yet. Each case has its own entry, so what was allowed for one is never taken for
   * another, however alike the amounts are. What a case was handed when it opened was allowed to the case that asked for it.
   */
  private async uncounted(tenant: string, m: Mandate, root: InstitutionCase, c: InstitutionCase): Promise<number> {
    const e = m.episodes.find((x) => x.caseId === root.caseId), pays = paymentOf(c.facts);
    if (!e || !pays) return 0;
    if (e.each?.[c.caseId] !== undefined) return Math.max(0, pays - e.each[c.caseId]!);
    if (c.handed !== undefined) return Math.max(0, pays - c.handed);
    // Kept by 0.7.0: one total, and the names of the other cases counted in it. What a case is to pay does not change once it
    // is set, so what is left after theirs was its own.
    if (c.caseId === root.caseId) {
      // Only what is not entered to another case can have been its own.
      let others = Object.values(e.each ?? {}).reduce((sum, x) => sum + x, 0);
      for (const id of e.late ?? []) if (e.each?.[id] === undefined) {
        const other = (await this.institutions.read<InstitutionCase>(tenant, caseThread(id))).record;
        if (!other) return pays; // it cannot be told, so it is asked about
        others += paymentOf(other.facts);
      }
      return Math.max(0, pays - Math.max(0, (e.paid ?? 0) - others));
    }
    if (e.late?.includes(c.caseId)) return 0;
    const from = c.origin?.kind === "institution" ? (await this.institutions.read<InstitutionCase>(tenant, caseThread(c.origin.id))).record : undefined;
    const run = from && Object.values(from.runs).find((x) => x.childId === c.caseId);
    return Math.max(0, pays - (run?.facts ? paymentOf(run.facts) : 0));
  }
  /** It counts against what its duty may pay, once, when a person who was shown the amount lets the case go on. */
  private async payLate(tenant: string, root: InstitutionCase, c: InstitutionCase, actorId: string): Promise<void> {
    if (root.origin?.kind !== "mandate" || !paymentOf(c.facts)) return;
    const { record: m, version } = await this.mandate(tenant, root.origin.id), more = await this.uncounted(tenant, m, root, c);
    if (!more) return;
    if (c.held?.pays !== more) throw new Error("What this asks has changed since it was shown to you. Look again; nothing was allowed");
    await this.ownerAllows(tenant, m.mandateId, actorId);
    const at = m.episodes.findIndex((e) => e.caseId === root.caseId), e = m.episodes[at]!;
    m.episodes[at] = { ...e, paid: (e.paid ?? 0) + more, each: { ...e.each, [c.caseId]: paymentOf(c.facts) } };
    countPaid(m, more);
    await this.keep(tenant, m, version);
  }
  private counted(m: Mandate, episode: Mandate["episodes"][number]): void {
    if (episode.paid) { countPaid(m, episode.paid); episode.each = { [episode.caseId]: episode.paid }; }
    m.episodes = [...m.episodes, episode];
    while (m.episodes.length > KEEP_EPISODES) { const old = m.episodes.findIndex((e) => e.status !== "open" && !(e.status === "done" && e.awaitingSettlement)); if (old < 0) break; m.episodes.splice(old, 1); }
  }
  /** Cases as an Expert may cite them. Whoever shows them brings what is in doubt (`settledDoubts`), so none is shown as settled unchecked. */
  casesOf(cases: readonly InstitutionCase[], doubts: ReadonlyMap<string, Doubt>, institution?: Pick<Institution, "status" | "manifest">) {
    return cases.map((c) => ({
      id: c.caseId, opened: c.openedAt, about: c.text.split("\n")[0]!.slice(0, 200), reason: (doubts.get(c.caseId)?.reason ?? c.reason).slice(0, 300), facts: factsOf(c),
      status: c.status,
      ...(institution ? { settlement: settlementShown(doubts.get(c.caseId), institution.manifest, c), accepted: caseAcceptanceState(institution.manifest, c), permission: casePermissionState(institution, c) } : {}),
    }));
  }
  /** Looks for what this team does for nothing, and proposes to stop it. What was proposed before is not proposed again. */
  async review(tenant: string, institutionId: string): Promise<{ readonly finding: string; readonly changeId: string; readonly status: string }[]> {
    const { record } = await this.institutions.institution(tenant, institutionId), out: { finding: string; changeId: string; status: string }[] = [];
    if (record.status !== "active") return out;
    for (const f of await review(this.institutions, tenant, record)) {
      const { finding, ...raw } = f, c = await this.changes.propose(tenant, `change-${hash({ finding, team: institutionId, target: f.target, terms: f.terms ?? null })}`, { ...raw, shows: "" }, { record, holder: "Workbench", found: true });
      out.push({ finding, changeId: c.id, status: c.status });
    }
    return out;
  }
  /** New terms for a duty. The old ones stay on record with who changed them and why. */
  async revise(tenant: string, id: string, patch: Input, by: string, why: string, leave: Leave): Promise<Mandate> {
    const { record: m, version } = await this.mandate(tenant, id), was = m.terms;
    if (m.status === "ended" || m.status === "proposed") throw new Error(m.status === "ended" ? "This standing responsibility has ended" : "It has not started yet. Propose it again with other terms");
    const { record: institution } = await this.institutions.institution(tenant, m.institutionId), next = this.revised(m, patch, institution);
    if (canonicalJson(next) === canonicalJson(was)) throw new Error("That changes nothing");
    await this.folder(tenant, next.workspaceId); this.ownerOf(institution, next);
    const nextHistory = [...(m.history ?? []), { revision: m.revision ?? 1, terms: was, until: this.iso(), by, why }];
    if (nextHistory.length >= HISTORY_PAGE) {
      const page = m.historyPages ?? 0;
      const gotPage = await this.institutions.read<{ entries: NonNullable<Mandate["history"]> }>(tenant, mandateHistoryThread(id, page));
      await this.institutions.write(tenant, mandateHistoryThread(id, page), { entries: nextHistory.slice(0, HISTORY_PAGE) }, gotPage.version);
      m.historyPages = page + 1;
      m.history = nextHistory.slice(HISTORY_PAGE);
    } else {
      m.history = nextHistory;
    }
    rewrite(m, next, leave); m.revision = (m.revision ?? 1) + 1; if (reworded(was, next)) { m.before = []; m.pendingResolution = null; }
    if (canonicalJson(next.watches) !== canonicalJson(was.watches)) { m.next = {}; await this.setNext(tenant, m); }
    await this.index(tenant, (work) => { (work.dirtyMandates ??= {})[id] = true; });
    await this.institutions.write(tenant, mandateThread(id), m, version);
    await this.leftBehind(tenant, m, was);
    await this.entered(tenant, m, true);
    await this.check(tenant, id);
    return (await this.mandate(tenant, id)).record;
  }
  /** Complete revision history of a mandate across archived pages and inline recent entries (oldest first). */
  /** Every disposition ever recorded for a mandate, oldest first. For an audit; nothing that runs often reads it. */
  async dispositionsOf(tenant: string, m: Mandate): Promise<PendingDisposition[]> {
    const pages = await Promise.all(Array.from({ length: m.dispositionPages ?? 0 }, async (_, p) => (await this.institutions.read<{ entries: PendingDisposition[] }>(tenant, dispositionThread(m.mandateId, p))).record!.entries));
    return [...pages.flat(), ...(m.dispositions ?? [])];
  }
  async historyOf(tenant: string, m: Mandate): Promise<NonNullable<Mandate["history"]>> {
    const pages = m.historyPages ?? 0;
    if (pages === 0) return [...(m.history ?? [])];
    const archived = (await Promise.all(Array.from({ length: pages }, async (_, p) => (await this.institutions.read<{ entries: NonNullable<Mandate["history"]> }>(tenant, mandateHistoryThread(m.mandateId, p))).record?.entries ?? []))).flat();
    return [...archived, ...(m.history ?? [])];
  }
  private applyCaseTerms(c: InstitutionCase, m: Mandate): void {
    const revision = m.revision ?? 1;
    if ((c.duty ?? 1) === revision) return;
    c.duty = revision;
    c.doneWhen = m.terms.doneWhen;
    c.evidence = m.terms.evidence;
    if (m.terms.workspaceId) (c as { workspaceId: string }).workspaceId = m.terms.workspaceId;
    const why = c.text.indexOf(WHY_NOW);
    c.text = `${m.terms.direction}${why < 0 ? "" : c.text.slice(why)}`;
  }
  /** Refreshes a mandate-originated case's direction/doneWhen/evidence/workspaceId when the mandate has been revised, even if no step needs to re-run. */
  async syncCaseTerms(tenant: string, c: InstitutionCase): Promise<void> {
    if (c.origin?.kind !== "mandate") return;
    const m = (await this.institutions.read<Mandate>(tenant, mandateThread(c.origin.id))).record;
    if (!m) return;
    this.applyCaseTerms(c, m);
  }
  /** Terms changed before a stop are compared with the others now. */
  async settled(tenant: string, m: Mandate): Promise<void> {
    if (m.checked === (m.revision ?? 1)) return;
    const was = (await this.historyOf(tenant, m)).at(-1)?.terms;
    if (was && m.status !== "ended") { await this.leftBehind(tenant, m, was); await this.entered(tenant, m, true); }
    await this.check(tenant, m.mandateId);
  }
  /** Takes a duty off the lists only its former words put it on, and takes back what was said about those words. */
  private async leftBehind(tenant: string, m: Mandate, was: Terms): Promise<void> {
    const { record: institution } = await this.institutions.institution(tenant, m.institutionId);
    for (const h of hears(was)) if (!hears(m.terms).includes(h)) await this.enlist(tenant, h, m.mandateId, false);
    const old = purposeOf(institution, was);
    if (old !== purposeOf(institution, m.terms)) await this.enlist(tenant, old, m.mandateId, false);
    await this.conflicts.unorder(tenant, m, was);
    await this.conflicts.enrol(tenant, m, true, was);
  }
  revised(m: Mandate, patch: Input, institution: Institution): Terms {
    return this.terms({ ...m.terms, expiresAt: m.expiresAt, ...patch, limits: { ...m.terms.limits, ...(patch.limits === undefined ? {} : object(patch.limits, "limits")) } }, institution);
  }
  async end(tenant: string, id: string, why: string): Promise<void> {
    const { record: m, version } = await this.mandate(tenant, id);
    if (m.status === "ended") return;
    this.endMandate(m, why);
    await this.keep(tenant, m, version);
  }
  private recordDisposition(m: Mandate, entry: PendingDisposition): void {
    m.dispositions = [...(m.dispositions ?? []), entry];
  }
  private endMandate(m: Mandate, why: string): void {
    const at = this.iso();
    for (const p of m.pending) this.recordDisposition(m, { key: p.key, why: p.why, outcome: "cancelled_mandate_ended", at, reason: why });
    finish(m); m.pending = []; m.wait = null; m.over = why; m.endedAt = at;
  }
  async stopFor(tenant: string, id: string, why: string): Promise<void> { const { record: m, version } = await this.mandate(tenant, id); if (m.status === "active") { this.pause(m, "person", why); await this.keep(tenant, m, version); } }
  /** Kept on both, so that no later look finds two orders. */
  async goesBefore(tenant: string, front: string, back: string, scope?: string, holds = true): Promise<void> {
    for (const [id, other, on] of [[front, back, holds], [back, front, false]] as const) {
      const { record: m, version } = await this.mandate(tenant, id), word = scope ? `${other}\n${scope}` : other, before = m.before.filter((x) => x !== word && x !== other);
      if (on) before.push(word);
      if (canonicalJson(before) !== canonicalJson(m.before)) { m.before = before.slice(-MAX_BEFORE); await this.keep(tenant, m, version); }
    }
  }
  /** The other team hears of the question with its next piece of work. Nobody is started for it. */
  async tell(tenant: string, ids: readonly string[], conflict: string): Promise<void> {
    for (const id of ids) { const { record: m, version } = await this.mandate(tenant, id); if (!m.talks?.includes(conflict)) { m.talks = [...(m.talks ?? []), conflict].slice(-5); await this.keep(tenant, m, version); } }
  }
  /** Open questions between this case's duty and another team's, in the words an Expert is given. */
  async questions(tenant: string, c: InstitutionCase): Promise<string[]> {
    if (c.origin?.kind !== "mandate") return [];
    const { record: m } = await this.mandate(tenant, c.origin.id), open = (await Promise.all((m.talks ?? []).map((id) => this.conflicts.read(tenant, id)))).filter((x) => x?.status === "open" && x.standing === "inferred");
    return open.map((x) => `- ${JSON.stringify({ class: x!.class, with: x!.between.find((p) => p.id !== m.mandateId)?.id, subject: x!.subject, said: x!.because, evidence: x!.evidence })}`);
  }
  ownerOf(institution: Institution, terms: Terms): string { return ownerOf(institution, terms); }
  /** Work that goes on past what a duty was given: its owner's leave, or an error that says whose it is. */
  private async ownerAllows(tenant: string, mandateId: string, actorId: string): Promise<Leave> {
    const { record: m } = await this.mandate(tenant, mandateId);
    return ownerLeave((await this.institutions.institution(tenant, m.institutionId)).record, m.terms, actorId);
  }
  private async setNext(tenant: string, m: Mandate): Promise<void> {
    for (const [n, w] of m.terms.watches.entries()) {
      if (w.kind === "calendar") { const at = nextOccurrenceAfter(w.recurrence, this.now()); if (at) m.next[n] = at; else delete m.next[n]; }
      if (w.kind === "repository") { const at = await this.head(await this.folder(tenant, m.terms.workspaceId)); if (at) m.commits[n] = at; m.next[n] = this.iso(this.now() + w.everyMinutes * 60_000); }
    }
  }
  private async folder(tenant: string, workspaceId: string): Promise<string> {
    const rows = (await this.institutions.store.readProjection(this.institutions.experts.caller(tenant), { name: "workspaces" })).rows;
    const row = rows.map((r) => r.value as { id?: string; root?: string; path?: string } | null).find((v) => v?.id === workspaceId);
    if (!row) throw new Error("That folder is not open in Workbench");
    return row.root ?? row.path ?? "";
  }

  async manage(input: Input, ctx: HandlerContext) {
    const { record: m, version } = await this.mandate(ctx.tenant, input.mandateId), action = String(input.action);
    if (m.status === "ended") throw new Error("This standing responsibility has ended");
    const owner = async () => this.ownerAllows(ctx.tenant, m.mandateId, ctx.actor.id);
    if (action === "revise") { const now = await this.revise(ctx.tenant, m.mandateId, object(input.terms, "What changes"), ctx.actor.id, words(input.why, "why", 1_000), await owner()); return { mandateId: now.mandateId, status: now.status, revision: now.revision }; }
    if (action === "pause") { if (m.status !== "active") throw new Error("It is not at work"); this.pause(m, "person", "Paused by a person"); }
    else if (action === "resume") { if (m.status !== "paused" || m.paused?.why === "expired" || m.paused?.why === "tokens") throw new Error("Answer what it is waiting for instead"); await this.resume(ctx.tenant, m, await owner()); }
    else if (action === "end") { this.endMandate(m, "Ended by a person"); }
    else throw new Error("Pause, resume, revise or end");
    await this.keep(ctx.tenant, m, version);
    return { mandateId: m.mandateId, status: m.status };
  }
  private pause(m: Mandate, why: NonNullable<Mandate["paused"]>["why"], said: string): void { rest(m, { why, words: said, at: this.iso() }); m.wait = null; }
  private async resume(tenant: string, m: Mandate, leave: Leave): Promise<void> { setToWork(m, leave); m.failures = 0; await this.setNext(tenant, m); }

  async setResource(input: Input, ctx: HandlerContext) {
    const resource = name(input.resource, "A resource"), amount = whole(input.amount, "The amount", 0, 1_000_000), why = words(input.why, "why", 300);
    await this.change<Resources, void>(ctx.tenant, resourcesThread, () => ({ schema: 1, capacity: {} }), (r) => { (r.capacity as Record<string, unknown>)[resource] = { amount, why, by: ctx.actor.id, at: this.iso() }; });
    return { resource, amount };
  }

  async list(tenant: string, input: Input = {}) {
    const ended = input.includeEnded === true ? await this.listed(tenant, ENDED) : [];
    const held = heldOf(await this.work(tenant)), capacity = await this.resources(tenant);
    const mandates = await Promise.all([...(await this.duties(tenant)).map(([id]) => id), ...ended].map(async (id) => (await this.mandate(tenant, id)).record));
    return {
      mandates: await Promise.all(mandates.map(async (m) => {
        const institution = (await this.institutions.read<Institution>(tenant, institutionThread(m.institutionId))).record!, overlaps = m.status === "proposed" ? await this.overlaps(tenant, institution, m.terms) : [], conflicts = m.status === "proposed" ? await this.wouldMeet(tenant, m, overlaps) : [];
        const open = m.episodes.filter((e) => e.status === "open").length, fullHistory = await this.historyOf(tenant, m);
        return { standing: (m.status === "proposed" ? "hypothetical" : "declared") as "hypothetical" | "declared", mandateId: m.mandateId, institutionId: m.institutionId, institution: institution.title, worldRef: institution.worldRef, terms: m.terms, by: m.by, at: m.at, status: m.status, state: m.status !== "active" ? m.status : open ? "working" : m.pending.length ? "held" : "dormant", over: m.over ?? null, paused: m.paused, wait: m.wait, next: Object.values(m.next).sort()[0] ?? null, expiresAt: m.expiresAt, approvedBy: m.approvedBy ?? null, approvedAt: m.approvedAt ?? null, approvedDigest: m.approvedDigest ?? null, used: m.used, allowed: m.allowed, paid: m.paid ?? 0, revision: m.revision ?? 1, history: fullHistory.toReversed(), against: m.against ?? {}, conflicts, completed: m.completed ?? 0, settled: m.settled, stopped: m.stopped, waiting: m.pending.length, dispositions: m.dispositions ?? [], episodes: m.episodes.toReversed().map((e) => ({ ...e, standing: "observed" as const })), overlaps, digest: m.status === "proposed" ? this.digest(m, institution, overlaps, conflicts) : null };
      })),
      resources: Object.entries(capacity).map(([resource, c]) => ({ standing: "declared" as const, usedStanding: "observed" as const, resource, ...c, used: held.get(resource) ?? 0 })),
    };
  }

  // ── what sets a mandate off ──
  async observe(input: Input, ctx: HandlerContext) {
    const source = name(input.source, "source"), type = name(input.type, "type"), eventId = words(input.eventId, "eventId", 200);
    if (source.startsWith("institution:")) throw new Error("How a case ended is reported by Workbench itself");
    const s: Signal = { key: hash({ source, eventId }), source, type, facts: readFacts(input.facts), chain: [], at: this.iso() };
    await this.settle(ctx.tenant, true);
    // While the lists may be wrong nobody can say that no one listens.
    if (!this.#agreed.has(ctx.tenant)) throw new Error("Workbench is still putting its records right. This one was not taken; send it again later");
    if (Object.keys((await this.work(ctx.tenant)).signals).length >= MAX_UNDELIVERED) throw new Error("Earlier events could not be passed on yet. This one was not taken; send it again later");
    // Whoever sent it still has it, and is told to keep it. An event taken in and then dropped would be lost without a word.
    for (const id of await this.listed(ctx.tenant, `${source}\n${type}`)) {
      const { record: m } = await this.mandate(ctx.tenant, id);
      if (full(m) && !m.heard.includes(s.key) && watchOf(m, s)) throw new Error(`${JSON.stringify(m.terms.title)} has ${m.pending.length} events waiting already. This one was not taken; send it again later`);
    }
    // What was reported may be what a duty counts on, whether or not anybody listens for the event itself.
    await this.conflicts.saw(ctx.tenant, s.facts);
    return this.signal(ctx.tenant, s);
  }
  /**
   * Something Workbench saw itself in a team's work: a promise not kept, a check that failed, time or room that ran out. It goes
   * the way of any event, so whoever listens for it opens one case, once. Says whether anybody took it up.
   */
  async sense(tenant: string, institution: Institution, type: "commitment.missed" | "check.failed" | "authority.expired" | "resource.exhausted" | "failure.recurring" | "team.changed" | "team.retired", what: unknown, facts: Facts, chain: readonly string[] = []): Promise<boolean> {
    const s: Signal = { key: hash({ sensed: type, what }), source: `institution:${institution.institutionId}`, type, facts: { ...facts, organization: institution.title.slice(0, 200) }, chain, at: this.iso() };
    const listening = await this.listed(tenant, `${s.source}\n${type}`);
    await this.signal(tenant, s);
    // Taken up only where somebody at work waits for just this. Otherwise a person still has to hear of it.
    for (const id of listening) {
      const { record: m } = await this.mandate(tenant, id);
      if (m.status === "active" && m.expiresAt > s.at && !chain.includes(id) && chain.length < MAX_CHAIN && watchOf(m, s) && (!full(m) || m.heard.includes(s.key))) return true;
    }
    return false;
  }
  /** Kept first, then passed on, then marked as seen, so that a stop in between loses nothing and repeats nothing. */
  private async signal(tenant: string, s: Signal): Promise<{ heardBy: number; repeated: boolean }> {
    if (!(await this.listed(tenant, `${s.source}\n${s.type}`)).length) {
      if (!(await this.institutions.read(tenant, unheardThread(s.key))).record) await this.institutions.write(tenant, unheardThread(s.key), { schema: 1, ...s, heardBy: 0, dispositions: [] }, 0);
      return { heardBy: 0, repeated: false };
    }
    if ((await this.institutions.read(tenant, signalThread(s.key))).record) return { heardBy: 0, repeated: true };
    // One that is still waiting keeps who had it and what was said of each: the same report again does not start it over.
    let waiting = s;
    await this.index(tenant, (w) => { waiting = w.signals[s.key] ??= s; });
    return { heardBy: await this.deliver(tenant, waiting), repeated: false };
  }
  private async deliver(tenant: string, s: Signal): Promise<number> {
    let count = 0, failed: unknown, held = false;
    const had: string[] = [];
    // What earlier attempts said of each team stays said.
    const dispositions: SignalDisposition[] = [...(s.dispositions ?? [])];
    const at = this.iso();
    if (s.ended) {
      const c = (await this.institutions.read<InstitutionCase>(tenant, caseThread(s.ended))).record;
      // It was settled when this was written down. That may have been before a stop, so the record is looked at again.
      const spoiled = s.type === "settled" && (!c || recordedSettlement((await this.institutions.institution(tenant, c.institutionId)).record.manifest, c, this.institutions.cells?.authority?.ledgerTrust).state !== "settled");
      if (spoiled) {
        if (c?.origin?.kind === "mandate") await this.ended(tenant, c, "rejected");
        await this.index(tenant, (w) => { delete w.signals[s.key]; });
        return 0;
      }
      if (c?.origin?.kind === "mandate") {
        const outcome = s.type === "settled" ? "settled" : s.type === "done" ? "done" : s.type === "rejected" ? "rejected" : "stopped";
        const awaitingSettlement = outcome === "done" && recordedSettlement((await this.institutions.institution(tenant, c.institutionId)).record.manifest, c).state === "pending";
        await this.ended(tenant, c, outcome, awaitingSettlement);
      }
    }
    if ((await this.institutions.read(tenant, signalThread(s.key))).record) { await this.index(tenant, (w) => { delete w.signals[s.key]; }); return 0; }
    for (const id of await this.listed(tenant, `${s.source}\n${s.type}`)) try {
      // What a mandate itself set in motion never sets it off again. Every skipped recipient gets an explicit disposition.
      if (s.had?.includes(id)) continue;
      if (s.chain.includes(id)) { dispositions.push({ mandateId: id, outcome: "skipped_cycle", at, reason: "Mandate already appears in event chain" }); continue; }
      if (s.chain.length >= MAX_CHAIN) { dispositions.push({ mandateId: id, outcome: "skipped_depth", at, reason: `Event chain reached maximum depth ${MAX_CHAIN}` }); continue; }
      const { record: m, version } = await this.mandate(tenant, id);
      if (m.status !== "active") { dispositions.push({ mandateId: id, outcome: "skipped_inactive", at, reason: `Mandate status is ${m.status}` }); continue; }
      if (m.heard.includes(s.key)) { dispositions.push({ mandateId: id, outcome: "skipped_duplicate", at, reason: "Signal key already heard by mandate" }); continue; }
      const watch = watchOf(m, s);
      // Full: it stays in the queue until there is a place. Until then the team it came from starts nothing new (`evaluate`).
      if (watch && !this.hold(m, { key: s.key, why: `${s.type} from ${s.source.startsWith("institution:") ? s.facts.organization ?? "another team" : s.source}`, facts: s.facts, chain: s.chain, since: s.at })) { held = true; continue; }
      m.heard = [...m.heard, s.key].slice(-KEEP_HEARD);
      await this.keep(tenant, m, version);
      // Said only once the duty has it on record.
      if (watch) { count++; dispositions.push({ mandateId: id, outcome: "queued", at }); }
      else { dispositions.push({ mandateId: id, outcome: "skipped_no_match", at, reason: "Watch condition did not match event facts" }); }
      had.push(id);
    } catch (error) { failed = error; }
    // It stays queued until everyone has it, with who had it: a mandate remembers only the last names it heard.
    const said = [...new Map(dispositions.map((d) => [`${d.mandateId}\n${d.outcome}`, d])).values()];
    if ((failed !== undefined || held) && (had.length || said.length)) await this.index(tenant, (w) => { const kept = w.signals[s.key]; if (kept) w.signals[s.key] = { ...kept, had: [...(kept.had ?? []), ...had], dispositions: said }; });
    if (failed !== undefined) throw failed;
    if (held) return count;
    await this.institutions.write(tenant, signalThread(s.key), { schema: 1, ...s, heardBy: said.filter((d) => d.outcome === "queued").length, dispositions: said }, 0);
    await this.index(tenant, (w) => { delete w.signals[s.key]; });
    return count;
  }
  /** Read the durable delivery and per-mandate disposition record for an accepted signal key (NERV-2). */
  async signalRecord(tenant: string, key: string): Promise<(Signal & { readonly heardBy: number; readonly dispositions?: readonly SignalDisposition[] }) | undefined> {
    type Kept = Signal & { readonly heardBy: number };
    return (await this.institutions.read<Kept>(tenant, signalThread(key))).record ?? (await this.institutions.read<Kept>(tenant, unheardThread(key))).record;
  }
  /** What cannot start yet waits, each with its own facts. False when there is no place for one more. */
  private hold(m: Mandate, p: Pending): boolean {
    if (m.pending.some((x) => x.key === p.key)) return true;
    if (full(m)) return false;
    m.pending.push(p);
    return true;
  }

  /** A case moved. That it ended is written down in the same change that takes it off the list, so nobody misses it. */
  async moved(record: Institution, c: InstitutionCase, ctx: HandlerContext): Promise<void> {
    // What Experts asked for is read before the case leaves the list: after a stop in between it is read again, by its name.
    let lost = false;
    const taken = async (what: string, fn: () => Promise<unknown>) => { let done = false; await this.alone(ctx.tenant, what, async () => { await fn(); done = true; }); lost ||= !done; };
    for (const [step, s] of Object.entries(c.steps)) if (s.offer) await taken(`${c.caseId}/${step}`, () => this.changes.take(ctx.tenant, record, c, step));
    for (const [stage, run] of Object.entries(c.runs)) if (run.offer) await taken(`${c.caseId}/stage:${stage}`, () => this.changes.takeCoordinator(ctx.tenant, record, c, stage, run.offer!));
    const failed = c.status === "stopped" && !c.closed ? Object.entries(c.steps).filter(([, s]) => s.verdict === "fails").map(([id]) => id) : [];
    if (failed.length) await taken(c.caseId, () => this.sense(ctx.tenant, record, "check.failed", { case: c.caseId, runs: c.runs, failed }, { ...few(c.facts), case: c.caseId, step: failed.join(", ").slice(0, 200) }, chainOf(c)));
    // Nothing is counted, told or started from a settled record that was changed.
    const settlement = recordedSettlement(record.manifest, c, this.institutions.cells?.authority?.ledgerTrust).state;
    const settledNow = c.status === "done" && settlement === "settled";
    const awaitingSettlement = c.status === "done" && settlement === "pending";
    const settlementRejected = settlement === "rejected";
    const over = (c.status === "done" && !awaitingSettlement) || c.closed === true;
    const ended = over || c.status === "stopped" || awaitingSettlement;
    const moving = !ended && (Object.values(c.steps).some((s) => s.status === "working") || Object.values(c.runs).some((r) => r.out));
    const type = settledNow ? "settled" : settlementRejected ? "rejected" : c.status === "done" ? "done" : "stopped";
    const source = `institution:${record.institutionId}`, told = c.origin?.kind === "mandate" || (ended && (await this.listed(ctx.tenant, `${source}\n${type}`)).length > 0);
    // Before it leaves the list, so that a stop in between has it looked at again.
    if (c.status === "done" || c.closed === true) await this.institutions.cells?.over(c);
    const facts: Facts = { ...few(c.facts), organization: record.title.slice(0, 200), case: c.caseId };
    const signal: Signal = { key: hash({ caseId: c.caseId, status: c.closed ? "closed" : c.status, type, runs: c.runs, steps: c.steps }), source, type, facts, chain: chainOf(c), at: this.iso(), ended: c.caseId };
    const next = ended ? undefined : deadlines(record, c).filter((d) => !c.steps[d.step]!.late).map((d) => d.at).sort()[0], overdue = !ended && Object.values(c.steps).some((s) => s.late && !s.told && s.status === "working");
    const remotes = Object.entries(c.runs).flatMap(([n, run]) => (run.cell && !c.permits?.[sendKey(n, run.try)]?.held?.found ? [{ host: run.cell.slice("cell:".length), requestId: `${c.caseId}:${n}:${run.try}` }] : []));
    const queued = await this.index(ctx.tenant, (work) => {
      const old = work.open[c.caseId];
      // Whoever opened it, a case goes on by itself. `auto` says that nobody here opened it, or that another team has part of it.
      // Kept on the list until it was taken in, so that it is read again (`recheck`).
      if (over && !lost) delete work.open[c.caseId]; else {
        const { remote: _oldRemote, ...base } = timeless(old ?? entryOf(c));
        work.open[c.caseId] = { ...base, status: c.status, settlement, moving, confirmed: true as const, auto: c.origin !== undefined || Object.values(c.runs).some((r) => r.elsewhere === true), ...(remotes.length ? { remote: remotes } : {}), ...(next ? { late: next } : {}), ...(overdue ? { overdue: true as const } : {}) };
      }
      if (!ended || !told || !old || (old.status === c.status && (old.settlement ?? "none") === settlement)) return false;
      work.signals[signal.key] = signal;
      return true;
    });
    if (queued) await this.alone(ctx.tenant, c.caseId, () => this.deliver(ctx.tenant, signal));
    // Now and then, by the name of the case, so that it costs the same however many teams there are.
    if (over && parseInt(hash(c.caseId).slice(0, 4), 16) % LOOK_BACK === 0) await this.alone(ctx.tenant, c.caseId, () => this.review(ctx.tenant, record.institutionId));
  }
  private async ended(tenant: string, c: InstitutionCase, outcome: "settled" | "done" | "stopped" | "rejected", awaitingSettlement = false): Promise<void> {
    const { record: m, version } = await this.mandate(tenant, c.origin!.id), e = m.episodes.find((x) => x.caseId === c.caseId);
    if (!e || (e.status !== "open" && e.status !== "done")) return;
    if (e.status === "done" && outcome === "done" && Boolean(e.awaitingSettlement) === awaitingSettlement) return;
    const wasDone = e.status === "done";
    m.used += Math.max(0, tokensOf(c) - e.tokens); e.tokens = tokensOf(c); e.status = outcome; e.endedAt = this.iso();
    if (outcome === "done" && awaitingSettlement) e.awaitingSettlement = true;
    else delete e.awaitingSettlement;
    if (outcome === "done") {
      if (!wasDone) m.completed = (m.completed ?? 0) + 1;
    } else if (outcome === "settled") {
      if (wasDone && (m.completed ?? 0) > 0) m.completed = (m.completed ?? 0) - 1;
      m.settled++; m.failures = 0;
    } else {
      if (wasDone && (m.completed ?? 0) > 0) m.completed = (m.completed ?? 0) - 1;
      m.stopped++; m.failures++;
    }
    if (m.status === "active" && (outcome === "stopped" || outcome === "rejected") && m.failures >= m.terms.failuresBeforePause) this.pause(m, "failures", `${m.failures} cases in a row did not pass. The last: ${c.reason}`.slice(0, 600));
    else if (m.status === "active" && m.used >= m.allowed) this.pause(m, "tokens", `${m.used} of ${m.allowed} tokens are used`);
    if (m.terms.endWhen && m.status !== "ended" && compare(parseCondition(m.terms.endWhen)!, { ...c.facts, completed: m.completed ?? 0, settled: m.settled, stopped: m.stopped, cases: m.settled + m.stopped + (m.completed ?? 0), used: m.used, paid: m.paid ?? 0 }) === true) { this.endMandate(m, `It was to end when ${m.terms.endWhen}, and that is so`); }
    // Told before it is written down, under a name that stays the same: a stop in between tells it again, and it is heard once.
    if (m.status === "paused" && ["failures", "tokens"].includes(m.paused!.why)) await this.sense(tenant, (await this.institutions.institution(tenant, m.institutionId)).record, m.paused!.why === "failures" ? "failure.recurring" : "resource.exhausted", { duty: m.mandateId, case: c.caseId, runs: c.runs }, { duty: m.mandateId, case: c.caseId, ...(m.paused!.why === "tokens" ? { resource: "tokens" } : { failures: m.failures }) }, chainOf(c));
    await this.keep(tenant, m, version);
  }
  /**
   * Whether what allowed a case still allows its next step. Asked before every step that is started, and nowhere else. Work
   * already given out is waited for: what it brings is kept, and nothing follows from it until a person says so.
   */
  async mayGo(tenant: string, c: InstitutionCase): Promise<InstitutionCase["held"]> {
    const id = mandateIdOfCase(c);
    const m = id ? (await this.institutions.read<Mandate>(tenant, mandateThread(id))).record : undefined;
    if (!m) return undefined;
    const now = this.iso(), revision = m.revision ?? 1, held = (why: NonNullable<InstitutionCase["held"]>["why"], said: string) => ({ why, words: said, at: c.held?.why === why ? c.held.at : now });
    // Its next steps go by the words in force now. What was written before stays in the history of the duty.
    if (c.origin!.kind === "mandate") this.applyCaseTerms(c, m);
    const name = JSON.stringify(m.terms.title), pays = paymentOf(c.facts);
    // What was allowed for one reason is not allowed for another: each stands until it is answered itself.
    const over = m.status === "ended" ? held("ended", `${name} has ended${m.over ? `: ${m.over}` : ""}`) : m.expiresAt <= now ? held("expired", `The time given for ${name} has run out`) : undefined;
    const asks = c.origin!.kind === "mandate" && m.terms.intervene && compare(parseCondition(m.terms.intervene)!, factsOf(c)) === true ? held("asks", `You asked to be asked when ${m.terms.intervene}`) : undefined;
    // Of every case under the duty, its own or one that another team does for it.
    const more = await this.uncounted(tenant, m, (await this.root(tenant, c))?.record ?? c, c);
    // Going on counts what it came to pay since (`payLate`), so whoever is asked is told of it here.
    for (const reason of [over, asks]) if (reason && !(await this.fresh(tenant, c, holdKey(reason.why, m, c)))) return withPayment(reason, more);
    const late = more ? { ...held("payment", `It is to pay ${pays}, and that was not counted when it started`), pays: more } : undefined;
    return late; // allowing it enters it for this case, so there is nothing else to look up
  }
  /** What the next piece of work for a case goes by, or why none may be given out. Undefined: no duty stands behind it. */
  async dispatch(tenant: string, caseId: string, mandateId: string): Promise<Dispatch | undefined> {
    const c = (await this.institutions.read<InstitutionCase>(tenant, caseThread(caseId))).record;
    const id = c && mandateIdOfCase(c);
    if (!c || !id || id !== mandateId) return undefined;
    if (c.closed) return { refused: "This case was closed. Nothing more is done for it" };
    const held = await this.mayGo(tenant, c);
    if (held) return { refused: `${held.words}. No further step is started until a person allows it` };
    const m = (await this.mandate(tenant, id)).record;
    return { direction: m.terms.direction, doneWhen: m.terms.doneWhen, ...(m.terms.evidence ? { evidence: m.terms.evidence } : {}), ...(m.terms.workspaceId ? { workspaceId: m.terms.workspaceId } : {}) };
  }
  private async root(tenant: string, c: InstitutionCase): Promise<{ record: InstitutionCase; version: number } | undefined> {
    let at: InstitutionCase = c, version = -1;
    for (let n = 0; n < MAX_CHAIN && at.origin?.kind === "institution"; n++) { const up = await this.institutions.read<InstitutionCase>(tenant, caseThread(at.origin.id)); if (!up.record) break; at = up.record; version = up.version; }
    return at === c ? undefined : { record: at, version };
  }
  private async fresh(tenant: string, c: InstitutionCase, key: string): Promise<boolean> {
    const ok = (f: InstitutionCase["fresh"]) => f?.for === key || f?.also?.includes(key) === true;
    return ok(c.fresh) || ok((await this.root(tenant, c))?.record.fresh);
  }
  /** Goes on with what was held, now that a person allowed it again. */
  private async release(tenant: string, ctx: HandlerContext, only?: string): Promise<void> {
    for (const [id, open] of Object.entries((await this.work(tenant)).open)) {
      if (open.status !== "waiting" || (only && id !== only)) continue;
      await this.alone(tenant, id, async () => { const got = await this.institutions.read<InstitutionCase>(tenant, caseThread(id)); if (got.record?.held) await this.institutions.advance((await this.institutions.institution(tenant, open.institutionId)).record, got.record, got.version, ctx); });
    }
  }
  /** A person wants a stopped case tried again. What they allowed still holds: it needs its place, its room and its tokens back. */
  async again(tenant: string, c: InstitutionCase, actorId: string): Promise<void> {
    await this.settle(tenant);
    const { record: m, version } = await this.mandate(tenant, c.origin!.id), e = m.episodes.find((x) => x.caseId === c.caseId);
    if (e?.status === "open") return;
    if (m.status === "ended" || m.expiresAt <= this.iso()) throw new Error(`${JSON.stringify(m.terms.title)} has ended, and nothing more is done under it. Open a case yourself instead`);
    const holder = (await this.institutions.institution(tenant, m.institutionId)).record;
    // While the duty rests, work under it begins again only as the duty itself would.
    if (m.status === "active") this.ownerOf(holder, m.terms); else ownerLeave(holder, m.terms, actorId);
    if (m.episodes.filter((x) => x.status === "open").length >= m.terms.limits.open) throw new Error(`${JSON.stringify(m.terms.title)} has as many cases open as you allowed. Try this one again when one of them has ended`);
    if ((await this.spent(tenant, m)) >= m.allowed) throw new Error(`The tokens you allowed for ${JSON.stringify(m.terms.title)} are used up. Allow more first`);
    if (!(await this.room(tenant, m, new Map()))) throw new Error(`${m.wait!.resource} is not free now. Try again when it is`);
    if (e) { e.status = "open"; delete e.endedAt; m.stopped--; }
    else m.episodes.push({ caseId: c.caseId, why: "A person wanted it tried again", at: this.iso(), status: "open", tokens: tokensOf(c) });
    await this.keep(tenant, m, version);
    // Running from here on, with its room taken, so that how this try ends is seen as an end of its own.
    await this.index(tenant, (w) => { w.open[c.caseId] = { ...(w.open[c.caseId] ?? { ...entryOf(c), auto: true, ...(m.terms.claims.length ? { claims: m.terms.claims } : {}) }), status: "running", moving: true }; });
  }
  /** Asked before any work of a case (including delegated child cases) is given out, so no branch bypasses the mandate ceiling. */
  async usedUp(tenant: string, c: InstitutionCase): Promise<boolean> {
    const id = mandateIdOfCase(c);
    if (!id) return false;
    const { record: m } = await this.mandate(tenant, id);
    return (await this.spent(tenant, m, c)) >= m.allowed;
  }
  /** Owning standing mandate and root mandate case ID for a case or its delegated descendant (NERV-2). */
  async mandateOwnerOf(tenant: string, c: InstitutionCase): Promise<{ readonly mandateId: string; readonly caseId: string } | undefined> {
    const mandateId = mandateIdOfCase(c);
    if (!mandateId) return undefined;
    const root = await this.root(tenant, c);
    return { mandateId, caseId: root?.record.caseId ?? c.caseId };
  }
  /** Live mandate spending allowance for an Expert assignment (including delegated and concurrent children) checked before every model dispatch. */
  async tokenAllowance(tenant: string, assignmentId: string): Promise<{
    readonly mandateId: string;
    readonly caseId: string;
    readonly allowed: number;
    readonly closedUsed: number;
    readonly closedCaseIds: ReadonlySet<string>;
  } | undefined> {
    const state = await this.institutions.experts.state(tenant);
    const ref = state.assignments[assignmentId]?.execution.mandate;
    if (!ref) return undefined;
    const m = (await this.institutions.read<Mandate>(tenant, mandateThread(ref.mandateId))).record;
    if (!m) return undefined;
    const closedCaseIds = new Set(m.episodes.filter((e) => e.status !== "open").map((e) => e.caseId));
    return { mandateId: m.mandateId, caseId: ref.caseId, allowed: m.allowed, closedUsed: m.used, closedCaseIds };
  }
  /** What a mandate has used so far, combining closed episodes, open case tokens, and live in-flight billing reservations. */
  private async spent(tenant: string, m: Mandate, now?: InstitutionCase): Promise<number> {
    const open = await Promise.all(m.episodes.filter((e) => e.status === "open").map(async (e) => { const c = now?.caseId === e.caseId ? now : (await this.institutions.read<InstitutionCase>(tenant, caseThread(e.caseId))).record; return c ? Math.max(0, tokensOf(c) - e.tokens) : 0; }));
    const openCaseTokens = open.reduce((a, b) => a + b, 0);
    let billedLive = 0;
    const svc = this.institutions.experts.service;
    if (svc && typeof svc.readSharedState === "function") {
      try {
        const { state: billing } = await readBillingState(svc, this.institutions.experts.caller(tenant));
        const closedCaseIds = new Set(m.episodes.filter((e) => e.status !== "open").map((e) => e.caseId));
        billedLive = mandateBookedTokens(billing, m.mandateId, closedCaseIds);
      } catch { /* billing thread unavailable in minimal test doubles */ }
    }
    return m.used + Math.max(openCaseTokens, billedLive);
  }
  /** Cases a team or a program is on right now, which closing Workbench would stop until it is started again. */
  async atWork(tenant: string): Promise<number> { return Object.values((await this.work(tenant)).open).filter((c) => c.moving).length; }
  /** Cases nobody has finished, by name. */
  async openCases(tenant: string, cell?: string): Promise<ReadonlySet<string>> { return new Set(Object.entries((await this.work(tenant)).open).flatMap(([id, c]) => (cell === undefined || c.cell === cell ? [id] : []))); }
  async retired(tenant: string, institutionId: string): Promise<void> {
    const work = await this.work(tenant);
    if (Object.values(work.open).some((c) => c.institutionId === institutionId && c.auto && c.status !== "stopped")) throw new Error("Work nobody here opened is still going on. Finish it or close it first");
    for (const [id, entry] of await this.duties(tenant)) if (entry.institutionId === institutionId) await this.end(tenant, id, "Its team was retired");
  }
  /** Teams that give work to this one hear that it changed. One that is gone leaves their step with nobody. */
  async told(tenant: string, record: Institution, type: "team.changed" | "team.retired"): Promise<void> {
    await this.sense(tenant, record, type, { team: record.institutionId, revision: record.revision, status: record.status }, { team: record.institutionId, revision: record.revision });
    if (type === "team.retired") for (const id of await this.listed(tenant, `gives\n${record.institutionId}`)) await this.alone(tenant, id, async () => {
      const { record: asks } = await this.institutions.institution(tenant, id), role = bindingsOf(asks).find((b) => b.substrate === "institution" && b.participant === record.institutionId)?.role;
      if (role && asks.status === "active") await this.conflicts.raise(tenant, { class: "missing-owner", between: [{ kind: "team", id, title: asks.title, institution: asks.title }], subject: role, because: `${record.title} held ${role} for ${asks.title}, and is no longer at work`, evidence: [id, record.institutionId] });
    });
  }
  /** Whether a duty of this team that is in force allows it this. */
  async lets(tenant: string, institutionId: string, what: Allow): Promise<boolean> {
    for (const id of await this.listed(tenant, `of\n${institutionId}`)) { const m = (await this.institutions.read<Mandate>(tenant, mandateThread(id))).record; if (m?.status === "active" && m.expiresAt > this.iso() && m.terms.allows?.includes(what)) return true; }
    return false;
  }
  /** Which teams give work to which, and what a team can be asked for, by name, as its approved model and its holders say. */
  async tied(tenant: string, record: Institution, on: boolean, was: readonly string[] = []): Promise<void> {
    const gives = on ? bindingsOf(record).filter((b) => b.substrate === "institution").map((b) => b.participant) : [];
    for (const id of new Set([...gives, ...was].filter((x) => x !== "any"))) await this.enlist(tenant, `gives\n${id}`, record.institutionId, gives.includes(id));
    for (const what of new Set(record.manifest.interactions.flatMap((i) => (i.resource ? [i.resource.toLowerCase()] : [])))) await this.enlist(tenant, canKey(what, shardOf(record.institutionId) % CAN_SHARDS), record.institutionId, on && !record.temporary);
  }
  async able(tenant: string, what: string): Promise<string[]> { return (await Promise.all(Array.from({ length: CAN_SHARDS }, (_, n) => this.listed(tenant, canKey(what.toLowerCase(), n))))).flat(); }

  // ── the loop's turn ──
  /** Does what is due. With nothing due it reads one record and writes none. */
  async evaluate(tenant: string, onPickup?: () => void): Promise<void> {
    const { signals, ...seen } = await this.work(tenant), look = (w: Pick<Work, "open" | "due" | "nextDue" | "ready" | "ends">, now: string) => {
      const legacyShards = Object.entries(w.due).flatMap(([s, at]) => (at <= now ? [s] : []));
      return {
        cases: Object.entries(w.open).filter(([, c]) => c.moving || (c.late !== undefined && c.late <= now)),
        legacyShards,
        hasDueShard: Boolean(w.nextDue && w.nextDue <= now) || legacyShards.length > 0,
        readyIds: Object.entries(w.ready ?? {}).flatMap(([id, at]) => (at <= now ? [id] : [])),
        over: Object.entries(w.ends ?? {}).flatMap(([id, at]) => (at <= now ? [id] : [])),
      };
    };
    const first = look(seen, this.iso());
    if (this.#agreed.has(tenant) && !first.cases.length && !first.hasDueShard && !first.readyIds.length && !first.over.length && !Object.keys(signals).length && !Object.values(seen.matters ?? {}).some((k) => k !== "change")) return;
    await this.institutions.exclusive(async () => {
      await this.settle(tenant);
      // Read again: what was just set right or passed on counts in this turn already.
      const work = await this.work(tenant), now = this.iso(), { cases, legacyShards, readyIds, over } = look(work, now);
      for (const id of over) await this.alone(tenant, id, () => this.institutions.dissolve(tenant, id, "Its time was over", asPerson(tenant, "system")));
      const dueIndexShards = work.nextDue && work.nextDue <= now
        ? Object.entries((await this.institutions.read<DueIndex>(tenant, dueThread)).record?.shards ?? {}).flatMap(([s, at]) => (at <= now ? [s] : []))
        : [];
      const shards = [...new Set([...legacyShards, ...dueIndexShards])];
      const due = shards.length ? (await this.duties(tenant, shards)).filter(([, m]) => m.status === "active" && m.dueAt !== null && m.dueAt <= now) : [];
      const dueIds = new Set([...due.map(([id]) => id), ...readyIds]);
      onPickup?.();
      for (const [caseId, open] of cases) await this.alone(tenant, caseId, () => this.push(tenant, caseId, open));
      // Ends that cannot be passed on yet pile up, so the teams they come from start nothing more. Others go on, and so does whoever is full itself: only its work makes room.
      const stuck = new Set(Object.values((await this.work(tenant)).signals).map((s) => s.source));
      const ready: Mandate[] = [];
      for (const id of dueIds) await this.alone(tenant, id, async () => { const m = await this.look(tenant, id); if (m && (full(m) || !stuck.has(`institution:${m.institutionId}`))) ready.push(m); });
      // Who goes first is settled once for everything that is ready, so that nobody takes what another was promised.
      const ahead = (x: Mandate, y: Mandate): number => Number(x.terms.claims.some((c) => y.terms.claims.some((d) => d.resource === c.resource) && goesAhead(x, y.mandateId, resourceScope(c.resource))));
      ready.sort((a, b) => Number(b.mandateId in (a.against ?? {})) - Number(a.mandateId in (b.against ?? {})) || ahead(b, a) - ahead(a, b) || b.terms.priority - a.terms.priority || a.pending[0]!.since.localeCompare(b.pending[0]!.since) || a.mandateId.localeCompare(b.mandateId));
      const promised = new Map<string, Mandate[]>();
      for (const m of ready) await this.alone(tenant, m.mandateId, () => this.begin(tenant, m.mandateId, promised));
    });
  }
  private async push(tenant: string, caseId: string, open: OpenCase): Promise<void> {
    const got = await this.institutions.read<InstitutionCase>(tenant, caseThread(caseId)), there = await this.institutions.institution(tenant, open.institutionId);
    if (!got.record || there.record.status !== "active") return;
    const kept = canonicalJson(got.record), ctx = asPerson(tenant, open.by), unwanted = await this.unwanted(tenant, open);
    if (unwanted) return this.close(tenant, caseId, unwanted, ctx);
    const c = got.record;
    // A promise that was not kept is told once, and before it is marked, so that a stop in between loses nothing.
    for (const d of deadlines(there.record, c)) if (d.at <= this.iso() && !c.steps[d.step]!.late) {
      const heard = await this.sense(tenant, there.record, "commitment.missed", { case: caseId, step: d.step, at: d.at }, { ...few(c.facts), case: caseId, step: d.step, due: d.at }, chainOf(c));
      c.steps[d.step] = { ...c.steps[d.step]!, late: d.at, ...(heard ? { told: true as const } : {}) };
    }
    if (open.moving) return this.institutions.advance(there.record, c, got.version, ctx, kept);
    // Nothing in it is under way: it waits for a person. Only that it is late is written down.
    if (canonicalJson(c) !== kept) await this.institutions.write(tenant, caseThread(caseId), c, got.version);
    await this.moved(there.record, c, ctx);
  }
  /** Reads what a mandate watches. Returns it when something should start. */
  private async look(tenant: string, id: string): Promise<Mandate | null> {
    const { record: m, version } = await this.mandate(tenant, id), before = canonicalJson(m), now = this.iso();
    if (m.expiresAt <= now) this.pause(m, "expired", "The time you gave this has run out");
    else for (const [n, at] of Object.entries(m.next)) {
      if (at > now) continue;
      const w = m.terms.watches[Number(n)]!;
      if (w.kind === "calendar") {
        // However long Workbench was off, what was missed is done once.
        if (!this.hold(m, { key: `${n}:${at}`, why: `It was due at ${at.slice(0, 16).replace("T", " ")} UTC`, facts: {}, chain: [], since: at })) continue;
        const next = nextOccurrenceAfter(w.recurrence, this.now()); if (next) m.next[n] = next; else delete m.next[n];
      } else if (w.kind === "repository") {
        const commit = await this.head(await this.folder(tenant, m.terms.workspaceId));
        if (commit && commit !== m.commits[n]) { if (!this.hold(m, { key: `${n}:${commit}`, why: `New commit ${commit.slice(0, 10)}`, facts: { commit }, chain: [], since: now })) continue; m.commits[n] = commit; }
        m.next[n] = this.iso(this.now() + w.everyMinutes * 60_000);
      }
    }
    if (m.paused?.why === "expired" && canonicalJson(m) !== before) await this.sense(tenant, (await this.institutions.institution(tenant, m.institutionId)).record, "authority.expired", { duty: id, until: m.expiresAt }, { duty: id }, [id]);
    if (canonicalJson(m) !== before) await this.keep(tenant, m, version);
    return m.status === "active" && m.pending.length ? m : null;
  }
  private async begin(tenant: string, id: string, promised: Map<string, Mandate[]>): Promise<void> {
    for (;;) {
      const { record: m, version } = await this.mandate(tenant, id), p = m.pending[0], today = this.iso().slice(0, 10), before = canonicalJson(m);
      if (!p || m.status !== "active") return;
      const caseId = `case-${hash({ mandate: id, key: p.key })}`, known = m.episodes.some((e) => e.caseId === caseId);
      const save = async () => { if (canonicalJson(m) !== before) await this.keep(tenant, m, version); };
      if (m.opened.day !== today) m.opened = { day: today, count: 0 };
      const { record: institution, version: at } = await this.institutions.institution(tenant, m.institutionId);
      // Its name settles whether this was done before, however long ago that was.
      const earlier = (await this.institutions.read<InstitutionCase>(tenant, caseThread(caseId))).record;
      if (earlier && (earlier.status === "done" || earlier.status === "stopped")) { this.recordDisposition(m, { key: p.key, why: p.why, outcome: "already_resolved", at: this.iso(), caseId }); m.pending = m.pending.filter((x) => x.key !== p.key); await save(); continue; }
      // Stopped after the episode was written and before anything was set aside for it: the room is looked for again.
      const unreserved = known && !(await this.work(tenant)).open[caseId] && !earlier;
      if (!known) {
        const facts = { ...m.terms.facts, ...p.facts }, no = await this.bar(tenant, m, facts), pays = paymentOf(facts);
        if (no?.why === "rest" || no?.why === "limit") return save();
        try { this.ownerOf(institution, m.terms); } catch (error) { this.pause(m, "owner", (error as Error).message); return save(); }
        if (no?.why === "tokens") { this.pause(m, "tokens", no.words); return save(); }
        // What is already going may still need as much as the largest so far. This one waits until that is known.
        if (no?.why === "later") return save();
        // A stop came before these terms were compared with the others, or the duty is older than that.
        if (m.checked !== (m.revision ?? 1)) { await save(); await this.check(tenant, id); continue; }
        if (no?.why === "payment") { this.pause(m, "payment", no.words); return save(); }
        const waited = m.wait?.at;
        if (!(await this.room(tenant, m, promised))) {
          if (m.wait!.at !== waited && ["too-little", "contested"].includes(m.wait!.kind)) await this.sense(tenant, institution, "resource.exhausted", { duty: id, resource: m.wait!.resource, work: p.key }, { duty: id, resource: m.wait!.resource }, [id]);
          return save();
        }
        // Written down before it is opened: after a stop the same case is found again by its name.
        m.wait = null; m.opened.count++;
        this.counted(m, { caseId, why: p.why, at: this.iso(), status: "open", tokens: 0, ...(pays ? { paid: pays } : {}) });
        await this.institutions.write(tenant, mandateThread(id), m, version);
      } else if (unreserved && m.terms.claims.length && !(await this.room(tenant, m, promised))) return save();
      await this.index(tenant, (w) => { w.open[caseId] ??= { institutionId: m.institutionId, status: "running", moving: true, auto: true, by: m.by, mandateId: id, ...(m.terms.claims.length ? { claims: m.terms.claims } : {}) }; });
      await this.institutions.open(institution, at, {
        facts: { ...m.terms.facts, ...p.facts }, doneWhen: m.terms.doneWhen, evidence: m.terms.evidence, workspaceId: m.terms.workspaceId, caseId, origin: { kind: "mandate", id, chain: [...p.chain, id] }, duty: m.revision ?? 1,
        text: `${m.terms.direction}${WHY_NOW}${p.why}`,
        ...(m.terms.claims.length ? { claims: m.terms.claims } : {}),
      }, asPerson(tenant, m.by));
      const after = await this.mandate(tenant, id);
      this.recordDisposition(after.record, { key: p.key, why: p.why, outcome: "opened", at: this.iso(), caseId });
      after.record.pending = after.record.pending.filter((x) => x.key !== p.key);
      await this.keep(tenant, after.record, after.version);
    }
  }
  /** Whether what this needs is free. When it is not, says why, so that a person is asked only what nobody has settled yet. */
  private async room(tenant: string, m: Mandate, promised: Map<string, Mandate[]>): Promise<boolean> {
    const against = Object.entries(m.against ?? {});
    if (!m.terms.claims.length && !against.length) return true;
    const capacity = await this.resources(tenant), work = await this.work(tenant), held = heldOf(work);
    // Two that undo each other's work are never at it together, and a new one waits while nobody has said who goes first.
    for (const [rival, a] of against) {
      if (a.how === "behind" && !Object.values(work.open).some((c) => c.mandateId === rival && c.status !== "stopped")) continue;
      const kind = a.how === "open" ? "conflict" as const : "behind" as const;
      if (m.wait?.kind !== kind || m.wait.others[0] !== rival) m.wait = { kind, resource: a.subject, amount: 0, others: [rival], at: this.iso() };
      return false;
    }
    const block = (kind: NonNullable<Mandate["wait"]>["kind"], claim: Claim, others: readonly string[]): false => {
      if (m.wait?.kind !== kind || m.wait.resource !== claim.resource || canonicalJson(m.wait.others) !== canonicalJson(others)) m.wait = { kind, resource: claim.resource, amount: claim.amount, others, at: this.iso() };
      promised.set(claim.resource, [...(promised.get(claim.resource) ?? []), m]);
      return false;
    };
    for (const claim of m.terms.claims) {
      const have = capacity[claim.resource], ahead = promised.get(claim.resource) ?? [];
      if (!have) return block("unset", claim, []);
      if (claim.amount > have.amount) return block("too-little", claim, []);
      const asked = ahead.filter((a) => a.wait?.kind !== "too-little" && a.wait?.kind !== "unset");
      if (!asked.length && (held.get(claim.resource) ?? 0) + claim.amount <= have.amount) continue;
      const holders = [...new Set([...Object.values(work.open).filter((c) => c.claims?.some((x) => x.resource === claim.resource)).flatMap((c) => (c.mandateId && c.mandateId !== m.mandateId ? [c.mandateId] : [])), ...asked.map((a) => a.mandateId)])].sort();
      const rivals = await Promise.all(holders.map(async (h) => (await this.mandate(tenant, h)).record));
      // Settled already by a priority or by an earlier answer: it simply waits its turn.
      const open = rivals.filter((r) => r.terms.priority === m.terms.priority && !goesAhead(m, r.mandateId, resourceScope(claim.resource)) && !goesAhead(r, m.mandateId, resourceScope(claim.resource))).map((r) => r.mandateId);
      return block(open.length ? "contested" : "behind", claim, open);
    }
    return true;
  }

  // ── what a person owes an answer ──
  async attention(tenant: string): Promise<{ readonly items: readonly AttentionItem[] }> { return { items: together(await this.owed(tenant)).sort((a, b) => a.at.localeCompare(b.at)) }; }
  /** Every matter by itself, before those that are just alike are put together. */
  private async owed(tenant: string): Promise<AttentionItem[]> {
    const work = await this.work(tenant), items: AttentionItem[] = [], known = new Map<string, Institution>();
    const at = async (id: string): Promise<Institution> => known.get(id) ?? (known.set(id, (await this.institutions.institution(tenant, id)).record), known.get(id)!);
    for (const [caseId, open] of Object.entries(work.open)) {
      if (open.status !== "waiting" && open.status !== "stopped" && !open.overdue) continue;
      const c = (await this.institutions.read<InstitutionCase>(tenant, caseThread(caseId))).record, institution = await at(open.institutionId);
      if (!c || institution.status !== "active") continue;
      const mId = c.held ? mandateIdOfCase(c) : undefined, m = mId ? (await this.institutions.read<Mandate>(tenant, mandateThread(mId))).record : undefined;
      const key = m && c.held ? holdKey(c.held.why, m, c) : undefined;
      items.push(...caseItems(institution, c, c.held ? await this.answerable(tenant, c, institution) : undefined, key));
    }
    const mandates = new Map<string, Mandate>(), asking: Mandate[] = [];
    for (const id of Object.keys(work.asks)) {
      const m = (await this.mandate(tenant, id)).record;
      asking.push(m); mandates.set(id, m);
      for (const other of m.wait?.others ?? []) if (!mandates.has(other)) mandates.set(other, (await this.mandate(tenant, other)).record);
    }
    const capacity = await this.resources(tenant);
    const contestedByResource = new Map<string, Mandate[]>();
    for (const m of asking) {
      if (m.status === "active" && m.wait?.kind === "contested") {
        const list = contestedByResource.get(m.wait.resource) ?? [];
        list.push(m);
        contestedByResource.set(m.wait.resource, list);
        continue;
      }
      const i = await at(m.institutionId), rivals = await Promise.all((m.wait?.others ?? []).map(async (o) => ({ i: await at(mandates.get(o)!.institutionId), role: mandates.get(o)!.terms.owner }))), teams = [i, ...rivals.map((r) => r.i)];
      const fallbackBinding = bindingsOf(i).find((b) => b.role === m.terms.owner);
      const fallbackDecider = { institution: i.title, institutionId: i.institutionId, role: m.terms.owner, holder: fallbackBinding?.participant ?? "", ...(fallbackBinding?.actorId ? { actorId: fallbackBinding.actorId } : {}) };
      const item = mandateItem(m, i, mandates, capacity, m.status === "active" && m.wait ? await this.conflicts.decider(tenant, teams, m.wait.resource, [{ i, role: m.terms.owner }, ...rivals]) : fallbackDecider);
      if (item) items.push(item);
    }
    // CONF-1: surface all contenders for the same resource as ONE aggregated resource matter.
    for (const [resource, group] of contestedByResource) {
      const m = group[0]!;
      const allContenderIds = [...new Set([...group.map((g) => g.mandateId), ...group.flatMap((g) => g.wait?.others ?? [])])].sort();
      for (const cid of allContenderIds) if (!mandates.has(cid)) mandates.set(cid, (await this.mandate(tenant, cid)).record);
      const i = await at(m.institutionId);
      const rivals = await Promise.all(allContenderIds.filter((id) => id !== m.mandateId).map(async (o) => ({ i: await at(mandates.get(o)!.institutionId), role: mandates.get(o)!.terms.owner })));
      const teams = [i, ...rivals.map((r) => r.i)];
      const decides = await this.conflicts.decider(tenant, teams, resource, [{ i, role: m.terms.owner }, ...rivals]);
      const aggregated: Mandate = { ...m, wait: { ...m.wait!, others: allContenderIds.filter((id) => id !== m.mandateId) } };
      const item = mandateItem(aggregated, i, mandates, capacity, decides);
      if (item) items.push(item);
    }
    for (const [id, kind] of Object.entries(work.matters ?? {})) {
      if (kind === "conflict") { const c = await this.conflicts.read(tenant, id), item = c && this.conflicts.item(c); if (item) items.push(item); }
      else { const c = await this.changes.read(tenant, id), item = c && (await this.changes.item(tenant, c)); if (item) items.push(item); }
    }
    return items;
  }
  /** Whoever answers for the duty a held case was opened under. */
  private async answerable(tenant: string, c: InstitutionCase, i: Institution): Promise<Decider | undefined> {
    const id = [...(c.origin?.chain ?? [])].findLast((x) => x.startsWith("mandate-")), m = id ? (await this.institutions.read<Mandate>(tenant, mandateThread(id))).record : undefined;
    if (!m) return undefined;
    const there = m.institutionId === i.institutionId ? i : (await this.institutions.institution(tenant, m.institutionId)).record;
    return { institution: there.title, role: m.terms.owner, holder: holderOf(there, m.terms.owner) };
  }

  private appendBefore(existing: readonly string[], additions: readonly string[]): string[] {
    const merged = [...new Set([...existing, ...additions])];
    if (merged.length > MAX_BEFORE) {
      throw new Error(`Too many competing duties to record precedence safely (exceeds ${MAX_BEFORE})`);
    }
    return merged;
  }

  private async applyPendingResolution(tenant: string, m: Mandate, version: number): Promise<void> {
    const res = m.pendingResolution;
    if (!res) return;
    if (res.revision !== undefined && res.revision !== (m.revision ?? 1)) {
      m.pendingResolution = null;
      await this.keep(tenant, m, version);
      return;
    }
    const scope = resourceScope(res.resource);
    const entry = `${m.mandateId}\n${scope}`;
    // Pre-validate every rival before writing any so overflow never leaves partial ordering (VER-1-05).
    const loaded = await Promise.all(res.others.map((other) => this.mandate(tenant, other)));
    const eligible = loaded.filter((o) => {
      const pinned = res.rivalRevisions?.[o.record.mandateId];
      return pinned === undefined || (o.record.revision ?? 1) === pinned;
    });
    const nexts = eligible.map((o) => ({ o, before: this.appendBefore(o.record.before, [entry]) }));
    for (const { o, before } of nexts) {
      if (o.record.before.length === before.length && o.record.before.every((x, i) => x === before[i])) continue;
      o.record.before = before;
      await this.keep(tenant, o.record, o.version);
    }
    m.wait = null;
    m.pendingResolution = null;
    await this.keep(tenant, m, version);
  }

  private async assertAuthorizedMandateDecider(tenant: string, decider: Decider | undefined, actorId: string, what: string): Promise<void> {
    if (!decider || !decider.role || !decider.holder) {
      throw new Error(`No authorized decider is bound to this ${what}; nothing was changed`);
    }
    const instId = decider.institutionId;
    const inst = instId ? (await this.institutions.read<Institution>(tenant, institutionThread(instId))).record : undefined;
    if (!inst || !isAuthorizedDecider(decider, bindingsOf(inst), actorId)) {
      throw new Error(`Only ${decider.holder} (${decider.role}) may answer this ${what}; ${actorId} is not authorized`);
    }
  }

  async answer(input: Input, ctx: HandlerContext) {
    const id = text(input.item, "item", 300), choice = text(input.choice, "choice", 40), owed = await this.owed(ctx.tenant), item = [...together(owed), ...owed].find((i) => i.id === id);
    if (!item) throw new Error("That has been settled already. Nothing was changed");
    if (input.expectedDigest !== item.digest) throw new Error("This has changed since it was shown to you. Look again; nothing was changed");
    if (!item.choices.some((c) => c.id === choice)) throw new Error("That is not one of the choices");
    // One answer for all that are just alike. Each is still settled by itself, as it was shown.
    if (item.alike) { for (const one of item.alike) await this.answerOne(owed.find((i) => i.id === one.id)!, choice, input, ctx); return { settled: item.alike.length }; }
    return this.answerOne(item, choice, input, ctx);
  }
  private async answerOne(item: AttentionItem, choice: string, input: Input, ctx: HandlerContext) {
    const note = input.note === undefined || input.note === "" ? "" : words(input.note, "note", 1_000), matter = item.id.slice(item.id.indexOf(":") + 1);
    if (item.kind === "conflict") return this.conflicts.answer(ctx.tenant, matter, choice, ctx.actor.id);
    if (item.kind === "change") return this.changes.answer(ctx.tenant, matter, choice, note, ctx);
    if (item.kind === "authority" || item.kind === "ended") {
      const got = await this.institutions.read<InstitutionCase>(ctx.tenant, caseThread(item.caseId!)), c = got.record!;
      if (choice === "close") { await this.close(ctx.tenant, c.caseId, note || (item.kind === "ended" ? `${item.step} was not back in time` : c.held!.words), ctx); return { caseId: c.caseId, status: "closed" }; }
      if (item.kind === "ended") {
        const { told: _t, late: _l, ...step } = c.steps[item.step!]!;
        c.steps[item.step!] = { ...step, from: this.iso() };
        await this.institutions.write(ctx.tenant, caseThread(c.caseId), c, got.version);
        await this.moved((await this.institutions.institution(ctx.tenant, c.institutionId)).record, c, ctx);
        return { caseId: c.caseId, status: c.status };
      }
      // The whole piece of work may be finished: the case that asked for this one too, bound to this exact hold/revision/expiry/termination.
      const root = await this.root(ctx.tenant, c), all = root?.record ?? c;
      // What they were shown is what they allow. A hold that says something else by now, or nothing of a payment, is shown again first.
      const duty = all.origin?.kind === "mandate" ? (await this.mandate(ctx.tenant, all.origin.id)).record : undefined;
      const says = (await this.mayGo(ctx.tenant, structuredClone(c))) ?? withPayment(c.held!, duty ? await this.uncounted(ctx.tenant, duty, all, c) : 0);
      if (says.why !== c.held!.why || says.words !== c.held!.words || says.pays !== c.held!.pays) {
        c.held = says; c.reason = says.words;
        await this.institutions.write(ctx.tenant, caseThread(c.caseId), c, got.version);
        throw new Error("What this asks has changed since it was shown to you. Look again; nothing was allowed");
      }
      // Going on after the duty ran out, ended or reached what it may pay is allowing it more: its owner's to do.
      if (all.origin?.kind === "mandate" && c.held && c.held.why !== "asks") await this.ownerAllows(ctx.tenant, all.origin.id, ctx.actor.id);
      await this.payLate(ctx.tenant, all, c, ctx.actor.id);
      const mId = mandateIdOfCase(c), m = mId ? (await this.institutions.read<Mandate>(ctx.tenant, mandateThread(mId))).record : undefined;
      const key = m && c.held ? holdKey(c.held.why, m, c) : undefined;
      // A payment was entered for the case that pays it. What was allowed before for another reason stays allowed.
      if (c.held?.why !== "payment") {
        const before = [...(all.fresh?.also ?? []), ...(all.fresh?.for ? [all.fresh.for] : [])].filter((k) => k !== key).slice(-8);
        all.fresh = { by: ctx.actor.id, at: this.iso(), ...(key ? { for: key } : {}), ...(before.length ? { also: before } : {}) };
        await this.institutions.write(ctx.tenant, caseThread(all.caseId), all, root?.version ?? got.version);
      }
      await this.release(ctx.tenant, ctx, c.caseId);
      return { caseId: c.caseId, status: "going on" };
    }
    if (item.kind === "step") return this.institutions.decide({ institutionId: item.institutionId, caseId: item.caseId, interaction: item.step, decision: choice, note: input.note, expectedDigest: decisionDigest((await this.institutions.read<InstitutionCase>(ctx.tenant, caseThread(item.caseId!))).record!, item.step!) }, ctx);
    if (item.kind === "stopped") {
      if (choice === "again") return this.institutions.advanceCall({ institutionId: item.institutionId, caseId: item.caseId }, ctx);
      const c = (await this.institutions.read<InstitutionCase>(ctx.tenant, caseThread(item.caseId!))).record!;
      await this.close(ctx.tenant, c.caseId, input.note ? `${c.reason}. ${words(input.note, "note", 1_000)}` : c.reason, ctx);
      return { caseId: c.caseId, status: "closed" };
    }
    const { record: m, version } = await this.mandate(ctx.tenant, item.mandateId);
    // VER-1-04: enforce current-binding authorization for all resource contention decisions.
    if (item.kind === "resource") {
      await this.assertAuthorizedMandateDecider(ctx.tenant, item.decider, ctx.actor.id, "resource decision");
      if (m.pendingResolution) {
        await this.applyPendingResolution(ctx.tenant, m, version);
        throw new Error("That has been settled already. Nothing was changed");
      }
    }
    // These set the duty to work again, or allow it more. That is its owner's, whether it is done on its page or in answer to its question.
    const owner = async () => this.ownerAllows(ctx.tenant, m.mandateId, ctx.actor.id);
    if (choice === "end") { this.endMandate(m, "Ended by a person"); }
    else if (choice === "leave") { const dropped = m.pending.shift(); if (dropped) this.recordDisposition(m, { key: dropped.key, why: dropped.why, outcome: "declined_by_person", at: this.iso(), reason: "Left out by a person" }); await this.resume(ctx.tenant, m, await owner()); }
    else if (choice === "more" && m.paused?.why === "payment") { allowPayment(m, (m.paid ?? 0) + paymentOf({ ...m.terms.facts, ...m.pending[0]?.facts }) - (m.terms.limits.payment ?? 0), await owner()); await this.resume(ctx.tenant, m, await owner()); }
    else if (choice === "pause") this.pause(m, "person", "Paused by a person");
    else if (choice === "resume") await this.resume(ctx.tenant, m, await owner());
    else if (choice === "more") { allowTokens(m, m.terms.limits.tokens, await owner()); await this.resume(ctx.tenant, m, await owner()); }
    else if (choice === "renew") { renew(m, this.iso(this.now() + (Date.parse(m.terms.expiresAt) - Date.parse(m.at))), await owner()); await this.resume(ctx.tenant, m, await owner()); }
    else if (choice === "raise") { const w = m.wait!; if (w.amount > ((await this.resources(ctx.tenant))[w.resource]?.amount ?? 0)) await this.setResource({ resource: w.resource, amount: w.amount, why: `Raised for ${m.terms.title}` }, ctx); m.wait = null; }
    else if (choice === "first") { const w = m.wait!, others = item.contenders ?? w.others; m.before = this.appendBefore(m.before, others.map((o) => `${o}\n${resourceScope(w.resource)}`)); m.wait = null; }
    else if (choice === "after") {
      const others = item.contenders ?? m.wait!.others;
      const scope = resourceScope(m.wait!.resource);
      const entry = `${m.mandateId}\n${scope}`;
      // Validate every rival before persisting pendingResolution or mutating anything (VER-1-05).
      const rivalSnapshots: [string, number][] = [];
      for (const other of others) {
        const o = await this.mandate(ctx.tenant, other);
        this.appendBefore(o.record.before, [entry]);
        rivalSnapshots.push([other, o.record.revision ?? 1]);
      }
      m.pendingResolution = { kind: "after", resource: m.wait!.resource, others: [...others], revision: m.revision ?? 1, rivalRevisions: Object.fromEntries(rivalSnapshots) };
      await this.keep(ctx.tenant, m, version);
      const reloaded = await this.mandate(ctx.tenant, m.mandateId);
      await this.applyPendingResolution(ctx.tenant, reloaded.record, reloaded.version);
      return { mandateId: m.mandateId, status: reloaded.record.status };
    }
    await this.keep(ctx.tenant, m, version);
    // Work that stood still because the time had run out goes on with the rest.
    if (choice === "renew") await this.release(ctx.tenant, ctx);
    return { mandateId: m.mandateId, status: m.status };
  }
}

const resourceScope = (resource: string): string => `resource:${resource.trim().toLowerCase()}`;
const mandateIdOfCase = (c: InstitutionCase): string | undefined => c.origin?.kind === "mandate" ? c.origin.id : c.origin?.kind === "institution" ? c.origin.chain.findLast((x) => x.startsWith("mandate-")) : undefined;
/** Fingerprint of the exact hold reason and mandate state so an earlier fresh approval never silently bypasses a later expiry, termination, revision, intervention rule or higher payment. */
/** A hold that says what letting the case go on would pay as well. Nothing more to pay: the hold as it is. */
const withPayment = (held: NonNullable<InstitutionCase["held"]>, more: number): NonNullable<InstitutionCase["held"]> => (!more || held.pays === more ? held
  : { ...held, pays: more, words: held.why === "payment" ? held.words : `${(held.pays === undefined ? held.words : held.words.slice(0, held.words.lastIndexOf(". It is also to pay ")))}. It is also to pay ${more} that was not counted when it started, and finishing it allows that` });
export function holdKey(why: NonNullable<InstitutionCase["held"]>["why"], m: Pick<Mandate, "revision" | "status" | "expiresAt" | "endedAt" | "terms">, c: Pick<InstitutionCase, "facts">): string {
  return sha256({ why, revision: m.revision ?? 1, status: m.status, expiresAt: m.expiresAt, endedAt: m.endedAt ?? null, intervene: m.terms.intervene ?? null, paid: why === "payment" ? paymentOf(c.facts) : null });
}
/** Enforces a mandate's evidence rule before settlement: fail-closed when the comparison is false or unknown. */
export function mandateEvidenceMet(c: InstitutionCase, manifest: Pick<import("./types.ts").Manifest, "interactions">): { readonly ok: boolean; readonly reason?: string } {
  const rule = c.evidence?.trim();
  if (!rule) return { ok: true };
  const cond = parseCondition(rule);
  if (!cond) return { ok: false, reason: `Mandate evidence rule cannot be evaluated: ${rule}` };
  const completed = Object.values(c.steps).filter((s) => s.status === "done");
  const settleIds = manifest.interactions.filter((i) => i.kind === "settlement").map((i) => i.id);
  const settleNote = settleIds.map((id) => (c.steps[id]?.output ?? "").trim()).filter(Boolean).join("\n");
  const evidenceRecorded = completed.some((s) => Boolean((s.output ?? "").trim()) || s.verdict === "holds" || s.receipt !== undefined);
  const evalFacts: Facts = { ...factsOf(c), evidence_recorded: evidenceRecorded, settlement_note: settleNote };
  return compare(cond, evalFacts) === true ? { ok: true } : { ok: false, reason: `Mandate evidence rule not met (${rule}); case was not settled` };
}
const emptyWork = (): Work => ({ schema: 1, open: {}, due: {}, asks: {}, signals: {}, dutiesSynced: true }), emptyDuties = (): Duties => ({ schema: 1, mandates: {} });
const ENDED = "ended", WHY_NOW = "\n\nWhy now: ", CAN_SHARDS = 8, canKey = (what: string, shard: number): string => `can\n${what}\n${shard}`;
const few = (facts: Facts): Facts => Object.fromEntries(Object.entries(facts).slice(0, 40)), chainOf = (c: InstitutionCase): readonly string[] => [...(c.origin?.chain ?? []), ...(c.origin?.kind === "mandate" ? [c.origin.id] : [])];
export const paymentOf = (facts: Facts): number => { const n = Number(Object.hasOwn(facts, "payment") ? facts.payment : 0); return Number.isFinite(n) && n > 0 ? n : 0; };
/** When each step that is under way has to be back, where the approved model gives it so many minutes. */
const deadlines = (i: Institution, c: InstitutionCase): { step: string; at: string }[] => i.manifest.interactions.flatMap((x) => { const s = c.steps[x.id], from = s?.from ?? s?.startedAt; return x.within_minutes && from && (s!.status === "working" || s!.status === "waiting") ? [{ step: x.id, at: new Date(Date.parse(from) + x.within_minutes * 60_000).toISOString() }] : []; });
const watchOf = (m: Mandate, s: Signal) => m.terms.watches.find((w) => w.kind === "event" && w.source === s.source && w.type === s.type && (w.when === null || compare(parseCondition(w.when)!, s.facts) === true));
/** Pure deterministic event watch matcher (NERV-1). */
export function matchEventWatch(
  watches: readonly Watch[],
  event: { readonly source: string; readonly type: string; readonly facts: Facts },
): Extract<Watch, { kind: "event" }> | undefined {
  return watches.find((w): w is Extract<Watch, { kind: "event" }> =>
    w.kind === "event" && w.source === event.source && w.type === event.type && (w.when === null || compare(parseCondition(w.when)!, event.facts) === true),
  );
}
/** Deterministic signal deduplication key for external observations (NERV-1). */
export const signalDedupKey = (source: string, eventId: string): string => hash({ source, eventId });
/** Deterministic deduplication key for internally sensed conditions (NERV-3). */
export const senseEventKey = (
  type: "commitment.missed" | "check.failed" | "authority.expired" | "resource.exhausted" | "failure.recurring" | "team.changed" | "team.retired",
  what: unknown,
): string => hash({ sensed: type, what });
/** Pure deterministic evaluation of the three non-numeric sensing rules + deduplication (NERV-3). */
export function evaluateNonNumericSensing(input: {
  readonly nowIso: string;
  readonly heardKeys: ReadonlySet<string>;
  readonly commitment?: { readonly caseId: string; readonly step: string; readonly startedAt: string; readonly withinMinutes: number; readonly status: "working" | "waiting" | "done" };
  readonly authority?: { readonly mandateId: string; readonly expiresAt: string; readonly status: Mandate["status"] };
  readonly resource?: { readonly mandateId: string; readonly resource: string; readonly used: number; readonly allowed: number };
}): readonly { readonly type: "commitment.missed" | "authority.expired" | "resource.exhausted"; readonly key: string; readonly duplicate: boolean; readonly facts: Facts }[] {
  const found: { readonly type: "commitment.missed" | "authority.expired" | "resource.exhausted"; readonly key: string; readonly duplicate: boolean; readonly facts: Facts }[] = [];
  if (input.commitment && (input.commitment.status === "working" || input.commitment.status === "waiting")) {
    const deadlineMs = Date.parse(input.commitment.startedAt) + input.commitment.withinMinutes * 60_000;
    if (Date.parse(input.nowIso) >= deadlineMs) {
      const key = senseEventKey("commitment.missed", { case: input.commitment.caseId, step: input.commitment.step, startedAt: input.commitment.startedAt });
      found.push({ type: "commitment.missed", key, duplicate: input.heardKeys.has(key), facts: { case: input.commitment.caseId, step: input.commitment.step } });
    }
  }
  if (input.authority && input.authority.status === "active" && input.authority.expiresAt <= input.nowIso) {
    const key = senseEventKey("authority.expired", { duty: input.authority.mandateId, expiresAt: input.authority.expiresAt });
    found.push({ type: "authority.expired", key, duplicate: input.heardKeys.has(key), facts: { duty: input.authority.mandateId } });
  }
  if (input.resource && input.resource.used >= input.resource.allowed) {
    const key = senseEventKey("resource.exhausted", { duty: input.resource.mandateId, resource: input.resource.resource, allowed: input.resource.allowed });
    found.push({ type: "resource.exhausted", key, duplicate: input.heardKeys.has(key), facts: { duty: input.resource.mandateId, resource: input.resource.resource } });
  }
  return found;
}
/** By size as well as by number: what waits is kept in one record, and a record can only be so large. */
const full = (m: Mandate): boolean => m.pending.length >= MAX_WAITING || canonicalJson(m.pending).length >= MAX_WAITING_CHARS;
const timeless = ({ late: _l, overdue: _o, ...entry }: OpenCase): OpenCase => entry;
const entryOf = (c: InstitutionCase): OpenCase => ({ status: c.status, moving: false, auto: c.origin !== undefined, ...entryBase(c) });
const entryBase = (c: InstitutionCase) => ({ institutionId: c.institutionId, by: c.openedBy, ...(c.origin?.kind === "mandate" ? { mandateId: c.origin.id } : {}), ...(c.origin?.kind === "cell" ? { cell: c.origin.id, ...(c.origin.permission ? { permission: c.origin.permission } : {}), ...(c.origin.step ? { requestId: c.origin.step } : {}) } : {}), ...(c.origin?.kind === "institution" ? { parent: c.origin.id } : {}), ...(c.claims ? { claims: c.claims } : {}) });
const shardOf = (id: string): number => parseInt(hash(id).slice(0, 8), 16) % DUTY_SHARDS;
const purposeOf = (i: Institution, t: Terms): string => `serves\n${i.manifest.namespace}\n${t.serves.kind}\n${t.serves.name}`;
/**
 * Pure deterministic resource-contention evaluator (CONF-1).
 * Given fixed claims, resource capacity, and authority records, produces at most one resource
 * matter naming the exact decision holder from the approved hierarchy/owners.
 */
export function evaluateResourceContention(input: {
  readonly resource: string;
  readonly capacity: number;
  readonly claimants: readonly { readonly dutyId: string; readonly title: string; readonly institution: string; readonly amount: number; readonly ownerHolder: string; readonly ownerRole: string; readonly parentDecider?: Decider }[];
}): { readonly matters: readonly { readonly kind: "resource"; readonly resource: string; readonly totalClaimed: number; readonly capacity: number; readonly contenders: readonly string[]; readonly decider: Decider }[] } {
  const totalClaimed = input.claimants.reduce((sum, c) => sum + c.amount, 0);
  if (input.claimants.length < 2 || totalClaimed <= input.capacity) return { matters: [] };
  const sharedParent = input.claimants[0]?.parentDecider && input.claimants.every((c) => c.parentDecider?.institution === input.claimants[0]!.parentDecider!.institution && c.parentDecider?.holder === input.claimants[0]!.parentDecider!.holder)
    ? input.claimants[0]!.parentDecider
    : undefined;
  const sharedOwner = input.claimants.every((c) => c.ownerHolder && c.ownerHolder === input.claimants[0]!.ownerHolder)
    ? { institution: input.claimants[0]!.institution, role: input.claimants[0]!.ownerRole, holder: input.claimants[0]!.ownerHolder }
    : undefined;
  const decider: Decider = sharedParent ?? sharedOwner ?? { institution: "No team above both", role: "", holder: "" };
  return {
    matters: [{
      kind: "resource",
      resource: input.resource,
      totalClaimed,
      capacity: input.capacity,
      contenders: input.claimants.map((c) => c.dutyId),
      decider,
    }],
  };
}

/** What is in use now. A case that stopped gives back what it held. */
export function heldOf(work: Pick<Work, "open">): Map<string, number> {
  const held = new Map<string, number>();
  for (const c of Object.values(work.open)) if (c.status !== "stopped") for (const x of c.claims ?? []) held.set(x.resource, (held.get(x.resource) ?? 0) + x.amount);
  return held;
}

const LABEL: Readonly<Record<string, readonly [string, string]>> = {
  done: ["Done", "The case goes on"], refused: ["Not done", "The case stops here"], holds: ["It holds up", "The case goes on"], fails: ["It does not hold up", "The case stops here"],
  do: ["It applies", "The step is given out"], skip: ["It does not apply", "The case goes on without this step"],
};
/** Facts of a case, with what the case itself shows under names of their own. A comparison may use either. */
export function factsOf(c: InstitutionCase): Facts {
  const steps = Object.entries(c.steps), failed = steps.find(([, s]) => s.status === "failed" || s.verdict === "fails")?.[0];
  return { ...c.facts, case_status: c.closed ? "closed" : c.status, case_tokens: tokensOf(c), case_late: steps.some(([, s]) => s.late !== undefined), case_failed: failed ?? "none" };
}
/** Three or more that stopped for one reason under one duty, or lack one number, are one matter. Nothing else is put together: each needs its own yes. */
function together(items: readonly AttentionItem[]): AttentionItem[] {
  const groups = new Map<string, AttentionItem[]>(), key = (i: AttentionItem) => (i.kind === "stopped" ? `stopped\n${i.mandateId ?? i.institutionId}\n${i.because}` : i.kind === "resource" && i.choices[0]?.id === "raise" && i.recommend === null && i.asks.startsWith("How much") ? i.asks : i.id);
  for (const i of items) (groups.get(key(i)) ?? groups.set(key(i), []).get(key(i))!).push(i);
  return [...groups.values()].flatMap((all) => {
    if (all.length < 3) return all;
    const [first] = all as [AttentionItem], alike = all.map(({ id, caseId, title, digest }) => ({ id, caseId, title, digest }));
    return [{ ...first, id: `alike:${hash(key(first))}`, title: `${first.title.slice(0, 500)} (${all.length} alike)`, count: all.length, alike, choices: first.kind === "resource" ? first.choices.map((c) => (c.id === "raise" ? { ...c, label: "Allow what each of them needs", then: "The limit for everybody becomes the largest of them" } : c)) : first.choices, digest: sha256(alike) }];
  });
}
function caseItems(institution: Institution, c: InstitutionCase, answers?: Decider, heldKey?: string): AttentionItem[] {
  const bindings = institution.revisions.find((r) => r.revision === c.revision)!.bindings, who = (role: string) => bindings.find((b) => b.role === role)!.participant;
  const base = { institutionId: institution.institutionId, institution: institution.title, worldRef: institution.worldRef, mandateId: c.origin?.kind === "mandate" ? c.origin.id : null, caseId: c.caseId, role: null, facts: c.facts, standing: "observed" as const };
  const evidence = institution.manifest.interactions.flatMap((i) => { const s = c.steps[i.id]!; return s.status === "done" || s.status === "failed" ? [{ step: i.id, by: s.by ?? who(i.performed_by), verdict: s.verdict ?? null, output: (s.output ?? "").slice(0, 2_000), assignmentId: s.assignmentId ?? null }] : []; });
  const line = c.text.split("\n")[0]!, title = line.length > 600 ? `${line.slice(0, 599)}…` : line;
  const settles = institution.manifest.interactions.find((i) => i.kind === "settlement")?.performed_by, heads = { institution: institution.title, holder: settles ? who(settles) : "" }, stake = c.origin?.kind === "institution" || c.origin?.kind === "cell" ? "Another team waits for this" : "This piece of work";
  if (c.status === "stopped") return c.closed ? [] : [{
    ...base, id: `stopped:${c.caseId}`, kind: "stopped", at: c.openedAt, since: evidence.length ? Object.values(c.steps).flatMap((s) => s.endedAt ?? []).sort().at(-1) ?? c.openedAt : c.openedAt, step: null, title, asks: c.another ? "Name somebody else, or leave it?" : "Try again, or leave it?", because: c.reason, evidence, recommend: null, who: heads, stake, ifNothing: "It stays as it is, and nothing more is done",
    choices: [c.another ? { id: "again", label: "Somebody else is named now", then: "It goes on with whoever holds the roles now. It stops here once more while nobody else does" } : { id: "again", label: "Try again", then: "What did not pass is done once more" }, { id: "close", label: "Leave it", then: "The case is closed as not done" }], digest: sha256({ stopped: c.caseId, reason: c.reason, runs: c.runs, steps: evidence }),
  }];
  const held: AttentionItem[] = !c.held || c.status !== "waiting" ? [] : [{
    ...base, id: `authority:${c.caseId}`, kind: "authority", at: c.held.at, since: c.held.at, step: null, title, asks: "Finish this one?", because: c.held.words, evidence, recommend: null, role: answers?.role ?? null, who: answers ? { institution: answers.institution, holder: answers.holder } : heads, stake, ifNothing: "No further step is started",
    choices: [{ id: "finish", label: "Finish it", then: "This one goes on to its end. Nothing else is allowed by it" }, { id: "close", label: "Leave it", then: "The case is closed as not done" }], digest: sha256({ held: c.held, ...(heldKey ? { holdKey: heldKey } : {}), case: c.caseId, steps: evidence, facts: c.facts }),
  }];
  const late: AttentionItem[] = institution.manifest.interactions.filter((i) => { const s = c.steps[i.id]!; return s.late && !s.told && s.status === "working"; }).map((i) => ({
    ...base, id: `late:${c.caseId}:${i.id}`, kind: "ended", at: c.steps[i.id]!.late!, since: c.steps[i.id]!.late!, step: i.id, role: i.performed_by, title, evidence, recommend: null, asks: `${i.id} is not back in time. Wait longer?`, because: `${who(i.performed_by)} had ${i.within_minutes} minutes for it`, who: heads, stake, ifNothing: "It is still waited for",
    choices: [{ id: "wait", label: "Give it as long again", then: "You are asked again if that is not enough" }, { id: "close", label: "Leave it", then: "The case is closed as not done, and the work on it is stopped" }], digest: sha256({ late: c.caseId, step: i.id, at: c.steps[i.id]!.late }),
  }));
  return [...held, ...late, ...institution.manifest.interactions.filter((i) => c.steps[i.id]!.status === "waiting").map((i) => {
    const s = c.steps[i.id]!, unsure = !s.forced && i.when !== null && compare(parseCondition(i.when)!, c.facts) === "unknown", check = i.kind === "review" || i.reviews !== null;
    const ids = unsure ? ["do", "skip"] : check ? ["holds", "fails"] : ["done", "refused"], checked = evidence.filter((e) => e.verdict !== null), since = s.startedAt ?? c.openedAt;
    return {
      ...base, id: `step:${c.caseId}:${i.id}`, kind: "step" as const, at: since, since, step: i.id, role: i.performed_by, title, evidence, who: { institution: institution.title, holder: who(i.performed_by) }, stake, ifNothing: s.late ? "The case waits, and it is late already" : "The case waits",
      asks: unsure ? `Does ${i.id} apply? It depends on whether ${i.when}, and that is not known` : check ? `Does the work hold up? (${i.id})` : `${i.id}${i.evidence ? `. Asked for: ${i.evidence}` : ""}`,
      because: `${who(i.performed_by) || "Nobody yet"} holds ${i.performed_by}${s.late ? `. It was due at ${s.late.slice(0, 16).replace("T", " ")} UTC` : ""}`,
      choices: ids.map((id) => ({ id, label: LABEL[id]![0], then: LABEL[id]![1] })),
      // Only what somebody else checked is a reason to recommend anything.
      recommend: !unsure && checked.length && checked.every((e) => e.verdict === "holds") ? { choice: ids[0]!, because: `${checked.map((e) => `${e.by} checked it (${e.step})`).join(", ")} and found that it holds` } : null,
      digest: decisionDigest(c, i.id),
    };
  })];
}

function mandateItem(m: Mandate, institution: Institution, all: ReadonlyMap<string, Mandate>, capacity: Resources["capacity"], decides: Decider): AttentionItem | null {
  const make = (kind: "paused" | "resource", asks: string, because: string, at: string, choices: Choice[], recommend: AttentionItem["recommend"]): AttentionItem => ({
    id: `${kind}:${m.mandateId}`, kind, at, title: m.terms.title, asks, because, institutionId: institution.institutionId, institution: institution.title, worldRef: institution.worldRef, mandateId: m.mandateId, caseId: null, step: null, role: decides.role || null, facts: {}, evidence: [], choices, recommend, standing: "observed" as const,
    since: at, who: { institution: decides.institution, holder: decides.holder }, decider: decides, stake: m.pending.length ? `${m.pending.length} ${m.pending.length === 1 ? "piece" : "pieces"} of work ${m.pending.length === 1 ? "waits" : "wait"} for it` : "Nobody looks after this meanwhile", ifNothing: m.status === "paused" ? "It starts nothing" : `${m.terms.title} waits`,
    digest: sha256({ mandate: m.mandateId, status: m.status, paused: m.paused, wait: m.wait, used: m.used, allowed: m.allowed, capacity: m.wait ? capacity[m.wait.resource] ?? null : null }),
  });
  const end: Choice = { id: "end", label: "End it", then: "Nobody looks after this any more" }, stop: Choice = { id: "pause", label: "Pause it", then: "It starts nothing until you say so" };
  if (m.status === "paused" && m.paused) {
    const p = m.paused, rate = m.settled ? Math.round(m.used / (m.settled + m.stopped)) : 0;
    if (p.why === "person") return null;
    if (p.why === "tokens") return make("paused", `Allow ${m.terms.limits.tokens} more tokens?`, p.words, p.at, [{ id: "more", label: "Allow as much again", then: `It may use ${m.allowed + m.terms.limits.tokens} in all` }, end], m.settled > m.stopped ? { choice: "more", because: `${m.settled} of ${m.settled + m.stopped} cases were settled, at about ${rate} tokens each` } : null);
    if (p.why === "payment") return make("paused", "Allow this to be paid?", p.words, p.at, [{ id: "more", label: "Allow it", then: "This one is paid and worked. The next one is counted again" }, { id: "leave", label: "Leave this one out", then: "It is not done, and the others go on" }, end], null);
    if (p.why === "expired") return make("paused", "Go on with this?", p.words, p.at, [{ id: "renew", label: "Go on for as long again", then: "It starts again under the same limits" }, end], m.settled === 0 ? { choice: "end", because: "It settled nothing in that time" } : null);
    return make("paused", p.why === "owner" ? "Who answers for this?" : "Go on, or end it?", p.words, p.at, [{ id: "resume", label: "Go on", then: "It starts again under the same limits" }, end], null);
  }
  const w = m.wait;
  if (m.status !== "active" || !w || w.kind === "behind") return null;
  const have = capacity[w.resource];
  if (w.kind === "contested") {
    const rivals = w.others.flatMap((o) => all.get(o) ?? []), names = rivals.map((r) => r.terms.title).join(" and "), ratio = (x: Mandate) => (x.settled + x.stopped ? x.settled / (x.settled + x.stopped) : 0);
    return {
      ...make("resource", `Who gets ${w.resource} first?`, `${m.terms.title} needs ${w.amount}, and ${names} ${rivals.length > 1 ? "are" : "is"} ahead of it. There is ${have?.amount ?? 0} in all, and nothing says who goes first`, w.at,
        [{ id: "first", label: `${m.terms.title} first`, then: `From now on it goes before ${names}. Work under way is finished first` }, { id: "after", label: `${names} first`, then: `From now on ${m.terms.title} waits for it` }],
        rivals.some((r) => ratio(r) > ratio(m)) ? { choice: "after", because: `More of what ${names} started was settled` } : null),
      contenders: [...w.others],
    };
  }
  return make("resource", w.kind === "unset" ? `How much ${w.resource} is there?` : `Allow ${w.amount} of ${w.resource}?`, w.kind === "unset" ? `${m.terms.title} needs ${w.amount}, and nobody has said how much there is` : `${m.terms.title} needs ${w.amount}. The limit is ${have!.amount}: ${have!.why}`, w.at,
    [{ id: "raise", label: `Allow ${w.amount}`, then: `The limit for everybody becomes ${w.amount}` }, stop], null);
}
