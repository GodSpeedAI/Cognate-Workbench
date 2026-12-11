// Per-workspace settlement-writer state (#222): the durable mode/epoch boundary between the
// legacy workspace-proof writer and the converged criterion writer.
//
// The boundary is event-sourced, never an env flip: `workspace.settlement.cutover` and
// `workspace.settlement.paused` events (recorded through `agent.config` by the operator-only
// `workspace.settlement.*` capabilities) carry a monotonic `epoch`. A workspace with no such
// event is legacy at epoch 0 — the additive reader default, so pre-cutover rows and events
// replay byte-identically. Epochs never decrease and there is no downgrade: rollback is
// `paused`, resume is a fresh cutover at epoch+1 (R6).
//
// Exactly-one-writer across processes (R9, #73 T13/T15/T16): `admitSettlementWriter`
// generalises the durable receipt-mode CAS pin (`receiptAdmission.ts`) to a per-workspace+epoch
// LEASE thread `sea-settlement-writer:<sha256(workspaceId:epoch)>` {holder, heartbeatAt}. The
// holder is an exclusive per-process identity (one per orchestrator process, independent of
// any socket path, so moving the SEA socket never strands a claim): a fresh foreign heartbeat
// wins (loser records/presents nothing), the same holder refreshes on retry, and a STALE
// heartbeat (holder silent past the TTL — e.g. its process died) is taken over, which is the
// restart-recovery path. Transient storage failures retry with bounded backoff and ambiguous
// writes verify ownership by re-read; only a confirmed fresh competitor is denied at once.
// The claim key includes the epoch, so a stale-epoch run settling elsewhere after a cutover
// is bounded by the mode-as-of-`run.started` rule (R5), not by the claim alone — recorded
// honestly. Multi-process live proof of the CAS is NOT_RUN (unit/fake level only).
//
// Establishment (#73 T12): a boundary event counts only when its recorded standing establishes
// it — the same decision the workspaces projection wrapper applies (decision/enforcement
// establish; legacy folds as historical provenance under the non-strict registration; claim or
// a present-but-standing-less metadata never establishes). Metadata-free events are the
// in-memory fake seam and are accepted (real stored events always carry metadata).
//
// Writer selection is position-scoped (R5): `writerStateAsOf` takes the latest mode event
// strictly before a run's `run.started` position, mirroring proof selection, so a cutover
// landing mid-run never retroactively re-judges the run. The paused gate is different by
// design (R2): it is a current-state admission pause checked per operation at issuance time.
import { createHash, randomUUID } from "node:crypto";
import type { Json } from "@godspeedai/cognate-events";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";

export const CUTOVER_EVENT = "workspace.settlement.cutover" as const;
export const PAUSED_EVENT = "workspace.settlement.paused" as const;

export type SettlementWriterMode = "legacy" | "converged" | "paused";

export interface WriterState {
  readonly mode: SettlementWriterMode;
  readonly epoch: number;
}

export const LEGACY_WRITER: WriterState = { mode: "legacy", epoch: 0 };

interface ModeEventLike {
  readonly eventType?: unknown;
  readonly position?: unknown;
  readonly payload?: unknown;
  readonly metadata?: unknown;
}

/** True when a boundary event's recorded standing permits it to establish writer state
 *  (decision/enforcement establish; legacy is the historical fold the projection keeps;
 *  claim — or metadata present without an establishing standing — never establishes). */
export function writerEventEstablishes(event: ModeEventLike): boolean {
  const metadata = event.metadata;
  if (metadata === undefined || metadata === null) return true;
  const standing = obj(metadata).standing;
  return standing === "decision" || standing === "enforcement" || standing === "legacy";
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The writer state for a workspace from its projected row (fields absent on pre-cutover rows). */
export function writerStateFromRow(row: unknown): WriterState {
  const r = obj(row);
  const mode = r.settlementWriter === "converged" || r.settlementWriter === "paused" ? r.settlementWriter : "legacy";
  const epoch = typeof r.writerEpoch === "number" && Number.isInteger(r.writerEpoch) && r.writerEpoch > 0 ? r.writerEpoch : 0;
  return { mode, epoch };
}

/**
 * The writer state for `workspaceId` from mode events at positions `< beforePosition`
 * (all positions when omitted). Malformed payloads and non-monotonic epochs are ignored:
 * the epoch only ever moves forward (R6), and a duplicate/stale delivery changes nothing.
 */
export function writerStateAsOf(events: readonly ModeEventLike[], workspaceId: string, beforePosition?: number): WriterState {
  let state: WriterState = LEGACY_WRITER;
  for (const e of events) {
    if (e.eventType !== CUTOVER_EVENT && e.eventType !== PAUSED_EVENT) continue;
    if (!writerEventEstablishes(e)) continue;
    if (typeof e.position !== "number") continue;
    if (beforePosition !== undefined && e.position >= beforePosition) continue;
    const payload = obj(e.payload);
    if (payload.workspaceId !== workspaceId) continue;
    const epoch = payload.epoch;
    if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch <= state.epoch) continue;
    state = { mode: e.eventType === CUTOVER_EVENT ? "converged" : "paused", epoch };
  }
  return state;
}

/** The durable CAS thread for one workspace+epoch writer claim. */
export function writerThreadId(workspaceId: string, epoch: number): string {
  return `sea-settlement-writer:${createHash("sha256").update(`${workspaceId}:${epoch}`).digest("hex")}`;
}

interface SharedStateService {
  readonly readSharedState?: RuntimeService["readSharedState"];
  readonly updateSharedState?: RuntimeService["updateSharedState"];
}

export interface WriterClaimOptions {
  /** Lease freshness window for a foreign heartbeat (default 30_000ms). */
  readonly ttlMs?: number;
  /** Clock seam (tests). */
  readonly now?: () => number;
  /** Sleep seam for transient-failure backoff (tests). */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Claim the settlement-writer LEASE for `(workspaceId, epoch)` for `holderId` (schema 2:
 * `{holder, heartbeatAt}`). Outcomes:
 *  - no claim / stale foreign heartbeat → CAS-write ours, admitted;
 *  - same holder → heartbeat refreshed (CAS), admitted;
 *  - fresh foreign heartbeat → denied (confirmed competitor, no retries burned);
 *  - transient storage failures → bounded retry with backoff, never read as a lost claim;
 *  - ambiguous writes → ownership verified by re-read before deciding.
 * A schema-1 claim (pre-lease) has no heartbeat and reads as stale (takeover migration path,
 * which is also what un-strands a claim after the holder identity changed). A host whose
 * service exposes no shared state at all (offline fakes) admits in-process — the serial
 * orchestrator chain is then the only writer (single-process assumption, R9).
 */
export async function admitSettlementWriter(
  service: RuntimeService,
  caller: Caller,
  workspaceId: string,
  epoch: number,
  holderId: string,
  claimOptions: WriterClaimOptions = {},
): Promise<boolean> {
  const svc = service as unknown as SharedStateService;
  if (typeof svc.readSharedState !== "function" || typeof svc.updateSharedState !== "function") return true;
  const read = svc.readSharedState!;
  const update = svc.updateSharedState!;
  const threadId = writerThreadId(workspaceId, epoch);
  const ttlMs = claimOptions.ttlMs ?? 30_000;
  const now = claimOptions.now ?? Date.now;
  const sleep = claimOptions.sleep ?? defaultSleep;
  const snapshot = () => ({ schema: 2, workspaceId, epoch, holder: holderId, heartbeatAt: now() });
  const readWithRetry = async (): Promise<{ version: number; state: Json } | undefined> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await read(caller, { threadId }) as { version: number; state: Json };
      } catch {
        if (attempt < 3) await sleep(25 * (attempt + 1));
      }
    }
    return undefined;
  };
  const mine = (state: Record<string, unknown>) =>
    (state.schema === 1 || state.schema === 2) && state.workspaceId === workspaceId && state.epoch === epoch && state.holder === holderId;

  for (let round = 0; round < 3; round++) {
    const current = await readWithRetry();
    if (current === undefined) return false; // storage still failing after bounded retries: fail closed
    if (current.version === 0) {
      try {
        await update(caller, { threadId, expectedVersion: 0, idempotencyKey: `settlement-writer:${randomUUID()}`, update: { snapshot: snapshot() } });
        return true;
      } catch {
        const verify = await readWithRetry();
        if (verify && mine(obj(verify.state))) return true;
        if (verify?.version === 0) continue; // write truly lost; retry the CAS
        return false; // a competitor's confirmed claim now stands
      }
    }
    const state = obj(current.state);
    if (mine(state)) {
      // Refresh the heartbeat (best-effort CAS): an ambiguous failure re-reads as ours.
      try {
        await update(caller, { threadId, expectedVersion: current.version, idempotencyKey: `settlement-writer:${randomUUID()}`, update: { snapshot: snapshot() } });
      } catch {
        const verify = await readWithRetry();
        if (!verify || !mine(obj(verify.state))) return false;
      }
      return true;
    }
    const heartbeatAt = typeof state.heartbeatAt === "number" ? state.heartbeatAt : 0;
    if (now() - heartbeatAt < ttlMs) return false; // fresh foreign holder: confirmed competitor
    // Stale (or pre-lease schema-1) holder: takeover CAS at the observed version.
    try {
      await update(caller, { threadId, expectedVersion: current.version, idempotencyKey: `settlement-writer:${randomUUID()}`, update: { snapshot: snapshot() } });
      return true;
    } catch {
      const verify = await readWithRetry();
      if (verify && mine(obj(verify.state))) return true;
      if (verify?.version === 0) continue;
      // Someone else now holds it (fresh or just refreshed): loop re-reads and decides.
    }
  }
  return false;
}

/**
 * In-process per-workspace admission fence (#73 T9): cutover/pause handlers hold it from the
 * final drain inventory until the boundary event commits, so dispatch observed through the
 * admission bridge cannot enter under the old mode mid-cutover. Per-workspace promise-chain
 * mutex; release is idempotent. Cross-process fencing is out of scope (single-server
 * assumption, as with the claim above).
 */
export interface WorkspaceFence {
  acquire(workspaceId: string): Promise<() => void>;
  isHeld(workspaceId: string): boolean;
  anyHeld(): boolean;
}

export function createWorkspaceFence(): WorkspaceFence {
  const chains = new Map<string, Promise<void>>();
  const held = new Set<string>();
  return {
    async acquire(workspaceId) {
      const prior = chains.get(workspaceId) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const chained = prior.then(() => gate);
      chains.set(workspaceId, chained);
      await prior;
      held.add(workspaceId);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held.delete(workspaceId);
        if (chains.get(workspaceId) === chained) chains.delete(workspaceId);
        release();
      };
    },
    isHeld: (workspaceId) => held.has(workspaceId),
    anyHeld: () => held.size > 0,
  };
}
