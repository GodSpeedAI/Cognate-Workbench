// Public projection `session-assignment-bindings` (WP-23, J-CASE-ASSIGNMENT-handoff): one durable
// row per conversation that names the case assignment handed to it — `{ sessionId, assignmentId,
// runId }`, keyed `${tenant}/${sessionId}`. The absence of a row means the conversation was never
// handed an assignment.
//
// The handed-off path's truth is the run's own `run.started` event:
// `session.caseAssignment.handoff` opens that run bound to the assignment, correlated to the
// conversation like any turn, so the event already carries all three facts and the row is visible
// the moment the run starts.
//
// Delegate-first establishment (#226 Route A, L2) is the second truth: a delegated start has no
// prior handed-off run, so `session.caseAssignment.admit` first verifies the assignment against
// SEA and only then records a `session.assignment.bound` event (through the `agent.config`
// recording seam, like `session.task.bound`). That event admits the row BEFORE any run exists —
// its row carries no `runId` until the assigned run's own `run.started` folds over it and
// supplies one. The resolver and turn adaptation read only `sessionId`/`assignmentId`, so an
// admitted-but-not-started row already satisfies them; nothing else is recorded for the binding.
//
// The fold reads only what erasure cannot take: the correlation id, the run id and the event's
// metadata. The event's payload holds the Brief and the message, which a retention policy may erase.
import type { Projection } from "@godspeedai/cognate-projections";

const SESSION_CORRELATION = "session:";

export interface SessionAssignmentBindingRow {
  readonly sessionId: string;
  readonly assignmentId: string;
  /** The bound run's id, once a run has started for the assignment; absent on an admitted row. */
  readonly runId?: string;
}

export const sessionAssignmentBindingsProjection: Projection = {
  name: "session-assignment-bindings",
  // 1.1.0 (#226): folds `session.assignment.bound` (delegate-first admission) in addition to the
  // handed-off run's `run.started`. A 1.0.0 checkpoint cannot reproduce admitted rows, so it rebuilds.
  version: "1.1.0",
  apply(event, state) {
    if (event.eventType === "session.assignment.bound") {
      const payload = event.payload as { readonly sessionId?: unknown; readonly assignmentId?: unknown } | null;
      if (typeof payload?.sessionId !== "string" || !payload.sessionId || typeof payload.assignmentId !== "string" || !payload.assignmentId) return [];
      const key = `${event.tenant}/${payload.sessionId}`;
      const existing = state.get(key) as SessionAssignmentBindingRow | undefined;
      // Idempotent fold, and never a downgrade: admitting an assignment whose row already names
      // it (a started run may already have supplied its runId) changes nothing.
      if (existing?.assignmentId === payload.assignmentId) return [];
      return [{ key, value: { sessionId: payload.sessionId, assignmentId: payload.assignmentId } }];
    }
    if (event.eventType !== "run.started" || !event.correlationId.startsWith(SESSION_CORRELATION)) return [];
    const metadata = event.metadata as { readonly assignment?: { readonly assignment_id?: unknown } } | null | undefined;
    const assignmentId = metadata?.assignment?.assignment_id;
    const sessionId = event.correlationId.slice(SESSION_CORRELATION.length);
    // Only a run opened bound to an assignment binds its conversation: an ordinary turn, however
    // it is started, carries no assignment.
    if (typeof assignmentId !== "string" || !assignmentId || !sessionId || typeof event.runId !== "string") return [];
    const key = `${event.tenant}/${sessionId}`;
    // Idempotent fold: a replayed start must not rewrite the row it already produced.
    const existing = state.get(key) as SessionAssignmentBindingRow | undefined;
    if (existing?.assignmentId === assignmentId && existing.runId === event.runId) return [];
    return [{ key, value: { sessionId, assignmentId, runId: event.runId } }];
  },
};
