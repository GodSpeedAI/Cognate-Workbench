// J-JOINED-118 (SEA-Forge#118 slice 2): ONE deterministic, read-only, recursive investigation joined end to end, as a required
// (zero-skip) run in CI. See test/support/joined118.ts for the real/stub inventory and the JOINED_GAPS block at the end of this file.
//
//   real SEA-Forge server (temp socket + temp ledger) over a real DomainForge snapshot / registered World Reference
//   -> governed `rlm.invoke` admission (a committed SEA-Forge allow, the operation X)
//   -> Child Run -> contained spawn bound to a committed SEA-Forge BOUNDARY allow for the exact enforced profile (Y)
//   -> REAL bubblewrap child -> two model requests through the host-metered egress path (one destination)
//   -> report -> RealityTrace evidence (read-only contained proof) -> SEA-Forge evidence + settlement of X
//   -> the Workbench's own recording path -> the Workbench outbox; replay preserves the receipt.
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { gatedTest } from "./support/bwrapGate.ts";
import { startLiveCell, type LiveCell } from "./liveSettlement.ts";
import { configureDefaultRoutes, invoke, waitForAssignment, withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { EGRESS_PROTOCOL_VERSION } from "../src/capabilities/rlmGoverned.ts";
import { CONTAINED_SPAWN_CAPABILITY } from "../src/capabilities/containedProfileAuthority.ts";
import { recordWorkbenchEvents } from "../src/capabilities/settlement.ts";
import { governedSettlement } from "../src/settlement/provenance.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { buildRig, cases, childProvider, egressGovernance, jointPolicy, ledgerRows, meterEntries, packetFor, proofScript, responder, seaClient, verifyReport, type Report, type Rig } from "./support/joined118.ts";

const liveTest = gatedTest({ attestation: true, binaries: ["sea-forge", "realitytrace"] });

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

liveTest("J-JOINED-118: committed allow before spawn, metered recursion, evidence, governed settlement, outbox, replay", async () => {
  const rig = await buildRig(process.env.COGNATE_BWRAP_TEST_ATTESTATION!);
  const cell: LiveCell = await startLiveCell("wb-j118", { policy: jointPolicy(rig.digest) });
  const { provider, log } = childProvider(rig);
  try {
    await withExpertApp(responder, async (t) => {
      await prepare(t, rig);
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
      // none of the refusals settled anything: X is still unsettled
      const early = await sea.settle(X.operationId, WORLD);
      expect(early.ok === true && early.status === "settled").toBe(false);

      // ---- criterion 3: the legitimate evidence settles X through the governed path ------------------------------------
      const accepted = await sea.submitEvidence(packetFor(op, verified));
      expect(accepted.ok).toBe(true);
      const settled = await sea.settle(X.operationId, WORLD);
      expect(settled.ok).toBe(true);
      if (!settled.ok) throw new Error("unreachable");
      expect(settled.status).toBe("settled");
      expect(settled.final).toBe(true);
      expect(settled.ledgerEntry).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

      // ---- criterion 4: through the Workbench outbox (the Workbench's own recording path) ------------------------------
      await recordWorkbenchEvents(t.app.runtime.service, SYSTEM, [{
        type: "workbench.settlement.recorded",
        payload: { operationId: X.operationId, capability: "rlm.invoke", status: settled.status, final: settled.final, ledgerEntry: settled.ledgerEntry, worldRef: WORLD, traceId: TRACE_ID, childRunId: run.childRunId, evidenceId: verified.evidenceId, ...governedSettlement(settled.ledgerEntry) } as unknown as Json,
      }], `settlement:${run.parentRunId}`);
      const recorded: StoredEvent[] = [];
      for await (const e of t.app.runtime.service.events(SYSTEM, { correlationId: `settlement:${run.parentRunId}` })) if (e.eventType === "workbench.settlement.recorded") recorded.push(e);
      expect(recorded).toHaveLength(1);
      const outbox = (await t.app.runtime.store.listOutbox({})).filter((i) => JSON.stringify(i).includes(recorded[0]!.eventId));
      expect(outbox.length).toBeGreaterThanOrEqual(1);                                // the settlement record rides the committed outbox
      expect(recorded[0]!.payload).toMatchObject({ operationId: X.operationId, status: "settled", final: true, ledgerEntry: settled.ledgerEntry, settlementScope: "governed", receiptRef: settled.ledgerEntry });

      // ---- criterion 3: replay preserves receipt identity, producer, issuer and finality -------------------------------
      const replay = await sea.settle(X.operationId, WORLD);
      expect(replay.ok).toBe(true);
      if (!replay.ok) throw new Error("unreachable");
      expect(replay).toMatchObject({ status: "settled", final: true, ledgerEntry: settled.ledgerEntry, replayed: true });
      const afterRows = await ledgerRows(cell);
      const receiptRows = afterRows.filter((r) => JSON.stringify((r as { subject_refs?: unknown }).subject_refs).includes(X.operationId) && /settlement/.test(String(r.record_kind)));
      expect(receiptRows.length).toBeGreaterThan(0);
      expect(receiptRows.map((r) => r.entry_ulid)).toContain(settled.ledgerEntry);
      for (const r of receiptRows) expect(JSON.stringify(r)).toContain(WORLD);
      const receiptRowsAgain = (await ledgerRows(cell)).filter((r) => JSON.stringify((r as { subject_refs?: unknown }).subject_refs).includes(X.operationId) && /settlement/.test(String(r.record_kind)));
      expect(receiptRowsAgain.map((r) => r.entry_ulid)).toEqual(receiptRows.map((r) => r.entry_ulid));   // replay appended no second receipt
      const issuer = new Set(receiptRows.map((r) => (r.payload as any)?.created_by ?? (r as any).writer_identity_ref));
      // ---- criterion 5 (joined level): changed criteria -- a SECOND investigation whose declared proof differs from what it observed ----
      const run2 = await investigate(t, "j118b");
      const spawn2 = t.app.profileAuthorizations().find((a) => a.runId === run2.childRunId)!;
      expect(spawn2.decisionId).not.toBe(Y.decisionId);
      const invocation2 = run2.events.find((e) => e.eventType === "run.invocation" && (e.metadata as { capability?: string }).capability === "rlm.invoke")!;
      const X2 = (invocation2.metadata as { decision: { authority: { operationId: string; decisionEnvelopeId: string; decisionRef: string } } }).decision.authority;
      expect(X2.operationId).not.toBe(X.operationId);
      const meter2 = (await meterEntries(t.app)).filter((m) => (m.value.egress as { decisionRef: string }).decisionRef === spawn2.decisionId);
      expect(meter2).toHaveLength(2);
      const observed2 = meter2.reduce((sum, m) => sum + BigInt((m.value.egress as { bookedNanodollars: string }).bookedNanodollars), 0n);
      const report2: Report = { ...report, operationId: X2.operationId, decisionRef: X2.decisionRef, childRunId: run2.childRunId, spawnDecisionRef: spawn2.decisionId, bookedNanodollars: observed2.toString() };
      const op2 = { operationId: X2.operationId, decisionEnvelopeId: X2.decisionEnvelopeId, worldRef: WORLD };
      // the criterion declared for this operation expected a smaller spend than the meter booked: RealityTrace's read-only proof fails.
      const changedCriteria = await verifyReport(cell, cell.containmentConfig, "evidence-changed", report2, proofScript({ ...report2, bookedNanodollars: "4001000" }));
      expect(changedCriteria.verified.exitCode).not.toBe(0);
      expect((await sea.submitEvidence(packetFor(op2, changedCriteria.verified))).ok).toBe(true);   // contradicting evidence is recorded, never hidden ...
      const rejected = await sea.settle(X2.operationId, WORLD);
      expect(rejected.ok).toBe(true);
      if (!rejected.ok) throw new Error("unreachable");
      expect(rejected.status).toBe("rejected");                                       // ... and it can never settle successfully
      expect(rejected.final).toBe(true);
      console.log("J118-RECEIPT-ROWS", JSON.stringify(receiptRows.map((r) => ({ kind: r.record_kind, entry: r.entry_ulid, by: (r.payload as any)?.created_by, writer: (r as any).writer_identity_ref, status: (r.payload as any)?.extensions ? Object.keys((r.payload as any).extensions) : null }))));
      console.log("J118-SETTLED", JSON.stringify({ settled, replay, issuer: [...issuer], proof: proofScript(report).length }));
    }, { rlmProviders: [{ provider, label: "j118 child", portGovernance: egressGovernance(rig.policy.destination), egressProtocol: EGRESS_PROTOCOL_VERSION }], rlmContainedPort: (({ authorize: _a, ...rest }) => rest)(rig.config), executionPosture: "contained", externalAuthority: cell.externalAuthority });
  } finally { await cell.stop(); await rig.stop(); }
}, 600_000);
