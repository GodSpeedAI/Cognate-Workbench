// Host-configured, receipt-only adapter. The binary and its service UID are a deployment trust anchor.
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { buildSettleReceiptRelayRequest } from "@godspeedai/cognate-runtime-bun";
import type { SeaForgeActor } from "../capabilities/governance.ts";
import { interpretReceipt, validReceiptOperation, type ReceiptOperation, type VerifiedReceipt } from "./receiptInterpret.ts";

export { interpretReceipt, validReceiptOperation, type ReceiptOperation, type VerifiedReceipt };

export interface ReceiptRelaySettings { readonly bin: string; readonly socket: string; readonly serverUid: number }

export function receiptRelayFromEnv(env: Readonly<Record<string, string | undefined>>): ReceiptRelaySettings | undefined {
  const mode = env.COGNATE_RECEIPT_MODE;
  const bin = env.COGNATE_RECEIPT_RELAY_BIN;
  const socket = env.COGNATE_RECEIPT_SOCKET;
  const uid = env.COGNATE_RECEIPT_SERVER_UID;
  if (!mode && !bin && !socket && !uid) return undefined;
  if (mode !== "dedicated" || !bin || !socket || !isAbsolute(bin) || !isAbsolute(socket) || !uid || !/^(0|[1-9][0-9]*)$/.test(uid) || Number(uid) > 4294967294) throw new Error("dedicated receipt mode requires absolute relay and socket paths and a numeric service UID");
  return { bin, socket, serverUid: Number(uid) };
}

/** A single exchange. Every failure is ambiguous and callers must never retry it automatically. */
export async function requestReceipt(settings: ReceiptRelaySettings, operation: ReceiptOperation, actor: SeaForgeActor, timeoutMs = 120_000): Promise<VerifiedReceipt> {
  const request = JSON.stringify(buildSettleReceiptRelayRequest(operation.operationId, actor)) + "\n";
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
