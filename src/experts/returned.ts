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
const ADDED = "\n\nAdded later:\n", MAX_ADDED = 60_000;
const both = (x: readonly string[] = [], y: readonly string[] = []): string[] => [...new Set([...x, ...y])];

/** A report with what the same run said after it. */
export function added(before: Handoff, now: Handoff): Handoff {
  const again = before.output === now.output || before.output.split(ADDED).includes(now.output);
  if (!again && before.output.length + now.output.length > MAX_ADDED) throw new Error("Your report is taken. Nothing more can be added to it");
  const conflicts = [...new Map([...conflictsOf(before), ...conflictsOf(now)].map((c) => [canonicalJson(c), c])).values()];
  const unaffected = both(before.unaffected, now.unaffected), claims = both(before.claims, now.claims), proposal = before.proposal ?? now.proposal;
  // One proposal is taken up. Another one stays readable.
  const other = now.proposal && canonicalJson(now.proposal) !== canonicalJson(proposal) ? [`It also proposed: ${canonicalJson(now.proposal)}`] : [];
  return {
    ...before,
    // Having done the work is not undone by a later answer.
    disposition: now.disposition === "result" ? "result" : before.disposition,
    output: again ? before.output : `${before.output}${ADDED}${now.output}`,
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
/** Whoever checks and says both, has not found that it holds. */
export const ruled = (before: "holds" | "fails" | undefined, now: "holds" | "fails"): "holds" | "fails" => (before && before !== now ? "fails" : now);
