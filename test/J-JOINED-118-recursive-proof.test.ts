// J-JOINED-118 (SEA-Forge#118 slice 2): ONE deterministic, read-only, recursive investigation joined end to end, as a required
// (zero-skip) run in CI. See test/support/joined118.ts for the real/stub inventory and the JOINED_GAPS block at the end of this file.
//
//   real SEA-Forge server (temp socket + temp ledger) over a real DomainForge snapshot / registered World Reference
//   -> governed `rlm.invoke` admission (a committed SEA-Forge allow, the operation X)
//   -> Child Run -> contained spawn bound to a committed SEA-Forge BOUNDARY allow for the exact enforced profile (Y)
//   -> REAL bubblewrap child -> two model requests through the host-metered egress path (one destination)
//   -> report -> RealityTrace evidence (read-only contained proof) -> the PRODUCTION settlement orchestrator
//      (src/settlement/orchestrator.ts, rlm.invoke in CONSEQUENTIAL_CAPABILITIES) -> SEA-Forge evidence -> settlement through the
//      DEDICATED receipt relay (SO_PEERCRED against a server running under a DISTINCT uid) AND the ledger proof under the pinned key
//   -> the recorded settlement -> the Workbench outbox carrying the verified receipt; replay preserves it;
//   -> a relay that dies after the commit is recovered by request id: one ledger settlement, one record, a second settle is a Replay.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { SeaForgeAuthority } from "@godspeedai/cognate-runtime-bun";
import { gatedTest, seaStackRequired } from "./support/bwrapGate.ts";
import { serviceUid, serviceUidMode } from "./support/serviceUid.ts";
import { seaForgeCall } from "./support/sea-forge-raw.ts";
import { startLiveCell, type LiveCell } from "./liveSettlement.ts";
import { configureDefaultRoutes, invoke, waitForAssignment, withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { EGRESS_PROTOCOL_VERSION } from "../src/capabilities/rlmGoverned.ts";
import { CONTAINED_SPAWN_CAPABILITY } from "../src/capabilities/containedProfileAuthority.ts";
import { recordWorkbenchEvents } from "../src/capabilities/settlement.ts";
import { governedSettlement, settlementStanding } from "../src/settlement/provenance.ts";
import { SETTLEMENT_EVIDENCE, SETTLEMENT_RECORDED, PROOF_DECLARED, workspaceRoot } from "../src/settlement/orchestrator.ts";
import { ReceiptExchangeError, requestReceipt } from "../src/settlement/receiptRelay.ts";
import { observationOutboxFor } from "../src/observations.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { buildRig, cases, childProvider, COMPARE_PROOF, compareProofArgv, egressGovernance, faultingRelay, jointPolicy, ledgerRows, meterEntries, packetFor, productionOrchestrator, proofScript, refreshWorkspace, relaySettings, responder, seaClient, verifyReport, type Report, type Rig } from "./support/joined118.ts";

const liveTest = gatedTest({ attestation: true, binaries: ["sea-forge", "realitytrace"] });
/** The production receipt path also needs the pinned `sea-forge` CLI (it contains `receipt-relay`). */
const relayTest = gatedTest({ attestation: true, binaries: ["sea-forge", "realitytrace", "sea-forge-cli"] });
/** The joined settlement needs a server under a distinct uid; without one (JOINED_SERVICE_UID_MODE unset) the same-uid refusal test below is what runs. */
const SERVICE_MODE = serviceUidMode();
const distinctTest: typeof relayTest = SERVICE_MODE ? relayTest
  : seaStackRequired() ? (((name: string, _fn: unknown, timeout?: number) => test(name, () => { throw new Error("a required run needs JOINED_SERVICE_UID_MODE (sudo-nobody or userns): the production receipt relay refuses a same-uid server"); }, timeout)) as unknown as typeof relayTest)
  : (test.skip as typeof relayTest);
/** SEA-Forge cep.rs CORROBORATED_FIELDS: the seven fields a packet item must carry exactly as RealityTrace recorded them. */
const CORROBORATED_FIELDS = ["evidence_id", "evidence_type", "question_ref", "representation_ref", "relevance", "reliability", "direction"] as const;
const REPO = join(import.meta.dir, "..");

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;
const SYSTEM = { actor: { id: "system", kind: "system" as const }, tenant: LOCAL_OPERATOR.tenant };
/** Local-only escape for a SEA-Forge binary that predates #142 S6 (SEA-Forge#243). CI never sets it; the CI job asserts so. */
const LEDGER_TRACE_REQUIRED = process.env.J118_LEDGER_TRACE !== "off";

interface Run { readonly assignmentId: string; readonly parentRunId: string; readonly childRunId: string; readonly events: StoredEvent[]; readonly childEvents: StoredEvent[] }

async function collect(t: ExpertTestApp, runId: string): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  for await (const e of t.app.runtime.service.events(LOCAL_OPERATOR, { runId })) out.push(e);
  return out;
}

/** Drive the deterministic recursive investigation: the fake parent model delegates once; the Child Run is the contained program. */
async function prepare(t: ExpertTestApp, rig: Rig): Promise<void> {
  await configureDefaultRoutes(t, { productManager: { providerId: "fd-model", baseURL: rig.upstream.baseURL, protocol: "openai-compatible", model: "pm-model" } });
  const current = (await t.state()).experts["product-manager"]!;
  await invoke(t, "expert.save", { expertId: "product-manager", name: current.name, specialization: current.definition.specialization, instructions: current.definition.instructions, tools: current.definition.tools, route: current.definition.route, budget: { contextTokens: 4096, maxOutputTokens: 400, maxCostUsd: 5, prices: rig.policy.prices } });
}

async function investigate(t: ExpertTestApp, name: string): Promise<Run> {
  // read-only: tools ["read"], no workspace-write mode; the child's only reach is the one metered host socket.
  cases[name] = [{ id: "c1", args: { purpose: "Investigate recursively", acceptance: ["Report"], contextRefs: ["assignment"], tools: ["read"], budget: { limit: 0.0081 } } }];
  const remote = createRemoteRuntimeService(connectTransport(t.app.url), () => devToken(LOCAL_OPERATOR));
  const started = await remote.invoke(LOCAL_OPERATOR, { capability: "team.converse", input: { teamId: "cognate-team", workspaceId: t.workspaceId, message: `CASE:${name}`, requestId: name, rlmProvider: "j118-child" } as unknown as Json, traceparent: TRACEPARENT }) as { assignmentId: string };
  const a = await waitForAssignment(t, started.assignmentId, (x) => !!x.handoff && !["queued", "running", "waiting"].includes(x.status), 120_000);
  const events = await collect(t, a.runId!);
  const admitted = events.find((e) => e.eventType === "rlm.admitted");
  const childRunId = String((admitted?.metadata as { childRunId?: string } | undefined)?.childRunId ?? "");
  expect(childRunId).not.toBe("");
  return { assignmentId: started.assignmentId, parentRunId: a.runId!, childRunId, events, childEvents: await collect(t, childRunId) };
}

const rowOf = (rows: Record<string, unknown>[], match: (r: Record<string, any>) => boolean): Record<string, any> => rows.find((r) => r.record_kind === "authority_decision" && match(r as Record<string, any>)) as Record<string, any>;
const operationOf = (row: Record<string, any>): string => String(row.payload.action_request.action.parameters.operation_id);
const traceOfRow = (row: Record<string, any>): string | undefined => row.payload.action_request?.action?.parameters?.trace_id;

// ---------------------------------------------------------------------------------------------------------------------

distinctTest("J-JOINED-118: committed allow before spawn, metered recursion, evidence, governed settlement through the dedicated receipt relay, outbox, replay, recovery", async () => {
  const CLI = process.env.SEA_FORGE_RECEIPT_BIN!;
  const SEAMS = process.env.SEA_FORGE_RECEIPT_SEAMS_BIN;
  if (!SEAMS || !existsSync(SEAMS)) throw new Error("SEA_FORGE_RECEIPT_SEAMS_BIN (a sea-forge CLI built with --features test-seams) is required for the receipt-recovery qualification");
  const service = serviceUid(SERVICE_MODE!);
  // Every acquisition below is fallible and sits inside the try: whatever was acquired is disposed, in reverse order, on any failure.
  const cleanups: (() => Promise<unknown>)[] = [];
  try {
    await mkdir(join(REPO, ".tmp/joined-proof"), { recursive: true });
    const pins = await mkdtemp(join(REPO, ".tmp/joined-proof/pin-"));
    cleanups.push(() => rm(pins, { recursive: true, force: true }));
    const rig = await buildRig(process.env.COGNATE_BWRAP_TEST_ATTESTATION!);
    cleanups.push(() => rig.stop());
    const cell: LiveCell = await startLiveCell("wb-j118", { policy: jointPolicy(rig.digest), service, ledgerSigning: true });
    cleanups.push(() => cell.stop());
    const { provider, log } = childProvider(rig);
    await withExpertApp(responder, async (t) => {
      await prepare(t, rig);
      // The proof the workspace is judged by is declared BEFORE the run (a later declaration cannot reach back); it is recorded exactly
      // as `workspace.proof.declare` records it, but not through that capability, so no second orchestrator races the explicit one below.
      await recordWorkbenchEvents(t.app.runtime.service, SYSTEM, [{ type: PROOF_DECLARED, payload: { workspaceId: t.workspaceId, argv: [...compareProofArgv], cwd: ".", timeoutS: 30, declaredBy: "joined-proof" } as unknown as Json }], `proof:${t.workspaceId}`);
      const run = await investigate(t, "j118");
      const rows = await ledgerRows(cell);
      const WORLD = cell.worldRef;

      // ---- criterion 1: the committed allow (X) and the profile-bound boundary allow (Y) precede the spawn --------------
      const invocation = run.events.find((e) => e.eventType === "run.invocation" && (e.metadata as { capability?: string }).capability === "rlm.invoke")!;
      const authority = (invocation.metadata as { decision: { allow: boolean; authority: { operationId: string; decisionEnvelopeId: string; worldRef: string; decisionRef: string } } }).decision;
      expect(authority.allow).toBe(true);
      const X = authority.authority;
      const rowX = rowOf(rows, (r) => operationOf(r) === X.operationId);
      expect(rowX.entry_ulid).toBe(X.decisionRef);                                  // the decision the run recorded IS the committed ledger row
      expect(rowX.payload.operation.resource_id).toBe("rlm.invoke");
      expect(rowX.payload.outcome).toBe("allow");
      expect(X.decisionEnvelopeId).toBe(`env-authority_decision-${X.operationId}`);

      const spawned = t.app.profileAuthorizations();
      expect(spawned).toHaveLength(1);                                              // exactly one contained launch, one authorization
      const Y = spawned[0]!;
      const rowY = rowOf(rows, (r) => r.entry_ulid === Y.decisionId);
      expect(rowY.payload.operation.resource_id).toBe(CONTAINED_SPAWN_CAPABILITY);
      expect(rowY.payload.outcome).toBe("allow");
      expect(JSON.stringify(rowY.payload.boundary_constraints)).toContain(rig.digest);   // the allow binds THE profile ...
      expect(Y.executionProfileDigest).toBe(rig.digest);                            // ... the host enforced (launch plan embeds it)
      expect(rowY.payload.action_request.context.run_id).toBe(run.childRunId);      // authorized for exactly this Child Run
      expect(Y.runId).toBe(run.childRunId);
      // ordering from ledger evidence: X committed before Y, Y committed before the sandbox ran anything.
      expect(rowX.append_ordinal).toBeLessThan(rowY.append_ordinal);
      expect(Date.parse(rowY.committed_at)).toBeLessThanOrEqual(Date.parse(Y.at));
      expect(log.invokes).toBe(1);
      expect(log.spawnRefusals).toEqual([]);
      const childReport = JSON.parse(log.lines[0]!) as { started: number; replies: { id: string; result?: unknown; denied?: boolean }[] };
      expect(Date.parse(rowY.committed_at)).toBeLessThanOrEqual(childReport.started * 1000);   // the child's own clock started after the commit
      expect(childReport.replies.map((r) => r.id)).toEqual(["r1", "r2"]);

      // ---- criterion 1: single destination and cumulative spend, from the METER (billing ledger), not the payload -------
      const meter = await meterEntries(t.app);
      expect(meter).toHaveLength(2);
      const egress = meter.map((m) => m.value.egress as Record<string, any>);
      expect(new Set(egress.map((e) => e.destination))).toEqual(new Set([rig.policy.destination]));   // ONE destination
      expect(rig.upstream.calls.map((c) => c.destination)).toEqual([rig.policy.destination, rig.policy.destination]);
      expect(new Set(egress.map((e) => e.operation)).size).toBe(1);                // one operation across the recursive requests
      expect(new Set(egress.map((e) => e.root.key)).size).toBe(1);
      expect(egress.every((e) => e.decisionRef === Y.decisionId && e.profileDigest === rig.digest)).toBe(true);   // metered under THE allow
      expect(meter.every((m) => m.value.status === "settled")).toBe(true);
      const bookedNanos = egress.reduce((sum, e) => sum + BigInt(e.bookedNanodollars), 0n);
      expect(bookedNanos).toBe(8_002_000n);                                         // 2 x (4000 input + 1 output tokens) at $1/M
      expect(bookedNanos).toBeLessThanOrEqual(BigInt(Math.round(egress[0]!.limitUsd * 1e9)));
      expect(JSON.stringify(childReport)).not.toMatch(/bookedNanodollars|costUsd/);   // the payload carries no spend
      expect(Math.min(...meter.map((m) => Date.parse(String(m.value.createdAt))))).toBeGreaterThanOrEqual(Date.parse(rowY.committed_at));

      // ---- same operation / decision / world / trace through every hop --------------------------------------------------
      const parentStarted = run.events.find((e) => e.eventType === "run.started")!;
      expect((parentStarted.metadata as { traceId?: string }).traceId).toBe(TRACE_ID);
      expect((invocation.metadata as { traceId?: string }).traceId).toBe(TRACE_ID);
      expect(X.worldRef).toBe(WORLD);
      expect(rowX.payload.action_request.action.parameters.world_ref).toBe(WORLD);
      expect(rowY.payload.action_request.action.parameters.world_ref).toBe(WORLD);
      if (LEDGER_TRACE_REQUIRED) {
        expect(traceOfRow(rowX)).toBe(TRACE_ID);                                    // SEA-Forge#243: the ledger alone joins the decision to the trace
        const envX = rows.find((r) => r.record_kind === "authority_decision_envelope" && (r.subject_refs as string[])[0] === X.operationId) as Record<string, any>;
        expect(envX.payload.extensions["godspeed.authority_decision"].trace_id).toBe(TRACE_ID);
      }
      const admittedMeta = run.events.find((e) => e.eventType === "rlm.admitted")!.metadata as { invocationId: string; parentRunId: string; childRunId: string };
      expect(admittedMeta.parentRunId).toBe(run.parentRunId);                       // Child Run lineage: parent -> child
      expect(egress[0]!.operation).toBe(`sha256:${createHash("sha256").update(admittedMeta.invocationId).digest("hex")}`);   // the meter's operation derives from the same invocation
      expect(egress[0]!.lineage).toContain(run.assignmentId);

      // ---- criterion 3/4: evidence bound to the operation, read-only, RealityTrace-derived ----------------------------
      const report: Report = {
        operationId: X.operationId, decisionRef: X.decisionRef, worldRef: WORLD, traceId: TRACE_ID,
        childRunId: run.childRunId, spawnDecisionRef: Y.decisionId, profileDigest: rig.digest,
        destination: rig.policy.destination, requests: meter.length, bookedNanodollars: bookedNanos.toString(),
      };
      const op = { operationId: X.operationId, decisionEnvelopeId: X.decisionEnvelopeId, worldRef: WORLD };
      const { verified } = await verifyReport(cell, cell.containmentConfig, "evidence-ok", report);
      expect(verified.exitCode).toBe(0);
      const sea = seaClient(cell);

      // negative (joined level), BEFORE the legitimate evidence: wrong lineage -- evidence for X that names another operation's decision
      const otherDecision = rows.filter((r) => r.record_kind === "authority_decision_envelope").map((r) => (r.payload as any).envelope_id as string).find((id) => id !== X.decisionEnvelopeId && id.includes("op-"))!;
      const wrongLineage = await sea.submitEvidence(packetFor({ ...op, decisionEnvelopeId: otherDecision }, verified));
      expect(wrongLineage.ok).toBe(false);
      // negative: an evidence item whose direction is flipped is contradicted by RealityTrace's own ledger
      const flipped = { ...(verified.row as any), evidence: { ...(verified.row as any).evidence, direction: (verified.row as any).evidence.direction === "supports" ? "contradicts" : "supports" } };
      const contradictory = await sea.submitEvidence(packetFor(op, { ...verified, row: flipped }));
      expect(contradictory.ok).toBe(false);
      // #118 criterion 2: the seven corroboration fields (SEA-Forge CORROBORATED_FIELDS), each asserted SEPARATELY. RealityTrace's own record
      // carries every one, and SEA-Forge refuses an item whose copy of that single field differs from what RealityTrace recorded.
      const recordedItem = (verified.row as any).evidence as Record<string, unknown>;
      for (const field of CORROBORATED_FIELDS) {
        expect(typeof recordedItem[field], `RealityTrace's record has ${field}`).toBe("string");
        const tampered = { ...(verified.row as any), evidence: { ...recordedItem, [field]: `${recordedItem[field]}-tampered` } };
        const refusedItem = await sea.submitEvidence(packetFor(op, { ...verified, row: tampered }));
        expect(refusedItem.ok, `a differing ${field} is refused`).toBe(false);
        if (field !== "evidence_id") expect(String((refusedItem as { error?: string }).error), field).toContain(field);
      }
      // none of the refusals settled anything: X is still unsettled
      const early = await sea.settle(X.operationId, WORLD);
      expect(early.ok === true && early.status === "settled").toBe(false);

      // ---- criterion 3 + #117: X settles through the PRODUCTION orchestrator and the dedicated receipt relay ----------------
      // The relay checks the server peer (SO_PEERCRED, a distinct uid) and the receipt's committed ledger proof is verified under the
      // gateway key pinned by the Workbench; the orchestrator never settles through the direct socket here.
      const workspace = (await workspaceRoot(t.app.runtime.service, SYSTEM, t.workspaceId))!;
      const expectedReport = {                                                       // what the run itself bound, from independent sources
        operationId: operationOf(rowX), decisionRef: rowX.entry_ulid, worldRef: rowX.payload.action_request.action.parameters.world_ref,
        traceId: LEDGER_TRACE_REQUIRED ? traceOfRow(rowX) : TRACE_ID, childRunId: rowY.payload.action_request.context.run_id,
        spawnDecisionRef: rowY.entry_ulid, profileDigest: rig.digest, destination: rig.policy.destination,
        requests: rig.upstream.calls.length, bookedNanodollars: "8002000",
      };
      await refreshWorkspace(workspace, { "report.json": `${JSON.stringify(report)}\n`, "expected.json": `${JSON.stringify(expectedReport)}\n` });
      const relay = relaySettings(cell, CLI, pins);
      const orchestrator = productionOrchestrator(t, cell, relay);
      await orchestrator.settleRun(run.parentRunId);
      const eventsOf = async (parentRunId: string, type: string) => {
        const out: StoredEvent[] = [];
        for await (const e of t.app.runtime.service.events(SYSTEM, { correlationId: `settlement:${parentRunId}` })) if (e.eventType === type) out.push(e);
        return out;
      };
      const evidenceEvents = await eventsOf(run.parentRunId, SETTLEMENT_EVIDENCE);
      expect(evidenceEvents).toHaveLength(1);
      expect((evidenceEvents[0]!.payload as { exitCode: number }).exitCode).toBe(0);   // RealityTrace ran the declared proof: the report matches
      const recorded = await eventsOf(run.parentRunId, SETTLEMENT_RECORDED);
      expect(recorded).toHaveLength(1);
      const rec = recorded[0]!.payload as Record<string, any>;
      expect(rec).toMatchObject({ operationId: X.operationId, capability: "rlm.invoke", status: "settled", final: true, settlementScope: "governed", worldRef: WORLD, decisionEnvelopeId: X.decisionEnvelopeId });
      expect(settlementStanding(rec)).toBe("receipt");                              // peer-verified relay receipt that re-verifies against the record
      const receipt = rec.receiptProjection as Record<string, any>;
      expect(Object.keys(receipt).sort()).toEqual(["authority_decision_ref", "envelope_id", "final", "issuer", "ledger_entry", "ledger_id", "operation_id", "payload_hash", "representation", "status", "subject_refs", "world_ref"]);
      expect(receipt).toMatchObject({ representation: "verified_projection", operation_id: X.operationId, subject_refs: ["cognate", X.operationId], world_ref: WORLD, authority_decision_ref: X.decisionEnvelopeId, issuer: "sea-forge-authority", status: "settled", final: true, ledger_id: "cognate-authority" });
      expect(receipt.ledger_entry).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(receipt.envelope_id.startsWith(`env-settlement_packet-${X.operationId}-`)).toBe(true);
      expect(rec.ledgerEntry).toBe(receipt.ledger_entry);
      expect(rec.receiptRef).toBe(receipt.ledger_entry);
      // the SEA ledger holds exactly one settlement entry for X, and it is the one the receipt names
      const settlementRowsOf = async (operationId: string) => (await ledgerRows(cell)).filter((r) => r.record_kind === "settlement_packet" && JSON.stringify((r as { subject_refs?: unknown }).subject_refs).includes(operationId));
      const receiptRows = await settlementRowsOf(X.operationId);
      expect(receiptRows).toHaveLength(1);
      expect(receiptRows[0]!.entry_ulid).toBe(receipt.ledger_entry);
      expect(receiptRows[0]!.payload_hash).toBe(receipt.payload_hash);
      expect(JSON.stringify(receiptRows[0])).toContain(WORLD);
      // producer: the ledger writer of the committed entry; issuer: the receipt's. Both are fixed by the commit, never by the caller.
      const producer = String((receiptRows[0] as any).writer_identity_ref);
      const issuer = String((receiptRows[0]!.payload as any).created_by);
      expect(issuer).toBe(receipt.issuer);
      expect(producer.length).toBeGreaterThan(0);

      // ---- criterion 3: observed through the Workbench outbox, carrying the verified receipt --------------------------------------
      const outbox = (await t.app.runtime.store.listOutbox({})).filter((i) => i.id === `observation:${recorded[0]!.eventId}`);
      expect(outbox).toHaveLength(1);
      const observed = (outbox[0]!.payload as { seaSettlementReceipt?: Record<string, unknown> }).seaSettlementReceipt;
      expect(observed).toEqual(receipt);                                            // identity, issuer and finality, as the relay delivered them
      // re-deriving the observation from the stored event (what a replay or a restart does) preserves the same receipt
      const rederived = observationOutboxFor(recorded[0]!)[0]!.payload as { seaSettlementReceipt?: Record<string, unknown> };
      expect(rederived.seaSettlementReceipt).toEqual(receipt);

      // ---- criterion 3: replay preserves receipt identity, producer, issuer and finality; nothing settles twice --------------------
      await orchestrator.settleRun(run.parentRunId);                                // the same run again
      await productionOrchestrator(t, cell, relay).sweep();                         // a restarted writer's boot sweep
      expect(await eventsOf(run.parentRunId, SETTLEMENT_RECORDED)).toHaveLength(1);
      expect(await settlementRowsOf(X.operationId)).toHaveLength(1);
      const again = new SeaForgeAuthority({ socketPath: cell.socket, actor: { actor_id: "cognate-service", role: "service" }, timeoutMs: 20_000, receiptRelay: { binaryPath: CLI, serverUid: cell.serverUid }, ledgerTrust: relay.ledgerTrust });
      const second = await again.settleReceipt(X.operationId, WORLD);               // a second settle is a REPLAY refusal, not a second receipt
      expect(second.ok).toBe(false);
      expect(String((second as { errorClass?: string }).errorClass)).toMatch(/replay/i);
      const replay = await sea.settle(X.operationId, WORLD);                        // the direct read of the same settlement: same entry, flagged replayed
      expect(replay.ok).toBe(true);
      if (!replay.ok) throw new Error("unreachable");
      expect(replay).toMatchObject({ status: "settled", final: true, ledgerEntry: receipt.ledger_entry, replayed: true });
      const afterRows = await settlementRowsOf(X.operationId);
      expect(afterRows.map((r) => [r.entry_ulid, r.payload_hash, (r as any).writer_identity_ref, (r.payload as any).created_by])).toEqual([[receipt.ledger_entry, receipt.payload_hash, producer, issuer]]);
      // ---- criterion 5 (joined level): more investigations, each its own operation, for the criteria negatives ---------------
      const another = async (name: string) => {
        const r = await investigate(t, name);
        const spawn = t.app.profileAuthorizations().find((a) => a.runId === r.childRunId)!;
        expect(spawn.decisionId).not.toBe(Y.decisionId);
        const inv = r.events.find((e) => e.eventType === "run.invocation" && (e.metadata as { capability?: string }).capability === "rlm.invoke")!;
        const auth = (inv.metadata as { decision: { authority: { operationId: string; decisionEnvelopeId: string; decisionRef: string } } }).decision.authority;
        expect(auth.operationId).not.toBe(X.operationId);
        const m = (await meterEntries(t.app)).filter((e) => (e.value.egress as { decisionRef: string }).decisionRef === spawn.decisionId);
        expect(m).toHaveLength(2);
        const observed = m.reduce((sum, e) => sum + BigInt((e.value.egress as { bookedNanodollars: string }).bookedNanodollars), 0n);
        const rep: Report = { ...report, operationId: auth.operationId, decisionRef: auth.decisionRef, childRunId: r.childRunId, spawnDecisionRef: spawn.decisionId, bookedNanodollars: observed.toString() };
        return { rep, parentRunId: r.parentRunId, op: { operationId: auth.operationId, decisionEnvelopeId: auth.decisionEnvelopeId, worldRef: WORLD } };
      };

      // changed criteria (1): evidence whose declared question is not the frozen criterion. SEA records it, but the injected
      // question has no supporting evidence, so the operation stays UNSETTLED and non-final -- it never settles successfully.
      // (Characterized, not a SEA defect: the frozen criterion `workbench-task-proof` is supported; the extra question is unresolved.)
      const b = await another("j118b");
      const vb = (await verifyReport(cell, cell.containmentConfig, "evidence-altered-question", b.rep)).verified;
      expect(vb.exitCode).toBe(0);
      const alteredPacket = packetFor(b.op, vb, { ...(vb.question as object), question_id: "q-changed-criteria" });
      expect((await sea.submitEvidence(alteredPacket)).ok).toBe(true);
      const unsettled = await sea.settle(b.op.operationId, WORLD);
      expect(unsettled.ok).toBe(true);
      if (!unsettled.ok) throw new Error("unreachable");
      expect(unsettled.status).toBe("unsettled");
      expect(unsettled.final).toBe(false);
      const unsettledQuestions = ((unsettled as unknown as { envelope: { extensions: Record<string, { question_epistemic: Record<string, string> }> } }).envelope.extensions["godspeed.settlement_packet"]!).question_epistemic;
      expect(unsettledQuestions).toEqual({ "q-changed-criteria": "unresolved", "workbench-task-proof": "supported" });

      // changed criteria (2): the criterion declared for the operation differs from what the meter booked, so RealityTrace's
      // read-only proof fails; the contradicting evidence is recorded and the operation can only be rejected.
      const c = await another("j118c");
      const changedCriteria = await verifyReport(cell, cell.containmentConfig, "evidence-changed", c.rep, proofScript({ ...c.rep, bookedNanodollars: "4001000" }));
      expect(changedCriteria.verified.exitCode).not.toBe(0);
      expect((await sea.submitEvidence(packetFor(c.op, changedCriteria.verified))).ok).toBe(true);
      const rejected = await sea.settle(c.op.operationId, WORLD);
      expect(rejected.ok).toBe(true);
      if (!rejected.ok) throw new Error("unreachable");
      expect(rejected.status).toBe("rejected");
      expect(rejected.final).toBe(true);
      // ---- #117 owner ruling 5: receipt recovery. The relay "crashes" AFTER SEA-Forge committed the settlement and BEFORE the receipt is
      // delivered (a test-seams CLI: SEA_FORGE_RELAY_TEST_FAULT=drop_before_delivery on the settle call only). The Workbench retrieves the
      // committed receipt by request id (Cognate recoverReceipt, the same peer- and proof-verified relay) -- it never settles again.
      const rc = await another("j118r");
      const recoverySource = { ...rc.rep, bookedNanodollars: rc.rep.bookedNanodollars };
      await refreshWorkspace(workspace, { "report.json": `${JSON.stringify(recoverySource)}\n`, "expected.json": `${JSON.stringify({ ...recoverySource, bookedNanodollars: "8002000" })}\n` });
      const fault = await faultingRelay(pins, SEAMS);
      const recovering = productionOrchestrator(t, cell, relaySettings(cell, fault.path, pins));
      await recovering.settleRun(rc.parentRunId);
      expect(await fault.calls()).toEqual(["settle-faulted", "recover"]);          // one execution (which died after the commit), one retrieval
      const recoveredEvents = await eventsOf(rc.parentRunId, SETTLEMENT_RECORDED);
      expect(recoveredEvents).toHaveLength(1);                                      // ingested exactly once
      const recovered = recoveredEvents[0]!.payload as Record<string, any>;
      expect(recovered).toMatchObject({ operationId: rc.op.operationId, capability: "rlm.invoke", status: "settled", final: true });
      expect(settlementStanding(recovered)).toBe("receipt");                        // recovered receipts stand on peer AND proof like any other
      const recoveredRows = await settlementRowsOf(rc.op.operationId);
      expect(recoveredRows).toHaveLength(1);                                        // the SEA ledger has ONE settlement entry for the operation
      expect(recoveredRows[0]!.entry_ulid).toBe(recovered.receiptProjection.ledger_entry);
      // D1': the proof the consumer receives covers the receipt attestation only: none of the settlement's evidence or criteria strings.
      const delivered = await fault.recoveredBytes();
      expect(delivered).toContain("\"proof\"");
      const settlementEvidence = (await eventsOf(rc.parentRunId, SETTLEMENT_EVIDENCE))[0]!.payload as Record<string, any>;
      for (const secret of ["workbench-task-proof", String(settlementEvidence.evidenceId), rig.digest, rig.policy.destination, JSON.stringify(settlementEvidence.question).slice(1, 40)]) {
        expect(delivered.includes(secret), `the proof must not contain ${secret.slice(0, 40)}`).toBe(false);
      }
      const attestations = (await ledgerRows(cell)).filter((r) => r.record_kind === "settlement_receipt" && JSON.stringify((r as { subject_refs?: unknown }).subject_refs).includes(rc.op.operationId));
      expect(attestations).toHaveLength(1);                                         // recovery appended nothing new
      await recovering.settleRun(rc.parentRunId);                                   // idempotent on (operation, ledger entry): a no-op
      await productionOrchestrator(t, cell, relaySettings(cell, fault.path, pins)).settleRun(rc.parentRunId);   // a restarted writer
      expect(await fault.calls()).toEqual(["settle-faulted", "recover"]);
      expect(await eventsOf(rc.parentRunId, SETTLEMENT_RECORDED)).toHaveLength(1);
      expect(await settlementRowsOf(rc.op.operationId)).toHaveLength(1);
      const retry = await again.settleReceipt(rc.op.operationId, WORLD);            // a second settle is still a Replay refusal
      expect(retry.ok).toBe(false);
      expect(String((retry as { errorClass?: string }).errorClass)).toMatch(/replay/i);
      expect(await settlementRowsOf(rc.op.operationId)).toHaveLength(1);

      // ---- criterion 6: qualification evidence (refs only; no prompts, payloads or secrets) ---------------------------------
      const serverBin = process.env.SEA_FORGE_SERVER_BIN!;
      const workbenchSha = process.env.GITHUB_SHA ?? Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: join(import.meta.dir, "..") }).stdout.toString().trim();
      const evidenceDir = join(import.meta.dir, "../.tmp/joined-proof");
      await mkdir(evidenceDir, { recursive: true });
      const evidenceRecord = {
        schema: "joined-proof-evidence/1", ticket: "GodSpeedAI/SEA-Forge#118", recordedAt: new Date().toISOString(),
        refs: {
          seaForgeServer: { path: serverBin, sha256: createHash("sha256").update(await readFile(serverBin)).digest("hex"), rev: /sea-forge-([0-9a-f]{40})/.exec(serverBin)?.[1] ?? process.env.SEA_FORGE_REV ?? null },
          cognatePackageVersion: (JSON.parse(await readFile(join(import.meta.dir, "../node_modules/@godspeedai/cognate-runtime-bun/package.json"), "utf8")) as { version: string }).version,
          workbenchSha,
        },
        operation: { operationId: X.operationId, decisionRef: X.decisionRef, decisionEnvelopeId: X.decisionEnvelopeId, worldRef: WORLD, traceId: TRACE_ID },
        spawn: { decisionRef: Y.decisionId, executionProfileDigest: rig.digest, childRunId: run.childRunId },
        meter: { requests: meter.length, destination: rig.policy.destination, bookedNanodollars: bookedNanos.toString() },
        settlement: { status: rec.status, final: rec.final, receiptLedgerEntry: receipt.ledger_entry, replayStable: true, path: "orchestrator+dedicated-relay", relayVerified: true, proofVerified: true, serviceUidMode: service.mode, serverUid: cell.serverUid, workbenchUid: process.getuid!(), producer, issuer },
        recovery: { operationId: rc.op.operationId, relayCalls: await fault.calls(), settlementEntries: recoveredRows.length, ingested: recoveredEvents.length },
        corroboratedFields: [...CORROBORATED_FIELDS],
        negatives: { wrongLineageRefused: true, contradictoryDirectionRefused: true, alteredQuestion: "unsettled/non-final", changedCriteria: "rejected/final" },
      };
      await writeFile(join(evidenceDir, `joined-proof-${workbenchSha.slice(0, 12)}.json`), `${JSON.stringify(evidenceRecord, null, 2)}\n`);
      console.log("J118-RECEIPT-ROWS", JSON.stringify(receiptRows.map((r) => ({ kind: r.record_kind, entry: r.entry_ulid, by: (r.payload as any)?.created_by, writer: (r as any).writer_identity_ref, status: (r.payload as any)?.extensions ? Object.keys((r.payload as any).extensions) : null }))));
      console.log("J118-SETTLED", JSON.stringify({ receipt, replay, producer, issuer, proof: proofScript(report).length }));
    }, { rlmProviders: [{ provider, label: "j118 child", portGovernance: egressGovernance(rig.policy.destination), egressProtocol: EGRESS_PROTOCOL_VERSION }], rlmContainedPort: (({ authorize: _a, ...rest }) => rest)(rig.config), executionPosture: "contained", externalAuthority: cell.externalAuthority });
  } finally { for (const dispose of cleanups.reverse()) await dispose().catch(() => {}); }
}, 900_000);

// ---------------------------------------------------------------------------------------------------------------------
// The production receipt path refuses a same-uid server: the relay verifies the server peer's uid and will not run when that uid is its own.
// This is the arrangement a developer host without a second uid has; it must be REFUSED, never quietly accepted as a receipt.

relayTest("J-JOINED-118: the dedicated receipt relay refuses a server that shares its uid", async () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  try {
    await mkdir(join(REPO, ".tmp"), { recursive: true });                                // before mkdtemp: the parent must exist
    const pins = await mkdtemp(join(REPO, ".tmp/joined-proof-pin-"));
    cleanups.push(() => rm(pins, { recursive: true, force: true }));
    const cell: LiveCell = await startLiveCell("wb-j118u", { ledgerSigning: true });      // a real server, under THIS process's uid
    cleanups.push(() => cell.stop());
    expect(cell.serverUid).toBe(process.getuid!());
    const operation = { operationId: "same-uid-refusal", decisionEnvelopeId: "env-authority_decision-same-uid-refusal", worldRef: cell.worldRef };
    const actor = { actor_id: "cognate-service", role: "service" };
    let failure: unknown;
    try { await requestReceipt({ bin: process.env.SEA_FORGE_RECEIPT_BIN!, socket: cell.socket, serverUid: cell.serverUid, ledgerTrust: { publishedPath: cell.ledgerTrustPath, pinPath: join(pins, "pin.json") } }, operation, actor, 15_000); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(ReceiptExchangeError);                         // no receipt, no standing
    const requestId = (failure as ReceiptExchangeError).requestId!;
    expect(requestId).toMatch(/^settle:same-uid-refusal:/);
    // the relay refused BEFORE connecting: SEA-Forge never saw the request
    expect(await seaForgeCall(cell.socket, { verb: "request_get_status", request_id: requestId, actor })).toMatchObject({ status: "unknown" });
    // and it says why, on its own stderr, when run directly
    const direct = Bun.spawnSync([process.env.SEA_FORGE_RECEIPT_BIN!, "receipt-relay", "--socket", cell.socket, "--server-uid", String(cell.serverUid)], { stdin: new TextEncoder().encode(`${JSON.stringify({ verb: "authority_settle_receipt", operation_id: "same-uid-refusal", request_id: requestId, actor })}\n`), env: {} });
    expect(direct.exitCode).not.toBe(0);
    expect(direct.stdout.toString()).toBe("");
    expect(direct.stderr.toString()).toContain("distinct");
  } finally { for (const dispose of cleanups.reverse()) await dispose().catch(() => {}); }
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// A denied profile never spawns: with no boundary rule for the profile (only the broad allow), the real SEA-Forge answers allow
// WITHOUT the profile binding, the host refuses, and nothing starts, nothing reaches the model endpoint, nothing is metered.

liveTest("J-JOINED-118: a launch without the profile-bound allow never spawns, never reaches the destination, is never metered", async () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  try {
    const rig = await buildRig(process.env.COGNATE_BWRAP_TEST_ATTESTATION!);
    cleanups.push(() => rig.stop());
    const cell: LiveCell = await startLiveCell("wb-j118d", { policy: jointPolicy(undefined) });
    cleanups.push(() => cell.stop());
    const { provider, log } = childProvider(rig);
    await withExpertApp(responder, async (t) => {
      await prepare(t, rig);
      await investigate(t, "j118-denied");
      expect(log.invokes).toBe(1);                                                  // the Child Run was admitted ...
      expect(log.spawnRefusals).toHaveLength(1);                                    // ... and the launch was refused
      expect(log.spawnRefusals[0]).toContain("rlm-profile-unauthorized");
      expect(log.lines).toEqual([]);                                                // the sandbox never ran
      expect(rig.upstream.calls).toEqual([]);                                       // nothing reached the destination
      expect(await meterEntries(t.app)).toEqual([]);                                // nothing metered
      expect(t.app.profileAuthorizations()).toEqual([]);                            // no authorization recorded
      const rows = await ledgerRows(cell);
      expect(rows.some((r) => r.record_kind === "authority_decision" && (r.payload as any).operation?.resource_id === CONTAINED_SPAWN_CAPABILITY && (r.payload as any).boundary_constraints && JSON.stringify((r.payload as any).boundary_constraints).includes(rig.digest))).toBe(false);
    }, { rlmProviders: [{ provider, label: "j118 child", portGovernance: egressGovernance(rig.policy.destination), egressProtocol: EGRESS_PROTOCOL_VERSION }], rlmContainedPort: (({ authorize: _a, ...rest }) => rest)(rig.config), executionPosture: "contained", externalAuthority: cell.externalAuthority });
  } finally { for (const dispose of cleanups.reverse()) await dispose().catch(() => {}); }
}, 600_000);

/* JOINED_GAPS (hops that do not exist on main; the rest above is real):
 *  - Settlement of an rlm.invoke operation is driven by this test through the governed primitives (RealityTrace verify ->
 *    SEA authority_evidence -> authority_settle); the production orchestrator only settles agent.coding tool.edit/bash/run_code
 *    (src/settlement/orchestrator.ts: CONSEQUENTIAL_CAPABILITIES, SETTLED_AGENT).
 *  - The receipt is the direct authority_settle receipt (peerVerified:false), NOT a relay-verified receipt: the dedicated-UID
 *    receipt relay needs a distinct-UID SEA server and the CLI with `receipt-relay` (scripts/test-receipt-peer.sh); not wired in CI.
 *  - The settlement record reaches the Workbench outbox via recordWorkbenchEvents (the real recording path), but no production
 *    code records settlement for a Child Run operation (same orchestrator gap).
 */
