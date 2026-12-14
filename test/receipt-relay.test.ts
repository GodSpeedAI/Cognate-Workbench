import { describe, expect, test } from "bun:test";
import { interpretReceipt, receiptRelayFromEnv } from "../src/settlement/receiptRelay.ts";

const world = `world:workbench@sha256:${"a".repeat(64)}`;
const operation = { operationId: "op-117", worldRef: world, decisionEnvelopeId: "env-authority_decision-op-117" };
const receipt = () => ({ ok: true, receipt: { representation: "verified_projection", operation_id: "op-117", subject_refs: ["cognate", "op-117"], world_ref: world, authority_decision_ref: operation.decisionEnvelopeId, issuer: "sea-forge-authority", status: "settled", final: true, ledger_id: "cognate-authority", ledger_entry: "01LEDGER", payload_hash: `sha256:${"b".repeat(64)}`, envelope_id: "env-settlement_packet-op-117-1" } });

describe("dedicated receipt relay", () => {
  test("requires complete absolute host configuration", () => {
    expect(receiptRelayFromEnv({})).toBeUndefined();
    expect(() => receiptRelayFromEnv({ COGNATE_RECEIPT_MODE: "dedicated" })).toThrow();
    expect(() => receiptRelayFromEnv({ COGNATE_RECEIPT_MODE: "dedicated", COGNATE_RECEIPT_RELAY_BIN: "relative", COGNATE_RECEIPT_SOCKET: "/run/server.sock", COGNATE_RECEIPT_SERVER_UID: "993" })).toThrow();
    // no pin location: the ledger proof cannot be pinned, so dedicated mode is refused rather than run unproven
    expect(() => receiptRelayFromEnv({ COGNATE_RECEIPT_MODE: "dedicated", COGNATE_RECEIPT_RELAY_BIN: "/bin/sea-forge", COGNATE_RECEIPT_SOCKET: "/run/server.sock", COGNATE_RECEIPT_SERVER_UID: "993" })).toThrow();
    expect(() => receiptRelayFromEnv({ COGNATE_RECEIPT_MODE: "dedicated", COGNATE_RECEIPT_RELAY_BIN: "/bin/sea-forge", COGNATE_RECEIPT_SOCKET: "/run/server.sock", COGNATE_RECEIPT_SERVER_UID: "993", COGNATE_RECEIPT_TRUST_PIN: "relative" })).toThrow();
    expect(receiptRelayFromEnv({ COGNATE_RECEIPT_MODE: "dedicated", COGNATE_RECEIPT_RELAY_BIN: "/bin/sea-forge", COGNATE_RECEIPT_SOCKET: "/run/server.sock", COGNATE_RECEIPT_SERVER_UID: "993" }, "/var/pin.json")).toEqual({ bin: "/bin/sea-forge", socket: "/run/server.sock", serverUid: 993, ledgerTrust: { publishedPath: "/run/server.sock.ledger-trust.json", pinPath: "/var/pin.json" } });
  });
  test("accepts only final, fully correlated SEA projection", () => {
    expect(interpretReceipt(receipt(), operation)).toMatchObject({ status: "settled", final: true, ledgerEntry: "01LEDGER" });
    for (const [key, value] of Object.entries({ operation_id: "other", subject_refs: ["cognate", "other"], world_ref: `world:wrong@sha256:${"a".repeat(64)}`, authority_decision_ref: "other", issuer: "other", ledger_id: "other", ledger_entry: "", final: false, status: "unsettled", payload_hash: "", representation: "packet", evidence: "secret" })) {
      const bad = receipt(); (bad.receipt as Record<string, unknown>)[key] = value;
      expect(() => interpretReceipt(bad, operation), key).toThrow();
    }
    const rejected = receipt(); rejected.receipt.status = "rejected";
    expect(interpretReceipt(rejected, operation).status).toBe("rejected");
  });
});

describe("durable settlement mode admission", () => {
  test("competing modes cannot both send and dedicated interruption blocks fallback", async () => {
    const { admitReceiptSend } = await import("../src/settlement/receiptAdmission.ts");
    const states = new Map<string, { version: number; state: unknown }>();
    const service = {
      async readSharedState(_caller: unknown, { threadId }: { threadId: string }) { return states.get(threadId) ?? { version: 0, state: {} }; },
      async updateSharedState(_caller: unknown, request: { threadId: string; expectedVersion: number; update: { snapshot: unknown } }) {
        if (states.has(request.threadId)) throw new Error("conflict");
        states.set(request.threadId, { version: 1, state: request.update.snapshot });
      },
    };
    const caller = {} as never;
    const [dedicated, legacy] = await Promise.all([
      admitReceiptSend(service as never, caller, "dedicated-wins", "dedicated"),
      admitReceiptSend(service as never, caller, "dedicated-wins", "legacy"),
    ]);
    expect([dedicated, legacy]).toEqual([true, false]);
    expect(await admitReceiptSend(service as never, caller, "dedicated-wins", "legacy")).toBe(false);
    expect(await admitReceiptSend(service as never, caller, "dedicated-wins", "dedicated")).toBe(false);
    expect(await admitReceiptSend(service as never, caller, "legacy-wins", "legacy")).toBe(true);
    expect(await admitReceiptSend(service as never, caller, "legacy-wins", "dedicated")).toBe(false);
    expect(await admitReceiptSend(service as never, caller, "legacy-wins", "legacy")).toBe(true);
    expect(await admitReceiptSend(service as never, caller, "unrelated", "dedicated")).toBe(true);
  });
  test("an ambiguous committed claim fails closed on retry", async () => {
    const { admitReceiptSend } = await import("../src/settlement/receiptAdmission.ts");
    let claimed = false;
    const service = {
      async readSharedState() { return claimed ? { version: 1, state: { schema: 1, mode: "dedicated" } } : { version: 0, state: {} }; },
      async updateSharedState() { claimed = true; throw new Error("lost acknowledgement"); },
    };
    expect(await admitReceiptSend(service as never, {} as never, "op", "dedicated")).toBe(false);
    expect(await admitReceiptSend(service as never, {} as never, "op", "legacy")).toBe(false);
  });
});
