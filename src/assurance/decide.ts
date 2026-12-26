// Which packs apply to an action, and what they say about it. DomainForge's authority engine decides; this only chooses the
// packs, hands over the facts and keeps the strictest answer. It never grants anything: what it lets through still has to
// pass every other check there is.
import { posix } from "node:path";
import { evaluateAuthority } from "@godspeedai/domainforge";
import { authorityPack, hashOf, packKey } from "./pack.ts";
import { MODES, SCOPES, type Asked, type FactValue, type Finding, type Install, type Outcome, type Pack, type Place, type Rule, type Scope, type Verdict } from "./types.ts";

/** The facts this side gathers, as a person would say them. A pack may name others, which keep their own name. */
/** What a person can do about it. It is said with the answer and is no part of the pack, which knows nothing of these pages. */
const REMEDY: Readonly<Record<string, string>> = { "work.unlimited": "Give the Expert a budget, or set a limit for everything in Settings." };
const FACT_WORDS: Readonly<Record<string, string>> = {
  "person.approved": "whether a person said yes", "run.contained": "whether it runs in a sandbox", "run.touchesRules": "whether it touches files that hold rules",
  "work.goalMissing": "what counts as done", "work.unlimited": "whether spending has a limit", "work.depth": "how often the work was passed on",
};
const depth = (s: Scope): number => SCOPES.indexOf(s.kind);
/** One way to write a folder, so that the same one is always recognised. */
export const folder = (path: string): string => { const p = posix.normalize(path); return p.length > 1 ? p.replace(/\/+$/, "") : p; };
const within = (path: string, outer: string): boolean => { const a = folder(path), b = folder(outer); return a === b || a.startsWith(b === "/" ? b : `${b}/`); };
const inside = (s: Scope, at: Place): boolean => s.kind === "organization" || at[s.kind] === s.ref || (s.kind === "project" && at.project !== undefined && within(at.project, s.ref));

/**
 * The installs that count at a place, outermost first. One further in takes the place of one of the same pack further
 * out, unless that one is mandatory: then both count and the stricter answer wins. So nothing further in can soften it.
 */
export function inForce(installs: readonly Install[], at: Place): readonly Install[] {
  let out: Install[] = [];
  for (const i of installs.filter((x) => inside(x.scope, at)).sort((a, b) => depth(a.scope) - depth(b.scope) || (a.scope.kind === "project" ? folder(a.scope.ref).length - folder(b.scope.ref).length : 0) || a.at.localeCompare(b.at))) out = [...out.filter((x) => x.mandatory || x.packId !== i.packId), i];
  return out;
}

/** Whether one place holds the other: a team is inside the workspace only while work runs, so what is not known counts as possible. */
const reaches = (outer: Scope, inner: Scope): boolean => (outer.kind === inner.kind ? outer.kind === "project" && folder(outer.ref) !== folder(inner.ref) && within(inner.ref, outer.ref) : depth(outer) < depth(inner));
/** Says why a change would only look like it softens a rule that stays in force. */
export function softens(next: Pick<Install, "packId" | "scope" | "mode" | "off">, installs: readonly Install[]): string | undefined {
  for (const i of installs) {
    if (!i.mandatory || i.packId !== next.packId || !reaches(i.scope, next.scope)) continue;
    const off = next.off.filter((c) => !i.off.includes(c));
    if (off.length || MODES.indexOf(next.mode) < MODES.indexOf(i.mode)) return `${i.scope.name ?? "An outer place"} made this pack mandatory, so it cannot be ${off.length ? "switched off in parts" : "softened"} here. Change it where it was set.`;
  }
  return undefined;
}

const PROFILE = { id: "default", dimensions: ["actor", "role", "action", "resource", "scope", "condition"], scoring_rules: {}, hash: "default_v1" };
function environment(p: Pack, rule: Rule, facts: readonly FactValue[]): object {
  const missing = p.unknown === "refuse" ? "deny" : "escalate";
  return {
    resolver_semantics_version: "0.4", specificity_profile: PROFILE, resolver_version: "0.1.0", compatibility_lowering_version: "bounded_compatibility_v1", strict_mode: false, fact_transforms: [],
    unknown_handling: { permission: { default: missing }, prohibition: { default: missing }, obligation: { default: missing }, override_: { default: "not_applicable" } },
    fact_sources: [...new Map(facts.map((f) => [`${f.source_id}/${f.source_class}`, f])).values()].map((f) => ({ id: f.source_id, source_class: f.source_class, allowed_paths: ["run.", "work.", "person."], evidence_required: false, signature_required: false, max_response_latency_ms: 1_000 })),
    authority_packs: [{ ...authorityPack(p), policies: [{ ...rule, semantics_version: "0.4" }] }],
  };
}
const OUTCOMES: Readonly<Record<string, Outcome>> = { allow: "allow", not_applicable: "allow", escalate: "ask", deny: "refuse", reject: "refuse" };
const STRICT: readonly Outcome[] = ["allow", "ask", "refuse"];
export interface Answer { readonly outcome: Outcome; readonly rule: string; readonly control: string; readonly words: string; readonly trace: string }

/**
 * Puts the action to every rule of a pack, one at a time. Asked together, DomainForge settles rules of one kind by
 * priority, and a rule that lacks a fact could then stand in front of one that clearly refuses. Asked one by one, every
 * rule is heard, and the strictest answer is kept.
 */
export function ask(p: Pack, off: readonly string[], asked: Asked, facts: readonly FactValue[]): readonly Answer[] {
  const request = JSON.stringify({ request_id: hashOf({ asked, facts }).slice(7, 39), actor: asked.actor, operation: asked.action, resource: asked.resource ?? { type: "step" }, context: {}, requested_at: asked.at }), told = JSON.stringify(facts);
  return p.controls.filter((c) => !off.includes(c.id)).flatMap((c) => (c.rules ?? []).flatMap((rule): Answer[] => {
    const about = { rule: rule.policy_id, control: c.id };
    try {
      const made = evaluateAuthority(JSON.stringify(environment(p, rule, facts)), request, told), outcome = OUTCOMES[(JSON.parse(made.decisionJson) as { final_decision: string }).final_decision] ?? "ask";
      if (outcome === "allow") return [];
      const unknown = rule.requires_fact.filter((f) => !facts.some((x) => x.path === f.fact_path && f.allowed_source_classes.includes(x.source_class))).map((f) => f.fact_path);
      return [{ ...about, outcome, trace: made.traceJson, words: `${rule.description}${outcome === "ask" && unknown.length ? ` Not known: ${unknown.map((path) => FACT_WORDS[path] ?? path).join(", ")}.` : ""}${facts.flatMap((f) => (REMEDY[f.path] && f.value === true && rule.when?.[f.path] === true ? [` ${REMEDY[f.path]}`] : [])).join("")}` }];
    } catch (error) {
      // An engine that cannot answer has not said yes.
      return [{ ...about, outcome: "ask", trace: "", words: `This rule could not be applied: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}` }];
    }
  })).sort((a, b) => STRICT.indexOf(b.outcome) - STRICT.indexOf(a.outcome));
}
export const strictest = (all: readonly { readonly outcome: Outcome }[]): Outcome => STRICT[Math.max(0, ...all.map((a) => STRICT.indexOf(a.outcome)))]!;

/** Puts an action to every pack in force. `audit` packs are heard and written down, and change nothing. */
export function decide(installs: readonly Install[], packs: ReadonlyMap<string, Pack>, place: Place, asked: Asked, facts: readonly FactValue[]): Verdict {
  const now = inForce(installs, place), findings: Finding[] = now.flatMap((i): readonly Finding[] => {
    const p = packs.get(packKey(i));
    const about = { installId: i.id, pack: packKey(i), hash: i.hash, mode: i.mode, scope: i.scope };
    // A pack that is in force and cannot be read has not said yes either.
    if (!p) return [{ ...about, outcome: "ask" as const, words: `The pack ${packKey(i)} is in force and its content is missing.`, trace: "" }];
    return ask(p, i.off, asked, facts).map((r) => ({ ...about, ...r }));
  });
  const said = (f: Finding): Outcome => (f.mode === "audit" ? "allow" : f.mode === "approval" ? "ask" : f.outcome);
  const outcome = strictest(findings.map((f) => ({ outcome: said(f) })));
  const first = findings.find((f) => said(f) === outcome);
  return { outcome, words: outcome === "allow" ? (findings.length ? `Noted: ${findings[0]!.words}` : "No rule stands against it.") : first!.words, findings, asked, facts, place, under: now.map(({ id, packId, version, hash, scope, mode, off }) => ({ id, packId, version, hash, scope, mode, off })) };
}

/** Where packs in force say different things about the same action. What a control rules counts, not how it is worded. */
export function clashes(installs: readonly Install[], packs: ReadonlyMap<string, Pack>): readonly { readonly words: string; readonly packs: readonly string[] }[] {
  const all = installs.flatMap((i) => { const p = packs.get(packKey(i)); return p ? p.controls.filter((c) => !i.off.includes(c.id)).map((c) => ({ i, key: packKey(i), title: `${p.title} ${p.version}`, c, rules: hashOf([c.rules ?? [], c.policies ?? []]) })) : []; }), out = new Map<string, { words: string; packs: string[] }>();
  const twice = (x: (typeof all)[number]) => all.some((y) => y.title === x.title && y.key !== x.key), name = (x: (typeof all)[number]): string => (twice(x) ? x.key : x.title);
  for (const id of new Set(all.map((x) => x.c.id))) {
    const same = all.filter((x) => x.c.id === id), names = [...new Set(same.map(name))];
    if (names.length > 1 && new Set(same.map((x) => x.rules)).size > 1) out.set(id, { packs: names, words: `“${same[0]!.c.title}” does not have the same rules in ${names.slice(0, -1).join(", ")} and ${names.at(-1)}. All count, and the strictest answer wins.` });
  }
  for (const [n, x] of all.entries()) for (const y of all.slice(n + 1)) {
    if (x.i.id === y.i.id) continue;
    for (const a of x.c.rules ?? []) for (const b of y.c.rules ?? []) if (a.modality !== b.modality && [a.modality, b.modality].includes("Prohibition") && (a.applies_to.action ?? "*") === (b.applies_to.action ?? "*")) out.set(`${a.policy_id}/${b.policy_id}`, { packs: [name(x), name(y)], words: `${a.policy_id} and ${b.policy_id} pull in different directions. The refusal wins.` });
  }
  return [...out.values()];
}
