// The one place that says what happened to a step another product handed over. Pure: it reads recorded
// facts only, so the capability, the screens and the tests cannot disagree.

export const HANDOFF_STATES = ["not-found", "queued", "working", "waiting", "stopping", "answered", "failed", "cancelled", "uncertain"] as const;
export type HandoffState = (typeof HANDOFF_STATES)[number];

export const ANSWER_LIMIT = 4000;

export interface HandoffFacts {
  /** The expert variant's assignment record; absent for a delegated case assignment. */
  readonly assignment?: {
    readonly status: string;
    readonly disposition?: string;
    readonly output?: string;
    readonly failures?: readonly string[];
    /** Effects of this assignment whose outcome nobody knows yet. */
    readonly unknownEffects?: number;
  };
  /** The run, once there is one. */
  readonly run?: { readonly status: string; readonly error: string | null };
  /** Every continuation the run opened, open or closed. */
  readonly waits?: readonly { readonly type: string; readonly status: string }[];
  /** The agent's last words in the run, for a delegated assignment. */
  readonly lastMessage?: string;
}

export interface DerivedHandoff {
  readonly state: HandoffState;
  readonly needs?: string;
  readonly answer?: string;
  readonly answerTruncated?: boolean;
  readonly reason?: string;
}

/** Waits the run clears by itself: it is still working on the step. */
const OWN_HELPERS = new Set(["expert-assignment", "rlm-child"]);

export function deriveHandoff(facts: HandoffFacts): DerivedHandoff {
  const { assignment, run, waits = [] } = facts;
  // An interrupted action nobody has reconciled outranks every other answer: its effect is not known.
  const interrupted = waits.some((wait) => wait.type === "ambiguous-invocation" && wait.status !== "RESUMED");
  if (interrupted || (assignment?.unknownEffects ?? 0) > 0) {
    return { state: "uncertain", needs: "Check what the interrupted action did, and record it in Workbench." };
  }

  if (assignment) {
    // Stopped by the person: "cancelled" only once the run's own record has ended.
    if (assignment.status === "cancelled") return { state: run && !["completed", "failed", "cancelled"].includes(run.status) ? "stopping" : "cancelled" };
    if (assignment.status === "failed" || assignment.disposition === "failed") {
      return { state: "failed", reason: plainReason(assignment.failures?.at(-1) ?? assignment.output ?? run?.error) };
    }
    // Completed work waits for a person's review in Workbench; to the sender it has answered.
    if (assignment.status === "completed" || assignment.status === "reconciliation-required") return answered(assignment.output);
    if (!run) return { state: assignment.status === "waiting" ? "waiting" : "queued" };
  } else if (!run) {
    return { state: "queued" };
  }

  if (run.status === "cancelled") return { state: "cancelled" };
  if (run.status === "failed") return { state: "failed", reason: plainReason(run.error) };
  if (run.status === "completed") {
    // The expert bridge has not yet written the answer back.
    return assignment ? { state: "working" } : answered(facts.lastMessage);
  }
  if (run.status === "waiting") {
    const open = waits.filter((wait) => wait.status === "OPEN" && !OWN_HELPERS.has(wait.type));
    if (open.length === 0) return { state: "working" };
    return { state: "waiting", needs: open.some((wait) => wait.type === "governance-approval") ? "An approval in Workbench." : "An answer in Workbench." };
  }
  return { state: "working" };
}

function answered(words: string | undefined): DerivedHandoff {
  const text = (words ?? "").trim();
  if (!text) return { state: "answered" };
  return text.length > ANSWER_LIMIT ? { state: "answered", answer: text.slice(0, ANSWER_LIMIT), answerTruncated: true } : { state: "answered", answer: text };
}

const REASON_LIMIT = 300;

/** Why it failed, in one bounded line with secrets and private paths removed. */
export function plainReason(raw: string | null | undefined): string {
  const line = (raw ?? "")
    .replace(/\s+/g, " ")
    .replace(/(authorization|api[-_ ]?key|token|secret|password)(["']?\s*[:=]\s*)(bearer\s+)?\S+/gi, "$1$2[removed]")
    .replace(/\bbearer\s+\S+/gi, "Bearer [removed]")
    .replace(/\b(sk|pk|rk|ghp|gho|xox[abp]|wbs1)[-_.][A-Za-z0-9_.-]{8,}/g, "[removed]")
    .replace(/\b(https?:\/\/)[^/\s@]+@/g, "$1")
    .replace(/(\/home\/|\/Users\/)[^/\s"']+/g, "~")
    .replace(/\b[A-Za-z0-9+_-]{40,}\b/g, "[removed]")
    .trim();
  if (!line) return "Workbench recorded no reason.";
  return line.length > REASON_LIMIT ? `${line.slice(0, REASON_LIMIT - 1)}…` : line;
}
