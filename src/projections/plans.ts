// Public projection `plans`: one row per session, keyed `${tenant}/${sessionId}` (same keying
// convention as `sessions.ts`). Folds `plan.mode.changed`, `plan.todos.updated`,
// `plan.review.requested`, `plan.review.decided` — the app events `agent.coding` emits for journey
// `J-E-plan` (canonical-journey-catalog.md `j_e_plan`; `.sea/interaction/interaction-model.sea`'s
// `Entity "PlanMode"`). Read by `plan.state` (`src/capabilities/planState.ts`, for `agent.coding`'s
// own turn-start check) and by the UI (`useProjection("plans")`) for the To-dos widget, the plan
// review card, and the sidebar's "Plan awaiting review <title>" prefix.
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import type { Projection } from "@godspeedai/cognate-projections";

export interface TodoItem {
  readonly content: string;
  readonly status: string;
}

export interface PlanReview {
  readonly status: "pending" | "approved" | "changes_requested";
  readonly toolCallId: string;
  readonly heading: string;
  readonly markdown: string;
}

export interface PlanState {
  readonly sessionId: string;
  readonly on: boolean;
  readonly todos: readonly TodoItem[];
  readonly review?: PlanReview;
}

function emptyState(sessionId: string): PlanState {
  return { sessionId, on: false, todos: [] };
}

/**
 * The session a plan event belongs to, taken from what the runtime established rather than from what the emitter
 * asserted. `correlationId` is recorded at run start and copied onto every event of the run (`executor.ts`), and
 * `sessions.ts` already declares `session:<id>` the canonical way to recover which session a run belongs to — so the
 * plan fold reads the same fact the session fold does.
 *
 * When the run's own scope *is* the session (a caller that declared `scopeId`), that is the same answer by a shorter
 * route; it is used when the correlation is not a session one. A payload `sessionId` is consulted only for `legacy`
 * events, which predate any enforcement, so historical rows stay readable without an emitter being able to choose a
 * session for an authoritative write. Returns `undefined` when no runtime-established session can be derived — the
 * caller must then establish nothing, because an unverifiable target confers no authority.
 */
function establishedSession(event: StoredEvent, standing: string | undefined): string | undefined {
  if (event.correlationId?.startsWith("session:")) return event.correlationId.slice("session:".length);
  const scope = event.scopeId;
  if (scope && scope !== "" && event.correlationId?.startsWith("session:") === false) {
    // A declared run scope is the session for session-scoped runs; the Workbench names it at start.
    if (scope.startsWith("session:")) return scope.slice("session:".length);
  }
  if (standing === "legacy") {
    const payload = event.payload as { readonly sessionId?: unknown } | null;
    return typeof payload?.sessionId === "string" ? payload.sessionId : undefined;
  }
  return undefined;
}

export const plansProjection: Projection = {
  name: "plans",
  version: "1.1.0",
  apply(event, state, standing) {
    if (event.eventType === "plan.mode.changed") {
      const payload = event.payload as { readonly sessionId: string; readonly on: boolean };
      const session = establishedSession(event, standing);
      if (session === undefined) return [];
      const key = `${event.tenant}/${session}`;
      const existing = (state.get(key) as unknown as PlanState) ?? emptyState(session);
      // Keep the last review around after mode turns off (approved/changes_requested) so the
      // completed-session "Open plan: <title>" affordance (13c) can still reference it; only a
      // fresh `plan.review.requested` replaces it.
      const next: PlanState = { ...existing, on: payload.on };
      return [{ key, value: next as unknown as Json }];
    }
    if (event.eventType === "plan.todos.updated") {
      const payload = event.payload as unknown as { readonly sessionId: string; readonly todos: readonly TodoItem[] };
      const session = establishedSession(event, standing);
      if (session === undefined) return [];
      const key = `${event.tenant}/${session}`;
      const existing = (state.get(key) as unknown as PlanState) ?? emptyState(session);
      const next: PlanState = { ...existing, todos: payload.todos };
      return [{ key, value: next as unknown as Json }];
    }
    if (event.eventType === "plan.review.requested") {
      const payload = event.payload as {
        readonly sessionId: string;
        readonly toolCallId: string;
        readonly heading: string;
        readonly markdown: string;
      };
      const session = establishedSession(event, standing);
      if (session === undefined) return [];
      const key = `${event.tenant}/${session}`;
      const existing = (state.get(key) as unknown as PlanState) ?? emptyState(session);
      const next: PlanState = {
        ...existing,
        review: { status: "pending", toolCallId: payload.toolCallId, heading: payload.heading, markdown: payload.markdown },
      };
      return [{ key, value: next as unknown as Json }];
    }
    if (event.eventType === "plan.review.decided") {
      const payload = event.payload as { readonly sessionId: string; readonly toolCallId: string; readonly approved: boolean };
      const session = establishedSession(event, standing);
      if (session === undefined) return [];
      const key = `${event.tenant}/${session}`;
      const existing = (state.get(key) as unknown as PlanState) ?? emptyState(session);
      if (!existing.review || existing.review.toolCallId !== payload.toolCallId) return [];
      const next: PlanState = {
        ...existing,
        review: { ...existing.review, status: payload.approved ? "approved" : "changes_requested" },
      };
      return [{ key, value: next as unknown as Json }];
    }
    return [];
  },
};
