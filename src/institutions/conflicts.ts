// Duties that get in each other's way. What a duty changes, relies on and needs at certain times is written in its terms, in
// the names of the approved model. A duty is put on a list for every such name, and for what the model says follows from it,
// so a new one meets the few that matter and never all of them. What is found is a fact about two records. It starts nothing:
// an approved priority or rule settles it, or one person is asked, once.
// What an agent says about it is only kept for that person.
import { canonicalJson } from "../canonicalJson.ts";
import type { Unsaid } from "../experts/returned.ts";
import { text } from "../experts/state.ts";
import { compare, parseCondition } from "./conditions.ts";
import { identity, sha256, words } from "./manifest.ts";
import type { AttentionItem, Mandate, StandingWork, Terms } from "./mandates.ts";
import { aboutThread, caseThread, conflictThread, institutionThread, mandateThread } from "./store.ts";
import type { Binding, Facts, Institution, InstitutionCase, Manifest } from "./types.ts";

export const CLASSES = ["competing-resource", "incompatible-state", "conflicting-commitment", "inconsistent-priority", "contradictory-policy", "incompatible-schedule", "downstream-effect",
  "broken-assumption", "local-gain-global-loss", "conflicting-obligation", "duplicate-work", "missing-owner", "authority-conflict", "unintended-change"] as const;
export type ConflictClass = (typeof CLASSES)[number];
export interface Effect { readonly subject: string; readonly change: "raise" | "lower" | "keep" | "set"; readonly value?: string | number | boolean }
export interface Reliance { readonly subject: string; readonly expects: string }
export interface Window { readonly subject: string; readonly from: string; readonly to: string; readonly use: "needs" | "blocks" }
export interface Party { readonly kind: "duty" | "team" | "role"; readonly id: string; readonly title: string; readonly institution: string }
/** Who may settle something, as the approved model has it. */
export interface Decider { readonly institution: string; readonly institutionId?: string; readonly role: string; readonly holder: string; readonly actorId?: string }
interface Said { readonly by: string; readonly position: "yield" | "insist" | null; readonly words: string; readonly at: string; /** Said later, in a report that named the matter differently. */ readonly about?: string; /** The cases that report cited. */ readonly evidence?: readonly string[] }
export interface Conflict {
  readonly schema: 1; readonly id: string; readonly class: ConflictClass; readonly standing: "observed" | "inferred" | "hypothetical";
  readonly between: readonly Party[]; readonly subject: string; readonly because: string; readonly evidence: readonly string[]; readonly certainty?: number;
  readonly decidedBy: Decider; readonly recommend: { readonly choice: string; readonly because: string } | null; readonly at: string;
  /** `gone`: what was seen is no longer so. `on`: a fingerprint of the words it was found in. `holds`: who waits while it is open. */
  on?: string; holds?: readonly [string, string];
  status: "open" | "acknowledged" | "settled" | "gone"; answer?: { readonly choice: string; readonly by: string; readonly at: string }; talk: Said[];
  /** More cases that repeats of this showed, when they had nothing else to add. */ also?: readonly string[];
  /** Bounded inter-team negotiation state (CONF-6): stops at `talkLimit` and escalates or settles once. */
  talkLimit?: number; negotiation?: "negotiating" | "settled" | "escalated"; escalatedAt?: string;
}
type Found = Pick<Conflict, "class" | "between" | "subject" | "because" | "evidence"> & { /** The duty that came last. It waits while the question is open. */ readonly newer?: string; readonly key?: string; readonly on?: string };

/** What one duty says about one name. `via`: it says it of something else, from which this follows in the model. */
interface Stance { readonly by: string; readonly effect?: Effect; readonly relies?: Reliance; readonly window?: Window; readonly claim?: number; readonly rule?: string; readonly via?: readonly string[] }
interface About { readonly schema: 1; duties: Record<string, readonly Stance[]>; seen?: { readonly value: string | number | boolean; readonly at: string } }

/** As many words as are kept of what was said about one question. */
export const MAX_TALK = 4;
/** Bounded fallback window after which a stalled pair negotiation escalates without requiring more Expert reports. */
export const NEGOTIATION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** TWIN-3: simulated (`hypothetical`) or agent-suspected (`inferred`) facts can never be stored or promoted as `observed` or `settled`. */
export function assertCannotPromoteStanding(
  from: "declared" | "observed" | "inferred" | "hypothetical",
  to: "observed" | "settled",
): void {
  if (from === "hypothetical" || from === "inferred") {
    throw new Error(`Cannot promote ${from} organizational fact to ${to}`);
  }
}

/** Every case given for a question so far, and how many of them are kept. */
const MAX_CASES = 100;
const casesOf = (c: Conflict): string[] => [...new Set([...c.evidence, ...c.talk.flatMap((t) => t.evidence ?? []), ...(c.also ?? [])])];

/**
 * Pure deterministic bounded inter-team negotiation step (CONF-4 / CONF-6).
 * Enforces duplicate filtering, the stated `limit` (default `MAX_TALK = 4`), and a single terminal
 * transition to `escalated` at the limit so further or reworded reports open no new matters and start no extra agents.
 */
export function stepBoundedNegotiation(
  current: {
    readonly subject: string;
    readonly status: Conflict["status"];
    readonly standing: Conflict["standing"];
    readonly talk: readonly Said[];
    readonly negotiation?: Conflict["negotiation"];
    readonly escalatedAt?: string;
  },
  incoming: Said,
  subject: string,
  nowIso: string,
  limit = MAX_TALK,
): {
  readonly accepted: boolean;
  readonly escalatedNow: boolean;
  readonly talk: Said[];
  readonly negotiation: "negotiating" | "settled" | "escalated";
  readonly escalatedAt?: string;
} {
  const existing = [...current.talk];
  const curNeg = current.negotiation ?? (existing.length >= limit ? "escalated" : "negotiating");
  if (current.standing !== "inferred" || current.status !== "open" || curNeg === "escalated" || curNeg === "settled" || existing.length >= limit) {
    return {
      accepted: false,
      escalatedNow: false,
      talk: existing,
      negotiation: curNeg === "settled" ? "settled" : "escalated",
      ...(current.escalatedAt ? { escalatedAt: current.escalatedAt } : {}),
    };
  }
  const dup = existing.some((t) => t.by === incoming.by && t.position === incoming.position && t.words === incoming.words && low(t.about ?? current.subject) === low(subject));
  if (dup) {
    return {
      accepted: false,
      escalatedNow: false,
      talk: existing,
      negotiation: curNeg,
      ...(current.escalatedAt ? { escalatedAt: current.escalatedAt } : {}),
    };
  }
  existing.push(incoming);
  if (existing.length >= limit) {
    return {
      accepted: true,
      escalatedNow: true,
      talk: existing,
      negotiation: "escalated",
      escalatedAt: nowIso,
    };
  }
  return {
    accepted: true,
    escalatedNow: false,
    talk: existing,
    negotiation: "negotiating",
  };
}

const MAX_REACH = 40, MAX_FOUND = 20;
const low = (v: unknown): string => String(v).trim().toLowerCase();
export const effectsOf = (t: Terms): readonly Effect[] => t.effects ?? [];
export const reliesOf = (t: Terms): readonly Reliance[] => t.relies ?? [];
export const windowsOf = (t: Terms): readonly Window[] => t.windows ?? [];
export const bindingsOf = (i: Institution) => i.revisions.find((r) => r.revision === i.revision)!.bindings;
/** Unlike `holder` in a plan this never fails: a role may be named that nobody holds. */
export const holderOf = (i: Institution, role: string): string => bindingsOf(i).find((b) => b.role === role)?.participant ?? "";
/** Whether authenticated `actorId` is authorized to answer on behalf of `decider` given the deciding institution's current bindings. */
export function isAuthorizedDecider(decider: Decider | null | undefined, bindings: readonly Binding[], actorId: string): boolean {
  if (!decider || !decider.role || !decider.holder) return false;
  const binding = bindings.find((b) => b.role === decider.role);
  if (!binding || binding.substrate !== "person") return false;
  if (binding.participant.trim().toLowerCase() !== decider.holder.trim().toLowerCase()) return false;
  const storedActor = decider.actorId?.trim().toLowerCase() || "";
  const currentActor = binding.actorId?.trim().toLowerCase() || "";
  if (storedActor && currentActor !== storedActor) return false;
  const expected = currentActor || binding.participant.trim().toLowerCase();
  const actual = actorId.trim().toLowerCase();
  return expected !== "" && actual === expected;
}
/** Whether two sides are answered for by one person: the same name, and not two accounts that happen to share it. */
const NO_TEAM = "No team above both";
/** What to do about a matter that nobody can answer. It names the team where it is undecided, which can be one above those it is about. */
export const wayOut = (d: Pick<Decider, "institution"> | undefined): string => (!d || d.institution === NO_TEAM ? "let one person decide in each of these teams, or give them a team above both" : `let one person decide in ${d.institution}`);
/** The one person these all are, with the account where any of them has it: a name alone cannot answer. Undefined where names differ, one is missing, or two accounts are known. */
function onePerson(all: readonly Decider[]): Decider | undefined {
  const names = new Set(all.map((x) => low(x.holder))), accounts = new Set(all.flatMap((x) => (x.actorId ? [low(x.actorId)] : [])));
  return names.size === 1 && !names.has("") && accounts.size <= 1 ? all.find((x) => x.actorId) ?? all[0] : undefined;
}
export const activeDuty = (m: Mandate): boolean => m.status === "active" || m.status === "paused";

/** What follows from what in an approved model: a step from those it waits for, and a step's result from the step. */
export function follows(m: Manifest): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>(), add = (a: string, b: string) => { if (low(a) !== low(b)) (out.get(low(a)) ?? out.set(low(a), new Set()).get(low(a))!).add(low(b)); };
  for (const i of m.interactions) {
    if (i.resource) add(i.id, i.resource);
    for (const d of [...i.after, ...(i.reviews ? [i.reviews] : [])]) { add(d, i.id); const made = m.interactions.find((x) => x.id === d)?.resource; if (made) add(made, i.id); }
  }
  for (const r of m.relations ?? []) add(r.from, r.to);
  return out;
}
/** Everything that can be reached, with the way there. */
function reach(next: ReadonlyMap<string, ReadonlySet<string>>, from: string): Map<string, readonly string[]> {
  const found = new Map<string, readonly string[]>([[low(from), [low(from)]]]);
  for (const [at, way] of found) for (const n of next.get(at) ?? []) if (!found.has(n) && found.size < MAX_REACH) found.set(n, [...way, n]);
  found.delete(low(from));
  return found;
}
const reversed = (next: ReadonlyMap<string, ReadonlySet<string>>): Map<string, Set<string>> => { const back = new Map<string, Set<string>>(); for (const [a, all] of next) for (const b of all) (back.get(b) ?? back.set(b, new Set()).get(b)!).add(a); return back; };

const ruleOf = (t: Terms, m: Manifest): string | undefined => { const how = t.serves.kind === "policy" ? m.policies.find((p) => p.name === t.serves.name)?.modality : undefined; return how === "Obligation" || how === "Prohibition" ? how : undefined; };
/** Each name a duty has something to say about, and what. */
export function stancesOf(id: string, t: Terms, manifest: Manifest): Map<string, Stance[]> {
  const out = new Map<string, Stance[]>(), rule = ruleOf(t, manifest), put = (subject: string, s: Omit<Stance, "by" | "rule">) => { const key = low(subject); (out.get(key) ?? out.set(key, []).get(key)!).push({ by: id, ...(rule ? { rule } : {}), ...s }); };
  const next = effectsOf(t).length || reliesOf(t).length ? follows(manifest) : new Map<string, Set<string>>(), back = reversed(next);
  if (rule) put(t.serves.name, {});
  for (const effect of effectsOf(t)) { put(effect.subject, { effect }); if (effect.change !== "keep") for (const [name, via] of reach(next, effect.subject)) put(name, { effect, via }); }
  for (const relies of reliesOf(t)) { put(relies.subject, { relies }); for (const [name, way] of reach(back, relies.subject)) put(name, { relies, via: way.toReversed() }); }
  for (const window of windowsOf(t)) put(window.subject, { window });
  for (const c of t.claims) put(c.resource, { claim: c.amount });
  return out;
}

const opposite = (a: Effect, b: Effect): boolean =>
  a.change === "set" && b.change === "set" ? low(a.value) !== low(b.value) : a.change === "keep" ? b.change !== "keep" : b.change === "keep" || (a.change === "raise" && b.change === "lower") || (a.change === "lower" && b.change === "raise");
/** `expects` is "unchanged", one comparison such as "<= 200", or the value itself. */
const expected = (expects: string) => parseCondition(/^\s*[<>=!]/.test(expects) ? `it ${expects}` : `it = "${expects}"`);
export const readable = (expects: string): boolean => low(expects) === "unchanged" || expected(expects) !== undefined;
const broken = (expects: string, value: string | number | boolean): boolean => low(expects) !== "unchanged" && compare(expected(expects)!, { it: value }) === false;
function pushes(expects: string, e: Effect): boolean {
  if (e.change === "set") return broken(expects, e.value!);
  const c = expected(expects)!;
  return Number.isFinite(Number(c.value)) && (e.change === "raise" ? ["<", "<=", "="] : e.change === "lower" ? [">", ">=", "="] : []).includes(c.op);
}
const MINUTE = 60_000, CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const isTime = (v: string): boolean => CLOCK.test(v) || Number.isFinite(Date.parse(v));
/** Two times of day, or two moments. A time of day comes back every day, so it meets a moment when the clocks agree. */
function overlap(a: Window, b: Window): boolean {
  const clock = (v: string): number => { const m = CLOCK.exec(v); if (m) return Number(m[1]) * 60 + Number(m[2]); const d = new Date(v); return d.getUTCHours() * 60 + d.getUTCMinutes() + (d.getUTCSeconds() * 1_000 + d.getUTCMilliseconds()) / 60_000; };
  if (!CLOCK.test(a.from) && !CLOCK.test(b.from)) return Date.parse(a.from) < Date.parse(b.to) && Date.parse(b.from) < Date.parse(a.to);
  if ([a, b].some((w) => !CLOCK.test(w.from) && Date.parse(w.to) - Date.parse(w.from) >= 1_440 * MINUTE)) return true;
  const spans = (w: Window): [number, number][] => { const from = clock(w.from), to = clock(w.to); return from < to ? [[from, to]] : [[from, 1_440], [0, to]]; };
  return spans(a).some(([f, t]) => spans(b).some(([g, u]) => f < u && g < t));
}

const say = (e: Effect): string => (e.change === "set" ? `sets ${e.subject} to ${e.value}` : e.change === "keep" ? `keeps ${e.subject} as it is` : `${e.change}s ${e.subject}`);
const STAKE: Readonly<Record<ConflictClass, string>> = {
  "competing-resource": "There is not enough for both", "incompatible-state": "Whichever works last undoes the other", "conflicting-commitment": "One of the two promises cannot be kept", "inconsistent-priority": "Nobody can tell who goes first",
  "contradictory-policy": "One rule asks for what the other forbids", "incompatible-schedule": "One needs it while the other holds it back", "downstream-effect": "One changes what the other builds on, further down", "broken-assumption": "It works from something that is not so",
  "local-gain-global-loss": "One team gains and the whole loses", "conflicting-obligation": "The same team is asked for both, and cannot do both", "duplicate-work": "The same work is done twice", "missing-owner": "Nobody answers for a part of this",
  "authority-conflict": "Two decide the same thing", "unintended-change": "Something changed that was to stay as it is",
};
const TITLE: Readonly<Record<ConflictClass, string>> = {
  "competing-resource": "Two teams want the same thing", "incompatible-state": "Two teams pull in opposite directions", "conflicting-commitment": "Two promises for the same time", "inconsistent-priority": "Two priorities contradict each other",
  "contradictory-policy": "Two rules contradict each other", "incompatible-schedule": "Two schedules get in each other's way", "downstream-effect": "One team's work reaches another's", "broken-assumption": "A team counts on something that is not so",
  "local-gain-global-loss": "A gain here is a loss for the whole", "conflicting-obligation": "One team has two standing responsibilities it cannot both keep", "duplicate-work": "Two teams do the same work", "missing-owner": "Nobody answers for this", "authority-conflict": "Two decide the same thing", "unintended-change": "Something changed that nobody asked for",
};

export class Conflicts {
  constructor(readonly standing: StandingWork) {}
  private get institutions() { return this.standing.institutions; }
  private async there(tenant: string, id: string): Promise<Institution> { return (await this.institutions.read<Institution>(tenant, institutionThread(id))).record!; }
  private async duty(tenant: string, id: string): Promise<Mandate | undefined> { return (await this.institutions.read<Mandate>(tenant, mandateThread(id))).record; }

  /** Puts a duty on the lists of the names it speaks of, or takes it off. `was`: terms it had before. */
  async enrol(tenant: string, m: Mandate, on: boolean, was?: Terms): Promise<void> {
    if (!speaks(m.terms) && !(was && speaks(was))) return;
    const { manifest } = await this.there(tenant, m.institutionId), now = on ? stancesOf(m.mandateId, m.terms, manifest) : new Map<string, Stance[]>();
    for (const key of new Set([...stancesOf(m.mandateId, m.terms, manifest).keys(), ...(was ? stancesOf(m.mandateId, was, manifest).keys() : [])]))
      await this.standing.change<About, void>(tenant, aboutThread(key), () => ({ schema: 1, duties: {} }), (a) => { const mine = now.get(key); if (mine) a.duties[m.mandateId] = mine; else delete a.duties[m.mandateId]; });
  }

  /** What a person said about who goes first was said about the words as they were. It is taken back on both sides. */
  async unorder(tenant: string, m: Mandate, was: Terms): Promise<void> {
    if (!reworded(was, m.terms) || (!speaks(m.terms) && !speaks(was))) return;
    const { manifest } = await this.there(tenant, m.institutionId), others = new Set<string>();
    for (const key of new Set([...stancesOf(m.mandateId, m.terms, manifest).keys(), ...stancesOf(m.mandateId, was, manifest).keys()]))
      for (const id of Object.keys((await this.institutions.read<About>(tenant, aboutThread(key))).record?.duties ?? {})) others.add(id);
    others.delete(m.mandateId);
    for (const id of others) {
      const got = await this.institutions.read<Mandate>(tenant, mandateThread(id)), other = got.record;
      const before = other?.before.filter((x) => x.split("\n")[0] !== m.mandateId);
      if (other && other.status !== "ended" && before!.length !== other.before.length) { other.before = before!; await this.standing.keep(tenant, other, got.version); }
    }
  }

  /** Everything these terms would get in the way of. Reads the lists of the names they speak of, and the few duties found there. */
  async find(tenant: string, m: Mandate, same: readonly { readonly mandateId: string; readonly same: string }[] = []): Promise<Found[]> {
    const found = new Map<string, Found>(), mine = await this.there(tenant, m.institutionId), me: Party = { kind: "duty", id: m.mandateId, title: m.terms.title, institution: mine.title };
    const add = (f: Found) => { const key = f.key ?? keyOf(f); if (!found.has(key) && found.size < MAX_FOUND) found.set(key, f); };
    const met = new Map<string, [string, Stance, Stance][]>();
    let capacity: Awaited<ReturnType<StandingWork["resources"]>> | undefined;
    if (speaks(m.terms)) for (const [key, stances] of stancesOf(m.mandateId, m.terms, mine.manifest)) {
      const about = (await this.institutions.read<About>(tenant, aboutThread(key))).record;
      for (const [id, theirs] of Object.entries(about?.duties ?? {})) if (id !== m.mandateId) for (const a of stances) for (const b of theirs) if (touches(a, b)) (met.get(id) ?? met.set(id, []).get(id)!).push([key, a, b]);
      for (const a of stances) if (about?.seen && a.relies && !a.via && broken(a.relies.expects, about.seen.value)) add(this.unmet(me, a.relies, about.seen.value, about.seen.at, m.mandateId));
      capacity ??= await this.standing.resources(tenant);
    }
    for (const [id, pairs] of met) {
      const other = await this.duty(tenant, id);
      if (!other || !activeDuty(other)) continue;
      const theirs = await this.there(tenant, other.institutionId), real = stancesOf(id, other.terms, theirs.manifest), you: Party = { kind: "duty", id, title: other.terms.title, institution: theirs.title };
      for (const [key, a, b] of pairs) {
        // The list may be behind the record. Only what the other duty says now counts.
        if (!real.get(key)?.some((s) => sha256(s) === sha256(b))) continue;
        const got = this.clash(a, b, key, { m, mine, other, theirs, capacity: capacity! });
        if (got) add({ ...got, between: got.between ?? [me, you], evidence: [m.mandateId, id], newer: m.mandateId, on: sha256([sha256(a), sha256(b)].sort()) } as Found);
      }
    }
    for (const o of same) { const other = (await this.duty(tenant, o.mandateId))!; add({ class: "duplicate-work", between: [me, { kind: "duty", id: o.mandateId, title: other.terms.title, institution: (await this.there(tenant, other.institutionId)).title }], subject: m.terms.serves.name, because: o.same, evidence: [m.mandateId, o.mandateId], newer: m.mandateId }); }
    for (const f of this.alone(m, mine, me)) add(f);
    return [...found.values()];
  }
  /** Two things said about one name. Undefined: they go together. */
  private clash(a: Stance, b: Stance, key: string, x: { m: Mandate; mine: Institution; other: Mandate; theirs: Institution; capacity: Awaited<ReturnType<StandingWork["resources"]>> }): (Pick<Found, "class" | "subject" | "because"> & { between?: readonly Party[] }) | undefined {
    const A = x.m.terms.title, B = x.other.terms.title;
    if (a.effect && b.effect && !(a.via && b.via) && opposite(a.effect, b.effect)) {
      const because = `${A} ${say(a.effect)}, and ${B} ${say(b.effect)}`, inside = (p: Institution, q: Institution) => bindingsOf(p).some((s) => s.substrate === "institution" && s.participant === q.institutionId);
      const way = a.via ?? b.via;
      if (way) return { class: "downstream-effect", subject: a.effect.subject, because: `${because}. In the approved model ${way.join(" leads to ")}` };
      if (a.rule && b.rule && a.rule !== b.rule) return { class: "contradictory-policy", subject: a.effect.subject, because: `${because}. ${x.m.terms.serves.name} is a rule that ${a.rule === "Obligation" ? "asks for" : "forbids"} something, and ${x.other.terms.serves.name} one that ${b.rule === "Obligation" ? "asks for" : "forbids"} it` };
      if (x.m.institutionId === x.other.institutionId) return { class: "conflicting-obligation", subject: a.effect.subject, because: `${x.mine.title} has both: ${because}` };
      if (inside(x.mine, x.theirs) || inside(x.theirs, x.mine)) { const [whole, part] = inside(x.mine, x.theirs) ? [x.mine, x.theirs] : [x.theirs, x.mine]; return { class: "local-gain-global-loss", subject: a.effect.subject, because: `${because}. ${part.title} works for ${whole.title}` }; }
      return { class: "incompatible-state", subject: a.effect.subject, because };
    }
    if (!a.via && !b.via && a.rule && b.rule && a.rule !== b.rule && low(x.m.terms.serves.name) === low(x.other.terms.serves.name) && key === low(x.m.terms.serves.name))
      return { class: "contradictory-policy", subject: x.m.terms.serves.name, because: `${x.mine.title} has this as a rule that ${a.rule === "Obligation" ? "asks for it" : "forbids it"}, and ${x.theirs.title} as one that ${b.rule === "Obligation" ? "asks for it" : "forbids it"}` };
    const [e, r, doer, builder] = a.effect && b.relies ? [a, b, A, B] : b.effect && a.relies ? [b, a, B, A] : [];
    if (e && r) {
      const effect = e.effect!, relies = r.relies!;
      if (effect.change === "keep" || (e.via && r.via)) return undefined;
      const way = e.via ?? r.via;
      if (way) return { class: "downstream-effect", subject: effect.subject, because: `${doer} ${say(effect)}. ${builder} counts on ${relies.subject} (${relies.expects}). In the approved model ${way.join(" leads to ")}` };
      if (low(relies.expects) === "unchanged") return { class: "unintended-change", subject: effect.subject, because: `${doer} ${say(effect)}, and ${builder} counts on it staying as it is` };
      return pushes(relies.expects, effect) ? { class: "broken-assumption", subject: effect.subject, because: `${doer} ${say(effect)}, and ${builder} counts on ${relies.subject} being ${relies.expects}` } : undefined;
    }
    if (a.window && b.window && overlap(a.window, b.window)) {
      const times = `${A}: ${a.window.from} to ${a.window.to}. ${B}: ${b.window.from} to ${b.window.to}`;
      if (a.window.use !== b.window.use) return { class: "incompatible-schedule", subject: a.window.subject, because: `One needs ${a.window.subject} while the other holds it back. ${times}` };
      // Two may need the same at the same time unless there is only one of it.
      const one = x.capacity[a.window.subject]?.amount === 1 || (!!holderOf(x.mine, a.window.subject) && identity(bindingsOf(x.mine).find((s) => s.role === a.window!.subject)) === identity(bindingsOf(x.theirs).find((s) => s.role === a.window!.subject)));
      return a.window.use === "needs" && one ? { class: "conflicting-commitment", subject: a.window.subject, because: `Both were promised ${a.window.subject} at the same time, and there is one. ${times}` } : undefined;
    }
    if (a.claim !== undefined && b.claim !== undefined) {
      const [p, q] = [x.m.terms.priority, x.other.terms.priority], mineFirst = goesAhead(x.m, x.other.mandateId, `resource:${key}`), theirsFirst = goesAhead(x.other, x.m.mandateId, `resource:${key}`);
      const have = x.capacity[key]?.amount ?? x.capacity[x.m.terms.claims.find((c) => low(c.resource) === key)?.resource ?? ""]?.amount, room = have;
      if ((room === undefined || a.claim + b.claim > room) && ((mineFirst && theirsFirst) || (mineFirst && p < q) || (theirsFirst && q < p))) return { class: "inconsistent-priority", subject: key, because: `A person said that ${mineFirst ? A : B} goes first, and the numbers say ${p < q ? B : A}` };
      return have !== undefined && a.claim + b.claim > have ? { class: "competing-resource", subject: key, because: `${A} needs ${a.claim}, ${B} needs ${b.claim}, and there is ${have}` } : undefined;
    }
    return undefined;
  }
  /** What one duty has against it in its own model. */
  private alone(m: Mandate, i: Institution, me: Party): Found[] {
    const out: Found[] = [], names = new Set([...effectsOf(m.terms), ...reliesOf(m.terms)].map((x) => low(x.subject)));
    for (const step of i.manifest.interactions) {
      if (!names.has(low(step.id)) && !(step.resource && names.has(low(step.resource)))) continue;
      const b = bindingsOf(i).find((x) => x.role === step.performed_by)!, moves = effectsOf(m.terms).some((e) => e.change !== "keep" && (low(e.subject) === low(step.id) || low(e.subject) === low(step.resource)));
      if (b.substrate === "unassigned") out.push({ class: "missing-owner", between: [me], subject: step.id, because: `${m.terms.title} depends on ${step.id}, and nobody holds the role ${step.performed_by}`, evidence: [m.mandateId], newer: m.mandateId });
      else if (step.kind === "decision" && moves && step.performed_by !== m.terms.owner && b.participant !== holderOf(i, m.terms.owner))
        out.push({ class: "authority-conflict", between: [me, { kind: "role", id: `${i.institutionId}/${step.performed_by}`, title: step.performed_by, institution: i.title }], subject: step.resource ?? step.id, because: `${m.terms.title} changes it under ${m.terms.owner} (${holderOf(i, m.terms.owner)}), and the approved model leaves it to ${step.performed_by} (${b.participant}) to decide`, evidence: [m.mandateId, step.semantic_ref], newer: m.mandateId });
    }
    return out;
  }
  private unmet(me: Party, r: Reliance, value: string | number | boolean, at: string, newer?: string): Found {
    return { class: "broken-assumption", between: [me], subject: r.subject, because: `${me.title} counts on ${r.subject} being ${r.expects}. It is ${value}`, evidence: [`${r.subject} = ${value} at ${at}`], ...(newer ? { newer } : {}), key: sha256({ broken: me.id, subject: low(r.subject), expects: r.expects }) };
  }

  /** Something was reported about the world. One list is read for each name in it, and nothing is written unless a duty speaks of it. */
  async saw(tenant: string, facts: Facts): Promise<void> {
    for (const [name, value] of Object.entries(facts)) {
      const got = await this.institutions.read<About>(tenant, aboutThread(name)), about = got.record, before = about?.seen?.value;
      if (!about || !Object.keys(about.duties).length || (before !== undefined && low(before) === low(value))) continue;
      const at = this.standing.iso(), all = Object.values(about.duties).flat().filter((s) => !s.via), moved = all.some((s) => s.effect && s.effect.change !== "keep");
      for (const s of all) {
        const m = await this.duty(tenant, s.by);
        if (!m || !activeDuty(m)) continue;
        if (!stancesOf(s.by, m.terms, (await this.there(tenant, m.institutionId)).manifest).get(low(name))?.some((x) => sha256(x) === sha256(s))) continue;
        const me: Party = { kind: "duty", id: s.by, title: m.terms.title, institution: (await this.there(tenant, m.institutionId)).title };
        if (s.relies && low(s.relies.expects) !== "unchanged") {
          const f = this.unmet(me, s.relies, value, at);
          if (broken(s.relies.expects, value)) await this.raise(tenant, f); else await this.over(tenant, idOf(f));
        }
        // Nobody said they would change it, and it changed.
        if (before !== undefined && !moved && (s.effect?.change === "keep" || low(s.relies?.expects) === "unchanged"))
          await this.raise(tenant, { class: "unintended-change", between: [me], subject: name, because: `${me.title} counts on ${name} staying as it is. It was ${before} and is now ${value}, and no team has a standing responsibility to change it`, evidence: [`${name} = ${value} at ${at}`], key: sha256({ changed: me.id, subject: low(name), from: low(before), to: low(value) }) });
      }
      await this.standing.change<About, void>(tenant, aboutThread(name), () => about, (a) => { a.seen = { value, at }; });
    }
  }

  /**
   * Who may settle it: whoever the approved model gives the decision in a team above those in conflict. None of the teams in
   * conflict decides for the others. One team alone is ruled by its own model. With no team above several, it is the person
   * who answers for every side, and where that is not one person, no team is named. A side that comes without an owner, as a
   * team or a role does, is answered for by whoever decides or settles in that team, and where programs do that, by its person if it
   * has only one. `accountable` is who looks after the duty a change is about. It counts only where nobody decides or settles there.
   */
  async decider(tenant: string, teams: readonly Institution[], subject: string | readonly string[], owners: readonly { readonly i: Institution; readonly role: string }[] = [], accountable?: { readonly institutionId: string; readonly role: string }): Promise<Decider> {
    const over = await this.above(tenant, teams), one = new Set(teams.map((t) => t.institutionId)).size === 1;
    const personBound = (i: Institution, role: string) => bindingsOf(i).some((b) => b.role === role && b.substrate === "person");
    const as = (x: Institution, role: string): Decider => {
      const b = bindingsOf(x).find((y) => y.role === role);
      return { institution: x.title, institutionId: x.institutionId, role, holder: b?.participant ?? "", ...(b?.actorId ? { actorId: b.actorId } : {}) };
    };
    const subjects = new Set([subject].flat().map(low).filter(Boolean));
    const tie = (...all: readonly Institution[]): Decider => ({ institution: all.map((i) => i.title).join(" and "), role: "", holder: "" }), nobody = one ? tie(teams[0]!) : { ...tie(), institution: NO_TEAM };
    // Whoever it is, it is one person in every role that qualifies. Where several people qualify it is none of them: the order things
    // are declared in decides nothing, and nobody with less of a say steps in for them. Only a step that is not there is passed over.
    const pick = (i: Institution, roles: readonly string[]): Decider | undefined => (roles.length ? onePerson(roles.map((r) => as(i, r))) ?? tie(i) : undefined);
    const of = (i: Institution, kind: string, which: (s: Manifest["interactions"][number]) => boolean = () => true) => pick(i, i.manifest.interactions.filter((s) => s.kind === kind && personBound(i, s.performed_by) && which(s)).map((s) => s.performed_by));
    const right = (i: Institution) => of(i, "decision", (s) => subjects.has(low(s.id)) || subjects.has(low(s.resource)));
    const head = (i: Institution) => of(i, "decision") ?? of(i, "settlement");
    const only = (i: Institution) => pick(i, bindingsOf(i).filter((b) => b.substrate === "person" && b.participant.trim() !== "").map((b) => b.role));
    // In one team: whoever decides, or else settles, or else answers for the duty it is about, or else its only person.
    const answers = (i: Institution) => head(i) ?? (accountable?.institutionId === i.institutionId && personBound(i, accountable.role) ? pick(i, [accountable.role]) : undefined) ?? only(i);
    // The nearest teams above come first. Several that are equally near count together, as several roles of one team do.
    const together = (level: readonly Institution[], who: (i: Institution) => Decider | undefined) => { const all = level.flatMap((i) => who(i) ?? []); return all.length ? onePerson(all) ?? tie(...level.filter(who)) : undefined; };
    for (const level of [...over, ...(one ? [teams.slice(0, 1)] : [])]) { const d = together(level, right); if (d) return d; }
    const top = one || !over[0] ? undefined : together(over[0], head);
    if (top) return top;
    const sides = owners.map((o) => as(o.i, o.role));
    if (one) return onePerson(sides) ?? answers(teams[0]!) ?? nobody;
    return onePerson([...sides, ...teams.filter((t) => !owners.some((o) => o.i.institutionId === t.institutionId)).map((t) => answers(t) ?? nobody)]) ?? nobody;
  }
  /** Teams that give work to all of these, directly or through others, and are none of them: the nearest first, with those that are equally near together. */
  private async above(tenant: string, teams: readonly Institution[]): Promise<Institution[][]> {
    const own = new Set(teams.map((t) => t.institutionId));
    const lists = await Promise.all([...own].map(async (id) => {
      const far = new Map<string, number>([[id, 0]]), next = [id];
      for (let n = 0; n < next.length && n < 20; n++) for (const up of await this.standing.listed(tenant, `gives\n${next[n]}`)) if (!far.has(up)) { far.set(up, far.get(next[n]!)! + 1); next.push(up); }
      return far;
    }));
    const all = [...(lists[0]?.keys() ?? [])].filter((id) => !own.has(id) && lists.every((l) => l.has(id))).map((id) => ({ id, far: Math.max(...lists.map((l) => l.get(id)!)) })).sort((a, b) => a.far - b.far), last = all[4]?.far ?? Infinity;
    const levels = new Map<number, Institution[]>();
    for (const { id, far } of all) if (far <= last) { const i = await this.there(tenant, id); if (i?.status === "active") levels.set(far, [...(levels.get(far) ?? []), i]); }
    return [...levels.values()];
  }

  /** What was found, as others may see it before anything is settled. */
  async shown(tenant: string, f: Found, standing: Conflict["standing"] = "observed", certainty?: number, drafts: readonly Mandate[] = []): Promise<Conflict> {
    const duties = (await Promise.all(f.between.filter((p) => p.kind === "duty").map(async (p) => drafts.find((d) => d.mandateId === p.id) ?? this.duty(tenant, p.id)))).flatMap((m) => m ?? []), older = duties.find((m) => m.mandateId !== f.newer) ?? duties[0];
    const ids = [...duties.map((m) => m.institutionId), ...f.between.flatMap((p) => (p.kind === "team" ? [p.id] : p.kind === "role" ? [p.id.split("/")[0]!] : []))], teams = (await Promise.all([...new Set(ids)].map((id) => this.there(tenant, id)))).filter(Boolean);
    const rate = (m: Mandate) => (m.settled + m.stopped ? m.settled / (m.settled + m.stopped) : 0), [a, b] = duties;
    const best = a && b && rate(a) !== rate(b) ? (rate(a) > rate(b) ? a : b) : undefined;
    return {
      schema: 1, id: idOf(f), class: f.class, standing, between: f.between, subject: f.subject, because: f.because, evidence: f.evidence, ...(certainty === undefined ? {} : { certainty }), at: this.standing.iso(), status: "open", talk: [],
      decidedBy: await this.decider(tenant, teams, f.subject, (older ? [older, ...duties.filter((m) => m !== older)] : []).map((m) => ({ i: teams.find((t) => t.institutionId === m.institutionId)!, role: m.terms.owner }))),
      // Only what the records show is a reason to recommend anything.
      recommend: best && standing === "observed" ? { choice: best === a ? "first" : "after", because: `More of what ${best.terms.title} started was settled` } : null,
    };
  }

  /** Writes it down and settles it when something approved already does. Otherwise it waits for one answer. Found again, nothing happens. */
  async raise(tenant: string, f: Found, extra: { readonly standing?: "inferred"; readonly certainty?: number; readonly said?: Said } = {}): Promise<Conflict | undefined> {
    const id = idOf(f), got = await this.institutions.read<Conflict>(tenant, conflictThread(id)), [first, second] = f.between;
    const had = got.record, seenNow = !!had && had.standing === "inferred" && had.status === "open" && !extra.standing;
    // An answer was given about what the two said then. Other words are another question.
    // Nor is an answer about what an agent only suspected an answer about what has now been seen.
    const changed = !!had && (had.status === "settled" || had.status === "acknowledged") && ((had.standing === "inferred" && !extra.standing) || (!!f.on && !!had.on && f.on !== had.on));
    if (had && had.status !== "gone" && !seenNow && !changed) {
      if (had.status === "open" && had.standing === "inferred" && extra.standing === "inferred" && extra.said) {
        const stepped = stepBoundedNegotiation(had, extra.said, f.subject, extra.said.at, had.talkLimit ?? MAX_TALK);
        had.talkLimit = MAX_TALK;
        had.talk = [...stepped.talk];
        had.negotiation = stepped.negotiation;
        if (stepped.escalatedAt && !had.escalatedAt) had.escalatedAt = stepped.escalatedAt;
        await this.standing.index(tenant, (w) => { (w.matters ??= {})[id] = "conflict"; });
        await this.institutions.write(tenant, conflictThread(id), had, got.version);
        return had;
      }
      if (had.status === "open") await this.standing.index(tenant, (w) => { (w.matters ??= {})[id] = "conflict"; });
      else if (had.between[1]?.kind === "duty") await this.order(tenant, had, had.answer!.choice);
      return had;
    }
    if (changed) await this.lift(tenant, had!);
    const c = await this.shown(tenant, f, extra.standing ?? "observed", extra.certainty), pair = first?.kind === "duty" && second?.kind === "duty";
    if (f.on) c.on = f.on;
    if (extra.said) {
      c.talk.push(extra.said);
      if (pair && extra.said.position) {
        c.talkLimit = MAX_TALK;
        c.negotiation = c.talk.length >= MAX_TALK ? "escalated" : "negotiating";
        if (c.negotiation === "escalated") c.escalatedAt = this.standing.iso();
      }
    }
    if (pair && !extra.standing) {
      const winner = await this.settledBy(tenant, first.id, second.id, f);
      if (winner) { c.status = "settled"; c.answer = { choice: winner.first === first.id ? "first" : "after", by: winner.by, at: this.standing.iso() }; }
    }
    // What an agent only suspects holds nobody up.
    if (c.status === "open" && !extra.standing && f.class !== "duplicate-work") { const who = f.newer ?? (pair ? undefined : first?.id); if (who) c.holds = [who, pair ? (f.newer === first.id ? second.id : first.id) : id]; }
    // Listed before it is written, and until what follows is done: a stop in between is made good from the list (`finish`).
    await this.standing.index(tenant, (w) => { (w.matters ??= {})[id] = "conflict"; });
    await this.institutions.write(tenant, conflictThread(id), c, got.version);
    await this.finish(tenant, id);
    return c;
  }
  /** Does what a conflict on record says is to be done. It may be done twice. */
  async finish(tenant: string, id: string): Promise<void> {
    const c = await this.kept(tenant, id);
    if (c?.status === "open") { if (c.holds) await this.hold(tenant, c.holds[0], c.holds[1], c, "open"); return; }
    if (c?.status === "settled" || c?.status === "acknowledged") await this.order(tenant, c, c.answer!.choice);
    await this.standing.index(tenant, (w) => { delete w.matters?.[id]; });
  }
  /** Takes back the order and the waiting that came from one conflict, and nothing that came from another. */
  private async lift(tenant: string, c: Conflict): Promise<void> {
    const [a, b] = c.between;
    if (a?.kind === "duty" && b?.kind === "duty") { await this.hold(tenant, a.id, b.id, c, null); await this.hold(tenant, b.id, a.id, c, null); await this.standing.goesBefore(tenant, a.id, b.id, scopeOf(c), false); }
    else await this.hold(tenant, a?.id, c.id, c, null);
  }
  /** A number a person gave, an earlier answer, or an approved rule against a mere aim. */
  private async settledBy(tenant: string, one: string, two: string, f: Found): Promise<{ first: string; by: string } | undefined> {
    const [a, b] = [(await this.duty(tenant, one))!, (await this.duty(tenant, two))!];
    if (f.class === "inconsistent-priority") return undefined;
    const scope = scopeOf({ id: idOf(f), class: f.class, subject: f.subject }), [x, y] = [goesAhead(a, two, scope), goesAhead(b, one, scope)];
    if (x !== y) return { first: x ? one : two, by: "an earlier answer" };
    if (a.terms.priority !== b.terms.priority) return { first: a.terms.priority > b.terms.priority ? one : two, by: "their priorities" };
    const [p, q] = await Promise.all([a, b].map(async (m) => ruleOf(m.terms, (await this.there(tenant, m.institutionId)).manifest)));
    return !p !== !q ? { first: p ? one : two, by: `the rule ${(p ? a : b).terms.serves.name}` } : undefined;
  }
  /** `first`: the rival goes on first and this one waits while it is at work. `open`: this one waits for the answer. Null: neither waits. */
  private async hold(tenant: string, id: string | undefined, against: string, c: Pick<Conflict, "id" | "subject">, how: "open" | "behind" | null): Promise<void> {
    const got = id ? await this.institutions.read<Mandate>(tenant, mandateThread(id)) : undefined, m = got?.record;
    if (!m || m.status === "ended") return;
    const all = { ...m.against }, was = all[against], kept = (was ? [{ conflict: was.conflict, how: was.how, subject: was.subject }, ...(was.more ?? [])] : []).filter((x) => x.conflict !== c.id);
    // Each conflict between the two keeps its own word. The one that waits longest counts.
    if (how) kept.push({ conflict: c.id, how, subject: c.subject });
    const [head, ...more] = kept.toSorted((x, y) => Number(y.how === "open") - Number(x.how === "open"));
    if (head) all[against] = { ...head, ...(more.length ? { more } : {}) }; else delete all[against];
    m.against = all; if (m.wait?.kind === "conflict") m.wait = null;
    await this.standing.keep(tenant, m, got!.version);
  }
  /** Makes an answer the order the two keep to from now on. */
  private async order(tenant: string, c: Conflict, choice: string): Promise<void> {
    const [a, b] = c.between;
    if (a?.kind !== "duty") return;
    if (b?.kind !== "duty") { await this.hold(tenant, a.id, c.id, c, null); if (choice === "pause") await this.standing.stopFor(tenant, a.id, `${TITLE[c.class]}: ${c.because}`); return; }
    const [front, back] = choice === "after" ? [b.id, a.id] : [a.id, b.id];
    await this.hold(tenant, front, back, c, null); await this.hold(tenant, back, front, c, choice === "both" ? null : "behind");
    if (choice !== "both") await this.standing.goesBefore(tenant, front, back, scopeOf(c));
  }
  private async over(tenant: string, id: string): Promise<void> {
    const got = await this.institutions.read<Conflict>(tenant, conflictThread(id)), c = got.record;
    if (!c || c.status === "gone" || c.status === "settled") return;
    await this.lift(tenant, c);
    c.status = "gone";
    await this.institutions.write(tenant, conflictThread(id), c, got.version);
    await this.standing.index(tenant, (w) => { delete w.matters?.[id]; });
  }
  /** What was found between this duty and others and is no longer so, because the words of one of them changed or it ended. Nobody is asked about it, and nobody waits for it, any more. */
  async outdated(tenant: string, m: Mandate, still: ReadonlySet<string>): Promise<void> {
    for (const [id, kind] of Object.entries((await this.standing.work(tenant)).matters ?? {})) {
      const c = kind === "conflict" && !still.has(id) ? await this.kept(tenant, id) : undefined;
      // What the world itself did is over when the world says so (`saw`), and what an Expert thinks when a person has answered.
      if (c?.between.some((p) => p.id === m.mandateId) && (!activeDuty(m) || c.standing === "observed" && (c.between.length > 1 || c.class === "missing-owner" || c.class === "broken-assumption" || (c.class === "unintended-change" && !staysPut(m.terms, c.subject))))) await this.over(tenant, id);
    }
    for (const other of new Set([...Object.keys(m.against ?? {}), ...m.before.map((x) => x.split("\n")[0]!)])) {
      const [mine, theirs] = [await this.duty(tenant, m.mandateId), await this.duty(tenant, other)];
      for (const [one, two] of [[mine, other], [theirs, m.mandateId]] as const) {
        const held = one?.against?.[two];
        for (const x of held ? [held, ...(held.more ?? [])] : []) if (!still.has(x.conflict)) {
          const c = await this.kept(tenant, x.conflict);
          // What the world itself did about one duty is found by no look at terms. Only the world, or the duty's new words, ends it (above).
          if (c?.standing !== "observed" || (c.class === "unintended-change" && c.between.length === 1)) continue;
          // Gone, so that the same words met again are a question again.
          await this.lift(tenant, c);
          if (c.status !== "gone") { c.status = "gone"; const got = await this.institutions.read<Conflict>(tenant, conflictThread(c.id)); await this.institutions.write(tenant, conflictThread(c.id), c, got.version); }
        }
      }
    }
  }

  /** Reads what an Expert said about its work and another's. The only reader: what is refused when it returns and what is taken up afterwards are the same. */
  private async understood(tenant: string, raw: Record<string, unknown>, by: { readonly record: Institution; readonly c: InstitutionCase }) {
    const kind = raw.class as ConflictClass, subject = words(raw.subject, "The subject", 200), because = words(raw.because, "The reason", 1_000), certainty = raw.certainty;
    if (!CLASSES.includes(kind)) throw new Error("That is no kind of conflict");
    if (typeof certainty !== "number" || !(certainty >= 0 && certainty <= 1)) throw new Error("Say how sure you are, from 0 to 1");
    const cited = [...new Set((Array.isArray(raw.evidence) ? raw.evidence : []).slice(0, 20).map(String))], real: string[] = [];
    for (const id of cited) if ((await this.institutions.read<InstitutionCase>(tenant, caseThread(id.slice(0, 100)))).record) real.push(id);
    if (!real.length) throw new Error(`It names no case on record. Put the ids of the cases that show it in evidence; the one you work in is ${by.c.caseId}`);
    const mine = by.c.origin?.kind === "mandate" ? await this.duty(tenant, by.c.origin.id) : undefined, named = raw.with === undefined ? undefined : text(raw.with, "with", 200);
    const them = named ? await this.duty(tenant, named) : undefined, team = named && !them ? (await this.institutions.read<Institution>(tenant, institutionThread(named))).record : undefined;
    const party = async (m: Mandate): Promise<Party> => ({ kind: "duty", id: m.mandateId, title: m.terms.title, institution: (await this.there(tenant, m.institutionId)).title });
    const between: Party[] = [mine ? await party(mine) : { kind: "team", id: by.record.institutionId, title: by.record.title, institution: by.record.title }, ...(them ? [await party(them)] : team ? [{ kind: "team" as const, id: team.institutionId, title: team.title, institution: team.title }] : [])];
    if (named && !them && !team) throw new Error("It names no standing responsibility and no team that is on record");
    const said: Said = { by: between[0]!.id, position: raw.position === "yield" || raw.position === "insist" ? raw.position : null, words: because, at: this.standing.iso() };
    return { f: { class: kind, between, subject, because, evidence: real } as Found, said, them, certainty, subject, real };
  }
  /**
   * What a report leaves open, asked while whoever wrote it is still there to put it right. What it says about its
   * work and another team's has to be readable, and a duty of another team that it names has to be either in `conflict` or in
   * `unaffected`: in the words of a report alone, the other team never hears of it.
   */
  async unheard(tenant: string, by: { readonly record: Institution; readonly c: InstitutionCase; readonly checks: boolean }, said: { readonly words: readonly string[]; readonly conflicts: readonly Record<string, unknown>[]; readonly settled: readonly string[]; readonly raised: readonly Record<string, unknown>[] }): Promise<Unsaid | undefined> {
    const readable: Record<string, unknown>[] = [], tell: string[] = [], notes: string[] = [], unread: { readonly raw: Record<string, unknown>; readonly why: string }[] = [];
    for (const raw of said.conflicts) {
      try { await this.understood(tenant, raw, by); readable.push(raw); }
      catch (error) { if (!(error instanceof Error) || error.message === "stopped") throw error; unread.push({ raw, why: error.message }); }
    }
    // Only the same said again in a way that can be read puts it right. What others said, or it said elsewhere, does not.
    const same = (x: unknown, y: unknown) => typeof x === "string" && typeof y === "string" && !!x.trim() && low(x.trim()) === low(y.trim());
    for (const { raw, why } of unread) {
      if (readable.some((x) => same(x.with, raw.with) || (raw.with === undefined && same(x.subject, raw.subject)))) continue;
      tell.push(`What you say in conflict cannot be taken up: ${why}`);
      notes.push(`It said that its work meets another team's, and that could not be taken up: ${why}. It said: ${JSON.stringify(raw).slice(0, 2_000)}`);
    }
    const done = (): Unsaid | undefined => (tell.length ? { tell: tell.join(". "), notes } : undefined);
    if (by.checks) return done(); // Whoever checks repeats what it was given to check.
    const taken: string[] = [];
    for (const raw of said.raised) if (typeof raw.with === "string") try { await this.understood(tenant, raw, by); taken.push(raw.with); }
    catch (error) { if (!(error instanceof Error) || error.message === "stopped") throw error; } // The other team never hears of that one.
    const known = new Set([...said.settled, ...taken, ...said.conflicts.flatMap((x) => (typeof x.with === "string" ? [x.with] : [])), ...(by.c.origin?.kind === "mandate" ? by.c.origin.chain : [])].map(low)), named: string[] = [];
    for (const id of new Set(said.words.join("\n").match(/mandate-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g) ?? [])) {
      const m = known.has(id) || named.length === 5 ? undefined : await this.duty(tenant, id);
      if (m?.status === "active" && m.institutionId !== by.record.institutionId && !known.has(low(m.institutionId))) named.push(`${id} (${m.terms.title}, of ${(await this.there(tenant, m.institutionId)).title})`);
    }
    if (named.length) {
      tell.push(`Your report names what other teams look after: ${named.join("; ")}. They do not read your report. If your work and theirs meet, say how in conflict, or in conflicts for several, and they are told. If it does not, put the id in unaffected`);
      notes.push(`It names what other teams look after and does not say whether its work meets theirs: ${named.join("; ")}`);
    }
    return done();
  }
  /** What an Expert said in its return. It is kept with its evidence and how sure it was, and becomes a question. It never acts. */
  async heard(tenant: string, raw: Record<string, unknown>, by: { readonly record: Institution; readonly c: InstitutionCase; readonly step: string; readonly holder: string }): Promise<void> {
    const { f, said, them, certainty, subject, real } = await this.understood(tenant, raw, by), exact = await this.institutions.read<Conflict>(tenant, conflictThread(idOf(f)));
    const open = !exact.record || exact.record.status === "gone" ? await this.sameQuestion(tenant, f) : undefined, got = open ? await this.institutions.read<Conflict>(tenant, conflictThread(open)) : exact;
    if (!got.record || got.record.status === "gone") { await this.raise(tenant, f, { standing: "inferred", certainty, said }); if (them && said.position) await this.standing.tell(tenant, [them.mandateId], idOf(f)); return; }
    const c = got.record;
    // What an agent says is kept for whoever decides. It settles nothing, orders nothing, and adds nothing to what was seen.
    // Bounded negotiation (CONF-6): stops at MAX_TALK and transitions to escalated once; repeated/reworded reports never open a new matter.
    const nextEntry: Said = { ...said, evidence: real, ...(open && low(subject) !== low(c.subject) ? { about: subject } : {}) };
    const stepped = stepBoundedNegotiation(c, nextEntry, subject, this.standing.iso(), c.talkLimit ?? MAX_TALK);
    if (!stepped.accepted) {
      const known = casesOf(c), more = real.filter((e) => !known.includes(e)).slice(0, Math.max(0, MAX_CASES - known.length));
      if (c.standing === "inferred" && c.status === "open" && more.length) { c.also = [...(c.also ?? []), ...more]; await this.institutions.write(tenant, conflictThread(c.id), c, got.version); }
      return;
    }
    c.talk = stepped.talk;
    const pair = c.between.length === 2 && c.between.every((p) => p.kind === "duty");
    if (c.negotiation !== undefined || (pair && nextEntry.position)) {
      c.talkLimit = c.talkLimit ?? MAX_TALK;
      if (c.negotiation === "negotiating" && nextEntry.position === "yield") {
        c.negotiation = "escalated";
        c.escalatedAt = c.escalatedAt ?? this.standing.iso();
      } else {
        c.negotiation = stepped.negotiation;
        if (stepped.escalatedAt) c.escalatedAt = stepped.escalatedAt;
      }
    }
    await this.institutions.write(tenant, conflictThread(c.id), c, got.version);
  }
  /**
   * An Expert finds the same clash again in its next case and words it differently. Which of the two goes first is one question, so
   * while that waits — including after it reaches MAX_TALK and escalates — repeated or reworded reports stay attached to the same
   * conflict and never spawn a second matter (CONF-6).
   */
  private async sameQuestion(tenant: string, f: Found): Promise<string | undefined> {
    const both = (x: readonly Party[]) => x.map((p) => p.id).sort().join("\n");
    if (f.between.length < 2) return undefined;
    // Between two duties it is one question whatever shows it. With a team there can be several, and it is the same one
    // when a case already given for it shows it. One that takes no more words is left alone, so that nothing reported is lost.
    const duties = f.between.every((p) => p.kind === "duty");
    const shown = (c: Conflict) => duties || (c.talk.length < (c.talkLimit ?? MAX_TALK) && casesOf(c).some((e) => f.evidence.includes(e)));
    for (const [id, kind] of Object.entries((await this.standing.work(tenant)).matters ?? {})) {
      const c = kind === "conflict" ? await this.kept(tenant, id) : undefined;
      if (c?.standing === "inferred" && c.status === "open" && c.class === f.class && both(c.between) === both(f.between) && shown(c)) return id;
    }
    return undefined;
  }

  /** What is written down, for work on the record itself. Who may settle it is not to be taken from here, nor shown from here. */
  private async kept(tenant: string, id: string): Promise<Conflict | undefined> { return (await this.institutions.read<Conflict>(tenant, conflictThread(id))).record; }
  /** A conflict as it is now, with whoever may settle it now. Everything outside this file reads conflicts here. */
  async read(tenant: string, id: string): Promise<Conflict | undefined> { const c = await this.kept(tenant, id); return c && this.again(tenant, c); }
  item(c: Conflict, nowMs: number = this.standing.now()): AttentionItem | null {
    if (c.status !== "open") return null;
    // CONF-6: defer human escalation for bounded pair negotiation until the negotiation reaches its limit, yields, or times out.
    const timedOut = Number.isFinite(Date.parse(c.at)) && nowMs - Date.parse(c.at) >= NEGOTIATION_TIMEOUT_MS;
    if (c.negotiation === "negotiating" && !timedOut) return null;
    const [a, b] = c.between, pair = a?.kind === "duty" && b?.kind === "duty";
    return {
      id: `conflict:${c.id}`, kind: "conflict", at: c.at, since: c.at, title: TITLE[c.class], institutionId: "", institution: c.decidedBy.institution, worldRef: "", mandateId: a?.kind === "duty" ? a.id : null, caseId: null, step: null, role: c.decidedBy.role || null, facts: {},
      asks: pair ? `Who goes first on ${c.subject}?` : `What about ${c.subject}?`, because: c.standing === "inferred" ? `${c.because} (an Expert thinks so, ${Math.round((c.certainty ?? 0) * 100)}% sure)${c.talk.flatMap((t) => (t.about ? [` Reported again, about ${t.about}: ${t.words}`] : [])).join("")}` : c.because,
      who: { institution: c.decidedBy.institution, holder: c.decidedBy.holder }, decider: c.decidedBy, stake: STAKE[c.class], standing: c.standing, recommend: c.recommend,
      ifNothing: c.standing === "inferred" ? "Both go on as they are" : pair ? `${a.title} starts nothing until this is settled` : `${a?.title ?? "It"} starts nothing until this is settled`,
      choices: pair ? [{ id: "first", label: `${a.title} first`, then: `From now on ${b.title} waits while it is at work` }, { id: "after", label: `${b.title} first`, then: `From now on ${a.title} waits while it is at work` }, { id: "both", label: "Both go on", then: "Neither waits, and this is not asked again" }]
        : [{ id: "accept", label: "It is all right", then: "Work goes on, and this is not asked again" }, ...(a?.kind === "duty" ? [{ id: "pause", label: `Pause ${a.title}`, then: "It starts nothing until you say so" }] : [])],
      evidence: casesOf(c).map((e) => ({ step: e, by: "", verdict: null, output: "", assignmentId: null })), digest: sha256({ conflict: c.id, status: c.status, because: c.because, talk: c.talk.length }),
    };
  }
  /** The same conflict with whoever may settle it now. Who could when it was written down may have left either side since. */
  private async again(tenant: string, c: Conflict): Promise<Conflict> {
    if (c.status !== "open") return c;
    const now = await this.shown(tenant, { class: c.class, between: c.between, subject: c.subject, because: c.because, evidence: c.evidence, ...(c.holds ? { newer: c.holds[0] } : {}) }, c.standing, c.certainty);
    return { ...c, decidedBy: now.decidedBy };
  }
  async answer(tenant: string, id: string, choice: string, by: string): Promise<unknown> {
    const got = await this.institutions.read<Conflict>(tenant, conflictThread(id)), c = got.record!;
    if (c.status !== "open") throw new Error("That has been settled already. Nothing was changed");
    // VER-1-04: who may settle it is worked out from the teams and bindings as they are now, never taken from what was written down.
    const resolveDecider = async (candidate: Decider | undefined): Promise<{ deciding?: Institution; decider: Decider | null }> => {
      if (!candidate || !candidate.role) return { decider: null };
      let inst: Institution | undefined;
      if (candidate.institutionId) {
        inst = (await this.institutions.read<Institution>(tenant, institutionThread(candidate.institutionId))).record;
      } else if (candidate.institution) {
        const matches: Institution[] = [];
        for (const instId of await this.institutions.registryIds(tenant)) {
          const r = (await this.institutions.read<Institution>(tenant, institutionThread(instId))).record;
          if (r && r.title === candidate.institution) matches.push(r);
          if (matches.length > 1) break;
        }
        if (matches.length === 1) inst = matches[0];
      }
      if (!inst) return { decider: null };
      const roleBinding = bindingsOf(inst).find((b) => b.role === candidate.role);
      if (!roleBinding || roleBinding.substrate !== "person") return { deciding: inst, decider: null };
      return {
        deciding: inst,
        decider: {
          institution: inst.title,
          institutionId: inst.institutionId,
          role: candidate.role,
          holder: roleBinding.participant,
          ...(roleBinding.actorId ? { actorId: roleBinding.actorId } : {}),
        },
      };
    };
    const resolved = await resolveDecider((await this.again(tenant, c)).decidedBy);
    const { deciding, decider: currentDecider } = resolved;
    if (!deciding || !currentDecider) {
      throw new Error("No authorized decider is bound to this conflict; nothing was changed");
    }
    if (!isAuthorizedDecider(currentDecider, bindingsOf(deciding), by)) {
      throw new Error(`Only ${currentDecider.holder} (${currentDecider.role}) may answer this conflict; ${by} is not authorized`);
    }
    (c as { decidedBy: Decider }).decidedBy = currentDecider;
    // TWIN-3: inferred conflicts can never be stored or promoted as observed/settled.
    if (c.standing === "inferred") {
      try { assertCannotPromoteStanding(c.standing, "settled"); } catch { /* record as acknowledged while keeping inferred standing */ }
      c.status = "acknowledged";
    } else {
      c.status = "settled";
    }
    c.answer = { choice, by, at: this.standing.iso() };
    await this.institutions.write(tenant, conflictThread(id), c, got.version);
    await this.finish(tenant, id);
    return { conflictId: id, status: c.status, standing: c.standing, choice };
  }
}

/** Whether what a duty is after, needs or does is said otherwise now. How much it matters, or how often it may run, is no such change. */
export const reworded = (was: Terms, now: Terms): boolean => { const said = (t: Terms) => canonicalJson([t.serves, t.claims, effectsOf(t), reliesOf(t), windowsOf(t)]); return said(was) !== said(now); };
const speaks = (t: Terms): boolean => t.claims.length > 0 || t.serves.kind === "policy" || effectsOf(t).length + reliesOf(t).length + windowsOf(t).length > 0;
/** Cheap, and asked of everyone on a list: could these two have anything to do with each other? */
const touches = (a: Stance, b: Stance): boolean => !!((a.effect && (b.effect || b.relies)) || (a.relies && b.effect) || (a.window && b.window) || (a.claim !== undefined && b.claim !== undefined) || (a.rule && b.rule && a.rule !== b.rule));
/** One question for one pair and one name, whichever of the two was looked at first. */
const keyOf = (f: Found): string => sha256({ class: f.class, between: f.between.map((p) => p.id).sort(), subject: low(f.subject) });
export const idOf = (f: Found): string => `conflict-${(f.key ?? keyOf(f)).slice(7, 47)}`;

/** What a person's word on who goes first is about: a thing there is only so much of, or else this one conflict. */
const scopeOf = (c: { readonly id: string; readonly class: ConflictClass; readonly subject: string }): string => (c.class === "competing-resource" || c.class === "inconsistent-priority" ? `resource:${low(c.subject)}` : c.id);
/** Whether `m` was put before `other` in this matter. A name alone is an order given for no matter in particular. */
export const goesAhead = (m: Mandate, other: string, scope: string): boolean => m.before.includes(`${other}\n${scope}`) || m.before.includes(other);
const staysPut = (t: Terms, subject: string): boolean => effectsOf(t).some((e) => e.change === "keep" && low(e.subject) === low(subject)) || reliesOf(t).some((r) => low(r.expects) === "unchanged" && low(r.subject) === low(subject));
