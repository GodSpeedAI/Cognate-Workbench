/**
 * SEA-Forge#153 AC(h): WB-side checkpoint/outcome persistence in SQLite (workbench.sqlite),
 * bounded 24h retention with an injected clock. The Cognate event store itself is never
 * pruned (R5: the SQLite DELETE ban on events stands) — only these WB-owned records expire.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECKPOINT_TTL_MS,
  HotBuffer,
  openCheckpointStore,
  type CheckpointStore,
} from "../src/remote/checkpoints.ts";
import { sqlitePathFor } from "../src/store.ts";

const homes: string[] = [];
const stores: CheckpointStore[] = [];

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "wb-checkpoints-"));
  homes.push(dir);
  return dir;
}

function open(dir: string): CheckpointStore {
  const store = openCheckpointStore(sqlitePathFor(dir));
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const T0 = 1_700_000_000_000;

describe("checkpoint store (#153 AC(h))", () => {
  test("a checkpoint and a request outcome survive reopening the same workbench.sqlite", () => {
    const dir = home();
    const first = open(dir);
    first.writeCheckpoint("mobile:local:operator-1", 42, T0);
    first.writeOutcome("device-1:cmd-0001", { status: 200, body: '{"received":true}' }, T0);
    first.close();

    const reopened = open(dir);
    expect(reopened.readCheckpoint("mobile:local:operator-1", T0 + 1000)).toEqual({ kind: "ok", cursor: 42, updatedAt: T0 });
    expect(reopened.readOutcome("device-1:cmd-0001", T0 + 1000)).toEqual({ status: 200, body: '{"received":true}' });
    expect(reopened.readCheckpoint("mobile:local:nobody", T0)).toEqual({ kind: "none" });
  });

  test("expiry is by the injected clock: at the TTL still ok, past it expired, and the outcome misses", () => {
    const dir = home();
    const store = open(dir);
    store.writeCheckpoint("k", 7, T0);
    store.writeOutcome("o", { status: 200, body: "{}" }, T0);

    expect(store.readCheckpoint("k", T0 + CHECKPOINT_TTL_MS).kind).toBe("ok");
    const expiredAt = T0 + CHECKPOINT_TTL_MS + 1;
    expect(store.readCheckpoint("k", expiredAt)).toEqual({ kind: "expired", cursor: 7, updatedAt: T0 });
    expect(store.readOutcome("o", expiredAt)).toBeUndefined();
  });

  test("sweep deletes only expired checkpoints and outcomes and reports the count", () => {
    const dir = home();
    const store = open(dir);
    store.writeCheckpoint("old", 1, T0);
    store.writeOutcome("old-outcome", { status: 200, body: "{}" }, T0);
    const freshAt = T0 + CHECKPOINT_TTL_MS + 5_000;
    store.writeCheckpoint("fresh", 2, freshAt);
    store.writeOutcome("fresh-outcome", { status: 200, body: "{}" }, freshAt);

    expect(store.sweep(freshAt)).toBe(2);
    expect(store.readCheckpoint("old", freshAt)).toEqual({ kind: "none" });
    expect(store.readCheckpoint("fresh", freshAt).kind).toBe("ok");
    expect(store.readOutcome("fresh-outcome", freshAt)).toEqual({ status: 200, body: "{}" });
    expect(store.sweep(freshAt)).toBe(0);
  });

  test("a corrupt stored cursor reads as corrupt, never as a coerced position", () => {
    const dir = home();
    const store = open(dir);
    store.writeCheckpoint("k", 3, T0);
    store.close();
    // Simulate on-disk corruption the store itself would never write.
    const db = new Database(sqlitePathFor(dir));
    try {
      db.query("UPDATE wb_mobile_checkpoints SET cursor = 'bogus' WHERE key = 'k'").run();
    } finally {
      db.close();
    }
    const reopened = open(dir);
    const read = reopened.readCheckpoint("k", T0 + 1);
    expect(read.kind).toBe("corrupt");
  });

  test("the TTL is the bounded 24h retention of AC(h)", () => {
    expect(CHECKPOINT_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe("hot buffer ring (#153 R8)", () => {
  test("since() serves only the contiguous suffix after a cursor the ring still holds", () => {
    const ring = new HotBuffer(4);
    for (const position of [10, 11, 12, 13]) ring.note(position);
    expect(ring.since(11)).toEqual([12, 13]);
    expect(ring.since(13)).toEqual([]);
    // 9 was evicted (or never observed): no contiguous proof, so no buffered replay.
    expect(ring.since(9)).toBeUndefined();
    expect(ring.since(99)).toBeUndefined();
  });

  test("the ring is bounded and forgets the oldest positions first", () => {
    const ring = new HotBuffer(3);
    for (const position of [1, 2, 3, 4, 5]) ring.note(position);
    expect(ring.size).toBe(3);
    expect(ring.latest).toBe(5);
    expect(ring.since(2)).toBeUndefined();
    expect(ring.since(3)).toEqual([4, 5]);
    // Duplicates from a replaying loop never grow or reorder the ring.
    ring.note(4);
    ring.note(5);
    expect(ring.size).toBe(3);
    expect(ring.since(3)).toEqual([4, 5]);
  });

  test("a discontinuity (a loop starting beyond the ring tail) clears the unproven window", () => {
    const ring = new HotBuffer(8);
    ring.note(1);
    ring.note(2);
    ring.discontinuity();
    ring.note(50);
    expect(ring.since(2)).toBeUndefined();
    expect(ring.since(50)).toEqual([]);
  });
});
