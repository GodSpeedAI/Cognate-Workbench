// SEA-Forge#221 Lane A S1: the qualified live journey on the supported backend
// (linux-bubblewrap), at service/product-entry level (Lane A scope per R4; the real-browser
// leg is Lane C). One standalone Task (no case) migrates config.json schemaVersion 1 -> 2:
//
//   approve python3 criterion -> run Task (aimock config-migrate) -> anchor/ingest signed
//   observation -> corroborated packet -> SEA-Forge criterion decision -> settlement fold ->
//   Conversation/why surfaces asserted at service level -> replay preserves one decision.
//
// Fixture bytes: rev-1 `{"schemaVersion":1,"name":"sample"}\n` (sha256 68fcb1b9...84fb4f8e972)
// migrated to rev-2 `{"schemaVersion":2,"name":"sample"}\n` (sha256 15a230cb...317254) — the
// #203 measured-material vectors (R2: file-byte shas are fixture-check assertions asserted here
// and in the ungated checks below; settlement binds the declared revision per #215).
// Instrument (R7): the frozen script in test/fixtures/cge221/config-migrate-verify.py, outside
// the editable workspace; the approval pins its exact bytes as `python3 -c <script>` argv, it
// runs contained read-only, asserts parsed content (JSON parses, schemaVersion integer === 2,
// name === "sample"), and prints the produced file's sha256 as its check output.
//
// LIVE (gated): real SEA-Forge (pinned main rev) + real RealityTrace 0.6.0 + verified bwrap via
// startLiveCell({ provisionSigner: true }). NOT_RUN (skipped) without the stack env; FAILS
// instead of skipping under COGNATE_REQUIRE_SEA_STACK=1 / COGNATE_REQUIRE_BWRAP=1 — no silent
// skip when the prerequisites are available. SQLite default store (R6; no pg0 requirement).
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSurface } from "@godspeedai/cognate-ui-astryx";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { gitWorkspace, liveSettlementTest, startLiveCell, until } from "./liveSettlement.ts";
import { bootAimock } from "./helpers.ts";
import { criterionSurface } from "../src/workbench/conversationProjection.ts";
import { writeJourneyManifest } from "./support/cge221Manifest.ts";
import type { TaskOutcomeRow } from "../src/workbench/outcomeProjection.ts";

const REV1_BYTES = '{"schemaVersion":1,"name":"sample"}\n';
const REV2_BYTES = '{"schemaVersion":2,"name":"sample"}\n';
const REV1_SHA = "68fcb1b937f93b023c3eed2dd42a39f2488b9b5040780c01a770084fb4f8e972";
const REV2_SHA = "15a230cb36af531a3599ca34a125cd98ad1107add9a2d9ac109f627add317254";
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const SCRIPT_PATH = join(import.meta.dir, "fixtures/cge221/config-migrate-verify.py");

describe("#221 S1 fixture vectors + frozen instrument (ungated)", () => {
  test("rev-1/rev-2 bytes hash to the #203 measured-material shas", () => {
    expect(sha256(REV1_BYTES)).toBe(REV1_SHA);
    expect(sha256(REV2_BYTES)).toBe(REV2_SHA);
    expect(JSON.parse(REV1_BYTES)).toEqual({ schemaVersion: 1, name: "sample" });
    expect(JSON.parse(REV2_BYTES)).toEqual({ schemaVersion: 2, name: "sample" });
  });

  test("frozen instrument asserts parsed content and prints the file sha (rev-1 fails, rev-2 passes)", async () => {
    const script = (await readFile(SCRIPT_PATH, "utf8")).trim();
    // The approval carries the script as one argv entry: single-line, no control characters.
    expect(script).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(script.length).toBeLessThanOrEqual(4096);
    const dir = await mkdtemp(join(tmpdir(), "cge221-instrument-"));
    try {
      for (const [bytes, expectedExit, expectedSha] of [
        [REV1_BYTES, 1, REV1_SHA],
        [REV2_BYTES, 0, REV2_SHA],
      ] as const) {
        await writeFile(join(dir, "config.json"), bytes);
        const proc = Bun.spawnSync(["python3", "-c", script], { cwd: dir });
        expect(proc.exitCode).toBe(expectedExit);
        expect(proc.stdout.toString("utf8").trim()).toBe(expectedSha);
      }
      // Parsed-content strictness: a string "2" is not the integer 2.
      await writeFile(join(dir, "config.json"), '{"schemaVersion":"2","name":"sample"}\n');
      expect(Bun.spawnSync(["python3", "-c", script], { cwd: dir }).exitCode).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("aimock config-migrate scenario reads then edits schemaVersion 1 -> 2", async () => {
    const fixtures = JSON.parse(await readFile(join(import.meta.dir, "../fixtures/aimock/fixtures.json"), "utf8")) as {
      fixtures: { match: Record<string, unknown>; response: { toolCalls?: { id: string; name: string; arguments: string }[] } }[];
    };
    const leg1 = fixtures.fixtures.find((f) => f.match.userMessage === "[[scenario:config-migrate]]");
    expect(leg1?.response.toolCalls?.[0]).toMatchObject({ id: "call_cfgmig_read_1", name: "read" });
    const leg2 = fixtures.fixtures.find((f) => f.match.toolCallId === "call_cfgmig_read_1");
    const edit = leg2?.response.toolCalls?.[0];
    expect(edit).toMatchObject({ id: "call_cfgmig_edit_1", name: "edit" });
    expect(JSON.parse(edit!.arguments)).toMatchObject({
      file_path: "config.json",
      old_string: '"schemaVersion":1',
      new_string: '"schemaVersion":2',
    });
    expect(fixtures.fixtures.some((f) => f.match.toolCallId === "call_cfgmig_edit_1")).toBe(true);
  });
});

liveSettlementTest("#221 S1 (live): qualified config-migration journey settles on SEA-Forge's accepted criterion decision", async () => {
  let cell: Awaited<ReturnType<typeof startLiveCell>> | undefined;
  let app: Awaited<ReturnType<typeof import("../src/server.ts").startServer>> | undefined;
  let client: ReturnType<typeof createClient> | undefined;
  const aimock = await bootAimock();
  try {
    cell = await startLiveCell("wb-cge221", { provisionSigner: true });
    expect(cell.signer?.keyId).toBeTruthy();
    const script = (await readFile(SCRIPT_PATH, "utf8")).trim();
    const home = join(cell.root, "home");
    const { startServer, LOCAL_OPERATOR: OP } = await import("../src/server.ts");
    app = await startServer({
      devAuth: true, port: 0, home,
      containmentConfig: cell.containmentConfig,
      externalAuthority: cell.externalAuthority,
      realitytrace: cell.realitytrace,
    });
    client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(OP)), caller: OP });
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });

    // Fixture workspace: rev-1 bytes exactly (host-side sha asserted before the run).
    const dir = join(cell.root, "ws-cfg");
    await gitWorkspace(dir, { "config.json": REV1_BYTES });
    expect(sha256(await readFile(join(dir, "config.json"), "utf8"))).toBe(REV1_SHA);

    const { workspaceId } = await client.invoke("workspace.contained.select", { path: dir }) as { workspaceId: string };
    const { sessionId } = await client.invoke("session.create", { workspaceId, requestId: randomUUID() }) as { sessionId: string };
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "sessions" }).then((r) => r.rows.some((row) => row.key === sessionId)),
      Boolean, "session row folded", 30_000,
    );
    const { taskId } = await client.invoke("task.create", {
      title: "Migrate config.json to schemaVersion 2", workspaceId,
      contract: { acceptance: [{ id: "ac-1", kind: "test", description: "config.json parses with schemaVersion integer 2 and name sample", required: true }] },
    }) as { taskId: string };
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}`)),
      Boolean, "task row folded", 30_000,
    );
    await client.invoke("session.task.bind", { sessionId, taskId });
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "session-task-bindings" }).then((r) => r.rows.some((row) => (row.value as { sessionId?: string; taskId?: string }).sessionId === sessionId && (row.value as { taskId?: string }).taskId === taskId)),
      Boolean, "session binding folded", 30_000,
    );
    // Approve the frozen instrument: python3 -c <script>, material pinned at rev-2-edited (R2).
    await client.invoke("task.criterion.approve", {
      taskId, requirementSource: "issue:test#221-live",
      instrument: {
        identity: "instrument:config-migrate-check", revision: "rev-1",
        executable: "python3", controlledInputs: ["-c", script],
        materialUnderTest: { identity: "material:config.json", revision: "rev-2-edited" },
      },
    });
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}` && (row.value as { approvedCriterion?: { criterionId?: string } }).approvedCriterion?.criterionId === "crit:ac-1")),
      Boolean, "approved criterion folded", 30_000,
    );

    const { runId } = await client.startRun("agent.coding", { sessionId, workspaceId, message: "[[scenario:config-migrate]] migrate config.json schemaVersion 1 to 2" } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` });
    // The edit may park for SEA approval (policy) unless the admission bridge presents first;
    // resolve any continuation that appears, until the run completes.
    const deadline = Date.now() + 300_000;
    for (;;) {
      const status = await app.runtime.service.getRun(OP, { runId }).then((r) => r.status);
      if (status === "completed") break;
      if (status === "waiting") {
        const wait = (await app.runtime.service.listContinuations(OP, { runId, status: "OPEN" }))[0];
        if (wait) await client.invoke("governance.approval.resolve", { approvalId: (wait.condition as { approvalId: string }).approvalId, resolution: "approved" });
      }
      if (Date.now() > deadline) throw new Error(`run did not complete (status ${status})`);
      await Bun.sleep(200);
    }

    // Produced file: exact rev-2 bytes (host-side fixture-check assertion, R2).
    const produced = await readFile(join(dir, "config.json"), "utf8");
    expect(sha256(produced)).toBe(REV2_SHA);
    expect(JSON.parse(produced)).toEqual({ schemaVersion: 2, name: "sample" });

    const statusOf = async () => client!.invoke("settlement.status", { runId }) as Promise<{ operations: Record<string, any>[]; evidence: Record<string, any>[] }>;
    const settled = await until(statusOf, (s) => s.operations.length > 0 && s.operations.every((o) => o.final === true), "criterion settlement recorded", 180_000);
    const op = settled.operations[0]!;

    // Qualified assertions (AC1): SEA accepted, bound to this attempt's receipts.
    expect(op.criterionBasis).toBe("sea-decision");
    expect(op.criterionDecision?.outcome).toBe("accepted");
    expect(typeof op.criterionDecision?.decision_id).toBe("string");
    expect(op.criterionDecision.decision_id.length).toBeGreaterThan(0);
    expect(op.criterionDecision.attempt_id).toBe(`attempt-${runId}`);
    expect(op.criterionDecision.operation_receipts).toContain(op.operationId);
    expect(op.attemptId).toBe(`attempt-${runId}`);
    expect(op.invocationId).toBe(runId);
    expect(typeof op.observationId).toBe("string");
    expect(op.materialUnderTest).toEqual({ identity: "material:config.json", revision: "rev-2-edited" });

    // Observation trusted + qualified, linking the verifier showing.
    const critEvidence = settled.evidence.filter((e) => e.path === "criterion");
    expect(critEvidence.length).toBeGreaterThan(0);
    const finalEvidence = critEvidence.at(-1)!;
    expect(finalEvidence.sxr?.qualified).toBe(true);
    expect(finalEvidence.sxr?.status).toBe("accepted");
    expect(finalEvidence.sxr?.signatureStatus).toBe("verified");
    expect(finalEvidence.sxr?.signed).toBe(true);
    expect(typeof finalEvidence.sxr?.repoId).toBe("string");
    expect(finalEvidence.sxr?.anchor?.status).toBe("anchored");
    expect(finalEvidence.exitCode).toBe(0);
    // The recorded evidence row is this settled observation's measurement, and its recorded
    // verifier output is the instrument's stdout for the migrated file: the printed rev-2
    // sha256 plus print's newline, hashed by the orchestrator at record time.
    expect(finalEvidence.observationId).toBe(op.observationId);
    expect(finalEvidence.outputSha256).toBe(sha256(`${REV2_SHA}\n`));
    expect(finalEvidence.showingEligible).toBe(true);
    expect(typeof finalEvidence.showingId).toBe("string");
    expect(op.showingId).toBe(finalEvidence.showingId);

    // Conversation surface settled (service level): fold row + /2 envelope + pinned refs.
    const outcomeRow = (await until(
      () => app!.runtime.service.readProjection(OP, { name: "task-outcomes" }).then((r) => r.rows.find((row) => row.key === `outcome/task/${taskId}`)?.value as TaskOutcomeRow | undefined),
      (row) => row?.criteria?.some((c) => c.criterionId === "ac-1" && c.settled === true) ?? false,
      "criterion settled in outcome fold", 60_000,
    ))!;
    const criterion = outcomeRow.criteria.find((c) => c.criterionId === "ac-1")!;
    expect(criterion.settled).toBe(true);
    expect(criterion.basis.attemptId).toBe(`attempt-${runId}`);
    expect(criterion.basis.observationId).toBe(op.observationId);
    const envelope = criterionSurface({ taskId, criterion, ...(outcomeRow.approvedCriterion ? { approvedCriterion: outcomeRow.approvedCriterion } : {}) });
    const callout = envelope.blocks.find((b) => b.kind === "callout");
    expect(callout && "text" in callout ? callout.text : "").toMatch(/settled/);
    expect(envelope.references.map((r) => r.id)).toContain(`observation:${op.observationId}`);
    expect(readSurface(envelope).status).toBe("ok");

    // why? shows the decision + provenance, server-resolved from the records.
    const whyInput = {
      lookupId: `lookup-cge221-${randomUUID().slice(0, 8)}`, taskId, criterionId: "ac-1",
      attemptId: op.attemptId, invocationId: runId, observationId: op.observationId,
      operationId: op.operationId, sessionId,
    };
    const why = await client.invoke("evidence.why", whyInput) as Record<string, any>;
    const whyResult = why.result as Record<string, any>;
    expect(whyResult).toBeTruthy();
    expect(whyResult.settled).toBe(true);
    expect(whyResult.outcome).toBe("accepted");
    expect(whyResult.qualified).toBe(true);
    expect(whyResult.evidenceEligible).toBe(true);
    expect(whyResult.sxrStatus).toBe("accepted");
    expect(whyResult.attemptId).toBe(`attempt-${runId}`);
    expect(whyResult.invocationId).toBe(runId);
    expect(whyResult.observationId).toBe(op.observationId);
    expect(whyResult.showingId).toBe(op.showingId);
    expect(typeof whyResult.receiptRef).toBe("string");
    expect((why.refs as { id: string }[]).map((r) => r.id)).toContain(`observation:${op.observationId}`);
    // AC5: one runtime manifest for this journey run (validated on write + read-back).
    const { path: manifestPath, manifest } = writeJourneyManifest({
      journey: "qualified", leg: "service", fixtureId: "config-migrate",
      materialIdentity: "material:config.json", materialRevision: "rev-2-edited",
      runId, attemptId: op.attemptId, invocationId: runId,
      operationIds: op.criterionDecision.operation_receipts,
      observationId: op.observationId, showingId: op.showingId,
      decisionId: op.criterionDecision.decision_id, receiptRef: op.receiptRef ?? null,
      outcome: "accepted", reasons: op.criterionDecision.reasons ?? [],
      criterionBasis: op.criterionBasis,
      evidence: { attemptId: finalEvidence.attemptId, invocationId: finalEvidence.invocationId, observationId: finalEvidence.observationId, qualified: finalEvidence.sxr.qualified, signatureStatus: finalEvidence.sxr.signatureStatus, anchorStatus: finalEvidence.sxr.anchor?.status ?? null },
      repoId: finalEvidence.sxr.repoId, showingEligible: true,
    });
    expect(manifest.journey.identities.decisionId).toBe(op.criterionDecision.decision_id);
    expect(manifestPath).toContain(".tmp/cge221-manifests/");

    // Replay preserves the pinned ref + exactly one logical decision (no re-exec/re-ingest).
    const evidenceCount = settled.evidence.length;
    const decisionId = op.criterionDecision.decision_id as string;
    await app.settlement!.settleRun(runId);
    const again = await statusOf();
    expect(again.evidence.length).toBe(evidenceCount);
    const decisionIds = new Set(again.operations.map((o) => o.criterionDecision?.decision_id).filter(Boolean));
    expect([...decisionIds]).toEqual([decisionId]);
    const pinnedAfter = (await app.runtime.service.readProjection(OP, { name: "task-outcomes" })).rows
      .find((row) => row.key === `outcome/task/${taskId}`)?.value as unknown as TaskOutcomeRow;
    const criterionAfter = pinnedAfter.criteria.find((c) => c.criterionId === "ac-1")!;
    const envelopeAfter = criterionSurface({ taskId, criterion: criterionAfter, ...(pinnedAfter.approvedCriterion ? { approvedCriterion: pinnedAfter.approvedCriterion } : {}) });
    expect(envelopeAfter.references.map((r) => r.id)).toEqual(envelope.references.map((r) => r.id));
    expect(criterionAfter.basis.observationId).toBe(op.observationId);
  } finally {
    await client?.close().catch(() => {});
    await app?.stop().catch(() => {});
    await aimock.stop();
    await cell?.stop();
  }
}, 600_000);
