// A durable first-send mode pin per operation. A dedicated claim is single-use;
// a legacy pin permits legacy replay but never permits a dedicated send.
import { createHash, randomUUID } from "node:crypto";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";

export type ReceiptMode = "legacy" | "dedicated";
function receiptThread(operationId: string): string {
  return `sea-receipt-send:${createHash("sha256").update(operationId).digest("hex")}`;
}

/** The durable send intent of a dedicated claim: the actor-bound request id written WITH the claim, before any send. */
export interface ReceiptIntent { readonly requestId: string; readonly actorId: string }

/** The recovery identity an earlier process persisted with its claim, if any. Reading it executes nothing. */
export async function readReceiptIntent(service: RuntimeService, caller: Caller, operationId: string): Promise<ReceiptIntent | undefined> {
  try {
    const current = await service.readSharedState(caller, { threadId: receiptThread(operationId) });
    const state = current.state as { schema?: unknown; mode?: unknown; requestId?: unknown; actorId?: unknown } | null;
    if (current.version === 0 || state?.schema !== 1 || state.mode !== "dedicated" || typeof state.requestId !== "string" || typeof state.actorId !== "string") return undefined;
    return { requestId: state.requestId, actorId: state.actorId };
  } catch {
    return undefined;
  }
}

/** `intent` (dedicated only) is persisted atomically with the single-use claim, so a crash after the send can still recover by that id. */
export async function admitReceiptSend(service: RuntimeService, caller: Caller, operationId: string, mode: ReceiptMode, intent?: ReceiptIntent): Promise<boolean> {
  const threadId = receiptThread(operationId);
  // A fresh key prevents another claimant's successful admission from being replayed
  // to this claimant. An ambiguous write fails closed; only a legacy pin can later retry.
  try {
    const current = await service.readSharedState(caller, { threadId });
    if (current.version !== 0) {
      const state = current.state as { schema?: unknown; mode?: unknown } | null;
      return mode === "legacy" && state?.schema === 1 && state.mode === "legacy";
    }
    await service.updateSharedState(caller, { threadId, expectedVersion: 0, idempotencyKey: `receipt-mode:${randomUUID()}`, update: { snapshot: { schema: 1, mode, ...(intent ? { requestId: intent.requestId, actorId: intent.actorId } : {}) } } });
    return true;
  } catch {
    return false;
  }
}
