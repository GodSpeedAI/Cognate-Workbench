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
// Exactly-one-writer across processes (R9): `admitSettlementWriter` generalises the durable
// receipt-mode CAS pin (`receiptAdmission.ts`) to a per-workspace+epoch claim thread
// `sea-settlement-writer:<sha256(workspaceId:epoch)>`. The first holder wins forever for that
// epoch; the same holder may retry (the orchestrator's serial chain and its boot sweep after a
// restart), any other holder loses and records/presents nothing. The holder identifies the
// server WRITER (derived from the host governance endpoint, so a restarted server re-admits as
// the same writer while a distinct writer endpoint loses the CAS). Beyond this CAS the host
// still assumes a single server process per home (the default `COGNATE_RUN_OWNERSHIP`
// posture): concurrent processes sharing one home+endpoint share the holder identity, and the
// claim key includes the epoch, so a stale-epoch run settling elsewhere after a cutover is
// bounded by the mode-as-of-`run.started` rule (R5), not by the claim alone — recorded
// honestly, not hidden. Multi-process live proof of the CAS is NOT_RUN (unit/fake level only).
//
// Writer selection is position-scoped (R5): `writerStateAsOf` takes the latest mode event
// strictly before a run's `run.started` position, mirroring proof selection, so a cutover
// landing mid-run never retroactively re-judges the run. The paused gate is different by
// design (R2): it is a current-state admission pause checked per operation at issuance time.
import { createHash, randomUUID } from "node:crypto";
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

/**
 * Claim the settlement-writer slot for `(workspaceId, epoch)` for `holderId`.
 * First claim wins; the same holder re-admits on retry; any other holder loses.
 * An ambiguous write fails closed. A host whose service exposes no shared state at all
 * (offline fakes) admits in-process — the serial orchestrator chain is then the only writer,
 * which is the documented single-server assumption (R9).
 */
export async function admitSettlementWriter(
  service: RuntimeService,
  caller: Caller,
  workspaceId: string,
  epoch: number,
  holderId: string,
): Promise<boolean> {
  const svc = service as unknown as SharedStateService;
  if (typeof svc.readSharedState !== "function" || typeof svc.updateSharedState !== "function") return true;
  const threadId = writerThreadId(workspaceId, epoch);
  try {
    const current = await svc.readSharedState(caller, { threadId });
    if (current.version !== 0) {
      const state = obj(current.state);
      return state.schema === 1 && state.workspaceId === workspaceId && state.epoch === epoch && state.holder === holderId;
    }
    await svc.updateSharedState(caller, {
      threadId,
      expectedVersion: 0,
      idempotencyKey: `settlement-writer:${randomUUID()}`,
      update: { snapshot: { schema: 1, workspaceId, epoch, holder: holderId } },
    });
    return true;
  } catch {
    return false;
  }
}
