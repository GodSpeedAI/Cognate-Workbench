// Pure SEA receipt-projection interpretation. No node, DB or runtime imports: this module is reachable
// from the browser bundle (outcomeProjection -> provenance), so it must stay dependency-free.

export interface ReceiptOperation { readonly operationId: string; readonly worldRef: string; readonly decisionEnvelopeId: string }
export interface VerifiedReceipt { readonly status: "settled" | "rejected"; readonly final: true; readonly ledgerEntry: string; readonly receipt: Record<string, unknown> }

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const fields = ["representation", "operation_id", "subject_refs", "world_ref", "authority_decision_ref", "issuer", "status", "final", "ledger_id", "ledger_entry", "payload_hash", "envelope_id"];
const printable = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && /^[\x21-\x7e]+$/.test(v);

export function validReceiptOperation(operation: ReceiptOperation): boolean {
  return printable(operation.operationId) && operation.operationId.length <= 221
    && operation.decisionEnvelopeId === `env-authority_decision-${operation.operationId}`
    && /^world:[A-Za-z0-9._-]{1,128}@sha256:[0-9a-f]{64}$/.test(operation.worldRef);
}

export function interpretReceipt(value: unknown, operation: ReceiptOperation): VerifiedReceipt {
  if (!validReceiptOperation(operation) || !object(value) || Object.keys(value).length !== 2 || value.ok !== true || !object(value.receipt)) throw new Error("invalid SEA receipt projection");
  const r = value.receipt;
  if (Object.keys(r).length !== fields.length || !fields.every((key) => Object.hasOwn(r, key))
    || r.representation !== "verified_projection" || r.operation_id !== operation.operationId
    || !Array.isArray(r.subject_refs) || r.subject_refs.length !== 2 || r.subject_refs[0] !== "cognate" || r.subject_refs[1] !== operation.operationId
    || r.world_ref !== operation.worldRef || !/^world:[A-Za-z0-9._-]{1,128}@sha256:[0-9a-f]{64}$/.test(String(r.world_ref))
    || r.authority_decision_ref !== operation.decisionEnvelopeId || operation.decisionEnvelopeId !== `env-authority_decision-${operation.operationId}`
    || r.issuer !== "sea-forge-authority" || r.ledger_id !== "cognate-authority" || !printable(r.ledger_entry)
    || typeof r.payload_hash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(r.payload_hash)
    || !printable(r.envelope_id) || !r.envelope_id.startsWith(`env-settlement_packet-${operation.operationId}-`)
    || r.final !== true || (r.status !== "settled" && r.status !== "rejected")) throw new Error("invalid SEA receipt projection");
  return { status: r.status, final: true, ledgerEntry: r.ledger_entry, receipt: r };
}
