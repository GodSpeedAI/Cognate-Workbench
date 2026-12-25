// The one way an Assignment's run is told to stop: a person's Stop, the retry that replaces a run, and the
// bridge's repair pass all come here. It only signals. What the run did is read from the run's own record.
import { WITHDRAWN } from "../auth/live.ts";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { Assignment } from "./types.ts";

const ENDED = ["completed", "failed", "cancelled"];
export type StoppableRun = Pick<Assignment, "id" | "attempt" | "runId" | "withdrawnAttempt">;

/** Whether this call found the run still going and told it to stop. Safe to repeat. */
export async function stopAssignmentRun(service: RuntimeService, caller: Caller, a: StoppableRun): Promise<boolean> {
  const runId = a.runId;
  if (!runId) return false;
  const ended = async () => ENDED.includes((await service.getRun(caller, { runId })).status);
  if (await ended()) return false;
  try {
    await service.cancelRun(caller, { runId, reason: a.withdrawnAttempt === a.attempt ? WITHDRAWN : "Assignment cancelled by the human operator", idempotencyKey: `expert-cancel:${a.id}:${a.attempt}` });
  } catch (error) {
    // Two stops can race; the one that lost is done when the run has ended.
    if (!(await ended())) throw error;
  }
  return true;
}

/** Tells every one of them at once, so a slow or failing one holds up no other. Returns how many were told. */
export async function stopAssignmentRuns(service: RuntimeService, caller: Caller, assignments: readonly StoppableRun[]): Promise<number> {
  const told = await Promise.allSettled(assignments.map((a) => stopAssignmentRun(service, caller, a)));
  const failed = told.find((r) => r.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return told.filter((r) => r.status === "fulfilled" && r.value).length;
}
