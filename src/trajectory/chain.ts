// One piece of work followed from what was wanted to what was kept: the goal, the rules it was under, what was done, what
// shows that it holds, and what stays behind. Nothing is stored for this. It is worked out from the records each time, so it
// can be asked again at any moment and says where the chain breaks now, not where it stood once.
import { canonicalJson } from "../canonicalJson.ts";
import { homeless, masked, maskedThrough } from "../workbench/secrets.ts";
import { createHash } from "node:crypto";
import { outcomes, running, shownLinks, type Thing, type Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";

export const CHAIN = ["goal", "rules", "work", "evidence", "kept"] as const;
export type ChainPart = (typeof CHAIN)[number];
/** Whose definitions a part is read by. Where a record lies is another matter, and each reference says that itself. */
export const MEANING: Readonly<Record<ChainPart, string>> = { goal: "domainforge", rules: "sea-forge", work: "realitytrace", evidence: "cep", kept: "cognate" };
/** A record this rests on, named and not copied. */
export interface RecordRef { readonly ref: string; readonly held_by: string; readonly record_digest?: string; readonly rests_on?: string }
/** What the work was under, and what was done or still to be done because of it. */
export interface ChainAuthority { readonly authority_ref: string; readonly held_by: string; readonly state: "in_force" | "revoked" | "unknown"; readonly ended_at?: string }
export interface ChainEffect { readonly effect_ref: string; readonly authority_ref: string; readonly state: "pending" | "committed" | "void" | "unknown"; readonly committed_at?: string }
/** `holds`: the records show it. `broken`: the records speak against it. `open`: the records do not say yet. */
export type ChainState = "holds" | "broken" | "open";
export interface ChainLink {
  readonly part: ChainPart;
  readonly state: ChainState;
  readonly words: string;
  /** What stands in the way, one line each. */
  readonly missing: readonly string[];
  /** The recorded things it rests on. */
  readonly from: readonly string[];
  readonly refs: readonly RecordRef[];
  /** Covers this part and every part before it, so a change further up shows further down. */
  readonly digest: string;
}
export interface Chain {
  readonly id: string; readonly title: string; readonly at: string;
  readonly state: ChainState;
  /** The first part that does not hold. Absent when all of them do. */
  readonly stops?: ChainPart;
  readonly words: string;
  readonly links: readonly ChainLink[];
  readonly authorities: readonly ChainAuthority[];
  readonly effects: readonly ChainEffect[];
  /** Everyone who did something, and through what it was seen. */
  readonly by: readonly { readonly name: string; readonly how: "agent" | "outside agent" | "person" | "Gauntlet" | "checker"; readonly steps: number }[];
}
/** What was kept from this work, with the fingerprint of the evidence it was kept on. */
export interface KeptFrom { readonly id: string; readonly title: string; readonly chain?: string }

/** Gaps that hide nothing that was done: token counts, a connection that was tried again, who signed, and what a finding rests on. */
const HARMLESS = /:(?:usage|retried|who|evidence)$/;
/** Kinds of step the rules are asked about, whoever takes it. */
const ACTS: ReadonlySet<string> = new Set(["edit", "bash", "run_code", "team_delegate", "terminal"]);
export const factOf = (x: Thing, name: string): string => x.facts?.find(([k]) => k === name)?.[1] ?? "";
const several = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const some = (items: readonly string[], n = 5): readonly string[] => (items.length > n ? [...items.slice(0, n), `… and ${items.length - n} more`] : items);
const digest = (v: unknown): string => `sha256:${createHash("sha256").update(canonicalJson(v)).digest("hex")}`;
/** A part as the shared contract has it (CEP, GODSPEED-PROFILES-v1 §3.3), without its digest. */
export const stageOf = (l: Pick<ChainLink, "part" | "state" | "words" | "missing" | "refs">) => ({ stage: l.part, meaning_owner: MEANING[l.part], state: l.state, words: l.words, missing: l.missing, refs: l.refs });
/** What counts when a thing is compared with itself later: what it is, how it ended, and what went in and came out. */
const print = (x: Thing): readonly unknown[] => [x.id, x.kind, x.title, x.state ?? "", x.end ?? 0, x.sent ?? "", x.got ?? "", x.note ?? ""];

export function chainOf(recorded: Trajectory, kept: readonly KeptFrom[] = [], at = new Date().toISOString()): Chain {
  // Fingerprints may leave this computer, so they are made of what may leave it too.
  const t = maskedThrough(recorded, (x) => masked(homeless(x)));
  const live = shownLinks(t), things = new Map(t.things.map((x) => [x.id, x])), going = running(t.state);
  const steps = t.things.filter((x) => x.kind === "tool" || x.kind === "check"), acts = steps.filter((x) => ACTS.has(factOf(x, "Tool")));

  // Only the acceptance of this very work closes it. Work inside it may have been accepted on its own.
  // Human acceptance is recorded as decision:acceptance:<id> (EVID-3); legacy records used settlement:<id>.
  const rootId = t.id.slice(t.id.indexOf(":") + 1);
  const settled = things.get(`decision:acceptance:${rootId}`) ?? things.get(`settlement:${rootId}`);

  const goal = ((): Omit<ChainLink, "digest" | "refs"> => {
    const missing = [...(t.terms.objective.trim() ? [] : ["It is not recorded what was wanted."]), ...(t.terms.acceptance.length ? [] : ["Nobody said how to tell that it is done."])];
    return { part: "goal", state: missing.length ? "open" : "holds", words: missing.length ? missing[0]! : `${several(t.terms.acceptance.length, "way", "ways")} to tell that it is done.`, missing, from: t.things.filter((x) => x.kind === "purpose" || x.kind === "requirement").map((x) => x.id) };
  })();

  // What the rules said about a step is linked to the step, or is a fact of the step when they had nothing against it.
  const said = new Map<string, Thing[]>();
  for (const l of live) if (l.kind === "decided") { const d = things.get(l.from); if (d?.open?.kind === "assurance" && things.has(l.to)) said.set(l.to, [...(said.get(l.to) ?? []), d]); }
  const judged = (x: Thing): boolean => !!factOf(x, "Rules") || said.has(x.id), unjudged = acts.filter((x) => !judged(x)), rulings = t.things.filter((x) => x.kind === "decision" && x.open?.kind === "assurance"), against = rulings.filter((x) => factOf(x, "Outcome") === "broken");
  const rules = ((): Omit<ChainLink, "digest" | "refs"> => {
    const from = rulings.map((x) => x.id), any = rulings.length > 0 || acts.some(judged);
    if (against.length) return { part: "rules", state: "broken", words: `${several(against.length, "step")} went ahead against a rule.`, missing: some(against.map((x) => x.note ?? x.title)), from };
    if (!acts.length) return { part: "rules", state: going ? "open" : "holds", words: going ? "Nothing has been done yet that the rules would be asked about." : "Nothing was done that the rules are asked about.", missing: [], from };
    if (!any) return { part: "rules", state: "open", words: "No rules were in force, so nothing judged what was done.", missing: ["Turn on a pack, and the next steps are put to it."], from };
    const held = rulings.filter((x) => x.state === "failed").length;
    // A yes that was needed has to be on record, unless the step came to nothing.
    const waits = acts.filter((x) => { const how = (said.get(x.id) ?? []).map((d) => factOf(d, "Outcome")); return how.includes("asked") && !how.some((o) => o === "allowed-by-person" || o === "refused") && x.state !== "failed" && x.state !== "stopped"; });
    if (waits.length) return { part: "rules", state: "open", words: `${several(waits.length, "step")} needed a person's yes, and none is on record.`, missing: some(waits.map((x) => x.title)), from };
    // Nobody holds a person up. What a rule had against a typed command stays open until a person has accepted the work.
    const typed = acts.filter((x) => factOf(x, "Tool") === "terminal" && said.get(x.id)?.some((d) => factOf(d, "Outcome") === "noted"));
    if (typed.length && settled?.state !== "done") return { part: "rules", state: "open", words: `A rule had something against ${several(typed.length, "typed command")}. Nobody has looked at it yet.`, missing: some(typed.map((x) => x.title)), from };
    if (unjudged.length) return { part: "rules", state: "open", words: `${several(unjudged.length, "step was", "steps were")} not put to the rules.`, missing: some(unjudged.map((x) => x.title)), from };
    return { part: "rules", state: "holds", words: acts.length === 1 && held === 1 ? "The one step was put to the rules and refused." : `${several(acts.length, "step was", "steps were")} put to the rules${held ? `, and ${held === 1 ? "one was" : `${held} were`} refused` : ""}.`, missing: [], from };
  })();

  // What every step came to, and what it happened under. A step that nobody can say this of is not passed over.
  const holder = (x?: Thing): string => (x?.actor?.startsWith("gauntlet") || t.id.startsWith("gauntlet:") ? "gauntlet" : "cognate-workbench");
  const under = (x: Thing): Thing | undefined => { for (let up = x.inside ? things.get(x.inside) : undefined, n = 0; up && n < 12; up = up.inside ? things.get(up.inside) : undefined, n++) if (up.kind === "run") return up; return undefined; };
  const accessOf = (r?: Thing): string => `access:${r?.id ?? t.id}`;
  const asks = t.things.filter((x) => x.kind === "decision" && x.state !== "done" && factOf(x, "Call"));
  const effects = acts.map((x): ChainEffect => {
    const run = under(x), who = { effect_ref: x.id, authority_ref: accessOf(run) }, end = x.end === undefined ? undefined : new Date(x.end).toISOString();
    // It was refused, and went ahead all the same.
    if (x.state === "done" && end) return { ...who, state: "committed", committed_at: end };
    if (factOf(x, "Not done") || (said.get(x.id) ?? []).some((d) => factOf(d, "Outcome") === "refused") || (x.state === "failed" && factOf(x, "Tool") === "edit")) return { ...who, state: "void" };
    if (x.state === "failed" && end) return { ...who, state: "committed", committed_at: end };
    // It had only been asked for when the work ended.
    if (x.state === "stopped" && asks.some((d) => d.inside === x.inside && x.id.endsWith(`:${factOf(d, "Call")}`))) return { ...who, state: "void" };
    return { ...who, state: x.state !== undefined && running(x.state) && (run?.state === undefined ? going : running(run.state)) ? "pending" : "unknown" };
  });
  const lost = new Set(effects.filter((e) => e.state === "unknown").map((e) => e.effect_ref));

  const runs = t.things.filter((x) => x.kind === "run"), blind = steps.filter((x) => factOf(x, "Not seen"));
  const work = ((): Omit<ChainLink, "digest" | "refs"> => {
    // Whatever is missing counts, unless it is known to say nothing about what was done.
    const holes = t.gaps.filter((g) => !HARMLESS.test(g.id) && !g.about?.startsWith("requirement:")), missing = [...holes.map((g) => g.words), ...blind.map((x) => `${x.title}: ${factOf(x, "Not seen")}`), ...steps.filter((x) => x.state === "unknown" || lost.has(x.id)).map((x) => `${x.title}: how it ended is not recorded`)], from = [...runs, ...acts].map((x) => x.id);
    if (going) return { part: "work", state: "open", words: t.state === "blocked" ? "It waits for a person." : t.state === "waiting" ? "It has not started." : "It is still going on.", missing: some(missing), from };
    if (!steps.length && !runs.length) return { part: "work", state: "open", words: "Nothing is on record that was done for this.", missing: [], from };
    if (t.state === "failed" || t.state === "stopped") return { part: "work", state: "broken", words: t.state === "failed" ? "It ended in a failure." : "It was stopped before it ended.", missing: some(missing), from };
    if (missing.length) return { part: "work", state: "open", words: `${several(missing.length, "stretch", "stretches")} of the work cannot be followed.`, missing: some(missing), from };
    return { part: "work", state: "holds", words: `${several(steps.length, "step")} on record, each with how it ended.`, missing: [], from };
  })();

  // What the person asked for decides. What agents asked of each other on the way may have failed once and been put right.
  const every = outcomes(t).filter((o) => things.get(o.id)?.kind === "requirement"), key = t.id.startsWith("assignment:") ? t.id.slice(11) : "", asked = key ? every.filter((o) => o.id.startsWith(`requirement:${key}:`)) : every;
  const seen = asked, no = seen.filter((o) => o.verdict === "contradicted"), unseen = seen.filter((o) => o.verdict !== "met" && o.verdict !== "contradicted");
  const evidence = ((): Omit<ChainLink, "digest" | "refs"> => {
    const from = [...new Set([...seen.flatMap((o) => o.by.map((x) => x.id)), ...(settled ? [settled.id] : [])])];
    if (no.length) return { part: "evidence", state: "broken", words: `${several(no.length, "thing")} that ${no.length === 1 ? "was" : "were"} asked for did not hold.`, missing: some(no.map((o) => `${o.expected}: ${o.observed}`)), from };
    if (!seen.length) return { part: "evidence", state: "open", words: "Nothing was named that evidence could show.", missing: [], from };
    if (unseen.length) return { part: "evidence", state: "open", words: `Nothing on record shows ${unseen.length === seen.length ? (seen.length === 1 ? "that it holds" : "that any of it holds") : `${unseen.length} of ${seen.length} things that were asked for`}.`, missing: some(unseen.map((o) => o.expected)), from };
    return { part: "evidence", state: "holds", words: `All ${seen.length === 1 ? "that was" : `${seen.length} things that were`} asked for ${seen.length === 1 ? "is" : "are"} borne out by the record.`, missing: [], from };
  })();

  // Each part names what it was worked out from, with a fingerprint of it, so whoever has the records can check it again.
  const of = (ref: string, v: unknown, x?: Thing): RecordRef => ({ ref, held_by: holder(x), record_digest: digest(v) });
  const refs: Record<ChainPart, readonly RecordRef[]> = {
    goal: [of(`${t.id}#goal`, [t.terms.objective, t.terms.acceptance])],
    // Also that there was nothing to ask the rules about is something the record shows.
    rules: [of(`${t.id}#steps`, acts.map((x) => x.id)), ...rulings.map((x) => of(x.id, print(x), x)), ...acts.map((x) => of(`${x.id}#rules`, [factOf(x, "Rules"), (said.get(x.id) ?? []).map((d) => [d.id, factOf(d, "Outcome")])], x))],
    work: [of(`${t.id}#record`, [t.state ?? "", t.gaps.map((g) => [g.id, g.words])]), ...[...runs, ...steps].map((x) => of(x.id, [...print(x), factOf(x, "Not seen")], x))],
    evidence: [...seen.map((o) => of(o.id, [o.expected, o.verdict, o.by.map(print)])), ...(settled ? [of(settled.id, print(settled))] : [])],
    kept: kept.map((k) => ({ ref: k.id, held_by: "cognate-workbench", ...(k.chain ? { rests_on: k.chain } : {}) })),
  };
  let above = digest({ work_ref: t.id });
  const sealed = (l: Omit<ChainLink, "digest" | "refs">): ChainLink => { const whole = { ...l, refs: refs[l.part] }; above = digest({ previous: above, stage: stageOf(whole) }); return { ...whole, digest: above }; };
  const first = [goal, rules, work, evidence].map(sealed), upto = above;
  // Something kept rests on the evidence there was then. When that evidence is no longer the same, it says so.
  const moved = kept.filter((k) => k.chain !== undefined && k.chain !== upto), blindly = kept.filter((k) => k.chain === undefined);
  const last = sealed({
    part: "kept", from: [], missing: some([...moved, ...blindly].map((k) => k.title)),
    ...(!kept.length ? { state: "open" as const, words: "Nothing has been kept from it for next time." }
      : moved.length ? { state: "broken" as const, words: `The record changed after ${several(moved.length, "thing was", "things were")} kept from it. Look again before using ${moved.length === 1 ? "it" : "them"}.` }
      : blindly.length ? { state: "open" as const, words: `${several(blindly.length, "thing was", "things were")} kept without saying on what evidence.` }
      : first.some((l) => l.state === "broken") ? { state: "open" as const, words: `${several(kept.length, "thing was", "things were")} kept, on a chain that does not hold.` }
      : first.some((l) => l.state === "open") ? { state: "open" as const, words: `${several(kept.length, "thing was", "things were")} kept, while an earlier part is still open.` }
      : { state: "holds" as const, words: `${several(kept.length, "thing was", "things were")} kept, on exactly this evidence.` }),
  });
  const links = [...first, last], stop = links.find((l) => l.state === "broken") ?? links.find((l) => l.state === "open");
  const by = new Map<string, Chain["by"][number]>();
  for (const x of steps) {
    const a = t.actors.find((y) => y.id === x.actor), name = a?.name ?? "Not recorded", how = factOf(x, "Tool") === "terminal" || a?.kind === "person" ? "person" as const : a?.id.startsWith("harness:") ? "outside agent" as const : a?.id.startsWith("gauntlet") ? "Gauntlet" as const : a?.kind === "system" ? "checker" as const : "agent" as const;
    by.set(`${how}:${name}`, { name, how, steps: (by.get(`${how}:${name}`)?.steps ?? 0) + 1 });
  }
  const authorities = [...new Map(acts.map((x) => { const r = under(x); return [accessOf(r), r] as const; }))].map(([ref, r]): ChainAuthority => ({
    authority_ref: ref, held_by: holder(r),
    // Whether the access behind work that has ended is still there is not on its record.
    ...(r && factOf(r, "Access") === "Withdrawn" && r.end !== undefined ? { state: "revoked", ended_at: new Date(r.end).toISOString() } : { state: going && r?.state !== undefined && running(r.state) ? "in_force" : "unknown" }),
  }));
  return { id: t.id, title: t.title, at, state: stop?.state ?? "holds", ...(stop ? { stops: stop.part } : {}), words: stop?.words ?? "Every part holds, from the goal to what was kept.", links, authorities, effects, by: [...by.values()] };
}
/** The fingerprint something is kept on. */
export const evidenceDigest = (c: Chain): string => c.links.find((l) => l.part === "evidence")!.digest;

/** The chain as the envelope that other systems read: `godspeed.semantic_trace` of the CEP repository. */
export function chainEnvelope(c: Chain, worldRef: string, terms: { readonly by: string; readonly at: string }): Record<string, unknown> {
  const provenance = "provenance:records", envelope = {
    envelope_id: `env-${digest([c.id, c.links.at(-1)!.digest, terms]).slice(7, 39)}`,
    cep_version: "1.0.0", envelope_version: "1.0", envelope_kind: "semantic_trace", created_at: terms.at, created_by: terms.by,
    scope: { evaluation_context: "cognate-workbench work chain", world_ref: worldRef },
    boundary_record: {
      scope: "One piece of work, from what was wanted to what was kept", included_sections: ["questions", "provenance"], excluded_sections: [],
      known_omissions: ["The records themselves. They are named, and not copied."], unknowns: c.links.filter((l) => l.state === "open").map((l) => `${l.part}: ${l.words}`),
      redactions: ["Values that look like secrets were replaced before anything was compared or fingerprinted."], compression_notes: [], out_of_scope_entities: [],
      limitations: ["It was worked out from the records at the time it names. It is not a proof, a certification or a permission.", "Its digests show that something changed, not who made it."],
    },
    completeness_status: c.state === "holds" ? "complete_for_context" : "partial", omission_status: "marked", conformance_status: "unknown",
    provenance_refs: [provenance], lineage_refs: [], source_system_refs: ["cognate-workbench"],
    provenance: [{ provenance_id: provenance, source_system_refs: ["cognate-workbench"], production_method: "Worked out from the durable event log. Nothing was run again.", created_at: terms.at }],
    questions: [{ question_id: "question:chain", question_form: "Does this work hold from its goal to what was kept?" }],
    extensions: {
      "cep.profile": { profile_id: "godspeed.semantic_trace", profile_version: "1.0.0" },
      "godspeed.work_chain": { work_ref: c.id, judged_at: c.at, state: c.state, ...(c.stops ? { stops_at: c.stops } : {}), stages: c.links.map((l) => ({ ...stageOf(l), digest: l.digest })), authorities: c.authorities, effects: c.effects },
    },
  };
  return { ...envelope, content_hash: digest(envelope) };
}
