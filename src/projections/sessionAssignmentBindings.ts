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
// recording seam, the same establishment shape the session task binding uses). That event admits
// the row BEFORE any run exists — its row carries no `runId` until the assigned run's own
// `run.started` folds over it and supplies one. A delegate-first start carries no `session:`
// correlation (the Connect handler passes none on that path), so the fold resolves its session
// from the start's metadata — the admission binding's governing context, `session:<id>` — falling
// back to the adapted turn's session addressing, and upgrades the admitted row only when the
// metadata assignment and that session both match the row. The resolver and turn adaptation read
// only `sessionId`/`assignmentId`, so an admitted-but-not-started row already satisfies them;
// nothing else is recorded for the binding.
//
// The fold's primary sources are what erasure cannot take: the correlation id, the run id and the
// event's metadata. The payload holds the Brief and the message, which a retention policy may
// erase, so the payload session is only a fallback that can upgrade an already-admitted row.
import { routeOf, type FrozenRoute } from "../assignments/frozenRoute.ts";
import { handoffOrigin, type HandoffOrigin } from "../assignments/handoffOrigin.ts";
import type { Projection } from "@godspeedai/cognate-projections";

const SESSION_CORRELATION = "session:";

const keptFacts = (row: SessionAssignmentBindingRow | undefined) => ({
  ...(row?.admittedBy ? { admittedBy: row.admittedBy } : {}),
  ...(row?.origin ? { origin: { ...row.origin } } : {}),
  ...(row?.workspaceId ? { workspaceId: row.workspaceId } : {}),
  ...(row?.taskId ? { taskId: row.taskId } : {}),
  ...(row?.route ? { route: { ...row.route } } : {}),
});

export interface SessionAssignmentBindingRow {
  readonly sessionId: string;
  readonly assignmentId: string;
  /** The bound run's id, once a run has started for the assignment; absent on an admitted row. */
  readonly runId?: string;
  /** Who admitted it, and where the step came from, when the admission said so. */
  readonly admittedBy?: string;
  readonly origin?: HandoffOrigin;
  /** Frozen at admission; the run uses these and never looks up what the session holds later. */
  readonly workspaceId?: string;
  readonly taskId?: string;
  readonly route?: FrozenRoute;
}

export const sessionAssignmentBindingsProjection: Projection = {
  name: "session-assignment-bindings",
  // 1.1.0 (#226): folds `session.assignment.bound` (delegate-first admission) in addition to the
  // handed-off run's `run.started`. A 1.0.0 checkpoint cannot reproduce admitted rows, so it rebuilds.
  // 1.2.0: a delegate-first `run.started` (no `session:` correlation) upgrades the admitted row
  // with its runId, resolved from the start's metadata/session addressing. A 1.1.0 checkpoint's
  // admitted rows lack those runIds, so it rebuilds.
  // 1.3.0: an admitted row keeps who admitted it and the step's origin.
  // 1.4.0: an admitted row keeps the workspace, task and model route frozen at admission.
  version: "1.4.0",
  apply(event, state) {
    if (event.eventType === "session.assignment.bound") {
      const payload = event.payload as { readonly sessionId?: unknown; readonly assignmentId?: unknown } | null;
      if (typeof payload?.sessionId !== "string" || !payload.sessionId || typeof payload.assignmentId !== "string" || !payload.assignmentId) return [];
      const key = `${event.tenant}/${payload.sessionId}`;
      const existing = state.get(key) as SessionAssignmentBindingRow | undefined;
      // Idempotent fold, and never a downgrade: admitting an assignment whose row already names
      // it (a started run may already have supplied its runId) changes nothing.
      if (existing?.assignmentId === payload.assignmentId) return [];
      const admitted = payload as { readonly admittedBy?: unknown; readonly origin?: unknown };
      const origin = handoffOrigin(admitted.origin);
      const frozen = payload as { readonly workspaceId?: unknown; readonly taskId?: unknown; readonly route?: unknown };
      const route = routeOf(frozen.route);
      return [{ key, value: { sessionId: payload.sessionId, assignmentId: payload.assignmentId,
        ...(typeof admitted.admittedBy === "string" ? { admittedBy: admitted.admittedBy } : {}), ...(origin ? { origin: { ...origin } } : {}), ...(typeof frozen.workspaceId === "string" ? { workspaceId: frozen.workspaceId } : {}), ...(typeof frozen.taskId === "string" ? { taskId: frozen.taskId } : {}), ...(route ? { route } : {}) } }];
    }
    if (event.eventType !== "run.started") return [];
    const metadata = event.metadata as {
      readonly assignment?: { readonly assignment_id?: unknown };
      readonly admissionBinding?: { readonly governing_context?: unknown };
      readonly sessionId?: unknown;
    } | null | undefined;
    const assignmentId = metadata?.assignment?.assignment_id;
    // Only a run opened bound to an assignment binds its conversation: an ordinary turn, however
    // it is started, carries no assignment.
    if (typeof assignmentId !== "string" || !assignmentId || typeof event.runId !== "string" || !event.runId) return [];
    const runId = event.runId;
    if (event.correlationId.startsWith(SESSION_CORRELATION)) {
      // Handed-off path (unchanged): the correlation names the session and the start itself is
      // the binding, so it creates the row when none exists.
      const sessionId = event.correlationId.slice(SESSION_CORRELATION.length);
      if (!sessionId) return [];
      const key = `${event.tenant}/${sessionId}`;
      // Idempotent fold: a replayed start must not rewrite the row it already produced.
      const existing = state.get(key) as SessionAssignmentBindingRow | undefined;
      if (existing?.assignmentId === assignmentId && existing.runId === runId) return [];
      return [{ key, value: { ...(existing?.assignmentId === assignmentId ? keptFacts(existing) : {}), sessionId, assignmentId, runId } }];
    }
    // Delegate-first path: the start's correlation names no session, so resolve the session from
    // the start itself — the admission binding's governing context in metadata first (frozen for
    // the run's life, so it survives payload erasure), then the adapted turn's session addressing
    // / scope as fallbacks. This path only upgrades an already-admitted row whose assignment and
    // session both match: it never creates a binding the admission event did not establish.
    let sessionId: string | undefined;
    const governing = metadata?.admissionBinding?.governing_context;
    if (typeof governing === "string" && governing) {
      sessionId = governing.startsWith(SESSION_CORRELATION)
        ? governing.slice(SESSION_CORRELATION.length) || undefined
        : governing.includes(":") ? undefined : governing;
    } else {
      const payload = event.payload as { readonly sessionId?: unknown; readonly input?: { readonly sessionId?: unknown } } | null | undefined;
      const fromPayload = payload?.input?.sessionId ?? payload?.sessionId;
      sessionId = typeof fromPayload === "string" && fromPayload ? fromPayload
        : typeof metadata?.sessionId === "string" && metadata.sessionId ? metadata.sessionId
        : typeof event.scopeId === "string" && event.scopeId ? event.scopeId
        : undefined;
    }
    if (!sessionId) return [];
    const key = `${event.tenant}/${sessionId}`;
    const existing = state.get(key) as SessionAssignmentBindingRow | undefined;
    if (existing?.assignmentId !== assignmentId) return [];
    if (existing.runId === runId) return [];
    return [{ key, value: { ...(existing?.assignmentId === assignmentId ? keptFacts(existing) : {}), sessionId, assignmentId, runId } }];
  },
};
