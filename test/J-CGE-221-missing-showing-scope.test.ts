// SEA-Forge#221 Lane B2: AC2 missing-showing journey + AC3 scope/idempotency legs, live on
// the supported backend (linux-bubblewrap), service/product-entry level (browser = Lane C).
//
// AC2: the ineligible showing comes from a real loss of isolation: the cell's launcher leaves the host
// network shared, so the network fact reads `refuted` and the showing is present but evidence-ineligible.
// (It used to come from an instrument that exited before its showing was read. Cognate 0.28.6 holds the
// instrument until it is read, so a short check is as eligible as any other.) SEA-Forge then records an explicit
// inconclusive decision with reason `missing_containment_showing` — required end state:
// measurement/attempt kept, reason recorded+visible, NO accepted decision, Task fold UNSETTLED,
// Conversation unsettled, why? names the missing containment showing specifically.
//
// AC3: (a) scope — after a qualified settlement (S1 recipe), a host byte change plus operator
// re-approval at a new material revision un-settles the current criterion (changed material
// does not inherit the settlement) while why? by the old attempt still names the earlier
// accepted decision bound to its original revision; (b) idempotency — settleRun replay and
// why-retry preserve exactly one logical decision, including across a server restart on the
// same home. AC6 labelling asserted where surfaces expose it (`settlementScope:"governed"` +
// `criterionBasis:"sea-decision"` runtime labels; structural stand-in refusal is Lane D).
//
// LIVE (gated): real SEA-Forge (pinned main) + real RealityTrace 0.6.0 + verified bwrap via
// startLiveCell({ provisionSigner: true }); skip=failure under COGNATE_REQUIRE_*=1. SQLite
// default store (R6).
import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readSurface } from "@godspeedai/cognate-ui-astryx";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { gitWorkspace, liveSettlementTest, startLiveCell, until, type LiveCell } from "./liveSettlement.ts";
import { bootAimock } from "./helpers.ts";
import { criterionSurface } from "../src/workbench/conversationProjection.ts";
import { writeJourneyManifest } from "./support/cge221Manifest.ts";
import type { TaskOutcomeRow } from "../src/workbench/outcomeProjection.ts";

const REV1_BYTES = '{"schemaVersion":1,"name":"sample"}\n';
const REV2_BYTES = '{"schemaVersion":2,"name":"sample"}\n';
const REV3_BYTES = '{"schemaVersion":3,"name":"sample"}\n';
const REV1_SHA = "68fcb1b937f93b023c3eed2dd42a39f2488b9b5040780c01a770084fb4f8e972";
const REV2_SHA = "15a230cb36af531a3599ca34a125cd98ad1107add9a2d9ac109f627add317254";
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const SCRIPT_PATH = join(import.meta.dir, "fixtures/cge221/config-migrate-verify.py");

type App = Awaited<ReturnType<typeof import("../src/server.ts").startServer>>;
type Client = ReturnType<typeof createClient>;

async function bootCellApp(cell: LiveCell, aimockPort: number, home: string): Promise<{ app: App; client: Client }> {
  const { startServer, LOCAL_OPERATOR: OP } = await import("../src/server.ts");
  const app = await startServer({
    devAuth: true, port: 0, home,
    containmentConfig: cell.containmentConfig,
    externalAuthority: cell.externalAuthority,
    realitytrace: cell.realitytrace,
  });
  const client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(OP)), caller: OP });
  try {
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimockPort}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });
  } catch (error) {
    // Ownership has not transferred yet: release both here so the caller's finally (which only
    // closes handles it received) cannot leak the started server.
    await client.close().catch(() => {});
    await app.stop().catch(() => {});
    throw error;
  }
  return { app, client };
}

async function setupTask(app: App, client: Client, workspaceId: string, title: string, description: string) {
  const { LOCAL_OPERATOR: OP } = await import("../src/server.ts");
  const { sessionId } = await client.invoke("session.create", { workspaceId, requestId: randomUUID() }) as { sessionId: string };
  await until(
    () => app.runtime.service.readProjection(OP, { name: "sessions" }).then((r) => r.rows.some((row) => row.key === sessionId)),
    Boolean, "session row folded", 30_000,
  );
  const { taskId } = await client.invoke("task.create", {
    title, workspaceId,
    contract: { acceptance: [{ id: "ac-1", kind: "test", description, required: true }] },
  }) as { taskId: string };
  await until(
    () => app.runtime.service.readProjection(OP, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}`)),
    Boolean, "task row folded", 30_000,
  );
  await client.invoke("session.task.bind", { sessionId, taskId });
  await until(
    () => app.runtime.service.readProjection(OP, { name: "session-task-bindings" }).then((r) => r.rows.some((row) => (row.value as { sessionId?: string; taskId?: string }).sessionId === sessionId && (row.value as { taskId?: string }).taskId === taskId)),
    Boolean, "session binding folded", 30_000,
  );
  return { sessionId, taskId };
}

async function approveCriterion(app: App, client: Client, taskId: string, instrument: Record<string, unknown>) {
  const { LOCAL_OPERATOR: OP } = await import("../src/server.ts");
  const before = (await app.runtime.service.readProjection(OP, { name: "workbench" })).rows
    .find((row) => row.key === `task/${taskId}`)?.value as { approvedCriterion?: { digest?: string } } | undefined;
  await client.invoke("task.criterion.approve", { taskId, requirementSource: "issue:test#221-b2", instrument } as never);
  const view = await until(
    () => app.runtime.service.readProjection(OP, { name: "workbench" }).then((r) => r.rows.find((row) => row.key === `task/${taskId}` && (row.value as { approvedCriterion?: { criterionId?: string; digest?: string } }).approvedCriterion?.criterionId === "crit:ac-1" && (row.value as { approvedCriterion?: { digest?: string } }).approvedCriterion?.digest !== before?.approvedCriterion?.digest)?.value as { approvedCriterion: Record<string, unknown> } | undefined),
    (v) => v !== undefined, "approved criterion folded (new revision)", 30_000,
  );
  return view!.approvedCriterion;
}

/** Start a run and drive it to completion, resolving any parked approval (bridge may present
 *  the consequential approval itself, in which case the run completes without parking). */
async function runToCompletion(app: App, client: Client, input: Record<string, unknown>): Promise<string> {
  const { LOCAL_OPERATOR: OP } = await import("../src/server.ts");
  const { runId } = await client.startRun("agent.coding", input as never, { idempotencyKey: randomUUID(), correlationId: `session:${(input as { sessionId: string }).sessionId}` });
  const deadline = Date.now() + 300_000;
  for (;;) {
    const status = await app.runtime.service.getRun(OP, { runId }).then((r) => r.status);
    if (status === "completed") return runId;
    if (status === "waiting") {
      const wait = (await app.runtime.service.listContinuations(OP, { runId, status: "OPEN" }))[0];
      if (wait) await client.invoke("governance.approval.resolve", { approvalId: (wait.condition as { approvalId: string }).approvalId, resolution: "approved" });
    }
    if (Date.now() > deadline) throw new Error(`run did not complete (status ${status})`);
    await Bun.sleep(200);
  }
}

async function settledStatus(client: Client, runId: string) {
  const statusOf = async () => client.invoke("settlement.status", { runId }) as Promise<{ operations: Record<string, any>[]; evidence: Record<string, any>[] }>;
  return until(statusOf, (s) => s.operations.length > 0 && s.operations.every((o) => o.final === true), "settlement recorded", 180_000);
}

async function outcomeRow(app: App, taskId: string): Promise<TaskOutcomeRow> {
  const { LOCAL_OPERATOR: OP } = await import("../src/server.ts");
  return (await app.runtime.service.readProjection(OP, { name: "task-outcomes" })).rows
    .find((row) => row.key === `outcome/task/${taskId}`)?.value as unknown as TaskOutcomeRow;
}

liveSettlementTest("#221 AC2 (live): an instrument run without network isolation yields explicit missing_containment_showing, unsettled everywhere", async () => {
  let cell: LiveCell | undefined;
  let app: App | undefined;
  let client: Client | undefined;
  const aimock = await bootAimock();
  try {
    cell = await startLiveCell("wb-cge221-ac2", { provisionSigner: true, launcherSharesHostNetwork: true });
    ({ app, client } = await bootCellApp(cell, aimock.port, join(cell.root, "home")));
    const dir = join(cell.root, "ws-marker");
    await gitWorkspace(dir, { "src/greet.ts": "export const greet = () => \"Hello\";\n", "marker.txt": "Hello\n" });
    const { workspaceId } = await client.invoke("workspace.contained.select", { path: dir }) as { workspaceId: string };
    const { sessionId, taskId } = await setupTask(app, client, workspaceId, "Marker task", "marker says Hello");
    await approveCriterion(app, client, taskId, {
      identity: "instrument:marker-check", revision: "rev-1", executable: "grep",
      controlledInputs: ["-q", "Hello", "marker.txt"],
      materialUnderTest: { identity: "material:marker.txt", revision: "rev-1" },
    });
    const runId = await runToCompletion(app, client, { sessionId, workspaceId, message: "[[scenario:edit]] change the greeting" });
    expect(await readFile(join(dir, "marker.txt"), "utf8")).toBe("Hello\n");

    const settled = await settledStatus(client, runId);
    const op = settled.operations[0]!;
    // AC6 runtime label: a real SEA decision record, never synthetic/local stand-ins.
    expect(op.settlementScope).toBe("governed");
    expect(op.criterionBasis).toBe("sea-decision");
    // Explicit missing-showing outcome from REAL SEA (not a refusal): inconclusive, no acceptance.
    expect(op.criterionDecision?.outcome).toBe("inconclusive");
    expect(op.criterionDecision?.reasons).toContain("missing_containment_showing");
    expect(typeof op.criterionDecision?.decision_id).toBe("string");
    expect(op.criterionDecision.attempt_id).toBe(`attempt-${runId}`);
    expect(op.criterionDecision.operation_receipts).toContain(op.operationId);
    // Measurement + attempt kept on the records.
    expect(op.attemptId).toBe(`attempt-${runId}`);
    expect(op.invocationId).toBe(runId);
    expect(typeof op.observationId).toBe("string");
    const finalEvidence = settled.evidence.filter((e) => e.path === "criterion").at(-1)!;
    expect(finalEvidence.exitCode).toBe(0);
    expect(finalEvidence.sxr?.qualified).toBe(true);
    expect(finalEvidence.sxr?.status).toBe("accepted");
    expect(finalEvidence.showingEligible).toBe(false);
    expect(typeof finalEvidence.showingId).toBe("string");
    expect(finalEvidence.showing.facts.filter((f: { result: string }) => f.result !== "shown").map((f: { property: string; result: string }) => `${f.property}:${f.result}`)).toEqual(["network:refuted"]);

    // Task fold UNSETTLED with the specific exit reason.
    const row = await until(
      () => outcomeRow(app!, taskId).catch(() => undefined as unknown as TaskOutcomeRow),
      (r) => r?.criteria?.some((c) => c.criterionId === "ac-1" && c.exit?.kind === "Inconclusive") ?? false,
      "inconclusive exit folded", 60_000,
    );
    const criterion = row.criteria.find((c) => c.criterionId === "ac-1")!;
    expect(criterion.settled).toBe(false);
    expect(criterion.exit?.kind).toBe("Inconclusive");
    expect(criterion.exit?.reason ?? "").toContain("missing_containment_showing");

    // Conversation shows unsettled (never settled) with the reason named.
    const envelope = criterionSurface({ taskId, criterion, ...(row.approvedCriterion ? { approvedCriterion: row.approvedCriterion } : {}) });
    const callout = envelope.blocks.find((b) => b.kind === "callout");
    const calloutText = callout && "text" in callout ? callout.text : "";
    expect(calloutText).toContain("missing_containment_showing");
    expect(calloutText.toLowerCase()).not.toContain("criterion ac-1 settled");
    const kv = envelope.blocks.find((b) => b.kind === "keyValues") as { entries: { key: string; value?: string }[] } | undefined;
    expect(kv?.entries.find((e) => e.key === "settled")?.value).toBe("false");
    expect(readSurface(envelope).status).toBe("ok");

    // why? explains the missing containment showing specifically (not a generic refusal).
    const why = await client.invoke("evidence.why", {
      lookupId: `lookup-cge221-ac2-${randomUUID().slice(0, 8)}`, taskId, criterionId: "ac-1",
      attemptId: op.attemptId, invocationId: runId, observationId: op.observationId,
      operationId: op.operationId, sessionId,
    }) as Record<string, any>;
    const result = why.result as Record<string, any>;
    expect(result).toBeTruthy();
    expect(result.settled).toBe(false);
    expect(result.outcome).toBe("inconclusive");
    expect(result.unsettledReason ?? "").toContain("missing_containment_showing");
    expect(result.showingId).toBe(op.showingId);
    expect(result.evidenceEligible).toBe(false);
    expect(result.observationId).toBe(op.observationId);
    // AC5: runtime manifest for the missing-showing journey (inconclusive is its valid outcome).
    const { manifest } = writeJourneyManifest({
      journey: "missing-showing", leg: "service", fixtureId: "marker",
      materialIdentity: "material:marker.txt", materialRevision: "rev-1",
      runId, attemptId: op.attemptId, invocationId: runId,
      operationIds: op.criterionDecision.operation_receipts,
      observationId: op.observationId, showingId: op.showingId,
      decisionId: op.criterionDecision.decision_id, receiptRef: op.receiptRef ?? null,
      outcome: "inconclusive", reasons: op.criterionDecision.reasons ?? [],
      criterionBasis: op.criterionBasis,
      evidence: { attemptId: finalEvidence.attemptId, invocationId: finalEvidence.invocationId, observationId: finalEvidence.observationId, qualified: finalEvidence.sxr.qualified, signatureStatus: finalEvidence.sxr.signatureStatus, anchorStatus: finalEvidence.sxr.anchor?.status ?? null },
      repoId: finalEvidence.sxr.repoId, showingEligible: false,
    });
    expect(manifest.journey.outcome).toBe("inconclusive");
  } finally {
    await client?.close().catch(() => {});
    await app?.stop().catch(() => {});
    await aimock.stop();
    await cell?.stop();
  }
}, 600_000);

liveSettlementTest("#221 AC3 (live): qualified settlement scopes to its revision; replays preserve one logical decision", async () => {
  let cell: LiveCell | undefined;
  let app: App | undefined;
  let client: Client | undefined;
  const aimock = await bootAimock();
  try {
    cell = await startLiveCell("wb-cge221-ac3", { provisionSigner: true });
    const home = join(cell.root, "home");
    ({ app, client } = await bootCellApp(cell, aimock.port, home));
    const script = (await readFile(SCRIPT_PATH, "utf8")).trim();
    const dir = join(cell.root, "ws-scope");
    await gitWorkspace(dir, { "config.json": REV1_BYTES });
    expect(sha256(await readFile(join(dir, "config.json"), "utf8"))).toBe(REV1_SHA);
    const { workspaceId } = await client.invoke("workspace.contained.select", { path: dir }) as { workspaceId: string };
    const { sessionId, taskId } = await setupTask(app, client, workspaceId, "Migrate config (scope)", "config.json schemaVersion integer 2 and name sample");
    const instrument = (materialRevision: string) => ({
      identity: "instrument:config-migrate-check", revision: "rev-1",
      executable: "python3", controlledInputs: ["-c", script],
      materialUnderTest: { identity: "material:config.json", revision: materialRevision },
    });
    await approveCriterion(app, client, taskId, instrument("rev-2-edited"));
    const runId = await runToCompletion(app, client, { sessionId, workspaceId, message: "[[scenario:config-migrate]] migrate config.json schemaVersion 1 to 2" });
    expect(sha256(await readFile(join(dir, "config.json"), "utf8"))).toBe(REV2_SHA);

    const settled = await settledStatus(client, runId);
    const op = settled.operations[0]!;
    expect(op.settlementScope).toBe("governed");
    expect(op.criterionBasis).toBe("sea-decision");
    expect(op.criterionDecision?.outcome).toBe("accepted");
    const decisionId = op.criterionDecision.decision_id as string;
    expect(typeof decisionId).toBe("string");
    expect(op.materialUnderTest).toEqual({ identity: "material:config.json", revision: "rev-2-edited" });
    const whyLookup = (lookupId: string) => client!.invoke("evidence.why", {
      lookupId, taskId, criterionId: "ac-1",
      attemptId: op.attemptId, invocationId: runId, observationId: op.observationId,
      operationId: op.operationId, sessionId,
    }) as Promise<Record<string, any>>;
    const whyBefore = await whyLookup(`lookup-cge221-ac3-before-${randomUUID().slice(0, 8)}`);
    expect((whyBefore.result as Record<string, any>).settled).toBe(true);
    expect((whyBefore.result as Record<string, any>).outcome).toBe("accepted");
    expect((whyBefore.result as Record<string, any>).material).toEqual({ identity: "material:config.json", revision: "rev-2-edited" });
    writeJourneyManifest({
      journey: "qualified", leg: "service", fixtureId: "config-migrate",
      materialIdentity: "material:config.json", materialRevision: "rev-2-edited",
      runId, attemptId: op.attemptId, invocationId: runId,
      operationIds: op.criterionDecision.operation_receipts,
      observationId: op.observationId, showingId: op.showingId,
      decisionId, receiptRef: op.receiptRef ?? null,
      outcome: "accepted", reasons: op.criterionDecision.reasons ?? [],
      criterionBasis: op.criterionBasis,
      evidence: (() => { const row = settled.evidence.filter((e) => e.path === "criterion").at(-1)!; return { attemptId: row.attemptId, invocationId: row.invocationId, observationId: row.observationId, qualified: row.sxr.qualified, signatureStatus: row.sxr.signatureStatus, anchorStatus: row.sxr.anchor?.status ?? null }; })(),
      repoId: (settled.evidence.filter((e) => e.path === "criterion").at(-1)!.sxr.repoId as string), showingEligible: true,
    });

    // (b) Replay before any change: settleRun again + why retry preserve one logical decision.
    const evidenceCount = settled.evidence.length;
    await app.settlement!.settleRun(runId);
    const again = await settledStatus(client, runId);
    expect(again.evidence.length).toBe(evidenceCount);
    expect(new Set(again.operations.map((o) => o.criterionDecision?.decision_id).filter(Boolean))).toEqual(new Set([decisionId]));
    const retryLookupId = `lookup-cge221-ac3-retry-${randomUUID().slice(0, 8)}`;
    const why1 = await whyLookup(retryLookupId);
    const why2 = await whyLookup(retryLookupId);
    expect(why1.duplicate).toBeUndefined();
    expect(why2.duplicate).toBe(true);
    // Deep equality, not stringify: the duplicate lookup re-reads the stored record, whose
    // key order is storage order (CI) rather than the live result's insertion order (local).
    expect(why2.result).toEqual(why1.result);

    // (a) Host byte change alone: declared-revision binding (R2) still names rev-2-edited.
    await writeFile(join(dir, "config.json"), REV3_BYTES);
    expect(sha256(await readFile(join(dir, "config.json"), "utf8"))).not.toBe(REV2_SHA);
    const rowAfterEdit = await outcomeRow(app, taskId);
    const critAfterEdit = rowAfterEdit.criteria.find((c) => c.criterionId === "ac-1")!;
    expect(critAfterEdit.settled).toBe(true);
    expect(critAfterEdit.basis.material?.revision).toBe("rev-2-edited");

    // Reopen by re-approval at the changed material revision: current criterion un-settles.
    await approveCriterion(app, client, taskId, instrument("rev-3-changed"));
    const rowReapproved = await until(
      () => outcomeRow(app!, taskId).catch(() => undefined as unknown as TaskOutcomeRow),
      (r) => r?.criteria?.some((c) => c.criterionId === "ac-1" && c.settled === false && (r.approvedCriterion?.materialUnderTest?.revision === "rev-3-changed")) ?? false,
      "re-approved revision unsettled in fold", 60_000,
    );
    const critReapproved = rowReapproved.criteria.find((c) => c.criterionId === "ac-1")!;
    expect(critReapproved.settled).toBe(false);
    const envelopeReapproved = criterionSurface({ taskId, criterion: critReapproved, ...(rowReapproved.approvedCriterion ? { approvedCriterion: rowReapproved.approvedCriterion } : {}) });
    const calloutReapproved = envelopeReapproved.blocks.find((b) => b.kind === "callout");
    const calloutText = calloutReapproved && "text" in calloutReapproved ? calloutReapproved.text : "";
    expect(calloutText.toLowerCase()).not.toContain("criterion ac-1 settled");

    // Earlier decision stays bound to its original revision (why? by old attempt ids).
    const whyOld = await whyLookup(`lookup-cge221-ac3-old-${randomUUID().slice(0, 8)}`);
    const oldResult = whyOld.result as Record<string, any>;
    expect(oldResult.outcome).toBe("accepted");
    expect(oldResult.material).toEqual({ identity: "material:config.json", revision: "rev-2-edited" });
    expect(oldResult.observationId).toBe(op.observationId);
    expect(typeof oldResult.receiptRef).toBe("string");

    // Restart on the same home: old decision still resolves, current revision still unsettled,
    // and the boot sweep adds no second logical decision or evidence record.
    await client.close().catch(() => {});
    await app.stop().catch(() => {});
    ({ app, client } = await bootCellApp(cell, aimock.port, home));
    // The boot sweep must have finished listing/settling ended runs before the idempotency
    // snapshot below — persisted final operations alone would pass before the sweep ran.
    await app.settlement!.sweepComplete;
    const afterRestartStatus = await settledStatus(client, runId);
    expect(afterRestartStatus.evidence.length).toBe(evidenceCount);
    expect(new Set(afterRestartStatus.operations.map((o) => o.criterionDecision?.decision_id).filter(Boolean))).toEqual(new Set([decisionId]));
    const rowRestarted = await outcomeRow(app, taskId);
    expect(rowRestarted.criteria.find((c) => c.criterionId === "ac-1")?.settled).toBe(false);
    const whyRestarted = await whyLookup(`lookup-cge221-ac3-restart-${randomUUID().slice(0, 8)}`);
    expect((whyRestarted.result as Record<string, any>).outcome).toBe("accepted");
    expect((whyRestarted.result as Record<string, any>).material).toEqual({ identity: "material:config.json", revision: "rev-2-edited" });
  } finally {
    await client?.close().catch(() => {});
    await app?.stop().catch(() => {});
    await aimock.stop();
    await cell?.stop();
  }
}, 600_000);
