// Host-configured, receipt-only adapter. The binary and its service UID are a deployment trust anchor.
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import type { SeaForgeActor } from "../capabilities/governance.ts";

export interface ReceiptRelaySettings { readonly bin: string; readonly socket: string; readonly serverUid: number }
export interface ReceiptOperation { readonly operationId: string; readonly worldRef: string; readonly decisionEnvelopeId: string }
export interface VerifiedReceipt { readonly status: "settled" | "rejected"; readonly final: true; readonly ledgerEntry: string; readonly receipt: Record<string, unknown> }

export function receiptRelayFromEnv(env: Readonly<Record<string, string | undefined>>): ReceiptRelaySettings | undefined {
  const mode = env.COGNATE_RECEIPT_MODE;
  const bin = env.COGNATE_RECEIPT_RELAY_BIN;
  const socket = env.COGNATE_RECEIPT_SOCKET;
  const uid = env.COGNATE_RECEIPT_SERVER_UID;
  if (!mode && !bin && !socket && !uid) return undefined;
  if (mode !== "dedicated" || !bin || !socket || !isAbsolute(bin) || !isAbsolute(socket) || !uid || !/^(0|[1-9][0-9]*)$/.test(uid) || Number(uid) > 4294967294) throw new Error("dedicated receipt mode requires absolute relay and socket paths and a numeric service UID");
  return { bin, socket, serverUid: Number(uid) };
}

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

/** A single exchange. Every failure is ambiguous and callers must never retry it automatically. */
export async function requestReceipt(settings: ReceiptRelaySettings, operation: ReceiptOperation, actor: SeaForgeActor, timeoutMs = 120_000): Promise<VerifiedReceipt> {
  const request = JSON.stringify({ verb: "authority_settle_receipt", operation_id: operation.operationId, request_id: `settle:${operation.operationId}:${randomUUID()}`, actor }) + "\n";
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(settings.bin, ["receipt-relay", "--socket", settings.socket, "--server-uid", String(settings.serverUid)], { stdio: ["pipe", "pipe", "ignore"], env: {} });
    let bytes = 0; const chunks: Buffer[] = []; let failed = false;
    const fail = () => { if (!failed) { failed = true; child.kill(); reject(new Error("receipt exchange failed; settlement outcome may be committed")); } };
    const timer = setTimeout(fail, timeoutMs);
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) fail(); else chunks.push(chunk); });
    child.on("close", (code) => { clearTimeout(timer); if (!failed) { if (code !== 0) fail(); else resolve(Buffer.concat(chunks).toString("utf8")); } });
    child.stdin.end(request);
  });
  try { return interpretReceipt(JSON.parse(output), operation); }
  catch { throw new Error("receipt exchange failed; settlement outcome may be committed"); }
}
