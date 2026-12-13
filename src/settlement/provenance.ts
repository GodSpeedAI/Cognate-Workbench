// Settlement provenance (#117): one vocabulary for the two settlement machines, so a reader can tell
// them apart from the payload alone and a record that predates the distinction is never reclassified.
//
//   "local"    — a Candidate Promotion (`world.settle`): the human promotes a verified candidate in
//                this world; no external judge is involved, so the receipt is always null.
//   "governed" — a SEA-Forge settlement record (`workbench.settlement.recorded`). When SEA-Forge
//                returns a ledger entry, `receiptRef` names it; a governed attempt with no receipt
//                carries `receiptRef:null` and is still governed.
//
// Absence reads as local/null, never as governed: a record that never declared a scope must not be
// promoted by omission, so historical records keep the weaker standing their fields support.

import { interpretReceipt } from "./receiptInterpret.ts";

export type SettlementScope = "local" | "governed";

export interface SettlementProvenance {
  readonly settlementScope: SettlementScope;
  /** SEA-Forge's ledger entry (the receipt reference), or null for a local promotion / an attempt with no receipt. */
  readonly receiptRef: string | null;
}

/** The provenance every settlement payload carries. Absent fields read as local/null. */
export function settlementProvenance(payload: unknown): SettlementProvenance {
  const p = (payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
  const settlementScope: SettlementScope = p.settlementScope === "governed" ? "governed" : "local";
  const receiptRef = typeof p.receiptRef === "string" && p.receiptRef.length > 0 ? p.receiptRef : null;
  return { settlementScope, receiptRef };
}

/** The provenance fragment a local Candidate Promotion carries. */
export const LOCAL_SETTLEMENT: SettlementProvenance = { settlementScope: "local", receiptRef: null };

/** The provenance fragment a governed settlement record carries (receipt null until SEA-Forge returns one). */
export function governedSettlement(receiptRef: string | null): SettlementProvenance {
  return { settlementScope: "governed", receiptRef };
}

/**
 * The demotion label (#229 AC6): a local verdict/assertion carried for replay, never authority.
 * `world.settle` in a legacy workspace and `judgeRound` labels wear it; in a converged workspace
 * `world.settle` refuses outright (#222 R1) and no local label may present as settlement.
 */
export const LOCAL_LABEL_ONLY = { verdictAuthority: "local-label-only" } as const;

/**
 * Explicit human settle-act provenance (scoped correction to the :348 fix): `world.settle` in a
 * legacy workspace IS the legacy writer (#222: authoritative until cutover; converged
 * workspaces refuse outright), so its records carry this act stamp alongside the local label
 * and foldLineage still promotes them. Judge-derived/assertion labels carry LOCAL_LABEL_ONLY
 * WITHOUT this stamp and never promote. Historical records predate both markers and replay
 * with promotion preserved.
 */
export const HUMAN_SETTLE_ACT = { settlementAct: "human-world-settle" } as const;

/**
 * What a settlement record may be called (#117). One mechanism, so no reader decides on its own:
 *   "local"   — a Candidate Promotion, or any record that never declared a governed scope.
 *   "attempt" — governed, but without a peer-verified SEA receipt. A direct-socket `settle()` answer
 *               (peerVerified:false), a refusal, a lost response, and every legacy governed record
 *               (which carries no receiptProjection) are attempts and stay attempts through replay.
 *   "receipt" — governed AND carries the relay path's allowlisted `receiptProjection`, re-verified
 *               here against the record's own operation/world/decision/status/ledger fields. A final
 *               receipt may be unsuccessful (`status:"rejected"`).
 * Absent or mismatched provenance never upgrades a record.
 */
export type SettlementStanding = "local" | "attempt" | "receipt";

export function settlementStanding(payload: unknown): SettlementStanding {
  const p = (payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
  if (p.settlementScope !== "governed") return "local";
  if ((p.status !== "settled" && p.status !== "rejected") || p.final !== true) return "attempt";
  try {
    const verified = interpretReceipt({ ok: true, receipt: p.receiptProjection }, {
      operationId: String(p.operationId), worldRef: String(p.worldRef), decisionEnvelopeId: String(p.decisionEnvelopeId),
    });
    return verified.status === p.status && verified.ledgerEntry === p.receiptRef && verified.ledgerEntry === p.ledgerEntry ? "receipt" : "attempt";
  } catch {
    return "attempt";
  }
}
