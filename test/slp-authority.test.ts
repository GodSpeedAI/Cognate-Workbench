// SLP vertical 1: authority semantics for the session-task-bindings projection.
//
// A binding row is authoritative state, so it may be established only by an event the runtime decided is permitted
// to establish. Standing is that decision, recorded by the runtime from provenance the emitter cannot choose. The
// checks below are behavioural: they call the projection and the policy the app actually installs, not a copy.
import { describe, expect, test } from "bun:test";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { sessionTaskBindingsProjection } from "../src/projections/sessionTaskBindings.ts";
import { buildActionPolicy, ESTABLISHING_EVENT_TYPES } from "../src/server.ts";

const bindingEvent = (overrides: Partial<StoredEvent> = {}): StoredEvent =>
  ({
    eventId: "e1",
    eventType: "session.task.bound",
    tenant: "local",
    payload: { sessionId: "s1", workspaceId: "w1", taskId: "t1" },
    metadata: {},
    ...overrides,
  }) as unknown as StoredEvent;

/** A projection state reader that only holds what the test put in it. */
const stateOf = (rows: Record<string, unknown> = {}) => ({
  get: (key: string): Json | undefined => rows[key] as Json | undefined,
});

describe("session-task-bindings establishes only what the runtime permitted", () => {
  test("an event the runtime permitted to establish writes the binding row", async () => {
    const writes = await sessionTaskBindingsProjection.apply(bindingEvent(), stateOf(), "decision");
    expect(writes).toEqual([
      { key: "local/s1", value: { sessionId: "s1", workspaceId: "w1", taskId: "t1" } },
    ]);
  });

  test("a claim, a legacy record, or no standing at all establishes nothing — and is counted", async () => {
    for (const [standing, label] of [["claim", "claim"], ["legacy", "legacy"], [undefined, "none"]] as const) {
      const writes = await sessionTaskBindingsProjection.apply(bindingEvent(), stateOf(), standing as never);
      // No binding row exists, and a refusal is recorded rather than silently dropped.
      expect(writes.some((w) => w.key === "local/s1")).toBe(false);
      const refusal = writes.find((w) => w.key === "refused:local:session.task.bound");
      expect((refusal?.value as { count: number; standing: string }).count).toBe(1);
      expect((refusal?.value as { count: number; standing: string }).standing).toBe(label);
    }
  });

  test("refusals accumulate, so a store full of claims stays visible as a count", async () => {
    const existing = stateOf({ "refused:local:session.task.bound": { count: 4, standing: "claim" } });
    const writes = await sessionTaskBindingsProjection.apply(bindingEvent(), existing, "claim");
    expect((writes[0]?.value as { count: number }).count).toBe(5);
  });

  test("replay and rebuild reach the same row, because standing comes from the event, not from the fold", async () => {
    // Folded live, then replayed from the beginning: identical writes either way.
    const once = await sessionTaskBindingsProjection.apply(bindingEvent(), stateOf(), "decision");
    const replayed = await sessionTaskBindingsProjection.apply(bindingEvent(), stateOf(), "decision");
    expect(replayed).toEqual(once);
  });
});

describe("the action policy grants establishment per event type, not wholesale", () => {
  const caller = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };

  test("the event type a projection depends on may establish", async () => {
    expect(ESTABLISHING_EVENT_TYPES.has("session.task.bound")).toBe(true);
    const decision = buildActionPolicy().authorize({ caller, action: "event.establish", resource: "session.task.bound" });
    expect(decision.allow).toBe(true);
  });

  test("another event type is recorded as a claim, not refused outright, so the app keeps working", async () => {
    const decision = buildActionPolicy().authorize({ caller, action: "event.establish", resource: "workbench.note" });
    expect(decision.allow).toBe(false);
    expect(decision.reason).toContain("claim");
  });

  test("emitting stays allowed, so establishment is the narrow decision rather than a second gate on writing", async () => {
    const decision = buildActionPolicy().authorize({ caller, action: "event.emit", resource: "workbench.note" });
    expect(decision.allow).toBe(true);
  });
});
