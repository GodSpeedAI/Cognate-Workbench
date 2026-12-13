// #117: the operation row counts a governed settlement as settled only on a relay-verified receipt;
// an attempt is shown as an attempt. Criterion folding is unchanged (follow-up: relay carries criterion decisions).
import { describe, expect, test } from "bun:test";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { PROJECTION_REGISTRY } from "../src/server.ts";
import type { OperationOutcomeRow } from "../src/workbench/outcomeProjection.ts";

const projection = PROJECTION_REGISTRY.find((e) => e.projection.name === "task-outcomes")!.projection;
const world = `world:workbench@sha256:${"a".repeat(64)}`;
const receipt = (op: string) => ({ representation: "verified_projection", operation_id: op, subject_refs: ["cognate", op], world_ref: world, authority_decision_ref: `env-authority_decision-${op}`, issuer: "sea-forge-authority", status: "settled", final: true, ledger_id: "cognate-authority", ledger_entry: "L1", payload_hash: `sha256:${"b".repeat(64)}`, envelope_id: `env-settlement_packet-${op}-1` });

async function operationRow(op: string, payload: Record<string, unknown>): Promise<OperationOutcomeRow | undefined> {
  const rows = new Map<string, Json>();
  const event = { eventId: `ev-${op}`, eventType: "workbench.settlement.recorded", tenant: "local", payload: { operationId: op, runId: "run-1", ...payload }, metadata: {}, runId: "run-1", correlationId: null, position: 1, recordedAt: "2026-12-13T00:00:00Z" } as unknown as StoredEvent;
  for (const w of await projection.apply(event, { get: (k: string) => rows.get(k) } as never, "decision" as never)) if (w.value !== null) rows.set(w.key, w.value);
  return rows.get(`local/outcome/operation/${op}`) as unknown as OperationOutcomeRow | undefined;
}

describe("operation settled needs a verified receipt (#117)", () => {
  test("a governed settled/final record without a relay receipt is an attempt and not settled", async () => {
    const row = await operationRow("op-a", { status: "settled", final: true, settlementScope: "governed", receiptRef: "L1", ledgerEntry: "L1" });
    expect(row?.receiptStanding).toBe("attempt");
    expect(row?.settled).not.toBe(true);
    expect(row?.rung).not.toBe("Settled");
  });
  test("a relay-verified receipt settles the operation", async () => {
    const row = await operationRow("op-b", { status: "settled", final: true, settlementScope: "governed", receiptRef: "L1", ledgerEntry: "L1", worldRef: world, decisionEnvelopeId: "env-authority_decision-op-b", receiptProjection: receipt("op-b") });
    expect(row?.receiptStanding).toBe("receipt");
    expect(row?.settled).toBe(true);
    expect(row?.rung).toBe("Settled");
  });
  test("a refused attempt stays not-settled and is labelled an attempt", async () => {
    const row = await operationRow("op-c", { status: "refused", final: false, settlementScope: "governed", receiptRef: null });
    expect(row?.receiptStanding).toBe("attempt");
    expect(row?.settled).toBe(false);
  });
});
