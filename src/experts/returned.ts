// What an Expert returns is taken as it is and stays. Whatever the same run returns later is added to it. This is the only
// place where two returns meet, and it takes nothing away: `test/returned.test.ts` holds it to that for any order of returns.
import { canonicalJson } from "../canonicalJson.ts";
import { conflictsOf, type Handoff } from "./types.ts";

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
 * What a checker has found so far. `before` is what it found in this run already, `said` what it says now. Whoever says both has not
 * found that it holds, and that counts however the later return calls itself. A first return that is no result finds nothing.
 */
export function found(first: boolean, disposition: Handoff["disposition"], before: "holds" | "fails" | undefined, said: unknown): "holds" | "fails" | undefined {
  const now = said === "holds" || said === "fails" ? said : undefined;
  if (first) {
    if (disposition !== "result") return undefined;
    if (!now) throw new Error('You were asked to check work. Add verdict "holds" or "fails"');
    return now;
  }
  return before && now && before !== now ? "fails" : before ?? now;
}
