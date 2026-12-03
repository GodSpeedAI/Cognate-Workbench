// A durable first-send mode pin per operation. A dedicated claim is single-use;
// a legacy pin permits legacy replay but never permits a dedicated send.
import { createHash, randomUUID } from "node:crypto";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";

export type ReceiptMode = "legacy" | "dedicated";
function receiptThread(operationId: string): string {
  return `sea-receipt-send:${createHash("sha256").update(operationId).digest("hex")}`;
}

export async function admitReceiptSend(service: RuntimeService, caller: Caller, operationId: string, mode: ReceiptMode): Promise<boolean> {
  const threadId = receiptThread(operationId);
  // A fresh key prevents another claimant's successful admission from being replayed
  // to this claimant. An ambiguous write fails closed; only a legacy pin can later retry.
  try {
    const current = await service.readSharedState(caller, { threadId });
    if (current.version !== 0) {
      const state = current.state as { schema?: unknown; mode?: unknown } | null;
      return mode === "legacy" && state?.schema === 1 && state.mode === "legacy";
    }
    await service.updateSharedState(caller, { threadId, expectedVersion: 0, idempotencyKey: `receipt-mode:${randomUUID()}`, update: { snapshot: { schema: 1, mode } } });
    return true;
  } catch {
    return false;
  }
}
