// Changes to the organization that an Expert proposes with its result. A proposal is words: it grants nothing and starts nothing.
// It is held against the case records first, and five questions are answered from those records, never by whoever asks. Most
// of them end there. What is left goes to the person the approved model names, bound to its exact words. Only a team that was
// allowed it beforehand may narrow or end its own duty, or make a team for a while, and nothing here lets it do more to itself.
import { changeLeave } from "./rights.ts";
import { createHash } from "node:crypto";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import { canonicalJson } from "../canonicalJson.ts";
import { burden, type Burden } from "./burden.ts";
import { offConcern } from "./concern.ts";
import { compare, parseCondition } from "./conditions.ts";
import { conflictsOf, type Handoff } from "../experts/types.ts";
import { bindingsOf, effectsOf, holderOf, isAuthorizedDecider, reliesOf, wayOut, type Decider } from "./conflicts.ts";
import { sha256, words } from "./manifest.ts";
import { factsOf, type AttentionItem, type Mandate, type StandingWork, type Terms, type Watch } from "./mandates.ts";
import { compilePlan } from "./plan.ts";
import { shaped, tokensOf, worked } from "./service.ts";
import { caseThread, changesThread, changeThread, declinedThread, institutionThread, mandateThread } from "./store.ts";
import type { Binding, Institution, InstitutionCase, Interaction, Manifest } from "./types.ts";

/** Pure deterministic authority rule for orchestrator formation and dissolution of temporary working groups (ORCH-5). */
export function evaluateTemporaryTeamAuthority(
  kind: "team.form" | "team.dissolve",
  input: {
    readonly title: string;
    readonly allows: readonly Allow[];
    readonly leavesOut?: readonly string[];
    readonly mandateNoPlace?: string;
    readonly isOwnTemporaryTeam?: boolean;
  },
): { readonly authorizedWithoutPerson: boolean; readonly reason: string } {
  if (kind === "team.form") {
    if (!input.allows.includes("team.form")) {
      return { authorizedWithoutPerson: false, reason: "No permission given beforehand covers this" };
    }
    if (input.leavesOut && input.leavesOut.length > 0) {
      return { authorizedWithoutPerson: false, reason: `It may make a team for a while, and this one would do without ${input.leavesOut.join(", ")}, where somebody judges the work` };
    }
    if (input.mandateNoPlace) {
      return { authorizedWithoutPerson: false, reason: input.mandateNoPlace };
    }
    return { authorizedWithoutPerson: true, reason: `${input.title} may make a team for a while, out of its own steps and people` };
  }
  if (!input.allows.includes("team.dissolve")) {
    return { authorizedWithoutPerson: false, reason: "No permission given beforehand covers this" };
  }
  if (!input.isOwnTemporaryTeam) {
    return { authorizedWithoutPerson: false, reason: "It may dissolve a team it made, and this is not one" };
  }
  return { authorizedWithoutPerson: true, reason: "It made this team itself, for a while" };
}

export const KINDS = ["duty.new", "duty.revise", "duty.reassign", "duty.retire", "team.form", "team.dissolve", "routine.change", "resource.change", "capability.need"] as const;
export type ChangeKind = (typeof KINDS)[number];
/** What a person may let a team do by itself. Of the changes, each only so far as it narrows or ends what is the team's own. */
export const ALLOWS = ["duty.revise", "duty.retire", "routine.change", "team.form", "team.dissolve", "team.staff", "case.open", "organization.overview"] as const;
export type Allow = (typeof ALLOWS)[number];
type Input = Record<string, unknown>;
export interface CaseRef { readonly caseId: string; readonly at: string; readonly status: string; readonly shows: boolean }
export interface Answer<T> { readonly value: T; readonly because: string }
export interface Answers {
  readonly coveredBy: Answer<string | null>; readonly teamsAble: Answer<readonly { readonly id: string; readonly title: string }[]>; readonly temporaryEnough: Answer<boolean>;
  readonly standingCheaper: Answer<boolean>; readonly needsAuthority: Answer<Decider | null>;
}
export interface Change {
  readonly schema: 1; readonly id: string; readonly kind: ChangeKind; readonly by: { readonly institution: string; readonly title: string; readonly case: string | null; readonly step: string | null; readonly holder: string };
  readonly target?: { readonly id: string; readonly title: string }; readonly to?: { readonly id: string; readonly title: string }; terms?: Input;
  readonly reason: string; readonly shows: string; evidence: CaseRef[]; answers: Answers | null; digest: string; readonly at: string;
  status: "proposed" | "refused" | "waiting" | "approved" | "declined" | "applied" | "withdrawn";
  /** What the answers led to: a team that has it already, no standing duty as single cases cost less, one case in another team or in this one, or the change itself. `none`: it came to no answer. */
  outcome: "none" | "covered" | "single-cases" | "case-there" | "case-here" | "change"; because: string; decidedBy: Decider | null;
  settled?: { readonly by: string; readonly at: string; readonly note: string }; effect?: { readonly caseId?: string; readonly institutionId?: string; readonly mandateId?: string };
  /** How many of the cases it cites its new condition would have started all the same. Not there when it changes no condition, or when a case does not say. */
  still?: { readonly cases: number; readonly of: number };
  /** What the target looked like when this was worked out, and which version of it that was. Approving it against anything else is refused. */
  base?: string; version?: number;
  /** The duty whose permission covers it. Set when nobody has to be asked, and what is then done is done under that duty or not at all. */
  under?: string;
  /** It was agreed to, and could not be done yet. */
  stuck?: { readonly words: string; readonly at: string }; burden?: { readonly before: Burden };
}

const MIN_CASES = 3, REMEMBER_MS = 30 * 86_400_000, KEEP_CHANGES = 500, ONE_SPELL_MS = 2 * 86_400_000, TRY_AGAIN_MS = 60_000, MAX_TEAM_MS = 30 * 86_400_000;
const hash = (v: unknown): string => createHash("sha256").update(canonicalJson(v)).digest("hex").slice(0, 40);
export const changeDigest = (c: Pick<Change, "kind" | "target" | "to" | "terms" | "reason" | "shows" | "because" | "still" | "evidence" | "answers" | "outcome" | "base">): string =>
  sha256({ kind: c.kind, target: c.target ?? null, to: c.to ?? null, terms: c.terms ?? null, reason: c.reason, shows: c.shows, because: c.because, still: c.still ?? null, evidence: c.evidence, answers: c.answers, outcome: c.outcome, base: c.base ?? null });
const MOVED = "What this would change was changed after it was agreed to. It was not applied, and what is there now stays";
const makes = (i: Institution, what: string): boolean => { const m = worked(i); return !compilePlan(m, bindingsOf(i)).blockers.length && m.interactions.some((x) => x.resource?.toLowerCase() === what.toLowerCase()); };
const plainly = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 600);
const yes = <T>(value: T, because: string): Answer<T> => ({ value, because });
const conditionsIn = (terms: Input | undefined): string[] => (Array.isArray(terms?.watches) ? (terms.watches as readonly { when?: unknown }[]) : []).flatMap((w) => (typeof w?.when === "string" && w.when.trim() ? [w.when.trim()] : []));
/** A person cannot be expected to hold a condition against each case. Only said when every watch has one and every case answers it. */
function stillStarts(terms: Input | undefined, cases: readonly InstitutionCase[]): Pick<Change, "still"> {
  // A calendar, a folder or an event without a condition starts cases whatever the numbers are.
  const read = conditionsIn(terms).map(parseCondition), watches = Array.isArray(terms?.watches) ? (terms.watches as readonly { kind?: unknown }[]) : [];
  if (!read.length || read.length !== watches.length || watches.some((w) => w?.kind !== "event") || !cases.length) return {};
  const met = cases.map((c) => read.map((w) => (w ? compare(w, factsOf(c)) : "unknown")));
  return met.some((all) => all.includes("unknown") && !all.includes(true)) ? {} : { still: { cases: met.filter((all) => all.includes(true)).length, of: cases.length } };
}
const PARTS: Readonly<Record<string, string>> = { title: "its name", direction: "what it looks after", watches: "when it starts a case", doneWhen: "what counts as done", owner: "who answers for it", limits: "its limits", priority: "how much it matters", expiresAt: "how long it lasts", claims: "what it needs" };
/** What a new version of a responsibility changes, in a few words. */
const changed = (terms: Input | undefined): string => { const given = Object.keys(terms ?? {}), said = [...Object.keys(PARTS).filter((k) => given.includes(k)).map((k) => PARTS[k]!), ...(given.some((k) => !(k in PARTS)) ? ["its other terms"] : [])]; return said.length ? said.join(", ").replace(/, ([^,]*)$/, " and $1") : "it"; };
const named = (d: Decider): string => (d.holder ? `${d.holder} (${d.role}, ${d.institution})` : `${d.role || "the person who runs"} ${d.institution}`);
/** Counts that may go down, and nothing else. */
const fewer = (was: unknown, now: unknown): boolean => typeof was === "number" && typeof now === "number" && now <= was;
const among = (all: unknown, some: unknown): boolean => Array.isArray(all) && Array.isArray(some) && some.every((x) => all.some((y) => canonicalJson(x) === canonicalJson(y)));
/** Each watch is one of those it had, or one of those looked at less often, and none stands for two. */
function rarer(was: readonly Watch[], now: readonly Watch[]): boolean {
  const left = [...was], take = (fits: (old: Watch) => boolean): boolean => { const at = left.findIndex(fits); if (at >= 0) left.splice(at, 1); return at >= 0; };
  // Watches are alternatives, and what reads them may tell by the ones that are left who decides. Taking one of two for the same event away says something else about it.
  const event = (w: Watch) => (w.kind === "event" ? `${w.source}\n${w.type}` : undefined);
  if (was.some((o) => event(o) !== undefined && !now.some((w) => canonicalJson(w) === canonicalJson(o)) && now.some((w) => event(w) === event(o)))) return false;
  const rest = (w: Watch) => { const { recurrence: _r, everyMinutes: _e, ...other } = w as Watch & Record<string, unknown>; return canonicalJson(other); }, days = (r: { kind: string; weekdays?: readonly number[] }) => (r.kind === "daily" ? [0, 1, 2, 3, 4, 5, 6] : r.weekdays ?? []);
  return now.filter((w) => !take((old) => canonicalJson(old) === canonicalJson(w))).every((w) => take((old) => rest(old) === rest(w) && (
    (old.kind === "repository" && w.kind === "repository" && w.everyMinutes >= old.everyMinutes)
    || (old.kind === "calendar" && w.kind === "calendar" && old.recurrence.kind !== "once" && w.recurrence.kind === "weekly" && old.recurrence.time === w.recurrence.time && old.recurrence.timezone === w.recurrence.timezone && among(days(old.recurrence), w.recurrence.weekdays) && new Set(w.recurrence.weekdays).size === w.recurrence.weekdays.length))));
}
/** The only ways a duty gets narrower. A term that is not here, or that is different in any other way, is wider: what a duty moves or needs says when others wait for it, so saying less of that is no narrowing either. */
const NARROWER: Readonly<Record<string, (was: unknown, now: unknown) => boolean>> = {
  "limits.open": fewer, "limits.perDay": fewer, "limits.tokens": fewer, "limits.payment": fewer, failuresBeforePause: fewer, priority: fewer,
  expiresAt: (was, now) => typeof was === "string" && typeof now === "string" && now <= was, doneWhen: (was, now) => among(now, was), allows: (was, now) => among(was, now), watches: (was, now) => rarer(was as Watch[], now as Watch[]),
};
/** Every term, old and new, held against each other. What is left is what asks for more, checks less, or cannot be told apart from that. */
export function wider(was: Terms, now: Terms): string[] {
  const flat = (t: Terms): Record<string, unknown> => { const { limits, ...rest } = t; return { ...rest, ...Object.fromEntries(Object.entries(limits).map(([k, v]) => [`limits.${k}`, v])) }; }, [old, next] = [flat(was), flat(now)];
  return [...new Set([...Object.keys(old), ...Object.keys(next)])].filter((k) => canonicalJson(old[k] ?? null) !== canonicalJson(next[k] ?? null) && !NARROWER[k]?.(old[k], next[k]));
}

export class Changes {
  constructor(readonly standing: StandingWork) {}
  private get institutions() { return this.standing.institutions; }
  /** A change as it stands. One that nobody could answer when it was proposed is answered by whoever can now; whom it was asked of stays otherwise. */
  async read(tenant: string, id: string): Promise<Change | undefined> {
    const c = (await this.institutions.read<Change>(tenant, changeThread(id))).record, mine = c?.status === "waiting" && !c.decidedBy?.holder ? await this.there(tenant, c.by.institution) : undefined;
    if (!c || !mine) return c;
    try {
      // Not whether a permission would cover it by now: it was put to a person, and stays a question for one.
      const { decides } = await this.whoDecides(tenant, c, mine);
      if (!decides.holder || !c.answers) return c;
      const now = yes(decides, `No permission given beforehand covered this. ${named(decides)} decides`);
      const next = { ...c, decidedBy: decides, because: c.because === c.answers.needsAuthority.because ? now.because : c.because, answers: { ...c.answers, needsAuthority: now } };
      return { ...next, digest: changeDigest(next) };
    } catch (error) { if (!(error instanceof Error) || error.message === "stopped") throw error; return c; } // What it is about is gone.
  }
  private async there(tenant: string, id: string): Promise<Institution | undefined> { return (await this.institutions.read<Institution>(tenant, institutionThread(id))).record; }
  private async duty(tenant: string, id: string): Promise<Mandate | undefined> { return (await this.institutions.read<Mandate>(tenant, mandateThread(id))).record; }
  private async save(tenant: string, c: Change): Promise<void> {
    const got = await this.institutions.read<Change>(tenant, changeThread(c.id));
    if (canonicalJson(got.record ?? null) !== canonicalJson(c)) await this.institutions.write(tenant, changeThread(c.id), c, got.version);
  }

  private async heard(tenant: string, offer: Pick<Handoff, "conflict" | "conflicts"> | undefined, by: { readonly record: Institution; readonly c: InstitutionCase; readonly step: string; readonly holder: string }): Promise<void> {
    for (const conflict of conflictsOf(offer)) try { await this.standing.conflicts.heard(tenant, conflict, by); }
    // It stays on the step as it was said. A model that got it wrong must not stop the case.
    catch (error) { if (!(error instanceof Error) || error.message === "stopped") throw error; console.warn(`[standing] ${by.c.caseId}/${by.step}: a conflict was not taken up: ${error.message}`); }
  }
  /** What an Expert's return asked for, read once however often the case is looked at. */
  async take(tenant: string, record: Institution, c: InstitutionCase, step: string): Promise<void> {
    const s = c.steps[step]!, i = record.manifest.interactions.find((x) => x.id === step)!, holder = record.revisions.find((r) => r.revision === c.revision)!.bindings.find((b) => b.role === i.performed_by)!.participant;
    await this.heard(tenant, s.offer, { record, c, step, holder });
    if (s.offer?.proposal) await this.propose(tenant, `change-${hash({ case: c.caseId, step, assignment: s.assignmentId ?? null })}`, s.offer.proposal, { record, c, step, holder });
  }

  /** What a Team's coordinator asked for in its own return, read once however often the case is looked at (ORCH-5). */
  async takeCoordinator(
    tenant: string,
    record: Institution,
    c: InstitutionCase,
    stage: string,
    offer: { readonly assignmentId: string; readonly holder: string; readonly proposal?: Record<string, unknown>; readonly conflict?: Record<string, unknown>; readonly conflicts?: Record<string, unknown>[] },
  ): Promise<void> {
    const step = `stage:${stage}`;
    await this.heard(tenant, offer, { record, c, step, holder: offer.holder });
    if (offer.proposal) await this.propose(tenant, `change-${hash({ case: c.caseId, step, assignment: offer.assignmentId })}`, offer.proposal, { record, c, step, holder: offer.holder });
  }

  /** `found`: Workbench saw it in the records itself, so what it cites is real and is not held against the wish of an Expert. */
  async propose(tenant: string, id: string, raw: Input, by: { readonly record: Institution; readonly c?: InstitutionCase; readonly step?: string; readonly holder: string; readonly found?: true }): Promise<Change> {
    const there = await this.read(tenant, id), ctx = this.asOwner(tenant, by);
    if (there && there.status !== "proposed" && there.status !== "approved") return there;
    if (there?.status === "approved") return this.carry(tenant, there, await ctx);
    const str = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : ""), kind = raw.kind as ChangeKind;
    const c: Change = {
      schema: 1, id, kind, by: { institution: by.record.institutionId, title: by.record.title, case: by.c?.caseId ?? null, step: by.step ?? null, holder: by.holder }, reason: str(raw.reason, 2_000), shows: str(raw.shows, 200), at: this.standing.iso(),
      evidence: [...new Set((Array.isArray(raw.evidence) ? raw.evidence : []).map((e) => String(e).slice(0, 100)))].map((caseId) => ({ caseId, at: "", status: "", shows: false })), answers: null, digest: "", status: "proposed", outcome: "none", because: "", decidedBy: null,
      ...(raw.terms && typeof raw.terms === "object" && !Array.isArray(raw.terms) ? { terms: raw.terms as Input } : {}), ...(raw.target ? { target: { id: str(raw.target, 200), title: str(raw.target, 200) } } : {}), ...(raw.to ? { to: { id: str(raw.to, 200), title: str(raw.to, 200) } } : {}),
    };
    // Compute all five discovery answers and judge BEFORE persisting any proposal record (no null-answers record is written).
    let judged: Change;
    try { judged = await this.judge(tenant, c, by); }
    catch (error) {
      if (error instanceof Error && error.name !== "Error") throw error;
      const fallback = await this.fallbackAnswers(tenant, c, by.record, [], plainly(error));
      judged = { ...c, answers: fallback, status: "refused", outcome: "none", because: plainly(error) };
    }
    judged.digest = changeDigest(judged);
    // Named on the list first: a proposal on record is always one that can be found.
    await this.standing.change<{ ids: string[] }, void>(tenant, changesThread, () => ({ ids: [] }), (l) => { if (!l.ids.includes(id)) l.ids = [...l.ids, id].slice(-KEEP_CHANGES); });
    if (judged.status === "waiting") await this.remember(tenant, judged, "waiting");
    // One that is already allowed is on the list too until it is carried out, so that a stop in between cannot lose it.
    if (judged.status === "waiting" || judged.status === "approved") await this.standing.index(tenant, (w) => { (w.matters ??= {})[id] = judged.status === "approved" ? "approved" : "change"; });
    await this.save(tenant, judged);
    return judged.status === "approved" ? this.carry(tenant, judged, await ctx) : judged;
  }
  /** Work a team was allowed beforehand is done in the name of whoever allowed it. */
  private async asOwner(tenant: string, by: { readonly record: Institution; readonly c?: InstitutionCase }): Promise<HandlerContext> {
    const own = await this.own(tenant, by.c);
    return { tenant, actor: { id: own?.by ?? by.c?.openedBy ?? by.record.revisions[0]!.by, kind: "user" } } as unknown as HandlerContext;
  }
  /** The duty this case runs under, while it is in force. A case that a person, another team or another cell asked for has none, and nor has one of a team made for a while: that works for a duty of another team, and is not allowed what that team is. */
  private async own(tenant: string, c?: InstitutionCase): Promise<Mandate | undefined> {
    const m = c?.origin?.kind === "mandate" ? await this.duty(tenant, c.origin.id) : undefined;
    return m && m.institutionId === c!.institutionId && m.status === "active" && m.expiresAt > this.standing.iso() ? m : undefined;
  }

  private async judge(tenant: string, c: Change, by: { readonly record: Institution; readonly c?: InstitutionCase; readonly found?: true }): Promise<Change> {
    if (!KINDS.includes(c.kind)) throw new Error("That is no change to an organization");
    if (!c.reason) throw new Error("It does not say why");
    const refuseWith = async (because: string, cases: readonly InstitutionCase[], more: Partial<Change> = {}): Promise<Change> => {
      const answers = more.answers ?? await this.fallbackAnswers(tenant, { ...c, ...more }, by.record, cases, because);
      return { ...c, ...more, answers, status: "refused", outcome: "none", because };
    };
    if (c.evidence.length > 50) return refuseWith(`At most 50 distinct citations may be given; received ${c.evidence.length}`, []);
    // 1. What it cites has to be on record and has to show what it says — no missing or mismatched citations are ignored.
    const shows = by.found ? undefined : parseCondition(c.shows);
    if (!by.found && !shows) return refuseWith("It does not say, in one comparison, what its cases show", []);
    if (shows && compare(shows, { case_status: "done", case_tokens: 0, case_late: false, case_failed: "none" }) === true) return refuseWith(`That is so of any case that went well (${c.shows}). It shows nothing`, []);
    // Its own cases, or those of the team it speaks of. Others may be fine or not for reasons of their own.
    const targetDuty = c.target?.id.startsWith("mandate-") ? await this.duty(tenant, c.target.id) : undefined;
    const about = new Set([by.record.institutionId, by.record.temporary?.of, c.target?.id, c.to?.id, targetDuty?.institutionId]);
    const evidence: CaseRef[] = [], cases: InstitutionCase[] = [];
    for (const e of c.evidence) {
      const at = (await this.institutions.read<InstitutionCase>(tenant, caseThread(e.caseId))).record;
      const inScope = !!at && (by.found ? about.has(at.institutionId) || (targetDuty !== undefined && at.origin?.kind === "mandate" && at.origin.id === targetDuty.mandateId) : about.has(at.institutionId));
      const ok = inScope && (!shows || compare(shows, factsOf(at!)) === true);
      evidence.push({ caseId: e.caseId, at: at?.openedAt ?? "", status: at ? (at.closed ? "closed" : at.status) : "not on record", shows: ok });
      if (at && ok) cases.push(at);
    }
    const minRequired = c.kind === "team.dissolve" ? 1 : MIN_CASES;
    const missing = evidence.filter((e) => e.status === "not on record");
    const mismatched = evidence.filter((e) => e.status !== "not on record" && !e.shows);
    if (cases.length < minRequired) return refuseWith(`It cites ${cases.length} ${cases.length === 1 ? "case" : "cases"} on record that ${cases.length === 1 ? "shows" : "show"} this (${c.shows}). It takes ${minRequired}`, cases, { evidence });
    if (missing.length > 0) return refuseWith(`It cites ${missing.length} ${missing.length === 1 ? "occurrence" : "occurrences"} not on record (${missing.map((e) => e.caseId).join(", ")})`, cases, { evidence });
    if (mismatched.length > 0) return refuseWith(`It cites ${mismatched.length} ${mismatched.length === 1 ? "occurrence" : "occurrences"} that do not match the concern (${c.shows || "finding"}): ${mismatched.map((e) => e.caseId).join(", ")}`, cases, { evidence });
    const with_: Change = { ...c, evidence }, own = await this.own(tenant, by.c);
    let shaped: Change;
    try { shaped = await this.shape(tenant, with_, by.record, own, by.c); }
    catch (error) {
      if (error instanceof Error && error.name !== "Error") throw error;
      return refuseWith(plainly(error), cases, { evidence });
    }
    // The comparison has to bear on the concern claimed (fact, value, direction: `concern.ts`) and agree with what the duty watches for.
    if (shows && c.kind === "duty.new") {
      const servesName = String((shaped.terms?.serves as { name?: unknown } | undefined)?.name ?? "");
      const concernText = [shaped.reason, String(shaped.terms?.title ?? ""), String(shaped.terms?.direction ?? ""), servesName, JSON.stringify(shaped.terms?.watches ?? []), JSON.stringify(shaped.terms?.doneWhen ?? []), String(shaped.terms?.intervene ?? ""), String(shaped.terms?.endWhen ?? ""), String(shaped.terms?.evidence ?? ""), JSON.stringify(shaped.terms?.facts ?? {}), JSON.stringify(shaped.terms?.effects ?? {}), JSON.stringify(shaped.terms?.relies ?? [])].join(" ").toLowerCase();
      const claim = [String(shaped.terms?.title ?? ""), String(shaped.terms?.direction ?? ""), servesName].join(" . ");
      const off = offConcern(shows, String(shaped.reason ?? ""), claim, concernText);
      if (off) return refuseWith(`The comparison (${c.shows}) does not match: ${off}`, cases, { ...shaped });
      const watches = Array.isArray(shaped.terms?.watches) ? shaped.terms.watches : [];
      const watchConds = conditionsIn(shaped.terms).map(parseCondition).filter((x): x is NonNullable<typeof x> => Boolean(x));
      if (watches.length > 0 && watchConds.length === watches.length && cases.some((k) => watchConds.every((wc) => compare(wc, factsOf(k)) === false))) return refuseWith(`The cited cases contradict the proposed watch condition (${conditionsIn(shaped.terms).join(", ")})`, cases, { ...shaped });
      // A watch on the very fact the cases are cited for must be one they meet.
      // Any one watch starts the duty, so another that they do meet, or that asks nothing, is enough.
      if (watchConds.length === watches.length && cases.some((k) => watchConds.some((wc) => wc.fact === shows.fact && compare(wc, factsOf(k)) === false) && !watchConds.some((wc) => compare(wc, factsOf(k)) === true))) return refuseWith(`The cited cases contradict the proposed watch condition (${conditionsIn(shaped.terms).join(", ")})`, cases, { ...shaped });
    }
    // 2. Answer the five discovery questions from records BEFORE deciding or recording any outcome.
    const answers = await this.answers(tenant, shaped, by.record, cases, own), done = { ...shaped, answers, ...stillStarts(shaped.terms, cases) };
    // 3. Asked already, or answered with no not long ago.
    // A human decline blocks re-proposal regardless of authority; a merely waiting escalation
    // never blocks a pre-authorized caller (`answers.needsAuthority.value === null`) such as
    // an orchestrator dissolving its own temporary team (ORCH-5 / ticket-307).
    const asked = (await this.institutions.read<{ id: string; how: string; until: string }>(tenant, declinedThread(this.gist(shaped)))).record;
    if (asked && asked.id !== c.id && asked.until > this.standing.iso() && (asked.how === "declined" || (asked.how === "waiting" && answers.needsAuthority.value !== null))) {
      return { ...done, status: "refused", outcome: "none", because: asked.how === "declined" ? `A person said no to this. It is not asked again before ${asked.until.slice(0, 10)}` : "This was proposed already and waits for an answer" };
    }
    // 4. The five answers govern the outcome.
    if (answers.coveredBy.value) return { ...done, status: "refused", outcome: "covered", because: answers.coveredBy.because };
    if (c.kind === "duty.new") {
      if (answers.teamsAble.value.length) return { ...done, outcome: "case-there", status: "waiting", because: answers.teamsAble.because, decidedBy: answers.needsAuthority.value };
      if (answers.temporaryEnough.value) {
        const free = answers.needsAuthority.value === null;
        return { ...done, outcome: "case-here", status: free ? "approved" : "waiting", ...(free && own ? { under: own.mandateId } : {}), because: answers.temporaryEnough.because, decidedBy: answers.needsAuthority.value };
      }
      if (!answers.standingCheaper.value) return { ...done, status: "refused", outcome: "single-cases", because: answers.standingCheaper.because };
    }
    const free = answers.needsAuthority.value === null;
    return { ...done, outcome: "change", status: free ? "approved" : "waiting", ...(free && own ? { under: own.mandateId } : {}), because: answers.needsAuthority.because, decidedBy: answers.needsAuthority.value };
  }

  /** Derives all five discovery answers even when validation/shaping fails early, so no proposal is ever persisted with null answers. */
  private async fallbackAnswers(tenant: string, c: Change, mine: Institution, cases: readonly InstitutionCase[], why: string): Promise<Answers> {
    const { temporaryEnough, standingCheaper } = this.caseAnswers(cases);
    const decides = await this.standing.conflicts.decider(tenant, [mine], "");
    // Still derive coverage & capable teams from persisted records whenever a concern can be identified.
    let coveredBy: Answer<string | null> = yes(null, `Not covered: ${why}`);
    let teamsAble: Answer<{ readonly id: string; readonly title: string }[]> = yes([], `Not routed to another team: ${why}`);
    try {
      const t = c.terms as Partial<Terms> | undefined;
      if (c.kind === "duty.new" && t && t.serves && typeof t.serves === "object" && "kind" in t.serves && "name" in t.serves) {
        const same = await this.standing.overlaps(tenant, mine, t as Terms);
        if (same.length) coveredBy = yes(same[0]!.institution, `${same[0]!.institution} already looks after this (${same[0]!.title}). ${same[0]!.same}`);
        else coveredBy = yes(null, "No standing responsibility in force serves the same purpose or acts on the same events");
        const wanted = [...new Set([...(t.serves.kind === "step" ? [mine.manifest.interactions.find((i) => i.id === t.serves!.name)?.resource] : []), ...effectsOf(t as Terms).map((e) => e.subject), ...reliesOf(t as Terms).map((r) => r.subject)].filter((x): x is string => !!x))];
        const able: { id: string; title: string }[] = [], what: string[] = [];
        for (const w of wanted) for (const id of await this.standing.able(tenant, w)) { const i = id === mine.institutionId ? undefined : await this.there(tenant, id); if (i?.status === "active" && makes(i, w) && !able.some((a) => a.id === id)) { able.push({ id: i.institutionId, title: i.title }); what.push(w); } }
        if (able.length) teamsAble = yes(able.slice(0, 5), `${able[0]!.title} makes ${what[0]} as part of its approved work, so one case there is enough`);
        else teamsAble = yes([], wanted.length ? `No other team at work makes ${wanted.join(" or ")}` : "It names nothing another team makes");
      }
    } catch { /* partial terms may be unreadable on malformed proposals */ }
    return {
      coveredBy,
      teamsAble,
      temporaryEnough,
      standingCheaper,
      needsAuthority: yes(decides, `Refused before approval (${why}). ${named(decides)} would decide`),
    };
  }
  private caseAnswers(cases: readonly InstitutionCase[]): Pick<Answers, "temporaryEnough" | "standingCheaper"> {
    const times = cases.map((x) => Date.parse(x.openedAt)).sort((a, b) => a - b), one = new Set(cases.map((x) => canonicalJson(x.facts))).size === 1, spell = times.length > 0 && times.at(-1)! - times[0]! <= ONE_SPELL_MS;
    const temporaryEnough = cases.length === 0 ? yes(false, "No qualifying cases on record") : one && spell ? yes(true, `All ${cases.length} cases are about the same thing (${Object.entries(cases[0]!.facts).slice(0, 4).map(([k, v]) => `${k} = ${v}`).join(", ") || "no facts"}) and came within two days. Putting that right once is enough`) : yes(false, one ? `It came back over ${Math.round((times.at(-1)! - times[0]!) / 86_400_000)} days` : `The ${cases.length} cases are about different things`);
    const byHand = cases.filter((x) => !x.origin).length + cases.filter((x) => Object.values(x.runs).some((r) => r.try > 1)).length, good = cases.filter((x) => x.status === "done"), used = cases.reduce((n, x) => n + tokensOf(x), 0), each = good.length ? good.reduce((n, x) => n + tokensOf(x), 0) / good.length : 0;
    const again = Math.round(used - each * cases.length), cheaper = cases.length >= MIN_CASES && (byHand >= MIN_CASES || (good.length > 0 && again > used / 2));
    const standingCheaper = yes(cheaper, `A person had to step in ${byHand} ${byHand === 1 ? "time" : "times"} for ${cases.length} cases, and they used ${used} tokens${good.length ? `, ${Math.max(0, again)} more than the same number that went well` : ""}. ${cheaper ? "A standing duty saves that" : "A standing duty would cost more than it saves"}`);
    return { temporaryEnough, standingCheaper };
  }

  /** The proposal with its names resolved and its terms read, or the reason they cannot be. */
  private async shape(tenant: string, c: Change, mine: Institution, own: Mandate | undefined, from?: InstitutionCase): Promise<Change> {
    const terms = c.terms ?? {}, need = (id: string | undefined, what: string): string => { if (!id) throw new Error(`It does not say which ${what}`); return id; };
    const duty = async (): Promise<Mandate> => { const m = await this.duty(tenant, need(c.target?.id ?? own?.mandateId, "duty")); if (!m || m.status === "ended" || m.status === "proposed") throw new Error("The standing responsibility it names is not one that is at work"); return m; };
    const team = async (id: string | undefined): Promise<Institution> => { const i = await this.there(tenant, need(id, "team")); if (!i || i.status !== "active") throw new Error("The team it names is not at work"); return i; };
    const lasting = (i: Institution): Institution => { if (i.temporary) throw new Error(`${i.title} was made for a while, for one piece of work. It is given no standing responsibility and makes no team`); return i; };
    const on = (m: Mandate) => ({ target: { id: m.mandateId, title: m.terms.title }, version: m.revision ?? 1, base: sha256({ revision: m.revision ?? 1, status: m.status, terms: m.terms, expiresAt: m.expiresAt }) });
    switch (c.kind) {
      case "duty.new": {
        lasting(mine);
        const people = mine.manifest.roles.map((r) => r.name).filter((r) => bindingsOf(mine).find((b) => b.role === r)?.substrate === "person");
        // What it left out is filled in from its own case, and the person is shown the whole of it.
        const full = { owner: own?.terms.owner ?? people[0], doneWhen: from?.doneWhen.length ? [...from.doneWhen] : undefined, facts: {}, limits: { open: 1, perDay: 5, tokens: 100_000, payment: 0, ...((terms.limits && typeof terms.limits === "object" && !Array.isArray(terms.limits)) ? terms.limits as Input : {}) }, expiresAt: this.standing.iso(this.standing.now() + 90 * 86_400_000), intervene: own?.terms.intervene ?? "risk = high", endWhen: own?.terms.endWhen ?? "settled >= 1000", evidence: own?.terms.evidence ?? "evidence_recorded = true", direction: c.reason, ...terms, ...(terms.limits && typeof terms.limits === "object" && !Array.isArray(terms.limits) ? { limits: { open: 1, perDay: 5, tokens: 100_000, payment: 0, ...(terms.limits as Input) } } : {}), workspaceId: from?.workspaceId ?? terms.workspaceId, startNow: false };
        return { ...c, target: { id: mine.institutionId, title: mine.title }, terms: this.standing.terms(full, mine) as unknown as Input, base: sha256({ revision: mine.revision, status: mine.status }) };
      }
      case "duty.revise": case "routine.change": {
        if (c.kind === "routine.change" && (terms.without !== undefined || terms.always !== undefined)) {
          const i = await team(c.target?.id ?? mine.institutionId), read = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x) => { const s = i.manifest.interactions.find((y) => y.id === x); if (!s) throw new Error(`${i.title} has no step called ${String(x)}`); if (s.kind === "settlement") throw new Error(`${s.id} settles the work. It cannot be left out`); return s.id; });
          const to = { without: read(terms.without), always: read(terms.always) };
          this.institutions.shape(i, to);
          return { ...c, target: { id: i.institutionId, title: i.title }, terms: to, version: i.revision, base: sha256({ revision: i.revision, status: i.status }) };
        }
        const m = await duty(), i = (await this.there(tenant, m.institutionId))!, patch = c.kind === "routine.change" ? { watches: terms.watches } : terms;
        const next = this.standing.revised(m, patch, i);
        if (canonicalJson(next) === canonicalJson({ ...m.terms, expiresAt: next.expiresAt }) && next.expiresAt === m.expiresAt) throw new Error("It changes nothing");
        return { ...c, terms: patch, ...on(m) };
      }
      case "duty.retire": { const { terms: _t, ...bare } = c; return { ...bare, ...on(await duty()) }; }
      case "duty.reassign": {
        const m = await duty(), i = lasting(await team(c.to?.id)), { without: _w, ...given } = { ...terms } as Input;
        if (i.institutionId === m.institutionId) throw new Error(`${i.title} has it already`);
        const roles = i.manifest.roles.map((r) => r.name), owner = given.owner ?? (roles.includes(m.terms.owner) ? m.terms.owner : roles.find((r) => bindingsOf(i).find((b) => b.role === r)?.substrate === "person"));
        const next = this.standing.terms({ ...m.terms, expiresAt: m.expiresAt, ...given, owner }, i);
        return { ...c, ...on(m), to: { id: i.institutionId, title: i.title }, terms: next as unknown as Input };
      }
      case "team.form": {
        const ids = Array.isArray(terms.steps) ? terms.steps.map(String) : [], until = typeof terms.until === "string" && Number.isFinite(Date.parse(terms.until)) ? Date.parse(terms.until) : this.standing.now() + 7 * 86_400_000;
        const made = part(lasting(mine), ids), latest = Math.min(this.standing.now() + MAX_TEAM_MS, own ? Date.parse(own.expiresAt) : Infinity);
        if (until <= this.standing.now()) throw new Error("The team would be over before it starts");
        return { ...c, target: { id: mine.institutionId, title: mine.title }, terms: { title: words(terms.title ?? `${mine.title}, for a while`, "title", 100), purpose: words(terms.purpose ?? c.reason, "purpose", 2_000), steps: made.manifest.interactions.map((i) => i.id), leavesOut: made.lost, until: this.standing.iso(Math.min(until, latest)) }, base: sha256({ revision: mine.revision, status: mine.status }) };
      }
      case "team.dissolve": { const i = await team(c.target?.id), { terms: _t, ...bare } = c; return { ...bare, target: { id: i.institutionId, title: i.title }, base: sha256({ status: i.status }) }; }
      case "resource.change": {
        const resource = need(c.target?.id, "resource"), amount = terms.amount, now = (await this.standing.resources(tenant))[resource]?.amount;
        if (!Number.isInteger(amount) || (amount as number) < 0) throw new Error("It does not say how much there should be");
        return { ...c, target: { id: resource, title: resource }, terms: { amount, was: now ?? null }, base: sha256({ now: now ?? null }) };
      }
      case "capability.need": {
        const role = words(terms.role, "The role", 100), b = bindingsOf(mine).find((x) => x.role === role);
        if (!b) throw new Error(`${mine.title} has no role called ${role}`);
        const named = terms.binding as { substrate?: unknown; participant?: unknown } | undefined;
        // A team that is named has to be there. One on another machine is looked for when it is asked.
        if (named?.substrate === "institution" && !String(named.participant).startsWith("cell:")) await team(String(named.participant));
        if (terms.binding) return { ...c, target: { id: mine.institutionId, title: mine.title }, version: mine.revision, terms: { role, binding: this.institutions.fits(mine, { ...(terms.binding as object), role }).find((x) => x.role === role) as unknown as Input }, base: sha256({ revision: mine.revision, status: mine.status }) };
        const fit = await this.institutions.fit(tenant, mine, role);
        return { ...c, target: { id: mine.institutionId, title: mine.title }, version: mine.revision, terms: { role, binding: fit.binding as unknown as Input, chosen: fit.because }, base: sha256({ revision: mine.revision, status: mine.status }) };
      }
    }
  }

  private async answers(tenant: string, c: Change, mine: Institution, cases: readonly InstitutionCase[], own?: Mandate): Promise<Answers> {
    const terms = c.terms as unknown as Terms, fresh = c.kind === "duty.new", mark = (i: Institution) => ({ id: i.institutionId, title: i.title });
    // Who has it already.
    const others = async (i: Institution, t: Terms) => (await this.standing.overlaps(tenant, i, t)).filter((o) => o.mandateId !== c.target!.id);
    let same: Awaited<ReturnType<typeof others>> = [];
    if (fresh) same = await others(mine, terms);
    else if (c.kind === "duty.reassign") same = await others((await this.there(tenant, c.to!.id))!, terms);
    else if (c.target?.id.startsWith("mandate-") && c.kind !== "duty.retire") {
      const m = (await this.duty(tenant, c.target.id))!, i = (await this.there(tenant, m.institutionId))!, before = new Set((await others(i, m.terms)).map((o) => o.mandateId));
      same = (await others(i, this.standing.revised(m, c.terms ?? {}, i))).filter((o) => !before.has(o.mandateId));
    }
    const twin = c.kind === "team.form" ? (await Promise.all((await this.standing.listed(tenant, `parts\n${mine.institutionId}`)).map((id) => this.there(tenant, id)))).find((i) => i?.status === "active" && canonicalJson(i.manifest.interactions.map((x) => x.id)) === canonicalJson(c.terms!.steps)) : undefined;
    const enough = c.kind === "resource.change" && c.terms!.amount === c.terms!.was;
    const coveredBy = same.length ? yes(same[0]!.institution, `${same[0]!.institution} already looks after this (${same[0]!.title}). ${same[0]!.same}`) : twin ? yes(twin.title, `${twin.title} was made for the same steps and is still at work`) : enough ? yes("the limit in force", `There is ${String(c.terms!.amount)} already`) : yes(null, "No standing responsibility in force serves the same purpose or acts on the same events");
    // Which other team its approved model says can bring it about.
    const wanted = !fresh ? [] : [...new Set([...(terms.serves.kind === "step" ? [mine.manifest.interactions.find((i) => i.id === terms.serves.name)?.resource] : []), ...effectsOf(terms).map((e) => e.subject), ...reliesOf(terms).map((r) => r.subject)].filter((x): x is string => !!x))];
    const able: { id: string; title: string }[] = [], what: string[] = [];
    for (const w of wanted) for (const id of await this.standing.able(tenant, w)) { const i = id === mine.institutionId ? undefined : await this.there(tenant, id); if (i?.status === "active" && makes(i, w) && !able.some((a) => a.id === id)) { able.push(mark(i)); what.push(w); } }
    const teamsAble = able.length ? yes(able.slice(0, 5), `${able[0]!.title} makes ${what[0]} as part of its approved work, so one case there is enough`) : yes([], wanted.length ? `No other team at work makes ${wanted.join(" or ")}` : "It names nothing another team makes");
    const { temporaryEnough, standingCheaper } = this.caseAnswers(cases);
    const temporaryHere = fresh && !coveredBy.value && !teamsAble.value.length && temporaryEnough.value;
    return { coveredBy, teamsAble, temporaryEnough, standingCheaper, needsAuthority: await this.authority(tenant, c, mine, own, temporaryHere) };
  }

  /** Null: a permission given beforehand covers it. Otherwise who has to say yes, as the approved model has it. */
  private async authority(tenant: string, c: Change, mine: Institution, ownGiven?: Mandate, temporaryHere = false): Promise<Answer<Decider | null>> {
    const own = ownGiven ?? (c.by.case ? await this.own(tenant, (await this.institutions.read<InstitutionCase>(tenant, caseThread(c.by.case))).record) : undefined), may = (a: Allow) => own?.terms.allows?.includes(a) === true;
    const m = await this.about(tenant, c), free = (why: string) => yes(null, why);
    const terms = c.terms ?? {};
    let why = "No permission given beforehand covers this";
    if (temporaryHere && own && may("case.open")) {
      const full = await this.standing.noPlace(tenant, own.mandateId);
      if (!full) return free(`${own.terms.title} may open one case under its own duty without asking`);
      why = full;
    }
    if (m && own && (c.kind === "duty.revise" || c.kind === "routine.change") && may(c.kind)) {
      const more = m.mandateId !== own.mandateId ? ["another standing responsibility"] : wider(this.standing.revised(m, {}, mine), this.standing.revised(m, terms, mine));
      if (!more.length) return free(`${own.terms.title} may narrow itself, and this only narrows it`);
      why = `It may narrow itself, and this goes further: ${more.join(", ")}`;
    }
    if (m && own && c.kind === "duty.retire" && may("duty.retire")) { if (m.mandateId === own.mandateId) return free(`${own.terms.title} may end itself`); why = "It may end its own standing responsibility, not another one"; }
    if (own && c.kind === "team.form") {
      const verdict = evaluateTemporaryTeamAuthority("team.form", {
        title: own.terms.title,
        allows: own.terms.allows ?? [],
        leavesOut: terms.leavesOut as string[],
        mandateNoPlace: await this.standing.noPlace(tenant, own.mandateId),
      });
      if (verdict.authorizedWithoutPerson) return free(verdict.reason);
      why = verdict.reason;
    }
    if (own && c.kind === "team.dissolve") {
      const verdict = evaluateTemporaryTeamAuthority("team.dissolve", {
        title: own.terms.title,
        allows: own.terms.allows ?? [],
        isOwnTemporaryTeam: (await this.there(tenant, c.target!.id))?.temporary?.of === mine.institutionId,
      });
      if (verdict.authorizedWithoutPerson) return free(verdict.reason);
      why = verdict.reason;
    }
    const { decides, teams } = await this.whoDecides(tenant, c, mine);
    return yes(decides, decides.holder ? `${why}. ${named(decides)} decides` : `${why}. No one person decides for ${[...new Set(teams.map((t) => t.title))].join(" and ")}, so nobody can say yes to this alone`);
  }
  /** Who says yes to it when a person has to, whether or not one has to now. */
  private async whoDecides(tenant: string, c: Change, mine: Institution): Promise<{ readonly decides: Decider; readonly teams: readonly Institution[]; }> {
    const m = await this.about(tenant, c), terms = (c.terms ?? {}) as unknown as Terms;
    const about = c.kind === "duty.new" ? [terms.serves.name, ...effectsOf(terms).map((e) => e.subject)] : [c.target!.id, ...(m ? [m.terms.serves.name] : [])];
    const teams = [m ? (await this.there(tenant, m.institutionId))! : c.kind === "team.dissolve" || (c.kind === "routine.change" && !m) ? (await this.there(tenant, c.target!.id))! : mine, ...(c.to ? [(await this.there(tenant, c.to.id))!] : [])];
    // From what is on record, never from the words of whoever asks: they would choose their own judge.
    const own = m ?? (c.by.case ? await this.own(tenant, (await this.institutions.read<InstitutionCase>(tenant, caseThread(c.by.case))).record) : undefined);
    // Its answer is final: where it names nobody, nobody else is looked for here.
    const decides = await this.standing.conflicts.decider(tenant, teams, about, [], own && { institutionId: own.institutionId, role: own.terms.owner });
    return { decides, teams };
  }
  /** The duty it is about, if it is about one. */
  private async about(tenant: string, c: Change): Promise<Mandate | undefined> { return c.kind.startsWith("duty.") || (c.kind === "routine.change" && c.target!.id.startsWith("mandate-")) ? this.duty(tenant, c.target!.id) : undefined; }

  /** What makes two proposals the same one, however they are worded and in whatever order: which words would change counts, not what they say. */
  private gist(c: Change): string {
    const t = (c.terms ?? {}) as Partial<Terms> & Input, PROSE = ["title", "direction", "purpose", "reason", "instructions", "doneWhen", "until"], NOISE = ["amount", "was", "chosen", "leavesOut", "startNow", "workspaceId"], b = t.binding as Binding | undefined;
    const even = (v: unknown): unknown => (Array.isArray(v) ? [...new Set(v.map((x) => canonicalJson(even(x))))].sort() : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, even(x)])) : v);
    const rest = c.kind === "duty.new" ? { serves: t.serves, hears: (t.watches ?? []).map((w) => (w.kind === "event" ? [w.source, w.type] : [w.kind])) } : c.kind === "duty.reassign" ? {} : b ? { role: b.role, substrate: b.substrate, participant: b.participant }
      : { ...Object.fromEntries(Object.entries(t).filter(([k]) => !PROSE.includes(k) && !NOISE.includes(k))), words: Object.keys(t).filter((k) => PROSE.includes(k) && c.kind !== "team.form") };
    return hash({ kind: c.kind, target: c.target?.id ?? null, to: c.to?.id ?? null, rest: even(rest) });
  }
  private async remember(tenant: string, c: Change, how: "waiting" | "declined" | "over"): Promise<void> {
    const key = declinedThread(this.gist(c)), got = await this.institutions.read(tenant, key);
    await this.institutions.write(tenant, key, { id: c.id, how, until: this.standing.iso(this.standing.now() + REMEMBER_MS) }, got.version);
  }

  /**
   * Does what was agreed to, and only then calls it done. A yes only goes forward: what cannot be done now is tried again
   * from what was agreed, and never becomes a question again. Done twice after a stop, it changes nothing more.
   */
  async carry(tenant: string, c: Change, ctx: HandlerContext): Promise<Change> {
    try { return await this.finish(tenant, c, ctx); }
    catch (error) {
      // A stop is no answer. Whoever starts next goes on.
      if (error instanceof Error && error.message === "stopped") throw error;
      const stuck: Change = { ...(await this.read(tenant, c.id))!, stuck: { words: plainly(error), at: this.standing.iso() } };
      if (stuck.status === "approved") await this.save(tenant, stuck);
      return stuck;
    }
  }
  /** Looks again at one that was agreed to. One nobody has answered yet goes back among the questions. */
  async resume(tenant: string, id: string, as: (id: string) => HandlerContext): Promise<void> {
    const c = await this.read(tenant, id);
    if (c?.status === "waiting") return this.standing.index(tenant, (w) => { (w.matters ??= {})[id] = "change"; });
    if (c?.stuck && c.status === "approved" && this.standing.now() - Date.parse(c.stuck.at) < TRY_AGAIN_MS) return;
    if (c && (c.status === "approved" || c.status === "applied")) { await this.carry(tenant, c, as(c.settled?.by ?? (c.under ? (await this.duty(tenant, c.under))?.by : undefined) ?? "")); return; }
    await this.standing.index(tenant, (w) => { delete w.matters?.[id]; });
  }
  private async finish(tenant: string, given: Change, ctx: HandlerContext): Promise<Change> {
    const c = (await this.read(tenant, given.id)) ?? given;
    let done = c;
    if (c.status !== "applied") {
      const i = c.kind === "resource.change" ? undefined : await this.there(tenant, c.by.institution), before = i ? await burden(this.institutions, tenant, i) : undefined, { stuck: _s, ...rest } = c;
      const effect = await this.apply(tenant, c, ctx);
      done = { ...rest, status: "applied", effect, ...(before ? { burden: { before } } : {}), settled: c.settled ?? { by: ctx.actor.id, at: this.standing.iso(), note: "Allowed beforehand" } };
      await this.save(tenant, done);
    }
    await this.remember(tenant, c, "over");
    await this.standing.index(tenant, (w) => { delete w.matters?.[c.id]; });
    return done;
  }
  private async apply(tenant: string, c: Change, ctx: HandlerContext): Promise<NonNullable<Change["effect"]>> {
    const why = `${c.by.holder} (${c.by.title}) proposed it: ${c.reason}`.slice(0, 1_000), terms = c.terms ?? {}, id = c.target!.id, from = c.by.case ? (await this.institutions.read<InstitutionCase>(tenant, caseThread(c.by.case))).record : undefined, facts = from?.facts ?? {};
    // Work that a permission covers is opened under that duty and no other way. If the duty has ended since, the case is held there until a person says so.
    const open = async (at: string, text: string, doneWhen: readonly string[], workspaceId: string): Promise<string> => {
      if (c.under) return this.standing.openUnder(tenant, c.under, at, c.id, text, facts, ctx);
      const { record, version } = await this.institutions.institution(tenant, at);
      return (await this.institutions.open(record, version, { caseId: `case-${hash({ change: c.id })}`, facts, text, doneWhen, workspaceId }, ctx)).caseId;
    };
    if (c.outcome === "case-there" || c.outcome === "case-here") {
      const at = c.outcome === "case-there" ? c.answers!.teamsAble.value[0]!.id : c.by.institution, text = `${String(terms.title ?? c.kind)}\n${String(terms.direction ?? c.reason)}\nWhat shows it: ${c.shows} in ${c.evidence.filter((e) => e.shows).map((e) => e.caseId).join(", ")}`.slice(0, 4_000);
      return { caseId: await open(at, text, terms.doneWhen as string[], String(terms.workspaceId)), institutionId: at };
    }
    switch (c.kind) {
      case "duty.new": case "duty.reassign": {
        const at = c.kind === "duty.new" ? id : c.to!.id, mandateId = `mandate-${hash({ change: c.id }).slice(0, 32)}`;
        await this.standing.begins(tenant, { institutionId: at, mandateId, terms, by: ctx.actor.id, ...(c.kind === "duty.reassign" ? { follows: id, over: `${c.to!.title} looks after this from now on` } : {}) }, changeLeave(c), ctx);
        return { mandateId, institutionId: at };
      }
      case "duty.revise": case "routine.change": {
        if (!id.startsWith("mandate-")) { if (!(await this.mine(tenant, c, terms))) throw new Error(MOVED); await this.institutions.reshape(tenant, id, terms as { without: string[]; always: string[] }, ctx); return { institutionId: id }; }
        const m = (await this.duty(tenant, id))!;
        // Its words have moved on since. Either that was this change, before a stop, or a person changed them after it.
        if ((m.revision ?? 1) === (c.version ?? 1)) await this.standing.revise(tenant, id, terms, ctx.actor.id, why, changeLeave(c));
        else if ((this.standing.historyOf ? await this.standing.historyOf(tenant, m) : m.history ?? []).some((h) => h.revision === (c.version ?? 1) && h.why === why)) await this.standing.settled(tenant, m);
        else throw new Error(MOVED);
        return { mandateId: id };
      }
      case "duty.retire": {
        const m = (await this.duty(tenant, id))!;
        if (m.status !== "ended" && (m.revision ?? 1) !== (c.version ?? m.revision ?? 1)) throw new Error(MOVED);
        await this.standing.end(tenant, id, why); return { mandateId: id };
      }
      case "team.form": {
        const mine = (await this.there(tenant, id))!, institutionId = `inst-${hash({ change: c.id }).slice(0, 32)}`;
        const there = await this.there(tenant, institutionId), made = there ? { manifest: there.manifest, bindings: [...bindingsOf(there)] } : part(mine, terms.steps as string[]);
        await this.institutions.form(tenant, { institutionId, title: String(terms.title), manifest: made.manifest, bindings: made.bindings, temporary: { of: id, change: c.id, until: String(terms.until), mandateId: c.under ?? null } }, ctx);
        // It may be over already, if this was held up. Then there is nobody to give the work to.
        if ((await this.there(tenant, institutionId))!.status !== "active" || !from) return { institutionId };
        return { institutionId, caseId: await open(institutionId, String(terms.purpose), from.doneWhen, from.workspaceId) };
      }
      case "team.dissolve": await this.institutions.dissolve(tenant, id, why, ctx); return { institutionId: id };
      // Set to something else since: by this, before a stop, or by a person after it. Theirs stays.
      // Set to something else since: by this, before a stop, or by a person after it. Theirs stays.
      case "resource.change": if (await this.unchanged(tenant, c)) await this.standing.setResource({ resource: id, amount: terms.amount, why: why.slice(0, 300) }, ctx); return {};
      case "capability.need": {
        if (!(await this.mine(tenant, c, terms))) throw new Error(MOVED);
        await this.institutions.hand(tenant, id, terms.binding as unknown as Binding, ctx); return { institutionId: id };
      }
    }
  }
  /** Whether the team is as it was, or already as this change makes it. Otherwise a person changed it since, and theirs stays. */
  private async mine(tenant: string, c: Change, terms: Input): Promise<boolean> {
    const i = (await this.there(tenant, c.target!.id))!, now = i.revisions.find((r) => r.revision === i.revision)!, b = terms.binding as unknown as Binding | undefined, held = b && now.bindings.find((x) => x.role === b.role);
    return i.revision === c.version || (b ? canonicalJson(held ?? null) === canonicalJson(b) : canonicalJson([now.without ?? [], now.always ?? []]) === canonicalJson([terms.without, terms.always]));
  }

  /** The target as it is now, to be held against what the person was shown. */
  private async unchanged(tenant: string, c: Change): Promise<boolean> {
    if (!c.base) return true;
    if (c.kind === "resource.change") return c.base === sha256({ now: (await this.standing.resources(tenant))[c.target!.id]?.amount ?? null });
    if (c.target!.id.startsWith("mandate-")) { const m = await this.duty(tenant, c.target!.id); return !!m && c.base === sha256({ revision: m.revision ?? 1, status: m.status, terms: m.terms, expiresAt: m.expiresAt }); }
    const i = await this.there(tenant, c.target!.id);
    return !!i && c.base === (c.kind === "team.dissolve" ? sha256({ status: i.status }) : sha256({ revision: i.revision, status: i.status }));
  }
  private async resolveDeciding(tenant: string, c: Change): Promise<Institution | undefined> {
    if (!c.decidedBy) return undefined;
    const candidates = new Set<string>([c.by.institution, ...(c.target?.id && !c.target.id.startsWith("mandate-") ? [c.target.id] : []), ...(c.to?.id ? [c.to.id] : [])]);
    if (c.target?.id.startsWith("mandate-")) {
      const m = await this.duty(tenant, c.target.id);
      if (m) candidates.add(m.institutionId);
    }
    if (c.decidedBy.institutionId) {
      const inst = await this.there(tenant, c.decidedBy.institutionId);
      return inst?.status === "active" ? inst : undefined;
    }
    const matches: Institution[] = [];
    for (const id of candidates) {
      const inst = await this.there(tenant, id);
      if (inst?.status === "active" && inst.title === c.decidedBy.institution) matches.push(inst);
    }
    if (matches.length === 0) {
      const ids = await this.institutions.registryIds(tenant);
      for (const id of ids) {
        if (candidates.has(id)) continue;
        const inst = await this.there(tenant, id);
        if (inst?.status === "active" && inst.title === c.decidedBy.institution) matches.push(inst);
      }
    }
    if (matches.length > 1) {
      throw new Error(`Ambiguous decider institution ${c.decidedBy.institution}; refusing legacy approval`);
    }
    return matches[0];
  }
  private async isDeciderStale(tenant: string, c: Change): Promise<boolean> {
    if (!c.decidedBy || !c.decidedBy.role || !c.decidedBy.holder) return true;
    let deciding: Institution | undefined;
    try { deciding = await this.resolveDeciding(tenant, c); }
    catch { return true; }
    if (!deciding) return true;
    const binding = bindingsOf(deciding).find((b) => b.role === c.decidedBy!.role);
    if (!binding || binding.substrate !== "person") return true;
    if (binding.participant.trim().toLowerCase() !== c.decidedBy.holder.trim().toLowerCase()) return true;
    const storedActor = c.decidedBy.actorId?.trim().toLowerCase() || "";
    const currentActor = binding.actorId?.trim().toLowerCase() || "";
    return Boolean(storedActor && currentActor !== storedActor);
  }
  /** Enforces that the authenticated human caller holds the authorized deciding role selected from the approved model. */
  private async assertAuthorized(tenant: string, c: Change, actorId: string): Promise<void> {
    if (!c.decidedBy || !c.decidedBy.role || !c.decidedBy.holder) {
      throw new Error("No authorized decider is bound to this change; nothing was changed");
    }
    const deciding = await this.resolveDeciding(tenant, c);
    if (!deciding || !isAuthorizedDecider(c.decidedBy, bindingsOf(deciding), actorId)) {
      throw new Error(`Only ${named(c.decidedBy)} may answer this change; ${actorId} is not authorized`);
    }
  }
  async answer(tenant: string, id: string, choice: string, note: string, ctx: HandlerContext): Promise<unknown> {
    const c = (await this.read(tenant, id))!, settled = { by: ctx.actor.id, at: this.standing.iso(), note };
    if (choice === "leave") {
      if (c.decidedBy) await this.assertAuthorized(tenant, c, ctx.actor.id);
      await this.save(tenant, { ...c, status: "withdrawn", because: `It could not be done: ${c.stuck!.words}` }); await this.remember(tenant, c, "over");
      await this.standing.index(tenant, (w) => { delete w.matters?.[id]; });
      return { changeId: id, status: "withdrawn" };
    }
    if (choice === "withdraw") {
      const stale = await this.isDeciderStale(tenant, c);
      if (!stale) await this.assertAuthorized(tenant, c, ctx.actor.id);
      await this.save(tenant, { ...c, status: "withdrawn", settled, because: note || (stale ? "Withdrawn because the role holder changed before it was answered" : "Withdrawn before it was answered") });
      await this.remember(tenant, c, "over");
      await this.standing.index(tenant, (w) => { delete w.matters?.[id]; });
      return { changeId: id, status: "withdrawn" };
    }
    await this.assertAuthorized(tenant, c, ctx.actor.id);
    if (choice === "decline") {
      await this.remember(tenant, c, "declined");
      await this.save(tenant, { ...c, status: "declined", settled });
      await this.standing.index(tenant, (w) => { delete w.matters?.[id]; });
      return { changeId: id, status: "declined" };
    }
    if (!(await this.unchanged(tenant, c))) {
      await this.save(tenant, { ...c, status: "withdrawn", because: "What it would change has changed since" }); await this.remember(tenant, c, "over");
      await this.standing.index(tenant, (w) => { delete w.matters?.[id]; });
      throw new Error("What this would change has changed since it was proposed. It was taken back; nothing else was changed");
    }
    const ready: Change = { ...c, status: "approved", settled };
    // On the list of what is to be done before it is written down. From then on it goes forward only.
    await this.standing.index(tenant, (w) => { (w.matters ??= {})[id] = "approved"; });
    await this.save(tenant, ready);
    const done = await this.carry(tenant, ready, ctx);
    return { changeId: id, status: done.status, ...(done.effect ? { effect: done.effect } : {}), ...(done.stuck ? { because: `This was agreed to and could not be done yet. It is tried again: ${done.stuck.words}` } : {}) };
  }
  /** `change.answer`: the same as answering it in the list of what a person owes. */
  async answerCall(input: Input, ctx: HandlerContext): Promise<unknown> {
    const c = await this.read(ctx.tenant, words(input.changeId, "changeId", 100));
    if (!c || c.status !== "waiting") throw new Error("That has been settled already. Nothing was changed");
    if (input.expectedDigest !== c.digest || input.expectedDigest !== changeDigest(c)) throw new Error("This has changed since it was shown to you. Look again; nothing was changed");
    if (input.choice !== "approve" && input.choice !== "decline" && input.choice !== "withdraw") throw new Error("Approve, decline, or withdraw it");
    return this.answer(ctx.tenant, c.id, input.choice, input.note === undefined || input.note === "" ? "" : words(input.note, "note", 1_000), ctx);
  }
  async list(tenant: string, input: Input = {}): Promise<{ changes: unknown[] }> {
    const ids = (await this.institutions.read<{ ids: string[] }>(tenant, changesThread)).record?.ids ?? [], all = (await Promise.all(ids.toReversed().slice(0, 200).map((id) => this.read(tenant, id)))).flatMap((c) => c ?? []);
    return { changes: await Promise.all(all.filter((c) => (input.status === undefined || c.status === input.status) && (input.institutionId === undefined || c.by.institution === input.institutionId)).map(async (c) => {
      const i = c.burden && c.settled ? await this.there(tenant, c.by.institution) : undefined;
      // What was only proposed is not so yet; what was agreed and carried out is what the organization now declares. Burden is counted from cases.
      return { ...c, standing: c.status === "applied" ? "declared" as const : "hypothetical" as const, ...(c.burden ? { burdenStanding: "observed" as const } : {}), ...(i ? { burden: { ...c.burden, after: await burden(this.institutions, tenant, i, c.settled!.at) } } : {}) };
    })) };
  }
  async item(tenant: string, c: Change): Promise<AttentionItem | null> {
    if (c.status === "approved" && c.stuck) return {
      id: `change:${c.id}`, kind: "change", at: c.stuck.at, since: c.settled?.at ?? c.at, title: `Agreed to, and not done yet: ${c.target?.title ?? c.kind}`, asks: "Go on trying?", because: c.stuck.words, institutionId: c.by.institution, institution: c.by.title, worldRef: "", mandateId: null, caseId: c.by.case, step: c.by.step, role: c.decidedBy?.role || null, facts: {},
      who: { institution: c.decidedBy?.institution ?? c.by.title, holder: c.decidedBy?.holder ?? "" }, stake: "What was agreed to is not so yet", ifNothing: "It is tried again by itself", standing: "observed", recommend: null, evidence: [], digest: sha256({ stuck: c.id, words: c.stuck.words }),
      choices: [{ id: "leave", label: "Stop trying", then: "What was done of it stays. The rest is not done" }],
    };
    if (c.status !== "waiting") return null;
    const t = c.target?.title ?? "", d = c.decidedBy ?? { institution: c.by.title, role: "", holder: "" }, one = c.outcome === "case-here" || c.outcome === "case-there";
    const what: Record<ChangeKind, readonly [string, string, string]> = {
      "duty.new": [`A new standing responsibility for ${t}: ${String(c.terms?.title)}`, "Give it this standing responsibility?", "It starts at once, inside the limits shown"], "duty.revise": [`Change the standing responsibility ${t}`, `Change ${changed(c.terms)}?`, "Its next steps go by the new words. The old ones stay on record"],
      "duty.reassign": [`Give ${t} to ${c.to?.title}`, "Hand it over?", `${c.to?.title} looks after it from now on`], "duty.retire": [`End the standing responsibility ${t}`, "End it?", "Nobody looks after this any more"], "team.form": [`A team for a while: ${String(c.terms?.title)}`, "Make this team?", `It works until ${String(c.terms?.until).slice(0, 10)}, then it is over`],
      "team.dissolve": [`Dissolve ${t}`, "Dissolve it?", "It starts nothing more, and its record stays"], "routine.change": [`Change how ${t} works`, "Change it?", "New work goes the new way"], "resource.change": [`${String(c.terms?.amount)} of ${t}`, `Make it ${String(c.terms?.amount)}?`, `The limit for everybody becomes ${String(c.terms?.amount)}`],
      "capability.need": [`Somebody else for ${String(c.terms?.role)} in ${t}`, "Give the role to them?", `${String((c.terms?.binding as Binding | undefined)?.participant)} holds it from now on`],
    };
    const [title, asks, then] = c.outcome === "case-there" ? [what[c.kind][0], `Ask ${c.answers!.teamsAble.value[0]!.title} once instead?`, "One case is opened there. No standing responsibility is made"] : one ? [what[c.kind][0], "Do it once instead?", "One case is opened. No standing responsibility is made"] : what[c.kind];
    return {
      id: `change:${c.id}`, kind: "change", at: c.at, since: c.at, title, asks, because: [c.reason, ...(conditionsIn(c.terms).length ? [`The new condition: ${conditionsIn(c.terms).join(", or ")}`] : []), ...(c.still ? [`${c.still.cases} of the ${c.still.of} cases it cites would have started all the same`] : []), ...(c.because ? [c.because] : [])].map((x) => x.replace(/\.$/, "")).join(". "), institutionId: c.by.institution, institution: c.by.title, worldRef: (await this.there(tenant, c.by.institution))?.worldRef ?? "", mandateId: c.target?.id.startsWith("mandate-") ? c.target.id : null, caseId: c.by.case, step: c.by.step, role: d.role || null, facts: {},
      who: { institution: d.institution, holder: d.holder }, stake: c.answers?.standingCheaper.because ?? "How this team works", ifNothing: d.holder ? "Nothing changes" : `Nothing changes. Nobody can answer alone: ${wayOut(d)}`, standing: "inferred", recommend: null,
      choices: !d.holder ? [] : [{ id: "approve", label: one ? "Open one case" : "Yes", then }, { id: "decline", label: "No", then: "Nothing changes, and it is not asked again for 30 days" }],
      evidence: c.evidence.map((e) => ({ step: e.caseId, by: c.by.holder, verdict: null, output: `${e.status}${e.at ? `, opened ${e.at.slice(0, 16).replace("T", " ")}` : ""}${e.shows && c.shows ? `, ${c.shows}` : ""}`, assignmentId: null })), digest: changeDigest(c),
      proposed: { kind: c.kind, target: c.target ?? null, to: c.to ?? null, terms: c.terms ?? null, answers: c.answers },
    };
  }
}

/**
 * Some steps of a team with whoever holds them now, as a team of their own. It has nobody and nothing its team does not have, and
 * every rule of its team. `lost`: steps that stand before or after a kept one, where the work is judged, decided, settled or
 * needs a person. A person has to agree to do without those.
 */
function part(i: Institution, ids: readonly string[]): { manifest: Manifest; bindings: Binding[]; lost: string[] } {
  const all = i.manifest.interactions, steps = all.filter((s) => ids.includes(s.id)), missing = ids.filter((id) => !steps.some((s) => s.id === id)), kept = new Set(steps.map((s) => s.id)), held = (s: Interaction) => bindingsOf(i).find((b) => b.role === s.performed_by)!.substrate;
  if (!steps.length || missing.length) throw new Error(missing.length ? `${i.title} has no step called ${missing.join(", ")}` : "It does not say which steps the team is for");
  if (steps.some((s) => s.reviews && !kept.has(s.reviews))) throw new Error("A check needs the work it checks");
  // A step that is checked in the team it comes from keeps its check, and what is made is looked at by somebody else.
  const unchecked = steps.filter((s) => all.some((x) => x.reviews === s.id && !kept.has(x.id)));
  if (unchecked.length) throw new Error(`${unchecked.map((s) => s.id).join(", ")} would lose its check`);
  if (!steps.some((s) => s.reviews || s.kind === "settlement")) throw new Error("Nobody in it would check what it makes");
  const waits = (s: Interaction) => [...s.after, ...(s.reviews ? [s.reviews] : [])], reach = (next: (id: string) => readonly string[]) => { const seen = new Set(kept); for (const id of seen) for (const n of next(id)) seen.add(n); return seen; };
  const near = new Set([...reach((id) => waits(all.find((s) => s.id === id)!)), ...reach((id) => all.filter((s) => waits(s).includes(id)).map((s) => s.id))]);
  const lost = all.filter((s) => near.has(s.id) && !kept.has(s.id) && (s.kind !== "work" || s.reviews !== null || s.requires_person || !["expert", "institution"].includes(held(s)))).map((s) => s.id);
  const roles = new Set(steps.map((s) => s.performed_by)), without = all.filter((s) => !kept.has(s.id)).map((s) => s.id), manifest: Manifest = { ...shaped(i.manifest, { without }), roles: i.manifest.roles.filter((r) => roles.has(r.name)) };
  const bindings = bindingsOf(i).filter((b) => roles.has(b.role)), { blockers } = compilePlan(manifest, bindings);
  if (blockers.length) throw new Error(blockers.join("; "));
  return { manifest, bindings, lost };
}
