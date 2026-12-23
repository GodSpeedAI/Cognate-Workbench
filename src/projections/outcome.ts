// Public projection `task-outcomes` (SEA-Forge#217): the outcome ladder fold — one
// derived row per Task (`outcome/task/<id>`), attempt (`outcome/attempt/<id>`) and
// operation (`outcome/operation/<id>`), plus run/session join-index rows the fold
// needs to bind records that name a run but not a Task. Keys are tenant-prefixed
// (public projection rule). Registered wrapped non-strict with the establishing
// policy digest (see `src/server.ts`): legacy rows fold as historical labels only
// (fold-internal demotion in `outcomeProjection.ts`), claim/undefined are refused by
// the wrapper, and claim-standing assertions surface through `record()` — evidence
// rows only, never authoritative state.
import type { Projection } from "@godspeedai/cognate-projections";
import { withReviewBasis } from "./reviewBasis.ts";
import { OUTCOME_AUTHORITATIVE_EVENT_TYPES, TASK_OUTCOMES_PROJECTION_VERSION, recordOutcome, reduceOutcome } from "../workbench/outcomeProjection.ts";

const handles = new Set<string>(OUTCOME_AUTHORITATIVE_EVENT_TYPES);

export const outcomeProjection: Projection = withReviewBasis({
  name: "task-outcomes",
  version: TASK_OUTCOMES_PROJECTION_VERSION,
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
    return reduceOutcome(event.eventType, event.payload, event.metadata, standing, ctx, (key) => state.get(`${prefix}${key}`)).map((w) => ({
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
    return recordOutcome(event.eventType, event.payload, event.metadata, standing, ctx, (key) => state.get(`${prefix}${key}`)).map((w) => ({
      key: `${prefix}${w.key}`,
      value: w.value,
    }));
  },
});
