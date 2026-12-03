import { expect, mock, test } from "bun:test";
import { interpretReceipt } from "../src/settlement/receiptRelay.ts";

const world = `world:workbench@sha256:${"a".repeat(64)}`;
const seen: string[] = [];
let relayFails = false;
mock.module("@godspeedai/cognate-runtime-bun", () => ({
  SeaForgeAuthority: class {
    async submitEvidence() { seen.push("evidence"); return { ok: true }; }
    async settle() { seen.push("legacy"); throw new Error("unexpected legacy settlement"); }
  },
}));
const actualRelay = await import("../src/settlement/receiptRelay.ts");
mock.module("../src/settlement/receiptRelay.ts", () => ({ ...actualRelay, requestReceipt: async (_settings: unknown, op: { operationId: string; worldRef: string; decisionEnvelopeId: string }) => {
  seen.push("dedicated");
  if (relayFails) throw new Error("response lost");
  return interpretReceipt({ ok: true, receipt: { representation: "verified_projection", operation_id: op.operationId, subject_refs: ["cognate", op.operationId], world_ref: world, authority_decision_ref: op.decisionEnvelopeId, issuer: "sea-forge-authority", status: "settled", final: true, ledger_id: "cognate-authority", ledger_entry: "01LEDGER", payload_hash: `sha256:${"b".repeat(64)}`, envelope_id: `env-settlement_packet-${op.operationId}-1` } }, op);
} }));
const { createSettlementOrchestrator } = await import("../src/settlement/orchestrator.ts");

test("dedicated receipt is recorded once and survives a legacy-mode replay", async () => {
  seen.length = 0; relayFails = false;
  const runId = "r"; let position = 0;
  const event = (eventType: string, payload: unknown, metadata?: unknown) => ({ position: position++, eventType, payload, metadata, runId });
  const events = [event("workbench.proof.declared", { workspaceId: "w", argv: ["true"], cwd: "." }), event("run.started", { input: { workspaceId: "w" } }, { agent: "agent.coding" }), event("run.invocation", {}, { ok: true, capability: "tool.edit", decision: { authority: { operationId: "op", worldRef: world, decisionEnvelopeId: "env-authority_decision-op" } } }), event("run.completed", {}), event("workbench.settlement.evidence", { runId, workspaceId: "w", exitCode: 0, targetDigest: "digest", evidenceId: "e", row: { evidence: { evidence_id: "e" }, position: { ledger_id: "l", append_ordinal: 0 } }, question: {} })];
  const states = new Map<string, { version: number; state: unknown }>();
  const service = {
    events: (_: unknown, filter: { runId?: string; afterPosition?: number } = {}) => (async function* () { for (const e of events) if ((!filter.runId || e.runId === filter.runId) && (filter.afterPosition === undefined || e.position > filter.afterPosition)) yield e; })(),
    async readSharedState(_: unknown, { threadId }: { threadId: string }) { return states.get(threadId) ?? { version: 0, state: {} }; },
    async updateSharedState(_: unknown, request: { threadId: string; update: { snapshot: unknown } }) { if (states.has(request.threadId)) throw new Error("conflict"); states.set(request.threadId, { version: 1, state: request.update.snapshot }); },
  };
  const recorded: { type: string; payload: unknown }[] = [];
  const options = { authority: { socketPath: "/socket", service: { actor_id: "cognate-service", role: "service" } }, realitytrace: {}, containment: {}, getService: () => service, systemCaller: {}, record: async (batch: { type: string; payload: unknown }[]) => { for (const e of batch) { recorded.push(e); events.push(event(e.type, e.payload)); } } };
  const dedicated = createSettlementOrchestrator({ ...options, receiptRelay: { bin: "/bin/sea-forge", socket: "/socket", serverUid: 993 } } as never);
  await dedicated.settleRun(runId);
  expect(seen).toEqual(["evidence", "dedicated"]);
  expect(recorded).toHaveLength(1);
  expect(recorded[0]!.payload).toMatchObject({ operationId: "op", worldRef: world, decisionEnvelopeId: "env-authority_decision-op", status: "settled", final: true, receiptRef: "01LEDGER", receiptProjection: { issuer: "sea-forge-authority" } });
  await createSettlementOrchestrator(options as never).settleRun(runId);
  expect(seen).toEqual(["evidence", "dedicated"]);
});

test("lost response produces no receipt and never falls back to legacy", async () => {
  seen.length = 0; relayFails = true;
  const runId = "r"; let position = 0;
  const event = (eventType: string, payload: unknown, metadata?: unknown) => ({ position: position++, eventType, payload, metadata, runId });
  const events = [event("workbench.proof.declared", { workspaceId: "w", argv: ["true"], cwd: "." }), event("run.started", { input: { workspaceId: "w" } }, { agent: "agent.coding" }), event("run.invocation", {}, { ok: true, capability: "tool.edit", decision: { authority: { operationId: "op", worldRef: world, decisionEnvelopeId: "env-authority_decision-op" } } }), event("run.completed", {}), event("workbench.settlement.evidence", { runId, workspaceId: "w", exitCode: 0, targetDigest: "digest", evidenceId: "e", row: { evidence: { evidence_id: "e" }, position: { ledger_id: "l", append_ordinal: 0 } }, question: {} })];
  const states = new Map<string, { version: number; state: unknown }>();
  const service = {
    events: (_: unknown, filter: { runId?: string; afterPosition?: number } = {}) => (async function* () { for (const e of events) if ((!filter.runId || e.runId === filter.runId) && (filter.afterPosition === undefined || e.position > filter.afterPosition)) yield e; })(),
    async readSharedState(_: unknown, { threadId }: { threadId: string }) { return states.get(threadId) ?? { version: 0, state: {} }; },
    async updateSharedState(_: unknown, request: { threadId: string; update: { snapshot: unknown } }) { if (states.has(request.threadId)) throw new Error("conflict"); states.set(request.threadId, { version: 1, state: request.update.snapshot }); },
  };
  const recorded: { type: string; payload: unknown }[] = [];
  const options = { authority: { socketPath: "/socket", service: { actor_id: "cognate-service", role: "service" } }, realitytrace: {}, containment: {}, getService: () => service, systemCaller: {}, record: async (batch: { type: string; payload: unknown }[]) => { for (const e of batch) { recorded.push(e); events.push(event(e.type, e.payload)); } } };
  const dedicated = createSettlementOrchestrator({ ...options, receiptRelay: { bin: "/bin/sea-forge", socket: "/socket", serverUid: 993 } } as never);
  await dedicated.settleRun(runId);
  expect(seen).toEqual(["evidence", "dedicated"]);
  expect(recorded).toHaveLength(1);
  expect(recorded[0]!.payload).toMatchObject({ operationId: "op", status: "refused", final: false, receiptRef: null });
  expect((recorded[0]!.payload as Record<string, unknown>).receiptProjection).toBeUndefined();
  await createSettlementOrchestrator(options as never).settleRun(runId);
  expect(seen).toEqual(["evidence", "dedicated", "evidence"]);
  expect(recorded).toHaveLength(1);
});
