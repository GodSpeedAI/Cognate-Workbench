// Host-configured, receipt-only adapter. The binary and its service UID are a deployment trust anchor.
// A receipt stands only when BOTH hold (SEA-Forge#117 D1): the native relay verified the server peer (SO_PEERCRED) AND the
// receipt's committed ledger proof verifies under the pinned ledger key. Both checks live in Cognate's SeaForgeAuthority
// (`settleReceipt` / `recoverReceipt`); this module only configures it and keeps Workbench's own projection check on top.
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { SeaForgeAuthority } from "@godspeedai/cognate-runtime-bun";
import type { SeaForgeActor } from "../capabilities/governance.ts";
import { interpretReceipt, validReceiptOperation, type ReceiptOperation, type VerifiedReceipt } from "./receiptInterpret.ts";

export { interpretReceipt, validReceiptOperation, type ReceiptOperation, type VerifiedReceipt };

export interface ReceiptRelaySettings {
  readonly bin: string;
  readonly socket: string;
  readonly serverUid: number;
  /** The gateway's published ledger trust file (beside the socket) and Workbench's own TOFU pin of it (never in the server's directory). */
  readonly ledgerTrust: { readonly publishedPath: string; readonly pinPath: string };
}

/** `defaultPinPath` is where Workbench keeps its own pin when `COGNATE_RECEIPT_TRUST_PIN` is not set; with neither, dedicated mode is refused. */
export function receiptRelayFromEnv(env: Readonly<Record<string, string | undefined>>, defaultPinPath?: string): ReceiptRelaySettings | undefined {
  const mode = env.COGNATE_RECEIPT_MODE;
  const bin = env.COGNATE_RECEIPT_RELAY_BIN;
  const socket = env.COGNATE_RECEIPT_SOCKET;
  const uid = env.COGNATE_RECEIPT_SERVER_UID;
  const pin = env.COGNATE_RECEIPT_TRUST_PIN ?? defaultPinPath;
  if (!mode && !bin && !socket && !uid && !env.COGNATE_RECEIPT_TRUST_PIN) return undefined;
  if (mode !== "dedicated" || !bin || !socket || !isAbsolute(bin) || !isAbsolute(socket) || !uid || !/^(0|[1-9][0-9]*)$/.test(uid) || Number(uid) > 4294967294) throw new Error("dedicated receipt mode requires absolute relay and socket paths and a numeric service UID");
  if (!pin || !isAbsolute(pin)) throw new Error("dedicated receipt mode requires an absolute ledger trust pin path (COGNATE_RECEIPT_TRUST_PIN)");
  return { bin, socket, serverUid: Number(uid), ledgerTrust: { publishedPath: `${socket}.ledger-trust.json`, pinPath: pin } };
}

/** A failed or unverifiable exchange. `requestId` is set once the request reached the relay: the settlement may be committed, so never settle again; recover with it. */
export class ReceiptExchangeError extends Error {
  override readonly name = "ReceiptExchangeError";
  constructor(message: string, readonly requestId?: string, readonly refusal?: string) { super(message); }
}

// Cognate 0.26.0 reads the relay deadline from `receiptRelay.timeoutMs` (a top-level `timeoutMs` governs only the plain socket verbs);
// with no override the dependency's own default stands (above the relay's server deadline).
const client = (settings: ReceiptRelaySettings, actor: SeaForgeActor, timeoutMs?: number): SeaForgeAuthority =>
  new SeaForgeAuthority({ socketPath: settings.socket, actor, receiptRelay: { binaryPath: settings.bin, serverUid: settings.serverUid, ...(timeoutMs ? { timeoutMs } : {}) }, ledgerTrust: settings.ledgerTrust });

/** A settlement request id minted by Workbench so it can be made durable BEFORE the send (the shape `recoverReceipt` requires). SEA-Forge scopes it to the authenticated actor. */
export const mintReceiptRequestId = (operationId: string): string => `settle:${operationId}:${randomUUID()}`;

/** The one call Cognate 0.26.0 does not expose: a first settlement exchange under a caller-chosen request id. It reuses the dependency's
 *  peer-verifying relay and proof check unchanged; only the id is ours. (`settleReceipt` always mints a fresh id the caller never sees until the answer.) */
class DurableIdAuthority extends SeaForgeAuthority {
  settleReceiptAs(requestId: string, operationId: string, worldRef: string, actor: SeaForgeActor): ReturnType<SeaForgeAuthority["settleReceipt"]> {
    const relay = (this as unknown as { relayReceipt(request: { readonly request_id: string }, extraArgs: readonly string[], operationId: string, worldRef: string): ReturnType<SeaForgeAuthority["settleReceipt"]> }).relayReceipt;
    if (typeof relay !== "function") throw new Error("the Cognate receipt relay no longer exposes the exchange this module depends on");
    return relay.call(this, { verb: "authority_settle_receipt", operation_id: operationId, request_id: requestId, actor: { actor_id: actor.actor_id, role: actor.role } } as { readonly request_id: string }, [], operationId, worldRef);
  }
}

function accept(result: Awaited<ReturnType<SeaForgeAuthority["settleReceipt"]>>, operation: ReceiptOperation): VerifiedReceipt & { readonly requestId: string } {
  if (!result.ok) throw new ReceiptExchangeError("receipt exchange failed; settlement outcome may be committed", result.requestId, result.errorClass);
  // peer AND proof: a receipt whose ledger proof did not verify is never receipt standing.
  if (!result.peerVerified || !result.proofVerified || !result.verified) throw new ReceiptExchangeError("receipt proof not verified; settlement outcome may be committed", result.requestId, result.proofRefusal ?? "proof_unverified");
  try { return { ...interpretReceipt({ ok: true, receipt: result.receipt }, operation), requestId: result.requestId }; }
  catch { throw new ReceiptExchangeError("receipt exchange failed; settlement outcome may be committed", result.requestId, "invalid_receipt"); }
}

/** A single execution exchange. Every failure is ambiguous and callers must never settle again; they may `recoverReceipt` with the carried request id. */
export async function requestReceipt(settings: ReceiptRelaySettings, operation: ReceiptOperation, actor: SeaForgeActor, timeoutMs?: number, requestId?: string): Promise<VerifiedReceipt & { readonly requestId: string }> {
  if (!validReceiptOperation(operation)) throw new ReceiptExchangeError("invalid SEA receipt operation");
  if (requestId === undefined) return accept(await client(settings, actor, timeoutMs).settleReceipt(operation.operationId, operation.worldRef), operation);
  if (!requestId.startsWith(`settle:${operation.operationId}:`)) throw new ReceiptExchangeError("request id does not belong to this operation");
  const durable = new DurableIdAuthority({ socketPath: settings.socket, actor, receiptRelay: { binaryPath: settings.bin, serverUid: settings.serverUid, ...(timeoutMs ? { timeoutMs } : {}) }, ledgerTrust: settings.ledgerTrust });
  return accept(await durable.settleReceiptAs(requestId, operation.operationId, operation.worldRef, actor), operation);
}

/** Retrieval, never execution: the committed receipt of an already-admitted settlement, verified exactly like a first-call receipt. */
export async function recoverReceipt(settings: ReceiptRelaySettings, requestId: string, operation: ReceiptOperation, actor: SeaForgeActor, timeoutMs?: number): Promise<VerifiedReceipt & { readonly requestId: string }> {
  if (!validReceiptOperation(operation)) throw new ReceiptExchangeError("invalid SEA receipt operation");
  return accept(await client(settings, actor, timeoutMs).recoverReceipt(requestId, operation.worldRef), operation);
}
