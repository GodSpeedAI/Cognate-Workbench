// Who hands what to whom: as a team is arranged, and as it was recorded. Both use the same three words (Objective, Result,
// Check), so the same rule can be asked of the plan and of what happened.
import { isGroup, roundsOf, type Part } from "../experts/arrangement.ts";
import type { ExpertState } from "../experts/types.ts";
import { ident } from "./pack.ts";
import type { Flow } from "./types.ts";

export const PERSON = "Person";
const add = (all: Map<string, Flow>, resource: string, from: string, to: string, quantity = 1): void => {
  if (from === to && resource !== "Check") return;
  const key = JSON.stringify([resource, from, to]), had = all.get(key);
  all.set(key, { resource, from, to, quantity: (had?.quantity ?? 0) + quantity });
};
/** Two people may share a name, or have names a model cannot tell apart. It knows things by name only, so each gets its own. */
const plain = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, "_");
const namer = (state: ExpertState): ((id: string) => string) => {
  const by = new Map<string, string>(), taken = new Set([plain(PERSON)]);
  return (id) => { const had = by.get(id); if (had) return had; const base = ident(state.experts[id]?.name ?? id).slice(0, 110); let one = base; for (let n = 2; taken.has(plain(one)); n++) one = `${base} (${n})`; taken.add(plain(one)); by.set(id, one); return one; };
};

/** The handovers a team's arrangement allows for. What it does not draw is not in here. */
export function teamFlows(state: ExpertState, teamId: string): readonly Flow[] {
  const t = state.teams[teamId]; if (!t) throw new Error("There is no such team.");
  const lead = t.members.find((m) => m.role === "orchestrator")?.expertId, rest = t.members.filter((m) => m.role === "specialist").map((m) => m.expertId);
  if (!lead) throw new Error("This team has nobody who leads it yet.");
  const name = namer(state), all = new Map<string, Flow>(), L = name(lead);
  add(all, "Objective", PERSON, L);
  if (!t.arrangement) for (const id of rest) { add(all, "Objective", L, name(id)); add(all, "Result", name(id), L); }
  if (t.arrangement) {
    /** Who the work goes to first in a part, and who it comes out of. */
    const walk = (part: Part, times: number): { readonly first: readonly string[]; readonly last: readonly string[] } => {
      if (!isGroup(part)) { add(all, "Objective", L, name(part.expertId), times); return { first: [name(part.expertId)], last: [name(part.expertId)] }; }
      const rounds = times * roundsOf(part), inner = part.parts.map((p) => walk(p, rounds));
      const pass = (from: readonly string[], to: readonly string[]) => { for (const a of from) for (const b of to) add(all, "Result", a, b, rounds); };
      if (part.pattern === "verify") {
        const checker = inner.at(-1)!, makers = inner.slice(0, -1);
        for (const m of makers) { pass(m.last, checker.first); for (const c of checker.first) for (const x of m.last) add(all, "Check", c, x, rounds); }
        return { first: makers.flatMap((m) => m.first), last: checker.last };
      }
      if (part.pattern === "sequence") { inner.slice(1).forEach((x, i) => pass(inner[i]!.last, x.first)); return { first: inner[0]!.first, last: inner.at(-1)!.last }; }
      if (part.pattern === "debate") inner.forEach((a, i) => inner.forEach((b, k) => { if (i !== k) pass(a.last, b.first); }));
      return { first: inner.flatMap((x) => x.first), last: inner.flatMap((x) => x.last) };
    };
    for (const x of walk(t.arrangement, 1).last) add(all, "Result", x, L);
  }
  add(all, "Result", L, PERSON);
  return [...all.values()];
}

/** Whoever declines or abstains has handed over nothing, and has checked nothing. */
const gave = (a: ExpertState["assignments"][string]): boolean => a.handoff?.disposition === "result";
/** The handovers on record for one objective and everything given out under it. Nothing is added that was not recorded. */
export function recordedFlows(state: ExpertState, assignmentId: string): readonly Flow[] {
  let root = state.assignments[assignmentId]; if (!root) throw new Error("There is no such work in the records.");
  while (root.parentId && state.assignments[root.parentId]) root = state.assignments[root.parentId]!;
  const name = namer(state), all = new Map<string, Flow>(), under = (id: string): string[] => Object.values(state.assignments).filter((a) => a.parentId === id).flatMap((a) => [a.id, ...under(a.id)]);
  for (const id of [root.id, ...under(root.id)]) {
    const a = state.assignments[id]!, who = name(a.expertId), from = a.parentId ? name(state.assignments[a.parentId]!.expertId) : PERSON;
    add(all, "Objective", from, who);
    if (gave(a)) add(all, "Result", who, from);
    const looked = a.reviews ? state.assignments[a.reviews] : undefined;
    if (looked) { if (gave(looked)) add(all, "Result", name(looked.expertId), who); if (gave(a)) add(all, "Check", who, name(looked.expertId)); }
  }
  return [...all.values()];
}
export const rootOf = (state: ExpertState, id: string): string => { let a = state.assignments[id]; while (a?.parentId && state.assignments[a.parentId]) a = state.assignments[a.parentId]; return a?.id ?? id; };
