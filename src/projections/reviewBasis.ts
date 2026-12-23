// What an acceptance rests on, for every view that shows one. An acceptance names the log position it was
// decided at (`basis`). When something it rests on was recorded for its task after that position and before it,
// the person did not see that, whoever wrote it: the acceptance is void and no view shows it. Nothing is kept
// of it, so the same decision can be sent again. Decisions recorded without a basis count as they always did.
import type { Projection } from "@godspeedai/cognate-projections";
import { normTaskId } from "../workbench/outcomeProjection.ts";

const RESTS_ON: ReadonlySet<string> = new Set([
  "workbench.evidence.recorded",
  "workbench.settlement.evidence",
  "workbench.settlement.recorded",
  "workbench.task.contract.updated",
  "workbench.task.criterion.approved",
]);

type Apply = Projection["apply"];

export function withReviewBasis(view: Projection): Projection {
  const checked = (inner: Apply): Apply => (event, state, standing) => {
    const payload = (event.payload ?? {}) as { readonly taskId?: unknown; readonly entry?: { readonly taskId?: unknown; readonly assertion?: unknown }; readonly basis?: unknown };
    const taskId = normTaskId(payload.taskId) ?? normTaskId(payload.entry?.taskId);
    const key = `${event.tenant}/review-basis/${taskId}`;
    if (taskId && event.eventType === "workbench.review.decided" && typeof payload.basis === "number") {
      const changed = state.get(key) as { readonly position: number } | undefined;
      if (changed && changed.position > payload.basis) return [];
    }
    const writes = inner(event, state, standing);
    // What an agent only asserts closes no criterion, so it cannot take a person's acceptance away either.
    if (!taskId || !RESTS_ON.has(event.eventType) || payload.entry?.assertion === true) return writes;
    // Every one that is applied counts, also a repeated one the view itself leaves out: all views must agree.
    // A claim (`record`) settles nothing, so it does not count in any of them.
    const latest = { key, value: { position: event.position } };
    return writes instanceof Promise ? writes.then((all) => [...all, latest]) : [...writes, latest];
  };
  return { ...view, apply: checked(view.apply.bind(view)) };
}
