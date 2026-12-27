// Duties that get in each other's way. What a duty changes, relies on and needs at certain times is written in its terms, in
// the names of the approved model. A duty is put on a list for every such name, and for what the model says follows from it,
// so a new one meets the few that matter and never all of them. What is found is a fact about two records. It starts nothing:
// an approved priority or rule settles it, or the two teams do within a few words, or one person is asked, once.
import { text } from "../experts/state.ts";
import { compare, parseCondition } from "./conditions.ts";
import { identity, sha256, words } from "./manifest.ts";
import type { AttentionItem, Mandate, StandingWork, Terms } from "./mandates.ts";
import { aboutThread, caseThread, conflictThread, institutionThread, mandateThread } from "./store.ts";
import type { Facts, Institution, InstitutionCase, Manifest } from "./types.ts";

export const CLASSES = ["competing-resource", "incompatible-state", "conflicting-commitment", "inconsistent-priority", "contradictory-policy", "incompatible-schedule", "downstream-effect",
  "broken-assumption", "local-gain-global-loss", "conflicting-obligation", "duplicate-work", "missing-owner", "authority-conflict", "unintended-change"] as const;
export type ConflictClass = (typeof CLASSES)[number];
export interface Effect { readonly subject: string; readonly change: "raise" | "lower" | "keep" | "set"; readonly value?: string | number | boolean }
export interface Reliance { readonly subject: string; readonly expects: string }
export interface Window { readonly subject: string; readonly from: string; readonly to: string; readonly use: "needs" | "blocks" }
export interface Party { readonly kind: "duty" | "team" | "role"; readonly id: string; readonly title: string; readonly institution: string }
/** Who may settle something, as the approved model has it. */
export interface Decider { readonly institution: string; readonly role: string; readonly holder: string }
interface Said { readonly by: string; readonly position: "yield" | "insist" | null; readonly words: string; readonly at: string }
export interface Conflict {
  readonly schema: 1; readonly id: string; readonly class: ConflictClass; readonly standing: "observed" | "inferred" | "hypothetical";
  readonly between: readonly Party[]; readonly subject: string; readonly because: string; readonly evidence: readonly string[]; readonly certainty?: number;
  readonly decidedBy: Decider; readonly recommend: { readonly choice: string; readonly because: string } | null; readonly at: string;
  /** `talking`: the two teams may still settle it. `gone`: what was seen is no longer so. */
  status: "open" | "talking" | "settled" | "gone"; answer?: { readonly choice: string; readonly by: string; readonly at: string }; talk: Said[];
}
type Found = Pick<Conflict, "class" | "between" | "subject" | "because" | "evidence"> & { /** The duty that came last. It waits while the question is open. */ readonly newer?: string; readonly key?: string };

/** What one duty says about one name. `via`: it says it of something else, from which this follows in the model. */
interface Stance { readonly by: string; readonly effect?: Effect; readonly relies?: Reliance; readonly window?: Window; readonly claim?: number; readonly rule?: string; readonly via?: readonly string[] }
interface About { readonly schema: 1; duties: Record<string, readonly Stance[]>; seen?: { readonly value: string | number | boolean; readonly at: string } }

/** After so many words, or a day, a person decides. */
export const MAX_TALK = 4, TALK_MS = 86_400_000;
const MAX_REACH = 40, MAX_FOUND = 20;
const low = (v: unknown): string => String(v).trim().toLowerCase();
export const effectsOf = (t: Terms): readonly Effect[] => t.effects ?? [];
export const reliesOf = (t: Terms): readonly Reliance[] => t.relies ?? [];
export const windowsOf = (t: Terms): readonly Window[] => t.windows ?? [];
export const bindingsOf = (i: Institution) => i.revisions.find((r) => r.revision === i.revision)!.bindings;
/** Unlike `holder` in a plan this never fails: a role may be named that nobody holds. */
export const holderOf = (i: Institution, role: string): string => bindingsOf(i).find((b) => b.role === role)?.participant ?? "";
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
  const clock = (v: string): number => { const m = CLOCK.exec(v); if (m) return Number(m[1]) * 60 + Number(m[2]); const d = new Date(v); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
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
  "local-gain-global-loss": "A gain here is a loss for the whole", "conflicting-obligation": "One team has two duties it cannot both keep", "duplicate-work": "Two teams do the same work", "missing-owner": "Nobody answers for this", "authority-conflict": "Two decide the same thing", "unintended-change": "Something changed that nobody asked for",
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
        if (got) add({ ...got, between: got.between ?? [me, you], evidence: [m.mandateId, id], newer: m.mandateId } as Found);
      }
    }
    for (const o of same) { const other = (await this.duty(tenant, o.mandateId))!; add({ class: "duplicate-work", between: [me, { kind: "duty", id: o.mandateId, title: other.terms.title, institution: (await this.there(tenant, other.institutionId)).title }], subject: m.terms.serves.name, because: o.same, evidence: [m.mandateId, o.mandateId], newer: m.mandateId }); }
    for (const f of this.alone(m, mine, me)) add(f);
    return [...found.values()];
  }
  /** Two things said about one name. Undefined: they go together. */
  private clash(a: Stance, b: Stance, key: string, x: { m: Mandate; mine: Institution; other: Mandate; theirs: Institution; capacity: Awaited<ReturnType<StandingWork["resources"]>> }): (Pick<Found, "class" | "subject" | "because"> & { between?: readonly Party[] }) | undefined {
    const A = x.m.terms.title, B = x.other.terms.title;
    if (a.effect && b.effect && !a.via && !b.via && opposite(a.effect, b.effect)) {
      const because = `${A} ${say(a.effect)}, and ${B} ${say(b.effect)}`, inside = (p: Institution, q: Institution) => bindingsOf(p).some((s) => s.substrate === "institution" && s.participant === q.institutionId);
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
      const [p, q] = [x.m.terms.priority, x.other.terms.priority], mineFirst = x.m.before.includes(x.other.mandateId), theirsFirst = x.other.before.includes(x.m.mandateId);
      if ((mineFirst && theirsFirst) || (mineFirst && p < q) || (theirsFirst && q < p)) return { class: "inconsistent-priority", subject: key, because: `A person said that ${mineFirst ? A : B} goes first, and the numbers say ${p < q ? B : A}` };
      const have = x.capacity[key]?.amount ?? x.capacity[x.m.terms.claims.find((c) => low(c.resource) === key)?.resource ?? ""]?.amount;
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
        const me: Party = { kind: "duty", id: s.by, title: m.terms.title, institution: (await this.there(tenant, m.institutionId)).title };
        if (s.relies && low(s.relies.expects) !== "unchanged") {
          const f = this.unmet(me, s.relies, value, at);
          if (broken(s.relies.expects, value)) await this.raise(tenant, f); else await this.over(tenant, idOf(f));
        }
        // Nobody said they would change it, and it changed.
        if (before !== undefined && !moved && (s.effect?.change === "keep" || low(s.relies?.expects) === "unchanged"))
          await this.raise(tenant, { class: "unintended-change", between: [me], subject: name, because: `${me.title} counts on ${name} staying as it is. It was ${before} and is now ${value}, and no team has the duty to change it`, evidence: [`${name} = ${value} at ${at}`], key: sha256({ changed: me.id, subject: low(name), from: low(before), to: low(value) }) });
      }
      await this.standing.change<About, void>(tenant, aboutThread(name), () => about, (a) => { a.seen = { value, at }; });
    }
  }

  /** Who may settle it: whoever the approved model gives the decision about this name, in the team both are part of, then in either of them. */
  async decider(tenant: string, teams: readonly Institution[], subject: string, owner?: { readonly i: Institution; readonly role: string }): Promise<Decider> {
    const over = teams.length > 1 ? await this.above(tenant, teams) : [], right = (i: Institution) => i.manifest.interactions.find((s) => s.kind === "decision" && (low(s.id) === low(subject) || low(s.resource) === low(subject)))?.performed_by;
    const i = [...over, ...teams].find(right), as = (x: Institution, role: string): Decider => ({ institution: x.title, role, holder: holderOf(x, role) });
    if (i) return as(i, right(i)!);
    const head = over[0] && (over[0].manifest.interactions.find((s) => s.kind === "decision") ?? over[0].manifest.interactions.find((s) => s.kind === "settlement"));
    if (head) return as(over[0]!, head.performed_by);
    return owner ? as(owner.i, owner.role) : { institution: teams[0]?.title ?? "", role: "", holder: "" };
  }
  /** Teams that give work to all of these. */
  private async above(tenant: string, teams: readonly Institution[]): Promise<Institution[]> {
    const lists = await Promise.all([...new Set(teams.map((t) => t.institutionId))].map(async (id) => new Set([...(await this.standing.listed(tenant, `gives\n${id}`)), id]))), first = lists[0]!;
    return (await Promise.all([...first].filter((id) => lists.every((l) => l.has(id))).slice(0, 5).map((id) => this.there(tenant, id)))).filter((i) => i?.status === "active");
  }

  /** What was found, as others may see it before anything is settled. */
  async shown(tenant: string, f: Found, standing: Conflict["standing"] = "observed", certainty?: number): Promise<Conflict> {
    const duties = (await Promise.all(f.between.filter((p) => p.kind === "duty").map((p) => this.duty(tenant, p.id)))).flatMap((m) => m ?? []), older = duties.find((m) => m.mandateId !== f.newer) ?? duties[0];
    const ids = [...duties.map((m) => m.institutionId), ...f.between.flatMap((p) => (p.kind === "team" ? [p.id] : p.kind === "role" ? [p.id.split("/")[0]!] : []))], teams = (await Promise.all([...new Set(ids)].map((id) => this.there(tenant, id)))).filter(Boolean);
    const rate = (m: Mandate) => (m.settled + m.stopped ? m.settled / (m.settled + m.stopped) : 0), [a, b] = duties;
    const best = a && b && rate(a) !== rate(b) ? (rate(a) > rate(b) ? a : b) : undefined;
    return {
      schema: 1, id: idOf(f), class: f.class, standing, between: f.between, subject: f.subject, because: f.because, evidence: f.evidence, ...(certainty === undefined ? {} : { certainty }), at: this.standing.iso(), status: "open", talk: [],
      decidedBy: await this.decider(tenant, teams, f.subject, older ? { i: teams.find((t) => t.institutionId === older.institutionId)!, role: older.terms.owner } : undefined),
      // Only what the records show is a reason to recommend anything.
      recommend: best && standing === "observed" ? { choice: best === a ? "first" : "after", because: `More of what ${best.terms.title} started was settled` } : null,
    };
  }

  /** Writes it down and settles it when something approved already does. Otherwise it waits for one answer. Found again, nothing happens. */
  async raise(tenant: string, f: Found, extra: { readonly standing?: "inferred"; readonly certainty?: number; readonly said?: Said } = {}): Promise<Conflict | undefined> {
    const id = idOf(f), got = await this.institutions.read<Conflict>(tenant, conflictThread(id)), [first, second] = f.between;
    if (got.record && got.record.status !== "gone") { if (got.record.status === "open" || got.record.status === "talking") await this.standing.index(tenant, (w) => { (w.matters ??= {})[id] = "conflict"; }); return got.record; }
    const c = await this.shown(tenant, f, extra.standing ?? "observed", extra.certainty), pair = first?.kind === "duty" && second?.kind === "duty";
    if (extra.said) { c.talk.push(extra.said); if (extra.said.position && pair) c.status = "talking"; }
    if (pair && !extra.standing) {
      const winner = await this.settledBy(tenant, first.id, second.id, f);
      if (winner) { c.status = "settled"; c.answer = { choice: winner.first === first.id ? "first" : "after", by: winner.by, at: this.standing.iso() }; }
    }
    // Listed before it is written, so that a question on record is never one nobody sees.
    if (c.status !== "settled") await this.standing.index(tenant, (w) => { (w.matters ??= {})[id] = "conflict"; });
    await this.institutions.write(tenant, conflictThread(id), c, got.version);
    if (c.status === "settled") await this.order(tenant, c, c.answer!.choice);
    else {
      // What an agent only suspects holds nobody up.
      if (!extra.standing && f.class !== "duplicate-work") await this.hold(tenant, f.newer ?? (pair ? undefined : first?.id), pair ? (f.newer === first.id ? second.id : first.id) : id, c, "open");
    }
    return c;
  }
  /** A number a person gave, an earlier answer, or an approved rule against a mere aim. */
  private async settledBy(tenant: string, one: string, two: string, f: Found): Promise<{ first: string; by: string } | undefined> {
    const [a, b] = [(await this.duty(tenant, one))!, (await this.duty(tenant, two))!];
    if (f.class === "inconsistent-priority") return undefined;
    if (a.before.includes(two) !== b.before.includes(one)) return { first: a.before.includes(two) ? one : two, by: "an earlier answer" };
    if (a.terms.priority !== b.terms.priority) return { first: a.terms.priority > b.terms.priority ? one : two, by: "their priorities" };
    const [p, q] = await Promise.all([a, b].map(async (m) => ruleOf(m.terms, (await this.there(tenant, m.institutionId)).manifest)));
    return !p !== !q ? { first: p ? one : two, by: `the rule ${(p ? a : b).terms.serves.name}` } : undefined;
  }
  /** `first`: the rival goes on first and this one waits while it is at work. `open`: this one waits for the answer. Null: neither waits. */
  private async hold(tenant: string, id: string | undefined, against: string, c: Pick<Conflict, "id" | "subject">, how: "open" | "behind" | null): Promise<void> {
    const got = id ? await this.institutions.read<Mandate>(tenant, mandateThread(id)) : undefined, m = got?.record;
    if (!m || m.status === "ended") return;
    const all = { ...m.against };
    if (how) all[against] = { conflict: c.id, how, subject: c.subject }; else delete all[against];
    if (sha256(all) === sha256(m.against ?? {})) return;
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
    if (choice !== "both") await this.standing.goesBefore(tenant, front, back);
  }
  private async over(tenant: string, id: string): Promise<void> {
    const got = await this.institutions.read<Conflict>(tenant, conflictThread(id)), c = got.record;
    if (!c || c.status === "gone" || c.status === "settled") return;
    c.status = "gone";
    await this.institutions.write(tenant, conflictThread(id), c, got.version);
    await this.standing.index(tenant, (w) => { delete w.matters?.[id]; });
    const [a, b] = c.between;
    if (a?.kind === "duty" && b?.kind === "duty") { await this.hold(tenant, a.id, b.id, c, null); await this.hold(tenant, b.id, a.id, c, null); } else await this.hold(tenant, a?.id, id, c, null);
  }
  /** What was found between this duty and others and is no longer so, because the words of one of them changed or it ended. Nobody is asked about it, and nobody waits for it, any more. */
  async outdated(tenant: string, m: Mandate, still: ReadonlySet<string>): Promise<void> {
    for (const [id, kind] of Object.entries((await this.standing.work(tenant)).matters ?? {})) {
      const c = kind === "conflict" && !still.has(id) ? await this.read(tenant, id) : undefined;
      // What the world itself did is over when the world says so (`saw`), and what an Expert thinks when a person has answered.
      if (c?.between.some((p) => p.id === m.mandateId) && (c.standing === "observed" && c.between.length > 1 || !activeDuty(m))) await this.over(tenant, id);
    }
    for (const other of new Set([...Object.keys(m.against ?? {}), ...m.before])) {
      const [mine, theirs] = [await this.duty(tenant, m.mandateId), await this.duty(tenant, other)];
      for (const [one, two] of [[mine, other], [theirs, m.mandateId]] as const) { const a = one?.against?.[two]; if (a && !still.has(a.conflict) && (await this.read(tenant, a.conflict))?.standing === "observed") await this.hold(tenant, one!.mandateId, two, { id: a.conflict, subject: a.subject }, null); }
    }
  }

  /** What an Expert said in its return. It is kept with its evidence and how sure it was, and becomes a question. It never acts. */
  async heard(tenant: string, raw: Record<string, unknown>, by: { readonly record: Institution; readonly c: InstitutionCase; readonly step: string; readonly holder: string }): Promise<void> {
    const kind = raw.class as ConflictClass, subject = words(raw.subject, "The subject", 200), because = words(raw.because, "The reason", 1_000), certainty = raw.certainty;
    if (!CLASSES.includes(kind)) throw new Error("That is no kind of conflict");
    if (typeof certainty !== "number" || !(certainty >= 0 && certainty <= 1)) throw new Error("Say how sure you are, from 0 to 1");
    const cited = [...new Set((Array.isArray(raw.evidence) ? raw.evidence : []).slice(0, 20).map(String))], real: string[] = [];
    for (const id of cited) if ((await this.institutions.read<InstitutionCase>(tenant, caseThread(id.slice(0, 100)))).record) real.push(id);
    if (!real.length) throw new Error("It names no case on record");
    const mine = by.c.origin?.kind === "mandate" ? await this.duty(tenant, by.c.origin.id) : undefined, named = raw.with === undefined ? undefined : text(raw.with, "with", 200);
    const them = named ? await this.duty(tenant, named) : undefined, team = named && !them ? (await this.institutions.read<Institution>(tenant, institutionThread(named))).record : undefined;
    const party = async (m: Mandate): Promise<Party> => ({ kind: "duty", id: m.mandateId, title: m.terms.title, institution: (await this.there(tenant, m.institutionId)).title });
    const between: Party[] = [mine ? await party(mine) : { kind: "team", id: by.record.institutionId, title: by.record.title, institution: by.record.title }, ...(them ? [await party(them)] : team ? [{ kind: "team" as const, id: team.institutionId, title: team.title, institution: team.title }] : [])];
    if (named && !them && !team) throw new Error("It names no duty and no team that is on record");
    const said: Said = { by: between[0]!.id, position: raw.position === "yield" || raw.position === "insist" ? raw.position : null, words: because, at: this.standing.iso() };
    const f: Found = { class: kind, between, subject, because, evidence: real }, got = await this.institutions.read<Conflict>(tenant, conflictThread(idOf(f)));
    if (!got.record || got.record.status === "gone") { await this.raise(tenant, f, { standing: "inferred", certainty, said }); if (them && said.position) await this.standing.tell(tenant, [them.mandateId], idOf(f)); return; }
    const c = got.record;
    if (c.status === "settled" || c.talk.length >= MAX_TALK || c.talk.some((t) => t.by === said.by && t.position === said.position && t.words === said.words)) return;
    c.talk.push(said);
    // Giving way costs nobody else anything, so a team may do that by itself. Two that will not are not asked again.
    const last = (id: string) => c.talk.findLast((t) => t.by === id && t.position)?.position, [a, b] = c.between, gives = c.between.find((p) => p.kind === "duty" && last(p.id) === "yield");
    if (gives && a && b) { c.status = "settled"; c.answer = { choice: gives.id === a.id ? "after" : "first", by: gives.title, at: this.standing.iso() }; }
    else if (c.talk.length >= MAX_TALK || (a && b && last(a.id) === "insist" && last(b.id) === "insist")) c.status = "open";
    await this.institutions.write(tenant, conflictThread(c.id), c, got.version);
    if (c.status === "settled") { await this.standing.index(tenant, (w) => { delete w.matters?.[c.id]; }); await this.order(tenant, c, c.answer!.choice); }
  }

  async read(tenant: string, id: string): Promise<Conflict | undefined> { return (await this.institutions.read<Conflict>(tenant, conflictThread(id))).record; }
  item(c: Conflict, now: number): AttentionItem | null {
    if (c.status === "settled" || c.status === "gone" || (c.status === "talking" && now - Date.parse(c.at) < TALK_MS)) return null;
    const [a, b] = c.between, pair = a?.kind === "duty" && b?.kind === "duty";
    return {
      id: `conflict:${c.id}`, kind: "conflict", at: c.at, since: c.at, title: TITLE[c.class], institutionId: "", institution: c.decidedBy.institution, worldRef: "", mandateId: a?.kind === "duty" ? a.id : null, caseId: null, step: null, role: c.decidedBy.role || null, facts: {},
      asks: pair ? `Who goes first on ${c.subject}?` : `What about ${c.subject}?`, because: c.standing === "inferred" ? `${c.because} (an Expert thinks so, ${Math.round((c.certainty ?? 0) * 100)}% sure)` : c.because,
      who: { institution: c.decidedBy.institution, holder: c.decidedBy.holder }, stake: STAKE[c.class], standing: c.standing, recommend: c.recommend,
      ifNothing: c.standing === "inferred" ? "Both go on as they are" : pair ? `${a.title} starts nothing until this is settled` : `${a?.title ?? "It"} starts nothing until this is settled`,
      choices: pair ? [{ id: "first", label: `${a.title} first`, then: `From now on ${b.title} waits while it is at work` }, { id: "after", label: `${b.title} first`, then: `From now on ${a.title} waits while it is at work` }, { id: "both", label: "Both go on", then: "Neither waits, and this is not asked again" }]
        : [{ id: "accept", label: "It is all right", then: "Work goes on, and this is not asked again" }, ...(a?.kind === "duty" ? [{ id: "pause", label: `Pause ${a.title}`, then: "It starts nothing until you say so" }] : [])],
      evidence: c.evidence.map((e) => ({ step: e, by: "", verdict: null, output: "", assignmentId: null })), digest: sha256({ conflict: c.id, status: c.status, because: c.because, talk: c.talk.length }),
    };
  }
  async answer(tenant: string, id: string, choice: string, by: string): Promise<unknown> {
    const got = await this.institutions.read<Conflict>(tenant, conflictThread(id)), c = got.record!;
    c.status = "settled"; c.answer = { choice, by, at: this.standing.iso() };
    await this.institutions.write(tenant, conflictThread(id), c, got.version);
    await this.order(tenant, c, choice);
    await this.standing.index(tenant, (w) => { delete w.matters?.[id]; });
    return { conflictId: id, status: c.status, choice };
  }
}

const speaks = (t: Terms): boolean => t.claims.length > 0 || t.serves.kind === "policy" || effectsOf(t).length + reliesOf(t).length + windowsOf(t).length > 0;
/** Cheap, and asked of everyone on a list: could these two have anything to do with each other? */
const touches = (a: Stance, b: Stance): boolean => !!((a.effect && (b.effect || b.relies)) || (a.relies && b.effect) || (a.window && b.window) || (a.claim !== undefined && b.claim !== undefined) || (a.rule && b.rule && a.rule !== b.rule));
/** One question for one pair and one name, whichever of the two was looked at first. */
const keyOf = (f: Found): string => sha256({ class: f.class, between: f.between.map((p) => p.id).sort(), subject: low(f.subject) });
export const idOf = (f: Found): string => `conflict-${(f.key ?? keyOf(f)).slice(7, 47)}`;
