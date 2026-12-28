// Turns the graph of steps into stages and manual steps. A stage is drawn as an existing Team arrangement only when
// the graph is exactly that; otherwise the plan says why and refuses. Nothing is approximated.
//
// The one rule, for work and its check, for a person's or a program's step and for a stage of Experts alike:
// every declared dependency holds, and no order, grouping or condition is added that the manifest does not declare.
// A stage starts when the stages holding what its steps declare are over (`waitsOn`), not when those listed before it
// are. The one thing a stage may add: a step that waits for a stage waits for all of it, so it may wait longer for an
// Expert or a program it did not ask for, never for a person or for a question about a condition that is not its own.
// `inexact` holds the finished plan to this.
import { isGroup, readArrangement, type Arrangement, type Part } from "../experts/arrangement.ts";
import type { Team } from "../experts/types.ts";
import { parseCondition } from "./conditions.ts";
import { identity } from "./manifest.ts";
import type { Binding, Interaction, Manifest, PlanItem } from "./types.ts";

export interface Plan {
  readonly roles: readonly { readonly role: string; readonly substrate: string; readonly participant: string; readonly why: string; readonly steps: readonly string[] }[];
  readonly stages: PlanItem[];
  /** Every reason this cannot be activated. Empty: it can. */
  readonly blockers: readonly string[];
}

/** A participant's place in an arrangement before its Expert exists. */
export const placeOf = (b: Binding): string => `participant:${identity(b)}`;

const depsOf = (i: Interaction): string[] => [...new Set([...i.after, ...(i.reviews ? [i.reviews] : [])])];

/** Every step each step waits for, through any number of steps in between. */
function ancestors(manifest: Manifest): Map<string, Set<string>> {
  const before = new Map(manifest.interactions.map((i) => [i.id, new Set(depsOf(i))]));
  for (let grew = true; grew;) {
    grew = false;
    for (const set of before.values()) for (const d of [...set]) for (const e of before.get(d) ?? []) if (!set.has(e)) { set.add(e); grew = true; }
  }
  return before;
}

/** The places in the plan that place `n` waits for: those holding a step one of its own steps declares. */
export function waitsOn(manifest: Manifest, items: readonly PlanItem[], n: number): number[] {
  const inside = new Set(items[n]!.interactions);
  const wanted = new Set(manifest.interactions.filter((i) => inside.has(i.id)).flatMap(depsOf));
  return items.flatMap((item, j) => (j !== n && item.interactions.some((id) => wanted.has(id)) ? [j] : []));
}

/** Another team may have a person in it, so waiting for it is held to the same rule. */
const waitsForAPerson = (b: Binding): boolean => b.substrate === "person" || b.substrate === "unassigned" || b.substrate === "institution";

export function compilePlan(manifest: Manifest, bindings: readonly Binding[]): Plan {
  const blockers: string[] = [];
  const holder = (i: Interaction) => bindings.find((b) => b.role === i.performed_by)!;
  for (const g of manifest.gaps) if (g.blocks) blockers.push(g.meaning);
  for (const i of manifest.interactions) {
    if (i.when !== null && !parseCondition(i.when)) blockers.push(`The condition of step ${i.id} cannot be read: ${i.when}`);
    if (i.when === null && holder(i).substrate === "unassigned") blockers.push(`Nobody holds the role ${i.performed_by}, which performs ${i.id} in every case`);
  }
  // Nobody settles their own work (checked by declared participant identity and case-preserving authenticated actorId).
  const idsOf = (b: Binding): string[] => {
    const id = identity(b);
    const actor = b.substrate === "person" && b.actorId ? `actor:${b.actorId.trim()}` : undefined;
    return [id, actor].filter((x): x is string => Boolean(x));
  };
  const doers = new Set(manifest.interactions.filter((i) => i.kind === "work").flatMap((i) => idsOf(holder(i))));
  for (const i of manifest.interactions) {
    if (i.kind === "settlement" && idsOf(holder(i)).some((id) => doers.has(id))) blockers.push(`${holder(i).participant} does the work and also settles it at ${i.id}; settlement needs someone else`);
  }

  const stages: PlanItem[] = [], done = new Set<string>(), before = ancestors(manifest);
  let drawn = true;
  // What can keep a step waiting for a person. Experts share a stage only when this is the same for them.
  const gates = (i: Interaction) => manifest.interactions.filter((x) => before.get(i.id)!.has(x.id) && (waitsForAPerson(holder(x)) || (x.when !== null && x.when !== i.when))).map((x) => x.id).join();
  const ready = (i: Interaction, also: ReadonlySet<string> = done) => depsOf(i).every((d) => done.has(d) || also.has(d));
  let left = [...manifest.interactions];
  while (left.length) {
    const manual = left.find((i) => ready(i) && holder(i).substrate !== "expert");
    if (manual) {
      const by = holder(manual).substrate;
      stages.push({ kind: by === "program" || by === "institution" ? by : "person", interactions: [manual.id], when: manual.when });
      done.add(manual.id); left = left.filter((i) => i !== manual);
      continue;
    }
    const first = left.find((i) => ready(i));
    if (!first) { blockers.push(`The steps wait on each other in a circle: ${left.map((i) => i.id).join(", ")}`); drawn = false; break; }
    const inside = new Set<string>(), members: Interaction[] = [];
    for (let grew = true; grew;) {
      grew = false;
      for (const i of left) if (!inside.has(i.id) && holder(i).substrate === "expert" && i.when === first.when && gates(i) === gates(first) && ready(i, inside)) { inside.add(i.id); members.push(i); grew = true; }
    }
    const stage = stageOf(members, manifest, holder, blockers);
    drawn &&= !!stage.arrangement;
    stages.push(stage);
    for (const i of members) done.add(i.id);
    left = left.filter((i) => !inside.has(i.id));
  }
  if (drawn) blockers.push(...inexact(manifest, bindings, stages));

  const roles = manifest.roles.map((r) => {
    const b = bindings.find((x) => x.role === r.name)!;
    const why = b.reason || (b.substrate === "unassigned" ? "Nobody holds this role yet" : `Chosen for ${r.name}`);
    return { role: r.name, substrate: b.substrate, participant: b.participant, why, steps: manifest.interactions.filter((i) => i.performed_by === r.name).map((i) => i.id) };
  });
  return { roles, stages, blockers };
}

/** Every way the finished plan differs from the manifest. Empty: it orders and conditions only what was declared. */
export function inexact(manifest: Manifest, bindings: readonly Binding[], items: readonly PlanItem[]): string[] {
  const found: string[] = [], before = ancestors(manifest);
  const step = new Map(manifest.interactions.map((i) => [i.id, i]));
  const holder = (id: string) => bindings.find((b) => b.role === step.get(id)!.performed_by)!;
  const place = new Map(items.flatMap((item, n) => item.interactions.map((id) => [id, n] as const)));
  // Inside a stage: what the arrangement draws before each step, and which steps it draws as work and its check.
  const drawn = new Map<string, readonly string[]>(), checked = new Set<string>();
  const walk = (part: Part, earlier: readonly string[], ids: Readonly<Record<string, string>>): string[] => {
    if (!isGroup(part)) { drawn.set(ids[part.id]!, earlier); return [ids[part.id]!]; }
    const seen: string[] = [];
    for (const p of part.parts) seen.push(...walk(p, part.pattern === "parallel" ? earlier : [...earlier, ...seen], ids));
    if (part.pattern === "verify" && seen.length === 2) checked.add(seen.join("\n"));
    return seen;
  };
  const waits: Set<number>[] = [];
  items.forEach((item, n) => {
    if (item.arrangement) walk(item.arrangement, [], item.parts!);
    const direct = waitsOn(manifest, items, n);
    if (direct.some((j) => j > n)) found.push(`The steps ${item.interactions.join(", ")} come before something they wait for`);
    waits.push(new Set(direct.flatMap((j) => [j, ...(waits[j] ?? [])])));
  });
  for (const i of manifest.interactions) {
    const n = place.get(i.id);
    if (n === undefined) { found.push(`Step ${i.id} has no place in the order of work`); continue; }
    const need = before.get(i.id)!, inside = drawn.get(i.id) ?? [];
    if (items[n]!.when !== i.when) found.push(`Step ${i.id} would get another condition than it has`);
    for (const d of need) if (!waits[n]!.has(place.get(d)!) && !inside.includes(d)) found.push(`Step ${i.id} would not wait for ${d}`);
    for (const x of inside) if (!need.has(x)) found.push(`Step ${i.id} would also wait for ${x}, which it does not depend on`);
    for (const x of [...waits[n]!].flatMap((j) => items[j]!.interactions)) {
      if (need.has(x)) continue;
      const when = step.get(x)!.when;
      if (waitsForAPerson(holder(x))) found.push(`Step ${i.id} would also wait for a person to do ${x}, which it does not depend on`);
      else if (when !== null && when !== i.when && ![...need].some((z) => step.get(z)!.when === when)) found.push(`Step ${i.id} would also wait on the condition of ${x}, which it does not depend on`);
    }
    if (!i.reviews) continue;
    const work = step.get(i.reviews)!;
    // Work that always happens may be checked only sometimes: "if the risk is high, a manager approves".
    if (work.when !== null && work.when !== i.when) found.push(`The check ${i.id} has another condition than ${work.id}, so one could happen without the other`);
    if (holder(i.id).substrate === "expert" && holder(work.id).substrate === "expert" && !checked.has(`${work.id}\n${i.id}`)) found.push(`The check ${i.id} would not directly follow ${work.id}`);
  }
  return found;
}

interface Unit { readonly ids: string[]; readonly part: Part }

/** Members are in an order that respects their dependencies. */
function stageOf(members: readonly Interaction[], manifest: Manifest, holder: (i: Interaction) => Binding, blockers: string[]): PlanItem {
  const ids = members.map((i) => i.id), inStage = new Set(ids), parts: Record<string, string> = {};
  const refuse = (why: string): PlanItem => {
    blockers.push(`${why}. These steps cannot be drawn as a Team arrangement: ${ids.join(", ")}`);
    return { kind: "team", interactions: ids, when: members[0]!.when };
  };
  const partId = new Map(members.map((i, n) => [i.id, `s${n + 1}-${i.id.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`.slice(0, 40)]));
  for (const i of members) parts[partId.get(i.id)!] = i.id;
  const leaf = (i: Interaction): Part => ({ id: partId.get(i.id)!, expertId: placeOf(holder(i)), brief: brief(i) });

  const before = ancestors(manifest);
  const reviewerOf = new Map<string, Interaction>();
  for (const r of members) {
    if (!r.reviews) continue;
    if (!inStage.has(r.reviews)) return refuse(`The check ${r.id} looks at ${r.reviews}, which is not done by an expert in the same stage (a person or program does it, or comes in between, or the check waits for more, or its condition differs)`);
    if (reviewerOf.has(r.reviews)) return refuse(`${r.reviews} has two checks`);
    const target = members.find((i) => i.id === r.reviews)!;
    if (target.reviews) return refuse(`${r.id} checks a check`);
    if (depsOf(r).some((d) => d !== target.id && !before.get(target.id)!.has(d))) return refuse(`The check ${r.id} also waits for something ${target.id} does not`);
    reviewerOf.set(r.reviews, r);
  }
  const units: Unit[] = members.filter((i) => !i.reviews).map((i) => {
    const r = reviewerOf.get(i.id);
    return r ? { ids: [i.id, r.id], part: { id: `check-${partId.get(i.id)!}`.slice(0, 40), pattern: "verify", parts: [leaf(i), leaf(r)] } } : { ids: [i.id], part: leaf(i) };
  });
  /** `a` must be finished before `b` starts. */
  const precedes = (a: Unit, b: Unit) => a.ids.some((x) => b.ids.some((y) => before.get(y)!.has(x)));
  let groups = 0;
  const draw = (set: readonly Unit[]): Part | undefined => {
    if (set.length === 1) return set[0]!.part;
    // Pieces with no order between them run at the same time.
    const rest = new Set(set), pieces: Unit[][] = [];
    for (const start of set) {
      if (!rest.delete(start)) continue;
      const piece = [start];
      for (let n = 0; n < piece.length; n++) for (const u of rest) if (precedes(piece[n]!, u) || precedes(u, piece[n]!)) { rest.delete(u); piece.push(u); }
      pieces.push(set.filter((u) => piece.includes(u)));
    }
    const id = `g${++groups}`;
    if (pieces.length > 1) {
      const drawn = pieces.map(draw);
      return drawn.every(Boolean) ? { id, pattern: "parallel", parts: drawn as Part[] } : undefined;
    }
    // Otherwise it is one after another: cut wherever everything before comes before everything after.
    const ordered = [...set].sort((a, b) => set.filter((u) => precedes(u, a)).length - set.filter((u) => precedes(u, b)).length);
    const cuts: Unit[][] = [];
    let from = 0;
    for (let k = 1; k < ordered.length; k++) if (ordered.slice(0, k).every((a) => ordered.slice(k).every((b) => precedes(a, b)))) { cuts.push(ordered.slice(from, k)); from = k; }
    if (!cuts.length) return undefined;
    cuts.push(ordered.slice(from));
    const drawn = cuts.map(draw);
    return drawn.every(Boolean) ? { id, pattern: "sequence", parts: drawn as Part[] } : undefined;
  };
  let top = draw(units);
  if (!top) return refuse("The order between these steps is neither one after another nor at the same time");
  if (!("pattern" in top)) top = { id: "work", pattern: "sequence", parts: [top] };
  try {
    const places = [...new Set(members.map((i) => placeOf(holder(i))))].map((expertId) => ({ expertId, role: "specialist", tools: [] }) as Team["members"][number]);
    return { kind: "team", interactions: ids, when: members[0]!.when, arrangement: readArrangement(top, places) as Arrangement, parts };
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
}

export const brief = (i: Interaction): string =>
  `Step ${i.id} (${i.kind})${i.resource ? `: produce or handle ${JSON.stringify(i.resource)}` : ""}.${i.evidence ? ` Evidence asked for: ${JSON.stringify(i.evidence)}.` : ""}`.slice(0, 2_000);
