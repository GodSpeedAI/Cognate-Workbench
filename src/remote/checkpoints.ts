// SEA-Forge#153 AC(h) + rulings R5/R8: WB-side persistence for the phone remote's resumable
// event stream, in the workbench SQLite file (`workbench.sqlite`, see `src/store.ts`) beside
// the Cognate event store but in WB-owned tables. Retention is WB-side only (R5): these
// checkpoint/outcome records expire after a bounded 24h TTL; the Cognate event store is never
// pruned (its append-only SQLite DELETE ban stands), so an expired checkpoint can only mean
// "the phone's saved cursor is too old to trust" — the mobile SSE surfaces that as the named
// `invalid_cursor` terminal rather than silently jumping to the head.
//
// All timestamps are passed in by callers (an injectable clock), so expiry/sweep behaviour is
// testable without waiting 24h. The hot buffer (R8) is the WB-owned bounded ring below.
import { Database } from "bun:sqlite";
import type { Caller } from "@godspeedai/cognate-runtime-api";

/** Bounded retention for checkpoints and request outcomes: 24h (AC(h)). */
export const CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Bound for the in-memory hot ring (R8). The phone stream forwards only empty change signals
 * (`data: {}` — the phone refetches its snapshot on each one), so a ring entry is a single
 * store position and 512 entries is a few KiB. 512 also bridges minutes of DERP churn at the
 * 5s heartbeat cadence and far more at human event rates, mirroring the other small bounds in
 * the remote path (audit ledger 200, command rate window). Beyond the bound the resume falls
 * back to a store replay from the persisted checkpoint, so eviction costs a re-read, never a gap.
 */
export const HOT_BUFFER_BOUND = 512;

export type CheckpointRead =
  | { readonly kind: "ok"; readonly cursor: number; readonly updatedAt: number }
  | { readonly kind: "none" }
  | { readonly kind: "expired"; readonly cursor: number; readonly updatedAt: number }
  | { readonly kind: "corrupt"; readonly detail: string };

export interface RequestOutcome {
  readonly status: number;
  readonly body: string;
}

export interface CheckpointStore {
  readCheckpoint(key: string, nowMs: number): CheckpointRead;
  writeCheckpoint(key: string, cursor: number, nowMs: number): void;
  deleteCheckpoint(key: string): void;
  readOutcome(key: string, nowMs: number): RequestOutcome | undefined;
  writeOutcome(key: string, outcome: RequestOutcome, nowMs: number): void;
  /** Delete every record older than the TTL at `nowMs`; returns how many rows were removed. */
  sweep(nowMs: number): number;
  close(): void;
}

/** The mobile stream checkpoint key for a caller: stable across device re-pairing and daemon
 *  restarts (it is the operator identity, not a device record), because a restart revokes the
 *  device/session but the same operator's phone re-authenticates to resume. */
export function checkpointKeyFor(caller: Caller): string {
  return `mobile:${caller.tenant}:${caller.actor.id}`;
}

function isValidCursor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function openCheckpointStore(path: string, opts?: { readonly ttlMs?: number }): CheckpointStore {
  const ttlMs = opts?.ttlMs ?? CHECKPOINT_TTL_MS;
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
  db.exec(
    `CREATE TABLE IF NOT EXISTS wb_mobile_checkpoints (
       key TEXT PRIMARY KEY,
       cursor INTEGER NOT NULL,
       updated_at_ms INTEGER NOT NULL
     );
     CREATE TABLE IF NOT EXISTS wb_request_outcomes (
       key TEXT PRIMARY KEY,
       status INTEGER NOT NULL,
       body TEXT NOT NULL,
       created_at_ms INTEGER NOT NULL
     );`,
  );
  const readRow = db.query("SELECT cursor, updated_at_ms FROM wb_mobile_checkpoints WHERE key = ?");
  const writeRow = db.query(
    "INSERT INTO wb_mobile_checkpoints (key, cursor, updated_at_ms) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET cursor = excluded.cursor, updated_at_ms = excluded.updated_at_ms",
  );
  const readOutcomeRow = db.query("SELECT status, body, created_at_ms FROM wb_request_outcomes WHERE key = ?");
  const writeOutcomeRow = db.query(
    "INSERT INTO wb_request_outcomes (key, status, body, created_at_ms) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET status = excluded.status, body = excluded.body, created_at_ms = excluded.created_at_ms",
  );
  const expired = (at: number, nowMs: number) => nowMs - at > ttlMs;
  let closed = false;

  return {
    readCheckpoint(key, nowMs) {
      const row = readRow.get(key) as { cursor: unknown; updated_at_ms: unknown } | null;
      if (!row) return { kind: "none" };
      if (!isValidCursor(row.cursor) || typeof row.updated_at_ms !== "number" || !Number.isSafeInteger(row.updated_at_ms)) {
        return { kind: "corrupt", detail: `stored checkpoint for ${key} is not a valid cursor` };
      }
      if (expired(row.updated_at_ms, nowMs)) return { kind: "expired", cursor: row.cursor, updatedAt: row.updated_at_ms };
      return { kind: "ok", cursor: row.cursor, updatedAt: row.updated_at_ms };
    },
    writeCheckpoint(key, cursor, nowMs) {
      writeRow.run(key, cursor, nowMs);
    },
    deleteCheckpoint(key) {
      db.query("DELETE FROM wb_mobile_checkpoints WHERE key = ?").run(key);
    },
    readOutcome(key, nowMs) {
      const row = readOutcomeRow.get(key) as { status: unknown; body: unknown; created_at_ms: unknown } | null;
      if (!row) return undefined;
      if (typeof row.status !== "number" || typeof row.body !== "string" || typeof row.created_at_ms !== "number") return undefined;
      if (expired(row.created_at_ms, nowMs)) {
        db.query("DELETE FROM wb_request_outcomes WHERE key = ?").run(key);
        return undefined;
      }
      return { status: row.status, body: row.body };
    },
    writeOutcome(key, outcome, nowMs) {
      writeOutcomeRow.run(key, outcome.status, outcome.body, nowMs);
    },
    sweep(nowMs) {
      const cutoff = nowMs - ttlMs;
      const checkpoints = db.query("DELETE FROM wb_mobile_checkpoints WHERE typeof(updated_at_ms) = 'integer' AND updated_at_ms < ?").run(cutoff);
      const outcomes = db.query("DELETE FROM wb_request_outcomes WHERE typeof(created_at_ms) = 'integer' AND created_at_ms < ?").run(nowMs - ttlMs);
      return Number(checkpoints.changes ?? 0) + Number(outcomes.changes ?? 0);
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

/**
 * Bounded ring of recently observed store positions (R8). `since(cursor)` returns the buffered
 * positions after `cursor` ONLY when the ring still holds `cursor` itself — that is the proof
 * the entries after it are the contiguous observed suffix with nothing missed in between.
 * Otherwise it returns `undefined` and the caller replays from the store, so a miss or an
 * eviction never becomes a gap. A follow loop that starts beyond the ring tail (events landed
 * while nobody was following) must call `discontinuity()` first: the window between the tail
 * and that loop's start was never observed here.
 */
export class HotBuffer {
  private readonly positions: number[] = [];

  constructor(private readonly bound: number = HOT_BUFFER_BOUND) {}

  get size(): number {
    return this.positions.length;
  }

  get latest(): number | undefined {
    return this.positions[this.positions.length - 1];
  }

  note(position: number): void {
    const latest = this.latest;
    if (latest !== undefined && position <= latest) return; // duplicate from a replaying loop
    this.positions.push(position);
    if (this.positions.length > this.bound) this.positions.splice(0, this.positions.length - this.bound);
  }

  discontinuity(): void {
    this.positions.length = 0;
  }

  since(cursor: number): readonly number[] | undefined {
    const index = this.positions.indexOf(cursor);
    if (index < 0) return undefined;
    return this.positions.slice(index + 1);
  }
}
