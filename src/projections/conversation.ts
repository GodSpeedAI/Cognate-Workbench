// Public projection `conversation` (#219): the one chronology behind the chat's governed
// records — attributed turn/tool/settlement/outcome facts folded position-ordered into one
// bounded row per session (`conversation/session/<id>`), plus a task-keyed fallback row when a
// settlement record names a Task but no session. Registered wrapped non-strict with the
// establishing policy digest (see `src/server.ts`), mirroring `task-outcomes`: verdict-bearing
// types establish only at decision/enforcement standing, legacy folds as historical labelled
// rows, and claim-standing arrives via `record()` as assertion rows only. The fold itself is
// pure (`src/workbench/conversationProjection.ts`); retention is R9-bounded there.
import type { Projection } from "@godspeedai/cognate-projections";
import { withReviewBasis } from "./reviewBasis.ts";
import { CONVERSATION_EVENT_TYPES, recordConversation, reduceConversation } from "../workbench/conversationProjection.ts";

const handles = new Set<string>(CONVERSATION_EVENT_TYPES);

export const conversationProjection: Projection = withReviewBasis({
  name: "conversation",
  version: "1.0.0",
  apply(event, state, standing) {
    if (!handles.has(event.eventType)) return [];
    const prefix = `${event.tenant}/`;
    const ctx = {
      eventId: event.eventId,
      ...(event.recordedAt ? { recordedAt: event.recordedAt } : {}),
      ...(typeof event.position === "number" ? { position: event.position } : {}),
      ...(event.runId ? { runId: event.runId } : {}),
      ...(event.correlationId ? { correlationId: event.correlationId } : {}),
    };
    return reduceConversation(event.eventType, event.payload, event.metadata, standing, ctx, (key) => state.get(`${prefix}${key}`)).map((w) => ({
      key: `${prefix}${w.key}`,
      value: w.value,
    }));
  },
  record(event, state, standing) {
    if (!handles.has(event.eventType)) return [];
    const prefix = `${event.tenant}/`;
    const ctx = {
      eventId: event.eventId,
      ...(event.recordedAt ? { recordedAt: event.recordedAt } : {}),
      ...(typeof event.position === "number" ? { position: event.position } : {}),
      ...(event.runId ? { runId: event.runId } : {}),
      ...(event.correlationId ? { correlationId: event.correlationId } : {}),
    };
    return recordConversation(event.eventType, event.payload, event.metadata, standing, ctx, (key) => state.get(`${prefix}${key}`)).map((w) => ({
      key: `${prefix}${w.key}`,
      value: w.value,
    }));
  },
});
