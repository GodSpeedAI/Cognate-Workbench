// What the Assurance view reads. It is the answer of `assurance.overview`, the same one Horizon shows.
import type { Budget, CheckResult, Coverage, FactValue, Finding, Install, Proposal } from "../../assurance/types.ts";
import type { CheckRow, ControlStanding } from "../../assurance/standing.ts";
import type { ToolStatus } from "../../assurance/tools.ts";

export interface Installed extends Install {
  readonly title: string; readonly kind: string; readonly summary: string; readonly missing?: boolean; readonly limits: readonly string[];
  readonly sources: readonly { readonly id: string; readonly title: string; readonly publisher: string; readonly version: string; readonly date: string; readonly url?: string; readonly licence: string; readonly note?: string }[];
  readonly controls: readonly ControlStanding[];
  readonly requirements: readonly { readonly id: string; readonly title: string; readonly coverage: Coverage; readonly controls: readonly string[]; readonly why: string; readonly from?: string; readonly until?: string; readonly url?: string }[];
}
export interface LibraryPack { readonly id: string; readonly version: string; readonly title: string; readonly kind: string; readonly summary: string; readonly hash: string; readonly profiles: readonly { readonly id: string; readonly title: string; readonly words: string }[]; readonly controls: readonly { readonly id: string; readonly title: string }[]; readonly limits: readonly string[]; readonly requirements: number; readonly coverage: Readonly<Record<Coverage, number>>; readonly changes?: string }
export interface DecisionLine { readonly id: string; readonly at: string; readonly outcome: string; readonly words: string; readonly action: string; readonly by: string; readonly assignmentId?: string; readonly sessionId?: string; readonly findings: readonly Omit<Finding, "trace">[]; readonly facts: readonly FactValue[] }
export interface Overview {
  readonly installed: readonly Installed[]; readonly clashes: readonly { readonly words: string }[]; readonly proposals: readonly Proposal[]; readonly decided: readonly Proposal[];
  readonly checks: readonly CheckRow[]; readonly decisions: readonly DecisionLine[]; readonly library: readonly LibraryPack[]; readonly tools: readonly ToolStatus[]; readonly budget: Budget & { readonly spentToday: number }; readonly asOf: string;
}
export type Ask = <T>(name: string, input?: object) => Promise<T>;
export type Check = CheckResult;
export const COVERAGE_WORDS: Readonly<Record<Coverage, string>> = { supported: "Supported", partial: "Partly supported", human: "Needs a person", inapplicable: "Does not apply", unmapped: "Nothing here speaks to it" };
export const STAND_WORDS = { holding: "Holds", due: "Due", broken: "Broken", noted: "Only noted", off: "Off" } as const;
export const OUTCOME_WORDS: Readonly<Record<string, string>> = { refused: "Refused", asked: "Asked a person", "allowed-by-person": "Allowed by a person", noted: "Noted", broken: "Went ahead against a rule", allowed: "Nothing against it", refuse: "Refuse", ask: "Ask a person", allow: "Nothing against it" };
export const ACTIONS: Readonly<Record<string, string>> = { "tool.edit": "Change a file", "tool.bash": "Run a command", "terminal.command": "Command typed by a person", "tool.run_code": "Run code", "tool.team_delegate": "Hand out work" };
export const when = (iso: string): string => { const d = new Date(iso), today = new Date().toDateString() === d.toDateString(); return today ? d.toLocaleTimeString(undefined, { timeStyle: "short" }) : d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) }); };
export const day = (iso: string): string => new Date(`${iso.slice(0, 10)}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
