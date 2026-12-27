// Standing responsibilities. A mandate is a person's approval, given once and bounded, for one institution to open cases by
// itself when something it watches for happens. It is not a running agent: between two cases nothing runs and nothing is read
// but one index record. Each case is an ordinary one, settled by the institution's own rules, so whoever did the work never
// settles it here either. `ScheduleEvaluator` calls `evaluate`; there is no second timer.
import { randomUUID } from "node:crypto";
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import { canonicalJson } from "../canonicalJson.ts";
import { isUnfinished } from "../experts/types.ts";
import { text } from "../experts/state.ts";
import { nextOccurrenceAfter } from "../schedules/evaluator.ts";
import { recurrence } from "../schedules/service.ts";
import type { ScheduleRecurrence } from "../schedules/types.ts";
import { runGit } from "../workbench/gitOps.ts";
import { compare, parseCondition } from "./conditions.ts";
import { readFacts, sha256, words } from "./manifest.ts";
import { decisionDigest, MAX_CHAIN, tokensOf, type InstitutionsService } from "./service.ts";
import { caseThread, institutionThread, DUTY_SHARDS, dutiesThread, listedThread, mandateThread, resourcesThread, signalThread, workThread } from "./store.ts";
import type { Facts, Institution, InstitutionCase } from "./types.ts";

type Input = Record<string, unknown>;
export type Watch =
  | { readonly kind: "calendar"; readonly recurrence: ScheduleRecurrence }
  /** Something reported by `mandate.observe`, or how a case of another institution ended (source `institution:<id>`). */
  | { readonly kind: "event"; readonly source: string; readonly type: string; readonly when: string | null }
  /** A new commit in the folder the work is done in. */
  | { readonly kind: "repository"; readonly everyMinutes: number };
export interface Claim { readonly resource: string; readonly amount: number }
interface Pending { readonly key: string; readonly why: string; readonly facts: Facts; readonly chain: readonly string[]; readonly since: string }
interface Episode { readonly caseId: string; readonly why: string; readonly at: string; status: "open" | "settled" | "stopped"; endedAt?: string; tokens: number }
export interface Terms {
  readonly title: string; readonly direction: string; readonly serves: { readonly kind: "policy" | "measure" | "step"; readonly name: string }; readonly owner: string;
  readonly watches: readonly Watch[]; readonly doneWhen: readonly string[]; readonly facts: Facts; readonly workspaceId: string; readonly startNow: boolean;
  readonly limits: { readonly open: number; readonly perDay: number; readonly tokens: number }; readonly failuresBeforePause: number;
  readonly claims: readonly Claim[]; readonly priority: number; readonly expiresAt: string;
}
export interface Mandate {
  readonly schema: 1; readonly mandateId: string; readonly institutionId: string; readonly terms: Terms; readonly by: string; readonly at: string;
  status: "proposed" | "active" | "paused" | "ended"; paused: { readonly why: "failures" | "tokens" | "expired" | "owner" | "person"; readonly words: string; readonly at: string } | null;
  next: Record<string, string>; commits: Record<string, string>; pending: Pending[]; heard: string[];
  failures: number; used: number; allowed: number; expiresAt: string; opened: { day: string; count: number }; episodes: Episode[]; settled: number; stopped: number;
  /** Mandates a person said this one goes before. Kept, so that the same two never ask twice. */
  before: string[];
  wait: { readonly kind: "unset" | "too-little" | "contested" | "behind"; readonly resource: string; readonly amount: number; readonly others: readonly string[]; readonly at: string } | null;
}
interface OpenCase { readonly institutionId: string; status: InstitutionCase["status"]; moving: boolean; auto: boolean; readonly by: string; readonly mandateId?: string; readonly cell?: string; readonly permission?: string; readonly parent?: string; readonly claims?: readonly Claim[]; readonly tokens?: number }
interface Signal { readonly key: string; readonly source: string; readonly type: string; readonly facts: Facts; readonly chain: readonly string[]; readonly at: string; /** Who has it already, while others still wait for it. */ readonly had?: readonly string[];
  /** The case whose end this is. Its mandate is told before anybody else. */
  readonly ended?: string }
/** `due`: for each shard of duties the earliest time something in it is to be looked at. `asks`: mandates a person owes an answer. */
export interface Work { readonly schema: 1; open: Record<string, OpenCase>; due: Record<string, string>; asks: Record<string, true>; signals: Record<string, Signal> }
interface Duties { readonly schema: 1; mandates: Record<string, { institutionId: string; status: Mandate["status"]; dueAt: string | null }> }
interface Listed { readonly schema: 1; ids: string[] }
export interface Resources { readonly schema: 1; readonly capacity: Record<string, { readonly amount: number; readonly why: string; readonly by: string; readonly at: string }> }
export interface Choice { readonly id: string; readonly label: string; readonly then: string }
/** One matter a person has to settle. The digest covers what they were shown; an answer to anything else is refused. */
export interface AttentionItem {
  readonly id: string; readonly kind: "step" | "stopped" | "paused" | "resource" | "authority"; readonly at: string; readonly title: string; readonly asks: string; readonly because: string;
  readonly institutionId: string; readonly institution: string; readonly worldRef: string; readonly mandateId: string | null; readonly caseId: string | null; readonly step: string | null;
  /** The role that is asked, and what is known about the case: nobody can judge what they are not shown. */
  readonly role: string | null; readonly facts: Facts;
  readonly choices: readonly Choice[]; readonly recommend: { readonly choice: string; readonly because: string } | null;
  readonly evidence: readonly { readonly step: string; readonly by: string; readonly verdict: "holds" | "fails" | null; readonly output: string; readonly assignmentId: string | null }[]; readonly digest: string;
}

const MAX_WATCHES = 8, KEEP_EPISODES = 50, KEEP_HEARD = 100, MAX_WAITING = 500, MAX_WAITING_CHARS = 400_000, MAX_UNDELIVERED = 100, MAX_BEFORE = 1_000, RECHECK_MS = 60_000, MAX_YEARS_MS = 366 * 86_400_000;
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
  private iso(at = this.now()): string { return new Date(at).toISOString(); }
  /** Tenants whose records are known to agree, and when each was last gone over. */
  readonly #agreed = new Set<string>(); readonly #checked = new Map<string, number>();

  // ── after a stop ──
  /**
   * One change here touches several records, and a stop can fall between any two of them. So the first turn after a start, and
   * after any error, goes over what is open and sets the index right from the cases and mandates themselves. Every step of it
   * may be done twice. Then it passes on what was taken in and not yet delivered, in order.
   */
  private async settle(tenant: string, must = false): Promise<void> {
    if (!this.#agreed.has(tenant) && (must || this.now() - (this.#checked.get(tenant) ?? -Infinity) >= RECHECK_MS)) {
      this.#checked.set(tenant, this.now()); this.#agreed.add(tenant);
      for (const [id] of await this.duties(tenant)) await this.alone(tenant, id, async () => this.entered(tenant, (await this.mandate(tenant, id)).record, true));
      for (const [id, open] of Object.entries((await this.work(tenant)).open)) await this.alone(tenant, id, () => this.recheck(tenant, id, open));
    }
    for (const s of Object.values((await this.work(tenant)).signals)) await this.alone(tenant, s.key, () => this.deliver(tenant, s));
  }
  /** The index may no longer say what the records say. */
  doubt(tenant: string): void { this.#agreed.delete(tenant); }
  /** One thing that cannot be done never keeps the others waiting. */
  private async alone(tenant: string, what: string, fn: () => Promise<unknown>): Promise<void> {
    try { await fn(); } catch (error) { this.#agreed.delete(tenant); console.warn(`[standing] ${what}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  private async recheck(tenant: string, caseId: string, open: OpenCase): Promise<void> {
    const got = await this.institutions.read<InstitutionCase>(tenant, caseThread(caseId)), c = got.record;
    // Named, but never opened. Whoever wanted it asks again under the same name.
    if (!c) return this.index(tenant, (w) => { delete w.open[caseId]; });
    const ctx = asPerson(tenant, open.by), unwanted = await this.unwanted(tenant, open);
    if (unwanted) return this.close(tenant, caseId, unwanted, ctx);
    if (c.status === "stopped" && c.origin?.kind === "mandate") await this.ended(tenant, c, false);
    const { record: there, version } = await this.institutions.institution(tenant, c.institutionId);
    await this.institutions.enrol(tenant, there, version, caseId);
    if ((c.origin || Object.values(c.runs).some((r) => r.elsewhere === true)) && c.status === "running" && there.status === "active") return this.institutions.advance(there, c, got.version, ctx, canonicalJson(c));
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
    for (const [id, open] of Object.entries((await this.work(tenant)).open)) if (open.parent === caseId) await this.alone(tenant, id, () => this.close(tenant, id, "The team that asked for this no longer wants it", ctx));
    await this.moved((await this.institutions.institution(tenant, c.institutionId)).record, c, ctx);
  }
  /** Named in the index before its record exists, so that a case can never be on record and followed by nobody. */
  async opening(tenant: string, c: InstitutionCase): Promise<void> { await this.index(tenant, (w) => { w.open[c.caseId] ??= { ...entryOf(c), status: "running", moving: true, auto: c.origin !== undefined }; }); }

  // ── records ──
  private async change<T, R>(tenant: string, thread: string, empty: () => T, change: (record: T) => R): Promise<R> {
    const got = await this.institutions.read<T>(tenant, thread), record = got.record ?? empty(), before = canonicalJson(record), result = change(record);
    if (canonicalJson(record) !== before) await this.institutions.write(tenant, thread, record, got.version);
    return result;
  }
  private async work(tenant: string): Promise<Work> { return (await this.institutions.read<Work>(tenant, workThread)).record ?? emptyWork(); }
  private index<R>(tenant: string, change: (work: Work) => R): Promise<R> { return this.change(tenant, workThread, emptyWork, change); }
  private async resources(tenant: string): Promise<Resources["capacity"]> { return (await this.institutions.read<Resources>(tenant, resourcesThread)).record?.capacity ?? {}; }
  private async mandate(tenant: string, raw: unknown): Promise<{ record: Mandate; version: number }> {
    const got = await this.institutions.read<Mandate>(tenant, mandateThread(text(raw, "mandateId", 100)));
    if (!got.record) throw new Error("Standing responsibility not found");
    return { record: got.record, version: got.version };
  }
  /** Saves a mandate and what the index needs of it: when to look at it next, and what it listens for. */
  private async keep(tenant: string, m: Mandate, version: number): Promise<void> {
    await this.institutions.write(tenant, mandateThread(m.mandateId), m, version);
    await this.entered(tenant, m);
  }
  private async entered(tenant: string, m: Mandate, again = false): Promise<void> {
    const times = m.status !== "active" ? [] : [...Object.values(m.next), m.expiresAt, ...(m.pending.length ? [this.dueAgain(m)] : [])], shard = shardOf(m.mandateId);
    const { was, first } = await this.change(tenant, dutiesThread(shard), emptyDuties, (d) => {
      const was = d.mandates[m.mandateId]?.status;
      if (m.status === "ended") delete d.mandates[m.mandateId]; else d.mandates[m.mandateId] = { institutionId: m.institutionId, status: m.status, dueAt: times.sort()[0] ?? null };
      return { was, first: Object.values(d.mandates).flatMap((x) => (x.status === "active" && x.dueAt ? [x.dueAt] : [])).sort()[0] };
    });
    await this.index(tenant, (work) => {
      if (first) work.due[shard] = first; else delete work.due[shard];
      if ((m.status === "paused" && m.paused?.why !== "person") || (m.status === "active" && m.wait && m.wait.kind !== "behind")) work.asks[m.mandateId] = true; else delete work.asks[m.mandateId];
    });
    if (again || was !== m.status) {
      for (const h of new Set(hears(m.terms))) await this.enlist(tenant, h, m.mandateId, m.status === "active");
      if (m.status !== "proposed") await this.enlist(tenant, await this.purpose(tenant, m), m.mandateId, m.status !== "ended");
    }
  }
  private async enlist(tenant: string, key: string, id: string, on: boolean): Promise<void> {
    await this.change<Listed, void>(tenant, listedThread(hash(key)), () => ({ schema: 1, ids: [] }), (l) => { l.ids = on ? [...new Set([...l.ids, id])] : l.ids.filter((x) => x !== id); });
  }
  private async listed(tenant: string, key: string): Promise<readonly string[]> { return (await this.institutions.read<Listed>(tenant, listedThread(hash(key)))).record?.ids ?? []; }
  private async purpose(tenant: string, m: Mandate): Promise<string> { return purposeOf((await this.institutions.read<Institution>(tenant, institutionThread(m.institutionId))).record!, m.terms); }
  private async duties(tenant: string, shards: readonly (string | number)[] = Array.from({ length: DUTY_SHARDS }, (_, n) => n)): Promise<[string, Duties["mandates"][string]][]> {
    return (await Promise.all(shards.map(async (s) => Object.entries((await this.institutions.read<Duties>(tenant, dutiesThread(s))).record?.mandates ?? {})))).flat();
  }
  /** Something is waiting to start: at once, or tomorrow when today's number is used up. */
  private dueAgain(m: Mandate): string {
    const today = this.iso().slice(0, 10);
    return m.opened.day === today && m.opened.count >= m.terms.limits.perDay ? `${new Date(Date.parse(today) + 86_400_000).toISOString()}` : this.iso();
  }

  // ── what a person does ──
  private terms(input: Input, institution: Institution): Terms {
    const serves = object(input.serves, "What this serves"), kind = serves.kind, called = words(serves.name, "What this serves", 200), m = institution.manifest as Institution["manifest"] & { readonly measures?: readonly { readonly name?: string }[] };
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
    return {
      title: words(input.title, "title", 100), direction: words(input.direction, "direction", 2_000), serves: { kind, name: called }, owner, watches, doneWhen, facts: readFacts(input.facts),
      workspaceId: text(input.workspaceId, "workspaceId", 200), startNow: input.startNow === true,
      limits: { open: whole(limits.open, "Cases open at once", 1, 5), perDay: whole(limits.perDay, "Cases a day", 1, 200), tokens: whole(limits.tokens, "Tokens in all", 1_000, 1_000_000_000) },
      failuresBeforePause: whole(input.failuresBeforePause ?? 2, "Failures before it pauses", 1, 10), claims, priority: whole(input.priority ?? 0, "Priority", 0, 9), expiresAt: new Date(until).toISOString(),
    };
  }

  /** Who already looks after the same thing: the same purpose of the same model, or the same event. */
  private async overlaps(tenant: string, institution: Institution, terms: Terms): Promise<{ mandateId: string; title: string; institution: string; same: string }[]> {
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
  private digest(m: Mandate, institution: Institution, overlaps: readonly { mandateId: string }[]): string { return sha256({ institutionId: m.institutionId, revision: institution.revision, terms: m.terms, overlaps: overlaps.map((o) => o.mandateId).sort() }); }

  async propose(input: Input, ctx: HandlerContext) {
    const { record: institution } = await this.institutions.institution(ctx.tenant, input.institutionId);
    if (institution.status !== "active") throw new Error("Start the organization before giving it a standing responsibility");
    const terms = this.terms(input, institution), mandateId = `mandate-${randomUUID()}`;
    await this.folder(ctx.tenant, terms.workspaceId);
    const m: Mandate = { schema: 1, mandateId, institutionId: institution.institutionId, terms, by: ctx.actor.id, at: this.iso(), status: "proposed", paused: null, next: {}, commits: {}, pending: [], heard: [], failures: 0, used: 0, allowed: terms.limits.tokens, expiresAt: terms.expiresAt, opened: { day: "", count: 0 }, episodes: [], settled: 0, stopped: 0, before: [], wait: null };
    const overlaps = await this.overlaps(ctx.tenant, institution, terms);
    await this.keep(ctx.tenant, m, 0);
    return { mandateId, status: m.status, digest: this.digest(m, institution, overlaps), overlaps };
  }

  async activate(input: Input, ctx: HandlerContext) {
    const { record: m, version } = await this.mandate(ctx.tenant, input.mandateId);
    if (m.status !== "proposed") throw new Error(`This standing responsibility is already ${m.status}`);
    const { record: institution } = await this.institutions.institution(ctx.tenant, m.institutionId), overlaps = await this.overlaps(ctx.tenant, institution, m.terms);
    if (input.expectedDigest !== this.digest(m, institution, overlaps)) throw new Error("This is not what you were shown: the terms, who holds the roles, or who else looks after the same thing, have changed. Look again; nothing was started");
    if (overlaps.length && input.alongside !== true) throw new Error(`${overlaps[0]!.institution} already looks after this (${overlaps[0]!.title}). Say that both should, or give it to them`);
    this.ownerOf(institution, m.terms);
    m.status = "active";
    if (m.terms.startNow) m.pending.push({ key: "start", why: "It was given this responsibility", facts: {}, chain: [], since: this.iso() });
    await this.setNext(ctx.tenant, m);
    await this.keep(ctx.tenant, m, version);
    return { mandateId: m.mandateId, status: m.status, next: Object.values(m.next).sort()[0] ?? null };
  }
  private ownerOf(institution: Institution, terms: Terms): string {
    const b = institution.revisions.find((r) => r.revision === institution.revision)!.bindings.find((x) => x.role === terms.owner);
    if (b?.substrate !== "person") throw new Error(`${terms.owner} answers for this, and has to be held by a person`);
    return b.participant;
  }
  private async setNext(tenant: string, m: Mandate): Promise<void> {
    for (const [n, w] of m.terms.watches.entries()) {
      if (w.kind === "calendar") { const at = nextOccurrenceAfter(w.recurrence, this.now()); if (at) m.next[n] = at; else delete m.next[n]; }
      if (w.kind === "repository") { const at = await this.head(await this.folder(tenant, m.terms.workspaceId)); if (at) m.commits[n] = at; m.next[n] = this.iso(this.now() + w.everyMinutes * 60_000); }
    }
  }
  private async folder(tenant: string, workspaceId: string): Promise<string> {
    const rows = (await this.institutions.store.readProjection(this.institutions.experts.caller(tenant), { name: "workspaces" })).rows;
    const row = rows.map((r) => r.value as { id?: string; path?: string } | null).find((v) => v?.id === workspaceId);
    if (!row) throw new Error("That folder is not open in Workbench");
    return row.path ?? "";
  }

  async manage(input: Input, ctx: HandlerContext) {
    const { record: m, version } = await this.mandate(ctx.tenant, input.mandateId), action = String(input.action);
    if (m.status === "ended") throw new Error("This standing responsibility has ended");
    if (action === "pause") { if (m.status !== "active") throw new Error("It is not at work"); this.pause(m, "person", "Paused by a person"); }
    else if (action === "resume") { if (m.status !== "paused" || m.paused?.why === "expired" || m.paused?.why === "tokens") throw new Error("Answer what it is waiting for instead"); await this.resume(ctx.tenant, m); }
    else if (action === "end") { m.status = "ended"; m.pending = []; m.wait = null; }
    else throw new Error("Pause, resume or end");
    await this.keep(ctx.tenant, m, version);
    return { mandateId: m.mandateId, status: m.status };
  }
  private pause(m: Mandate, why: NonNullable<Mandate["paused"]>["why"], said: string): void { m.status = "paused"; m.paused = { why, words: said, at: this.iso() }; m.wait = null; }
  private async resume(tenant: string, m: Mandate): Promise<void> { m.status = "active"; m.paused = null; m.failures = 0; await this.setNext(tenant, m); }

  async setResource(input: Input, ctx: HandlerContext) {
    const resource = name(input.resource, "A resource"), amount = whole(input.amount, "The amount", 0, 1_000_000), why = words(input.why, "why", 300);
    await this.change<Resources, void>(ctx.tenant, resourcesThread, () => ({ schema: 1, capacity: {} }), (r) => { (r.capacity as Record<string, unknown>)[resource] = { amount, why, by: ctx.actor.id, at: this.iso() }; });
    return { resource, amount };
  }

  async list(tenant: string) {
    const held = heldOf(await this.work(tenant)), capacity = await this.resources(tenant);
    const mandates = await Promise.all((await this.duties(tenant)).map(async ([id]) => (await this.mandate(tenant, id)).record));
    return {
      mandates: await Promise.all(mandates.map(async (m) => {
        const institution = (await this.institutions.read<Institution>(tenant, institutionThread(m.institutionId))).record!, overlaps = m.status === "proposed" ? await this.overlaps(tenant, institution, m.terms) : [];
        const open = m.episodes.filter((e) => e.status === "open").length;
        return { mandateId: m.mandateId, institutionId: m.institutionId, institution: institution.title, worldRef: institution.worldRef, terms: m.terms, by: m.by, at: m.at, status: m.status, state: m.status !== "active" ? m.status : open ? "working" : m.pending.length ? "held" : "dormant", paused: m.paused, wait: m.wait, next: Object.values(m.next).sort()[0] ?? null, expiresAt: m.expiresAt, used: m.used, allowed: m.allowed, settled: m.settled, stopped: m.stopped, waiting: m.pending.length, episodes: m.episodes.toReversed(), overlaps, digest: m.status === "proposed" ? this.digest(m, institution, overlaps) : null };
      })),
      resources: Object.entries(capacity).map(([resource, c]) => ({ resource, ...c, used: held.get(resource) ?? 0 })),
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
    return this.signal(ctx.tenant, s);
  }
  /** Kept first, then passed on, then marked as seen, so that a stop in between loses nothing and repeats nothing. */
  private async signal(tenant: string, s: Signal): Promise<{ heardBy: number; repeated: boolean }> {
    if (!(await this.listed(tenant, `${s.source}\n${s.type}`)).length) return { heardBy: 0, repeated: false };
    if ((await this.institutions.read(tenant, signalThread(s.key))).record) return { heardBy: 0, repeated: true };
    await this.index(tenant, (w) => { w.signals[s.key] = s; });
    return { heardBy: await this.deliver(tenant, s), repeated: false };
  }
  private async deliver(tenant: string, s: Signal): Promise<number> {
    let count = 0, failed: unknown, held = false;
    const had: string[] = [];
    if (s.ended) { const c = (await this.institutions.read<InstitutionCase>(tenant, caseThread(s.ended))).record; if (c?.origin?.kind === "mandate") await this.ended(tenant, c, s.type === "settled"); }
    if ((await this.institutions.read(tenant, signalThread(s.key))).record) { await this.index(tenant, (w) => { delete w.signals[s.key]; }); return 0; }
    for (const id of await this.listed(tenant, `${s.source}\n${s.type}`)) try {
      // What a mandate itself set in motion never sets it off again.
      if (s.chain.includes(id) || s.chain.length >= MAX_CHAIN || s.had?.includes(id)) continue;
      const { record: m, version } = await this.mandate(tenant, id);
      if (m.status !== "active" || m.heard.includes(s.key)) continue;
      const watch = watchOf(m, s);
      // Full: it stays in the queue until there is a place. Until then the team it came from starts nothing new (`evaluate`).
      if (watch && !this.hold(m, { key: s.key, why: `${s.type} from ${s.source.startsWith("institution:") ? s.facts.organization ?? "another team" : s.source}`, facts: s.facts, chain: s.chain, since: s.at })) { held = true; continue; }
      if (watch) count++;
      m.heard = [...m.heard, s.key].slice(-KEEP_HEARD);
      await this.keep(tenant, m, version);
      had.push(id);
    } catch (error) { failed = error; }
    // It stays queued until everyone has it, with who had it: a mandate remembers only the last names it heard.
    if ((failed !== undefined || held) && had.length) await this.index(tenant, (w) => { const kept = w.signals[s.key]; if (kept) w.signals[s.key] = { ...kept, had: [...(kept.had ?? []), ...had] }; });
    if (failed !== undefined) throw failed;
    if (held) return count;
    await this.institutions.write(tenant, signalThread(s.key), { schema: 1, ...s, heardBy: count }, 0);
    await this.index(tenant, (w) => { delete w.signals[s.key]; });
    return count;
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
    const over = c.status === "done" || c.closed === true, ended = over || c.status === "stopped", moving = !ended && Object.values(c.steps).some((s) => s.status === "working");
    const type = c.status === "done" ? "settled" : "stopped", source = `institution:${record.institutionId}`, told = c.origin?.kind === "mandate" || (ended && (await this.listed(ctx.tenant, `${source}\n${type}`)).length > 0);
    const facts: Facts = { ...Object.fromEntries(Object.entries(c.facts).slice(0, 40)), organization: record.title.slice(0, 200), case: c.caseId };
    const signal: Signal = { key: hash({ caseId: c.caseId, status: c.closed ? "closed" : c.status, runs: c.runs, steps: c.steps }), source, type, facts, chain: [...(c.origin?.chain ?? []), ...(c.origin?.kind === "mandate" ? [c.origin.id] : [])], at: this.iso(), ended: c.caseId };
    // Before it leaves the list, so that a stop in between has it looked at again.
    if (over) await this.institutions.cells?.over(c);
    const queued = await this.index(ctx.tenant, (work) => {
      const old = work.open[c.caseId];
      // Nobody at this screen can move work another team holds, so it is followed even when a person opened the case.
      if (over) delete work.open[c.caseId]; else work.open[c.caseId] = { ...(old ?? entryOf(c)), status: c.status, moving, auto: c.origin !== undefined || Object.values(c.runs).some((r) => r.elsewhere === true) };
      if (!ended || !told || !old || old.status === c.status) return false;
      work.signals[signal.key] = signal;
      return true;
    });
    if (queued) await this.alone(ctx.tenant, c.caseId, () => this.deliver(ctx.tenant, signal));
  }
  private async ended(tenant: string, c: InstitutionCase, good: boolean): Promise<void> {
    const { record: m, version } = await this.mandate(tenant, c.origin!.id), e = m.episodes.find((x) => x.caseId === c.caseId);
    if (!e || e.status !== "open") return;
    m.used += tokensOf(c) - e.tokens; e.tokens = tokensOf(c); e.status = good ? "settled" : "stopped"; e.endedAt = this.iso();
    if (good) { m.settled++; m.failures = 0; } else { m.stopped++; m.failures++; }
    if (m.status === "active" && !good && m.failures >= m.terms.failuresBeforePause) this.pause(m, "failures", `${m.failures} cases in a row did not pass. The last: ${c.reason}`.slice(0, 600));
    else if (m.status === "active" && m.used >= m.allowed) this.pause(m, "tokens", `${m.used} of ${m.allowed} tokens are used`);
    await this.keep(tenant, m, version);
  }
  /** A person wants a stopped case tried again. What they allowed still holds: it needs its place, its room and its tokens back. */
  async again(tenant: string, c: InstitutionCase): Promise<void> {
    await this.settle(tenant);
    const { record: m, version } = await this.mandate(tenant, c.origin!.id), e = m.episodes.find((x) => x.caseId === c.caseId);
    if (e?.status === "open") return;
    if (m.status === "ended" || m.expiresAt <= this.iso()) throw new Error(`${JSON.stringify(m.terms.title)} has ended, and nothing more is done under it. Open a case yourself instead`);
    this.ownerOf((await this.institutions.institution(tenant, m.institutionId)).record, m.terms);
    if (m.episodes.filter((x) => x.status === "open").length >= m.terms.limits.open) throw new Error(`${JSON.stringify(m.terms.title)} has as many cases open as you allowed. Try this one again when one of them has ended`);
    if ((await this.spent(tenant, m)) >= m.allowed) throw new Error(`The tokens you allowed for ${JSON.stringify(m.terms.title)} are used up. Allow more first`);
    if (!(await this.room(tenant, m, new Map()))) throw new Error(`${m.wait!.resource} is not free now. Try again when it is`);
    if (e) { e.status = "open"; delete e.endedAt; m.stopped--; }
    else m.episodes.push({ caseId: c.caseId, why: "A person wanted it tried again", at: this.iso(), status: "open", tokens: tokensOf(c) });
    await this.keep(tenant, m, version);
    // Running from here on, with its room taken, so that how this try ends is seen as an end of its own.
    await this.index(tenant, (w) => { w.open[c.caseId] = { ...(w.open[c.caseId] ?? { ...entryOf(c), auto: true, ...(m.terms.claims.length ? { claims: m.terms.claims } : {}) }), status: "running", moving: true }; });
  }
  /** Asked before any work of a case is given out, and nowhere else, so that no way round it can be forgotten. Work under way is not cut off. */
  async usedUp(tenant: string, c: InstitutionCase): Promise<boolean> {
    if (c.origin?.kind !== "mandate") return false;
    const { record: m } = await this.mandate(tenant, c.origin.id);
    return (await this.spent(tenant, m, c)) >= m.allowed;
  }
  /** What a mandate has used so far, with the cases that are still open. */
  private async spent(tenant: string, m: Mandate, now?: InstitutionCase): Promise<number> {
    const open = await Promise.all(m.episodes.filter((e) => e.status === "open").map(async (e) => { const c = now?.caseId === e.caseId ? now : (await this.institutions.read<InstitutionCase>(tenant, caseThread(e.caseId))).record; return c ? Math.max(0, tokensOf(c) - e.tokens) : 0; }));
    return m.used + open.reduce((a, b) => a + b, 0);
  }
  /** Cases nobody has finished, by name. */
  async openCases(tenant: string, cell?: string): Promise<ReadonlySet<string>> { return new Set(Object.entries((await this.work(tenant)).open).flatMap(([id, c]) => (cell === undefined || c.cell === cell ? [id] : []))); }
  async retired(tenant: string, institutionId: string): Promise<void> {
    const work = await this.work(tenant);
    if (Object.values(work.open).some((c) => c.institutionId === institutionId && c.auto && c.status !== "stopped")) throw new Error("Work nobody here opened is still going on. Finish it or close it first");
    for (const [id, entry] of await this.duties(tenant)) if (entry.institutionId === institutionId) { const { record: m, version } = await this.mandate(tenant, id); m.status = "ended"; m.pending = []; m.wait = null; await this.keep(tenant, m, version); }
  }

  // ── the loop's turn ──
  /** Does what is due. With nothing due it reads one record and writes none. */
  async evaluate(tenant: string): Promise<void> {
    const { signals, ...seen } = await this.work(tenant), look = (w: Pick<Work, "open" | "due">, now: string) => ({ cases: Object.entries(w.open).filter(([, c]) => c.auto && c.moving), shards: Object.entries(w.due).flatMap(([s, at]) => (at <= now ? [s] : [])) });
    const first = look(seen, this.iso());
    if (this.#agreed.has(tenant) && !first.cases.length && !first.shards.length && !Object.keys(signals).length) return;
    await this.institutions.exclusive(async () => {
      await this.settle(tenant);
      // Read again: what was just set right or passed on counts in this turn already.
      const work = await this.work(tenant), now = this.iso(), { cases, shards } = look(work, now);
      const due = shards.length ? (await this.duties(tenant, shards)).filter(([, m]) => m.status === "active" && m.dueAt !== null && m.dueAt <= now) : [];
      for (const [caseId, open] of cases) await this.alone(tenant, caseId, () => this.push(tenant, caseId, open));
      // Ends that cannot be passed on yet pile up, so the teams they come from start nothing more. Others go on, and so does whoever is full itself: only its work makes room.
      const stuck = new Set(Object.values((await this.work(tenant)).signals).map((s) => s.source));
      const ready: Mandate[] = [];
      for (const [id] of due) await this.alone(tenant, id, async () => { const m = await this.look(tenant, id); if (m && (full(m) || !stuck.has(`institution:${m.institutionId}`))) ready.push(m); });
      // Who goes first is settled once for everything that is ready, so that nobody takes what another was promised.
      ready.sort((a, b) => b.terms.priority - a.terms.priority || (a.before.includes(b.mandateId) ? -1 : b.before.includes(a.mandateId) ? 1 : 0) || a.pending[0]!.since.localeCompare(b.pending[0]!.since) || a.mandateId.localeCompare(b.mandateId));
      const promised = new Map<string, Mandate[]>();
      for (const m of ready) await this.alone(tenant, m.mandateId, () => this.begin(tenant, m.mandateId, promised));
    });
  }
  private async push(tenant: string, caseId: string, open: OpenCase): Promise<void> {
    const got = await this.institutions.read<InstitutionCase>(tenant, caseThread(caseId)), there = await this.institutions.institution(tenant, open.institutionId);
    if (!got.record || there.record.status !== "active") return;
    const kept = canonicalJson(got.record), ctx = asPerson(tenant, open.by), unwanted = await this.unwanted(tenant, open);
    if (unwanted) return this.close(tenant, caseId, unwanted, ctx);
    await this.institutions.advance(there.record, got.record, got.version, ctx, kept);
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
      if (earlier && (earlier.status === "done" || earlier.status === "stopped")) { m.pending = m.pending.filter((x) => x.key !== p.key); await save(); continue; }
      // Stopped after the episode was written and before anything was set aside for it: the room is looked for again.
      const unreserved = known && !(await this.work(tenant)).open[caseId] && !earlier;
      if (!known) {
        if (m.episodes.filter((e) => e.status === "open").length >= m.terms.limits.open || m.opened.count >= m.terms.limits.perDay) return save();
        try { this.ownerOf(institution, m.terms); } catch (error) { this.pause(m, "owner", (error as Error).message); return save(); }
        const most = Math.max(0, ...m.episodes.map((e) => e.tokens)), spent = await this.spent(tenant, m), running = m.episodes.filter((e) => e.status === "open").length;
        if (spent + most >= m.allowed) { this.pause(m, "tokens", `${spent} of ${m.allowed} tokens are used, and a case has taken up to ${most}`); return save(); }
        // What is already going may still need as much as the largest so far. This one waits until that is known.
        if (spent + most * (running + 1) >= m.allowed && running) return save();
        if (!(await this.room(tenant, m, promised))) return save();
        // Written down before it is opened: after a stop the same case is found again by its name.
        m.wait = null; m.opened.count++;
        m.episodes = [...m.episodes, { caseId, why: p.why, at: this.iso(), status: "open" as const, tokens: 0 }];
        while (m.episodes.length > KEEP_EPISODES) { const old = m.episodes.findIndex((e) => e.status !== "open"); if (old < 0) break; m.episodes.splice(old, 1); }
        await this.institutions.write(tenant, mandateThread(id), m, version);
      } else if (unreserved && m.terms.claims.length && !(await this.room(tenant, m, promised))) return save();
      await this.index(tenant, (w) => { w.open[caseId] ??= { institutionId: m.institutionId, status: "running", moving: true, auto: true, by: m.by, mandateId: id, ...(m.terms.claims.length ? { claims: m.terms.claims } : {}) }; });
      await this.institutions.open(institution, at, {
        facts: { ...m.terms.facts, ...p.facts }, doneWhen: m.terms.doneWhen, workspaceId: m.terms.workspaceId, caseId, origin: { kind: "mandate", id, chain: [...p.chain, id] },
        text: `${m.terms.direction}\n\nWhy now: ${p.why}`,
      }, asPerson(tenant, m.by));
      const after = await this.mandate(tenant, id);
      after.record.pending = after.record.pending.filter((x) => x.key !== p.key);
      await this.keep(tenant, after.record, after.version);
    }
  }
  /** Whether what this needs is free. When it is not, says why, so that a person is asked only what nobody has settled yet. */
  private async room(tenant: string, m: Mandate, promised: Map<string, Mandate[]>): Promise<boolean> {
    if (!m.terms.claims.length) return true;
    const capacity = await this.resources(tenant), work = await this.work(tenant), held = heldOf(work);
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
      const open = rivals.filter((r) => r.terms.priority === m.terms.priority && !m.before.includes(r.mandateId) && !r.before.includes(m.mandateId)).map((r) => r.mandateId);
      return block(open.length ? "contested" : "behind", claim, open);
    }
    return true;
  }

  // ── what a person owes an answer ──
  async attention(tenant: string): Promise<{ readonly items: readonly AttentionItem[] }> {
    const work = await this.work(tenant), items: AttentionItem[] = [], known = new Map<string, Institution>();
    const at = async (id: string): Promise<Institution> => known.get(id) ?? (known.set(id, (await this.institutions.institution(tenant, id)).record), known.get(id)!);
    for (const [caseId, open] of Object.entries(work.open)) {
      if (open.status !== "waiting" && open.status !== "stopped") continue;
      const c = (await this.institutions.read<InstitutionCase>(tenant, caseThread(caseId))).record, institution = await at(open.institutionId);
      if (c && institution.status === "active") items.push(...caseItems(institution, c));
    }
    const mandates = new Map<string, Mandate>(), asking: Mandate[] = [];
    for (const id of Object.keys(work.asks)) {
      const m = (await this.mandate(tenant, id)).record;
      asking.push(m); mandates.set(id, m);
      for (const other of m.wait?.others ?? []) if (!mandates.has(other)) mandates.set(other, (await this.mandate(tenant, other)).record);
    }
    const capacity = await this.resources(tenant);
    for (const m of asking) { const item = mandateItem(m, await at(m.institutionId), mandates, capacity); if (item) items.push(item); }
    return { items: items.sort((a, b) => a.at.localeCompare(b.at)) };
  }

  async answer(input: Input, ctx: HandlerContext) {
    const id = text(input.item, "item", 300), choice = text(input.choice, "choice", 40), item = (await this.attention(ctx.tenant)).items.find((i) => i.id === id);
    if (!item) throw new Error("That has been settled already. Nothing was changed");
    if (input.expectedDigest !== item.digest) throw new Error("This has changed since it was shown to you. Look again; nothing was changed");
    if (!item.choices.some((c) => c.id === choice)) throw new Error("That is not one of the choices");
    if (item.kind === "step") return this.institutions.decide({ institutionId: item.institutionId, caseId: item.caseId, interaction: item.step, decision: choice, note: input.note, expectedDigest: decisionDigest((await this.institutions.read<InstitutionCase>(ctx.tenant, caseThread(item.caseId!))).record!, item.step!) }, ctx);
    if (item.kind === "stopped") {
      if (choice === "again") return this.institutions.advanceCall({ institutionId: item.institutionId, caseId: item.caseId }, ctx);
      const c = (await this.institutions.read<InstitutionCase>(ctx.tenant, caseThread(item.caseId!))).record!;
      await this.close(ctx.tenant, c.caseId, input.note ? `${c.reason}. ${words(input.note, "note", 1_000)}` : c.reason, ctx);
      return { caseId: c.caseId, status: "closed" };
    }
    const { record: m, version } = await this.mandate(ctx.tenant, item.mandateId);
    if (choice === "end") { m.status = "ended"; m.pending = []; m.wait = null; }
    else if (choice === "pause") this.pause(m, "person", "Paused by a person");
    else if (choice === "resume") await this.resume(ctx.tenant, m);
    else if (choice === "more") { m.allowed += m.terms.limits.tokens; await this.resume(ctx.tenant, m); }
    else if (choice === "renew") { m.expiresAt = this.iso(this.now() + (Date.parse(m.terms.expiresAt) - Date.parse(m.at))); await this.resume(ctx.tenant, m); }
    else if (choice === "raise") { const w = m.wait!; await this.setResource({ resource: w.resource, amount: w.amount, why: `Raised for ${m.terms.title}` }, ctx); m.wait = null; }
    else if (choice === "first") { m.before = [...new Set([...m.before, ...m.wait!.others])].slice(-MAX_BEFORE); m.wait = null; }
    else if (choice === "after") {
      for (const other of m.wait!.others) { const o = await this.mandate(ctx.tenant, other); o.record.before = [...new Set([...o.record.before, m.mandateId])].slice(-MAX_BEFORE); await this.keep(ctx.tenant, o.record, o.version); }
      m.wait = null;
    }
    await this.keep(ctx.tenant, m, version);
    return { mandateId: m.mandateId, status: m.status };
  }
}

const emptyWork = (): Work => ({ schema: 1, open: {}, due: {}, asks: {}, signals: {} }), emptyDuties = (): Duties => ({ schema: 1, mandates: {} });
const watchOf = (m: Mandate, s: Signal) => m.terms.watches.find((w) => w.kind === "event" && w.source === s.source && w.type === s.type && (w.when === null || compare(parseCondition(w.when)!, s.facts) === true));
/** By size as well as by number: what waits is kept in one record, and a record can only be so large. */
const full = (m: Mandate): boolean => m.pending.length >= MAX_WAITING || canonicalJson(m.pending).length >= MAX_WAITING_CHARS;
const entryOf = (c: InstitutionCase) => ({ institutionId: c.institutionId, by: c.openedBy, ...(c.origin?.kind === "mandate" ? { mandateId: c.origin.id } : {}), ...(c.origin?.kind === "cell" ? { cell: c.origin.id, ...(c.origin.permission ? { permission: c.origin.permission } : {}) } : {}), ...(c.origin?.kind === "institution" ? { parent: c.origin.id } : {}), ...(c.claims ? { claims: c.claims } : {}) });
const shardOf = (id: string): number => parseInt(hash(id).slice(0, 8), 16) % DUTY_SHARDS;
const purposeOf = (i: Institution, t: Terms): string => `serves\n${i.manifest.namespace}\n${t.serves.kind}\n${t.serves.name}`;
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
function caseItems(institution: Institution, c: InstitutionCase): AttentionItem[] {
  const bindings = institution.revisions.find((r) => r.revision === c.revision)!.bindings, who = (role: string) => bindings.find((b) => b.role === role)!.participant;
  const base = { institutionId: institution.institutionId, institution: institution.title, worldRef: institution.worldRef, mandateId: c.origin?.kind === "mandate" ? c.origin.id : null, caseId: c.caseId, role: null, facts: c.facts };
  const evidence = institution.manifest.interactions.flatMap((i) => { const s = c.steps[i.id]!; return s.status === "done" || s.status === "failed" ? [{ step: i.id, by: s.by ?? who(i.performed_by), verdict: s.verdict ?? null, output: (s.output ?? "").slice(0, 2_000), assignmentId: s.assignmentId ?? null }] : []; });
  const line = c.text.split("\n")[0]!, title = line.length > 600 ? `${line.slice(0, 599)}…` : line;
  if (c.status === "stopped") return c.closed ? [] : [{
    ...base, id: `stopped:${c.caseId}`, kind: "stopped", at: c.openedAt, step: null, title, asks: "Try again, or leave it?", because: c.reason, evidence, recommend: null,
    choices: [{ id: "again", label: "Try again", then: "What did not pass is done once more" }, { id: "close", label: "Leave it", then: "The case is closed as not done" }], digest: sha256({ stopped: c.caseId, reason: c.reason, runs: c.runs, steps: evidence }),
  }];
  return institution.manifest.interactions.filter((i) => c.steps[i.id]!.status === "waiting").map((i) => {
    const s = c.steps[i.id]!, unsure = !s.forced && i.when !== null && compare(parseCondition(i.when)!, c.facts) === "unknown", check = i.kind === "review" || i.reviews !== null;
    const ids = unsure ? ["do", "skip"] : check ? ["holds", "fails"] : ["done", "refused"], checked = evidence.filter((e) => e.verdict !== null);
    return {
      ...base, id: `step:${c.caseId}:${i.id}`, kind: "step" as const, at: s.startedAt ?? c.openedAt, step: i.id, role: i.performed_by, title, evidence,
      asks: unsure ? `Does ${i.id} apply? It depends on whether ${i.when}, and that is not known` : check ? `Does the work hold up? (${i.id})` : `${i.id}${i.evidence ? `. Asked for: ${i.evidence}` : ""}`,
      because: `${who(i.performed_by) || "Nobody yet"} holds ${i.performed_by}`,
      choices: ids.map((id) => ({ id, label: LABEL[id]![0], then: LABEL[id]![1] })),
      // Only what somebody else checked is a reason to recommend anything.
      recommend: !unsure && checked.length && checked.every((e) => e.verdict === "holds") ? { choice: ids[0]!, because: `${checked.map((e) => `${e.by} checked it (${e.step})`).join(", ")} and found that it holds` } : null,
      digest: decisionDigest(c, i.id),
    };
  });
}

function mandateItem(m: Mandate, institution: Institution, all: ReadonlyMap<string, Mandate>, capacity: Resources["capacity"]): AttentionItem | null {
  const make = (kind: "paused" | "resource", asks: string, because: string, at: string, choices: Choice[], recommend: AttentionItem["recommend"]): AttentionItem => ({
    id: `${kind}:${m.mandateId}`, kind, at, title: m.terms.title, asks, because, institutionId: institution.institutionId, institution: institution.title, worldRef: institution.worldRef, mandateId: m.mandateId, caseId: null, step: null, role: null, facts: {}, evidence: [], choices, recommend,
    digest: sha256({ mandate: m.mandateId, status: m.status, paused: m.paused, wait: m.wait, used: m.used, allowed: m.allowed, capacity: m.wait ? capacity[m.wait.resource] ?? null : null }),
  });
  const end: Choice = { id: "end", label: "End it", then: "Nobody looks after this any more" }, stop: Choice = { id: "pause", label: "Pause it", then: "It starts nothing until you say so" };
  if (m.status === "paused" && m.paused) {
    const p = m.paused, rate = m.settled ? Math.round(m.used / (m.settled + m.stopped)) : 0;
    if (p.why === "person") return null;
    if (p.why === "tokens") return make("paused", `Allow ${m.terms.limits.tokens} more tokens?`, p.words, p.at, [{ id: "more", label: "Allow as much again", then: `It may use ${m.allowed + m.terms.limits.tokens} in all` }, end], m.settled > m.stopped ? { choice: "more", because: `${m.settled} of ${m.settled + m.stopped} cases were settled, at about ${rate} tokens each` } : null);
    if (p.why === "expired") return make("paused", "Go on with this?", p.words, p.at, [{ id: "renew", label: "Go on for as long again", then: "It starts again under the same limits" }, end], m.settled === 0 ? { choice: "end", because: "It settled nothing in that time" } : null);
    return make("paused", p.why === "owner" ? "Who answers for this?" : "Go on, or end it?", p.words, p.at, [{ id: "resume", label: "Go on", then: "It starts again under the same limits" }, end], null);
  }
  const w = m.wait;
  if (m.status !== "active" || !w || w.kind === "behind") return null;
  const have = capacity[w.resource];
  if (w.kind === "contested") {
    const rivals = w.others.flatMap((o) => all.get(o) ?? []), names = rivals.map((r) => r.terms.title).join(" and "), ratio = (x: Mandate) => (x.settled + x.stopped ? x.settled / (x.settled + x.stopped) : 0);
    return make("resource", `Who gets ${w.resource} first?`, `${m.terms.title} needs ${w.amount}, and ${names} ${rivals.length > 1 ? "are" : "is"} ahead of it. There is ${have?.amount ?? 0} in all, and nothing says who goes first`, w.at,
      [{ id: "first", label: `${m.terms.title} first`, then: `From now on it goes before ${names}. Work under way is finished first` }, { id: "after", label: `${names} first`, then: `From now on ${m.terms.title} waits for it` }],
      rivals.some((r) => ratio(r) > ratio(m)) ? { choice: "after", because: `More of what ${names} started was settled` } : null);
  }
  return make("resource", w.kind === "unset" ? `How much ${w.resource} is there?` : `Allow ${w.amount} of ${w.resource}?`, w.kind === "unset" ? `${m.terms.title} needs ${w.amount}, and nobody has said how much there is` : `${m.terms.title} needs ${w.amount}. The limit is ${have!.amount}: ${have!.why}`, w.at,
    [{ id: "raise", label: `Allow ${w.amount}`, then: `The limit for everybody becomes ${w.amount}` }, stop], null);
}
