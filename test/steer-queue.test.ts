// T04: the composer queue and steering honesty rules.
//
// The interesting assertions are the ones that fail if the UI is optimistic: a steering message must
// never read "applied" before the log says so, and the queue keeps each conversation to itself.
import { describe, expect, test } from "bun:test";
import {
  enqueue,
  queueNotice,
  remove,
  shift,
  steerStatusLine,
  type QueuedMessage,
} from "../src/steerQueue.ts";

function msg(id: string, text: string): QueuedMessage {
  return { id, text, createdAt: 0, sessionId: "s1", writtenFor: "native" };
}

describe("queue", () => {
  test("messages come out in the order they went in", () => {
    let q: readonly QueuedMessage[] = [];
    q = enqueue(q, msg("a", "first"));
    q = enqueue(q, msg("b", "second"));
    q = enqueue(q, msg("c", "third"));
    expect(q.map((m) => m.text)).toEqual(["first", "second", "third"]);

    const one = shift(q, "s1");
    expect(one.next?.id).toBe("a");
    const two = shift(one.rest, "s1");
    expect(two.next?.id).toBe("b");
    const three = shift(two.rest, "s1");
    expect(three.next?.id).toBe("c");
    expect(shift(three.rest, "s1").next).toBeUndefined();
  });

  test("TEETH: cancelling the first of two sends exactly the second", () => {
    let q: readonly QueuedMessage[] = [];
    q = enqueue(q, msg("a", "first"));
    q = enqueue(q, msg("b", "second"));
    q = remove(q, "a");

    const one = shift(q, "s1");
    expect(one.next?.text).toBe("second");
    // The cancelled message cannot resurface: the queue is empty after the single dispatch.
    expect(one.rest).toHaveLength(0);
    expect(shift(one.rest, "s1").next).toBeUndefined();
  });

  test("re-enqueueing the same id is a no-op, not a duplicate row", () => {
    const q = enqueue([msg("a", "first")], msg("a", "first"));
    expect(q).toHaveLength(1);
  });

  test("removing an unknown id leaves the queue unchanged", () => {
    const q = [msg("a", "first")];
    expect(remove(q, "nope")).toEqual(q);
  });

  test("shifting an empty queue is safe", () => {
    const empty = shift([], "s1");
    expect(empty.next).toBeUndefined();
    expect(empty.rest).toEqual([]);
  });

  test("the one-message notice keeps the pre-T04 wording verbatim", () => {
    // The single-entry copy must not change: users are used to this exact sentence.
    expect(queueNotice(1)).toBe("Queued — sends when the current run finishes");
  });

  test("the multi-message notice is plural and states the order", () => {
    expect(queueNotice(2)).toContain("2 messages queued");
    expect(queueNotice(2)).toContain("sent in order");
  });
});

describe("steering status", () => {
  test("every status has distinct, honest wording", () => {
    const lines = (["pending", "applied", "not-applied", "rejected"] as const).map(steerStatusLine);
    expect(new Set(lines).size).toBe(4);
    // Only the applied line may assert uptake.
    expect(lines.filter((l) => l.includes("applied at the next step"))).toHaveLength(1);
    // The pending line must not promise application.
    expect(steerStatusLine("pending")).not.toContain("applied at the next step");
  });

  test("the rejected line says the text is coming back, not that it was lost", () => {
    expect(steerStatusLine("rejected")).toContain("back in the composer");
    expect(steerStatusLine("not-applied")).toContain("back in the composer");
  });
});

test("a message waits for its own session, behind nobody else's", () => {
  const theirs: QueuedMessage = { id: "1", text: "for a", createdAt: 0, sessionId: "a", writtenFor: "native" };
  const mine: QueuedMessage = { id: "2", text: "for b", createdAt: 1, sessionId: "b", writtenFor: "native" };
  expect(shift([theirs, mine], "b")).toEqual({ next: mine, rest: [theirs] });
  expect(shift([theirs], "b")).toEqual({ next: undefined, rest: [theirs] });
});
