// #117 (Workbench side): a governed record is an "attempt" unless it carries the relay path's verified
// receipt projection; replay never upgrades a record; RealityTrace ingestion keeps ids, never mutates the
// source event, and copies only the allowlisted receipt fields.
import { describe, expect, test } from "bun:test";
import { observationOutboxFor } from "../src/observations.ts";
import { settlementProvenance, settlementStanding } from "../src/settlement/provenance.ts";

const world = `world:workbench@sha256:${"a".repeat(64)}`;
const projection = (status = "settled") => ({
  representation: "verified_projection", operation_id: "op-117", subject_refs: ["cognate", "op-117"], world_ref: world,
  authority_decision_ref: "env-authority_decision-op-117", issuer: "sea-forge-authority", status, final: true,
  ledger_id: "cognate-authority", ledger_entry: "01LEDGER", payload_hash: `sha256:${"b".repeat(64)}`, envelope_id: "env-settlement_packet-op-117-1",
});
const receipted = (status = "settled"): Record<string, unknown> => ({
  runId: "r", operationId: "op-117", worldRef: world, decisionEnvelopeId: "env-authority_decision-op-117", capability: "tool.edit",
  status, final: true, settlementScope: "governed", receiptRef: "01LEDGER", ledgerEntry: "01LEDGER", receiptProjection: projection(status),
});
const deepFreeze = <T>(v: T): T => { if (v && typeof v === "object") { Object.values(v).forEach(deepFreeze); Object.freeze(v); } return v; };
const eventOf = (payload: unknown, eventId = "e-117") => ({ eventId, tenant: "t", correlationId: "session:s", causationId: "c", runId: "r", scopeId: "s", recordedAt: "2026-12-12T00:00:00.000Z", streamId: "x", eventType: "workbench.settlement.recorded", payload }) as never;

describe("settlement standing (#117)", () => {
  test("a local promotion and records without a declared scope are local", () => {
    expect(settlementStanding({ settlementScope: "local", receiptRef: null })).toBe("local");
    expect(settlementStanding({ operationId: "op-1", status: "settled", final: true })).toBe("local");
    expect(settlementStanding(undefined)).toBe("local");
  });

  test("a governed attempt without a receipt stays an attempt, even when it says settled/final", () => {
    expect(settlementStanding({ settlementScope: "governed", receiptRef: null, status: "refused", final: false })).toBe("attempt");
    // A direct-socket settle answer (peerVerified:false): ledger entry but no relay projection.
    expect(settlementStanding({ settlementScope: "governed", receiptRef: "L", ledgerEntry: "L", status: "settled", final: true, operationId: "op-117" })).toBe("attempt");
  });

  test("the relay path's verified projection is a receipt, including a final rejection", () => {
    expect(settlementStanding(receipted())).toBe("receipt");
    expect(settlementStanding(receipted("rejected"))).toBe("receipt");
  });

  test("tampered or mismatched references and extra fields demote to attempt", () => {
    const mutate = (f: (p: Record<string, unknown>) => void) => { const p = receipted(); f(p); return p; };
    const proj = (p: Record<string, unknown>) => p.receiptProjection as Record<string, unknown>;
    expect(settlementStanding(mutate((p) => { proj(p).issuer = "someone-else"; }))).toBe("attempt");
    expect(settlementStanding(mutate((p) => { proj(p).ledger_entry = "OTHER"; }))).toBe("attempt");
    expect(settlementStanding(mutate((p) => { p.receiptRef = "OTHER"; }))).toBe("attempt");
    expect(settlementStanding(mutate((p) => { p.ledgerEntry = "OTHER"; }))).toBe("attempt");
    expect(settlementStanding(mutate((p) => { p.operationId = "op-other"; }))).toBe("attempt");
    expect(settlementStanding(mutate((p) => { p.worldRef = `world:workbench@sha256:${"c".repeat(64)}`; }))).toBe("attempt");
    expect(settlementStanding(mutate((p) => { p.status = "rejected"; }))).toBe("attempt"); // record disagrees with projection
    expect(settlementStanding(mutate((p) => { p.final = false; }))).toBe("attempt");
    expect(settlementStanding(mutate((p) => { proj(p).evidence = "raw"; }))).toBe("attempt");
    expect(settlementStanding(mutate((p) => { delete proj(p).issuer; }))).toBe("attempt");
  });

  test("replay of a legacy governed record lacking issuer/finality never upgrades it", () => {
    const legacy = { settlementScope: "governed", receiptRef: "L", status: "settled", operationId: "op-117" };
    expect(settlementStanding(legacy)).toBe("attempt");
    expect(settlementProvenance(legacy)).toEqual({ settlementScope: "governed", receiptRef: "L" });
    // Replaying the same payload any number of times yields the same standing.
    expect([1, 2, 3].map(() => settlementStanding(legacy))).toEqual(["attempt", "attempt", "attempt"]);
  });
});

describe("RealityTrace ingestion of a receipt observation (#117)", () => {
  test("keeps ids, leaves the source event unmodified, and is stable under replay", () => {
    const event = deepFreeze(eventOf(receipted()));
    const [first] = observationOutboxFor(event);
    const [second] = observationOutboxFor(event);
    expect(first!.id).toBe("observation:e-117");
    expect((first!.payload as Record<string, unknown>).observationId).toBe("obs-e-117");
    expect((first!.payload as Record<string, unknown>).eventId).toBe("e-117");
    expect(second).toEqual(first);
  });

  test("carries exactly the allowlisted receipt fields; a non-allowlisted field or raw evidence never crosses", () => {
    const [ok] = observationOutboxFor(eventOf({ ...receipted(), question: { raw: "SECRET-QUESTION" }, evidence: "SECRET-EVIDENCE" }));
    const sea = (ok!.payload as Record<string, unknown>).seaSettlementReceipt as Record<string, unknown>;
    expect(Object.keys(sea).sort()).toEqual(Object.keys(projection()).sort());
    expect(JSON.stringify(ok!.payload)).not.toContain("SECRET");

    const widened = receipted(); (widened.receiptProjection as Record<string, unknown>).raw_evidence = "SECRET-EVIDENCE";
    const [bad] = observationOutboxFor(eventOf(widened));
    expect((bad!.payload as Record<string, unknown>).seaSettlementReceipt).toBeUndefined();
    expect(JSON.stringify(bad!.payload)).not.toContain("SECRET");
  });

  test("an attempt carries no receipt representation", () => {
    for (const payload of [{ settlementScope: "governed", receiptRef: null, status: "refused", final: false }, { settlementScope: "governed", receiptRef: "L", ledgerEntry: "L", status: "settled", final: true, operationId: "op-117" }]) {
      const [intent] = observationOutboxFor(eventOf(payload));
      expect((intent!.payload as Record<string, unknown>).seaSettlementReceipt).toBeUndefined();
    }
  });
});

describe("browser-bundle boundary (#117)", () => {
  test("provenance and receiptInterpret import nothing from node, the runtime or the DB", async () => {
    const { readFile } = await import("node:fs/promises");
    for (const file of ["../src/settlement/provenance.ts", "../src/settlement/receiptInterpret.ts"]) {
      const source = await readFile(new URL(file, import.meta.url), "utf8");
      const specs = [...source.matchAll(/^\s*(?:import|export)\b[^"']*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
      for (const spec of specs) expect(spec, `${file} imports ${spec}`).toMatch(/^\.\/(receiptInterpret|provenance)\.ts$/);
    }
  });
});
