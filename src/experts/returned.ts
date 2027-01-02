// What an Expert returns is taken as it is and stays. Whatever the same run returns later is added to it. This is the only
// place where two returns meet, and it takes nothing away: `test/returned.test.ts` holds it to that for any order of returns.
import { canonicalJson } from "../canonicalJson.ts";
import { conflictsOf, type Assignment, type Handoff } from "./types.ts";

/** What a return left open about other teams. `tell` is for whoever can still say it, `notes` are for whoever reads the report. */
export interface Unsaid { readonly tell: string; readonly notes: readonly string[] }
/** How often it is asked. */
export const ASKED = 2;
/** How a question begins that comes back with a report. The report is taken either way. */
export const QUESTION = "Your report is taken and stays as it is. One thing is still open";
const ADDED = "\n\nAdded later:\n", MAX_ADDED = 20_000, MAX_SAID = 12_000, MAX_ENTRIES = 20;
const nothing = (x: unknown): boolean => x === undefined || x === null || (typeof x === "string" && /^\s*(none|n\/a|nothing|no)?\.?\s*$/i.test(x));
/** An entry as it was written. What is no entry, or is too long for one, is kept as words: it is asked about, and never a reason to refuse the report. */
const entry = (raw: unknown): Record<string, unknown> => {
  const written = JSON.stringify(raw) ?? "";
  return raw && typeof raw === "object" && !Array.isArray(raw) && written.length <= MAX_SAID ? JSON.parse(written) as Record<string, unknown> : { said: written.slice(0, MAX_SAID) };
};
/** What a return says about other teams and about changes, in whatever form it came. It never throws. */
export function saidOf(input: { readonly conflict?: unknown; readonly conflicts?: unknown; readonly proposal?: unknown }): Pick<Handoff, "conflict" | "conflicts" | "proposal"> & { readonly uncertainties: string[] } {
  const all = [input.conflict, ...(Array.isArray(input.conflicts) ? input.conflicts : [input.conflicts])].filter((x) => !nothing(x));
  const [conflict, ...conflicts] = [...all.slice(0, MAX_ENTRIES), ...(all.length > MAX_ENTRIES ? [all.slice(MAX_ENTRIES)] : [])].map(entry);
  const proposal = nothing(input.proposal) ? undefined : entry(input.proposal), unread = proposal !== undefined && Object.keys(proposal).join() === "said";
  return { ...(conflict ? { conflict } : {}), ...(conflicts.length ? { conflicts } : {}), ...(proposal && !unread ? { proposal } : {}), uncertainties: unread ? [`It proposed a change in a form that cannot be read: ${String(proposal.said)}`] : [] };
}
/** A list as a model writes it: one line instead of a list, "None" for an empty one, or entries that are no text. Those are kept as they were written. */
export const listed = (raw: unknown): string[] => (Array.isArray(raw) ? raw : [raw]).flatMap((x) => (nothing(x) ? [] : [typeof x === "string" ? x.trim() : JSON.stringify(x)]));
/** Every word of a return in which another team can be named. A field that is added later is read as well. Proposals have a reader of their own, and `unaffected` is the answer. */
export const wordsOf = ({ proposal: _p, unaffected: _u, ...rest }: Record<string, unknown>): string => JSON.stringify(rest);
const both = (x: readonly string[] = [], y: readonly string[] = []): string[] => [...new Set([...x, ...y])];

/** A report with what the same run said after it. */
export function added(before: Handoff, now: Handoff): Handoff {
  const again = before.output === now.output || before.output.split(ADDED).includes(now.output);
  const conflicts = [...new Map([...conflictsOf(before), ...conflictsOf(now)].map((c) => [canonicalJson(c), c])).values()];
  const unaffected = both(before.unaffected, now.unaffected), claims = both(before.claims, now.claims), proposal = before.proposal ?? now.proposal;
  // One proposal is taken up. Another one stays readable.
  const other = now.proposal && canonicalJson(now.proposal) !== canonicalJson(proposal) ? [`It also proposed: ${canonicalJson(now.proposal)}`] : [];
  return {
    ...before,
    // The first return says how the work ended. An answer to a question neither undoes it nor makes it done: `disposition` is that of `before`.
    output: again ? before.output : `${before.output}${ADDED}${now.output.length > MAX_ADDED ? `${now.output.slice(0, MAX_ADDED)} (cut; the run has all of it)` : now.output}`,
    artifacts: both(before.artifacts, now.artifacts), evidence: both(before.evidence, now.evidence), uncertainties: both(before.uncertainties, [...now.uncertainties, ...other]),
    failures: both(before.failures, now.failures), followUp: both(before.followUp, now.followUp),
    ...(unaffected.length ? { unaffected } : {}), ...(claims.length ? { claims } : {}), ...(proposal ? { proposal } : {}),
    ...(conflicts[0] ? { conflict: conflicts[0] } : {}), ...(conflicts.length > 1 ? { conflicts: conflicts.slice(1) } : {}),
  };
}
/** The report with what is open now among its uncertainties. Only what was written there as open before can go again. */
export function withOpen(h: Handoff, notes: readonly string[]): Handoff {
  const { open: was = [], ...rest } = h;
  return { ...rest, uncertainties: both(h.uncertainties.filter((u) => !was.includes(u)), notes), ...(notes.length ? { open: [...notes] } : {}) };
}
/**
 * What a checker has found so far. `how` is how its report says the work ended, `before` what it found until now, `said` what it says
 * now. A "fails" counts whenever it is said and nothing takes it back. A "holds" counts only in a report that is a result.
 */
export function found(how: Handoff["disposition"], before: "holds" | "fails" | undefined, said: unknown): "holds" | "fails" | undefined {
  if (before === "fails" || said === "fails") return "fails";
  if (how !== "result") return undefined;
  if (before === "holds" || said === "holds") return "holds";
  throw new Error('You were asked to check work. Add verdict "holds" or "fails"');
}

/** Everybody who worked on one piece of work, at any depth and in every try. Nobody who returned something is left out. */
export function workersOf(all: Readonly<Record<string, Assignment>>, id: string): Assignment[] {
  let root = id;
  for (const seen = new Set([id]); ; seen.add(root)) { const up = all[root]?.parentId; if (!up || !all[up] || seen.has(up)) break; root = up; }
  const ids = new Set([root]);
  for (const at of ids) for (const a of Object.values(all)) if (a.parentId === at) ids.add(a.id);
  return [...ids].flatMap((x) => all[x] ?? []);
}
type Raised = Pick<Handoff, "conflict" | "conflicts">;
/**
 * Every conflict anybody who worked on it raised: under the step it was given for, or else under the lead (`""`). Whoever is asked what
 * is open is asked with the same list (`workersOf`), so what counts as raised there is always taken up here.
 */
export function raisedIn(all: Readonly<Record<string, Assignment>>, root: string, parts: readonly string[]): Map<string, Raised> {
  const by = new Map<string, Record<string, unknown>[]>();
  for (const a of workersOf(all, root)) {
    const part = a.parentId === root ? a.stepId?.split("/").at(-1) : undefined, at = part !== undefined && parts.includes(part) ? part : "";
    const had = by.get(at) ?? [], seen = new Set(had.map((x) => canonicalJson(x)));
    by.set(at, [...had, ...conflictsOf(a.handoff).filter((x) => !seen.has(canonicalJson(x)))]);
  }
  return new Map([...by].flatMap(([at, [conflict, ...conflicts]]) => (conflict ? [[at, { conflict, ...(conflicts.length ? { conflicts } : {}) }] as const] : [])));
}

/**
 * Whether what could not be read was said again in a way that can be: about the same team and the same subject, as far as it named
 * them. Another finding about that team is another finding. When in doubt it was not, and stays open for whoever reads the report.
 */
export function putRight(unread: Record<string, unknown>, readable: readonly Record<string, unknown>[]): boolean {
  const low = (x: unknown) => (typeof x === "string" ? x.trim().toLowerCase() : ""), named = (["with", "subject"] as const).filter((k) => unread[k] !== undefined);
  return named.length > 0 && readable.some((x) => named.every((k) => low(unread[k]) !== "" && low(x[k]) === low(unread[k])));
}
