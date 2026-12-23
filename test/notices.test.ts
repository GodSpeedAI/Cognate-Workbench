import { sessionsProjection } from "../src/projections/sessions.ts";
import { expect, test } from "bun:test";
import { noticesFor } from "../src/ui/notices.ts";

const seen = (status: string) => new Map([["a", { id: "a", lastStatus: status, waitId: "w1" }]]);
const kinds = (was: string, now: string) => noticesFor(seen(was), [{ id: "a", title: "Fix parser", lastStatus: now }]).map((n) => n.kind);

test("a session that starts waiting, finishes or fails is news", () => {
  expect(kinds("running", "waiting")).toEqual(["needs-you"]);
  expect(kinds("running", "completed")).toEqual(["finished"]);
  expect(kinds("waiting", "failed")).toEqual(["failed"]);
});
test("the session list says an answered run is working again", () => {
  const key = "t/s";
  const event = (eventType: string) => ({ eventType, tenant: "t", runId: "r", eventId: eventType, correlationId: "session:s", payload: {} });
  const state = new Map<string, unknown>([[key, { id: "s", runId: "r", lastStatus: "running" }]]);
  const fold = (eventType: string) => { for (const c of sessionsProjection.apply(event(eventType) as never, state as never) as { key: string; value: unknown }[]) state.set(c.key, c.value); return (state.get(key) as { lastStatus: string }).lastStatus; };
  expect(["run.waiting", "run.resumed", "run.waiting"].map(fold)).toEqual(["waiting", "running", "waiting"]);
  fold("run.cancelled");
  expect(fold("run.resumed")).toBe("cancelled");
});
test("a second question is news even when the answer between them was never seen", () => {
  const ask = (waitId: string) => noticesFor(seen("waiting"), [{ id: "a", lastStatus: "waiting", waitId }]).map((n) => n.kind);
  expect(ask("w2")).toEqual(["needs-you"]);
  expect(ask("w1")).toEqual([]);
});
test("no change, a stop by the person, a new session and an archived one are not", () => {
  expect(kinds("completed", "completed")).toEqual([]);
  expect(kinds("running", "cancelled")).toEqual([]);
  expect(noticesFor(new Map(), [{ id: "b", lastStatus: "waiting" }])).toEqual([]);
  expect(noticesFor(seen("running"), [{ id: "a", lastStatus: "completed", archived: true }])).toEqual([]);
});
