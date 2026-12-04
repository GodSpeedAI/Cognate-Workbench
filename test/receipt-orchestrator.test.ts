import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createSettlementOrchestrator } from "../src/settlement/orchestrator.ts";

const world = `world:workbench@sha256:${"a".repeat(64)}`;

async function setupRig(relayFails: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "receipt-orch-"));
  const socketPath = join(dir, "sea.sock");
  const relayBin = join(dir, "relay.sh");
  const seen: string[] = [];
  const buffers = new Map<unknown, string>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(s) { buffers.set(s, ""); },
      data(s, chunk) {
        const buf = (buffers.get(s) ?? "") + chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) { buffers.set(s, buf); return; }
        const req = JSON.parse(buf.slice(0, nl)) as { verb: string; operation_id?: string; envelope?: { envelope_id?: string } };
        if (req.verb === "authority_evidence") {
          seen.push("evidence");
          s.write(JSON.stringify({ ok: true, operation_id: req.operation_id ?? "op", envelope_id: req.envelope?.envelope_id ?? "env", items: 1, ledger_entry: "ledger-evidence" }) + "\n");
        } else {
          seen.push("legacy");
          s.write(JSON.stringify({ ok: false, error_class: "unexpected", error: "unexpected legacy settlement" }) + "\n");
        }
      },
      close(s) { buffers.delete(s); },
    },
  });
  const receiptJson = JSON.stringify({
    ok: true,
    receipt: {
      representation: "verified_projection",
      operation_id: "op",
      subject_refs: ["cognate", "op"],
      world_ref: world,
      authority_decision_ref: "env-authority_decision-op",
      issuer: "sea-forge-authority",
      status: "settled",
      final: true,
      ledger_id: "cognate-authority",
      ledger_entry: "01LEDGER",
      payload_hash: `sha256:${"b".repeat(64)}`,
      envelope_id: "env-settlement_packet-op-1",
    },
  });
  await writeFile(relayBin, relayFails
    ? `#!/bin/sh\nIFS= read -r _\necho dedicated >> ${JSON.stringify(join(dir, "relay.log"))}\nexit 1\n`
    : `#!/bin/sh\nIFS= read -r _\necho dedicated >> ${JSON.stringify(join(dir, "relay.log"))}\nprintf '%s\\n' '${receiptJson}'\n`);
  await chmod(relayBin, 0o755);
  return {
    seen, socketPath, relayBin, dir,
    relayCalls: async () => (await Bun.file(join(dir, "relay.log")).text().catch(() => "")).trim().split("\n").filter(Boolean),
    close: async () => { server.stop(true); await rm(dir, { recursive: true, force: true }); },
  };
}

test("dedicated receipt is recorded once and survives a legacy-mode replay", async () => {
  const rig = await setupRig(false);
  try {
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
    const options = { authority: { socketPath: rig.socketPath, service: { actor_id: "cognate-service", role: "service" } }, realitytrace: {}, containment: {}, getService: () => service, systemCaller: {}, record: async (batch: { type: string; payload: unknown }[]) => { for (const e of batch) { recorded.push(e); events.push(event(e.type, e.payload)); } } };
    const dedicated = createSettlementOrchestrator({ ...options, receiptRelay: { bin: rig.relayBin, socket: rig.socketPath, serverUid: 993 } } as never);
    await dedicated.settleRun(runId);
    expect(rig.seen).toEqual(["evidence"]);
    expect(await rig.relayCalls()).toEqual(["dedicated"]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.payload).toMatchObject({ operationId: "op", worldRef: world, decisionEnvelopeId: "env-authority_decision-op", status: "settled", final: true, receiptRef: "01LEDGER", receiptProjection: { issuer: "sea-forge-authority" } });
    await createSettlementOrchestrator(options as never).settleRun(runId);
    expect(rig.seen).toEqual(["evidence"]);
  } finally { await rig.close(); }
});

test("lost response produces no receipt and never falls back to legacy", async () => {
  const rig = await setupRig(true);
  try {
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
    const options = { authority: { socketPath: rig.socketPath, service: { actor_id: "cognate-service", role: "service" } }, realitytrace: {}, containment: {}, getService: () => service, systemCaller: {}, record: async (batch: { type: string; payload: unknown }[]) => { for (const e of batch) { recorded.push(e); events.push(event(e.type, e.payload)); } } };
    const dedicated = createSettlementOrchestrator({ ...options, receiptRelay: { bin: rig.relayBin, socket: rig.socketPath, serverUid: 993 } } as never);
    await dedicated.settleRun(runId);
    expect(rig.seen).toEqual(["evidence"]);
    expect(await rig.relayCalls()).toEqual(["dedicated"]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.payload).toMatchObject({ operationId: "op", status: "refused", final: false, receiptRef: null });
    expect((recorded[0]!.payload as Record<string, unknown>).receiptProjection).toBeUndefined();
    await createSettlementOrchestrator(options as never).settleRun(runId);
    expect(rig.seen).toEqual(["evidence", "evidence"]);
    expect(recorded).toHaveLength(1);
  } finally { await rig.close(); }
});
