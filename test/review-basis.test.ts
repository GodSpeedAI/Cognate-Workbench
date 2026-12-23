// An acceptance decided before something it rests on was recorded is void, in every view alike.
import { expect, test } from "bun:test";
import type { Projection } from "@godspeedai/cognate-projections";
import { conversationProjection } from "../src/projections/conversation.ts";
import { outcomeProjection } from "../src/projections/outcome.ts";
import { withReviewBasis } from "../src/projections/reviewBasis.ts";
import { workbenchProjection } from "../src/projections/workbench.ts";

const decided = (basis?: number) => ["workbench.review.decided", { taskId: "t", decisionId: "d", decision: "accept", ...(basis === undefined ? {} : { basis }) }] as const;

/** Whether the view was handed the acceptance that ends this log (positions 1, 2, ...). */
async function counts(log: readonly (readonly [string, unknown])[]): Promise<boolean> {
  const rows = new Map<string, unknown>();
  const seen: string[] = [];
  const view = withReviewBasis({ name: "v", version: "1", apply: (event) => { seen.push(event.eventType); return []; } } as Projection);
  for (const [i, [eventType, payload]] of log.entries()) {
    const event = { tenant: "local", eventId: `e${i}`, eventType, payload, position: i + 1 };
    for (const w of await view.apply(event as never, { get: (k: string) => rows.get(k) } as never, undefined as never)) rows.set(w.key, w.value);
  }
  return seen.at(-1) === "workbench.review.decided";
}

test("only what was recorded for the task after the decision's position voids it", async () => {
  for (const [type, payload] of [
    ["workbench.task.contract.updated", { taskId: "t" }],
    ["workbench.task.criterion.approved", { taskId: "task:t" }],
    ["workbench.settlement.recorded", { taskId: "t" }],
    ["workbench.settlement.evidence", { taskId: "t" }],
    ["workbench.evidence.recorded", { entry: { taskId: "t" } }],
  ] as const) {
    expect(await counts([[type, payload], decided(1)])).toBe(true);
    expect(await counts([[type, payload], [type, payload], decided(1)])).toBe(false);
    expect(await counts([[type, payload], decided()])).toBe(true);
  }
  expect(await counts([["workbench.settlement.recorded", { taskId: "other" }], decided(0)])).toBe(true);
  expect(await counts([["workbench.evidence.recorded", { entry: { taskId: "t", assertion: true } }], decided(0)])).toBe(true);
  expect(await counts([["workbench.usage.recorded", { taskId: "t" }], decided(0)])).toBe(true);
});

test("every view that shows acceptances applies it", async () => {
  for (const view of [workbenchProjection, outcomeProjection, conversationProjection]) {
    const event = { tenant: "local", eventId: "e", eventType: "workbench.evidence.recorded", payload: { entry: { id: "x", taskId: "t", kind: "test", status: "pass" } }, metadata: {}, recordedAt: "2026-01-01T00:00:00Z", position: 7 };
    const writes = await view.apply(event as never, { get: () => undefined } as never, { standing: "decision" } as never);
    expect(writes).toContainEqual({ key: "local/review-basis/t", value: { position: 7 } });
  }
});
