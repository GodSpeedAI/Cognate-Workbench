// SEA-Forge#222 live leg: cut one real contained workspace over to the converged path on real
// SEA-Forge + RealityTrace + bubblewrap (the #221 rig: startLiveCell({ provisionSigner: true })).
//
// Journey: a legacy workspace-proof run settles operation-scope (no criterion, no writer stamp)
// -> the operator cuts the workspace over (preflight clean, epoch 1) -> a criterion-bound run
// settles on SEA-Forge's accepted decision stamped writerEpoch 1 (position-scoped mode on real
// SEA) -> restart: the boundary, the settled outcome and the why-lookup all survive -> pause:
// a new bound start is refused and nothing new is issued, while the prior decision stays
// readable -> resume at epoch 3.
//
// LIVE (gated): NOT_RUN (skipped) without COGNATE_BWRAP_TESTS + SEA_FORGE_SERVER_BIN +
// REALITYTRACE_BIN + attestation; FAILS instead of skipping under COGNATE_REQUIRE_SEA_STACK=1 /
// COGNATE_REQUIRE_BWRAP=1. SQLite default store.
import { expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { gitWorkspace, liveSettlementTest, startLiveCell, until } from "./liveSettlement.ts";
import { bootAimock } from "./helpers.ts";
import type { TaskOutcomeRow } from "../src/workbench/outcomeProjection.ts";

const REV1_BYTES = '{"schemaVersion":1,"name":"sample"}\n';
const REV2_SHA = "15a230cb36af531a3599ca34a125cd98ad1107add9a2d9ac109f627add317254";
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const SCRIPT_PATH = join(import.meta.dir, "fixtures/cge221/config-migrate-verify.py");

liveSettlementTest("#222 (live): workspace cutover to the converged writer on real SEA-Forge, restart + pause", async () => {
  let cell: Awaited<ReturnType<typeof startLiveCell>> | undefined;
  let app: Awaited<ReturnType<typeof import("../src/server.ts").startServer>> | undefined;
  let client: ReturnType<typeof createClient> | undefined;
  const aimock = await bootAimock();
  try {
    cell = await startLiveCell("wb-cge222", { provisionSigner: true });
    expect(cell.signer?.keyId).toBeTruthy();
    const script = (await readFile(SCRIPT_PATH, "utf8")).trim();
    const home = join(cell.root, "home");
    const { startServer, LOCAL_OPERATOR: OP } = await import("../src/server.ts");
    const boot = async () => {
      const server = await startServer({
        devAuth: true, port: 0, home,
        containmentConfig: cell!.containmentConfig,
        externalAuthority: cell!.externalAuthority,
        realitytrace: cell!.realitytrace,
      });
      const c = createClient({ service: createRemoteRuntimeService(connectTransport(server.url), () => devToken(OP)), caller: OP });
      return { server, c };
    };
    ({ server: app, c: client } = await boot());
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });

    const dir = join(cell.root, "ws-cfg222");
    await gitWorkspace(dir, { "config.json": REV1_BYTES });
    const { workspaceId } = await client.invoke("workspace.contained.select", { path: dir }) as { workspaceId: string };
    const { sessionId } = await client.invoke("session.create", { workspaceId, requestId: randomUUID() }) as { sessionId: string };
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "sessions" }).then((r) => r.rows.some((row) => row.key === sessionId)),
      Boolean, "session row folded", 30_000,
    );
    const { taskId } = await client.invoke("task.create", {
      title: "Migrate config.json to schemaVersion 2 (#222 cutover)", workspaceId,
      contract: { acceptance: [{ id: "ac-1", kind: "test", description: "config.json parses with schemaVersion integer 2 and name sample", required: true }] },
    }) as { taskId: string };
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}`)),
      Boolean, "task row folded", 30_000,
    );
    await client.invoke("session.task.bind", { sessionId, taskId });
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "session-task-bindings" }).then((r) => r.rows.some((row) => (row.value as { sessionId?: string }).sessionId === sessionId)),
      Boolean, "session binding folded", 30_000,
    );

    const runToCompletion = async (runId: string) => {
      const deadline = Date.now() + 300_000;
      for (;;) {
        const status = await app!.runtime.service.getRun(OP, { runId }).then((r) => r.status);
        if (status === "completed") return;
        if (status === "waiting") {
          const wait = (await app!.runtime.service.listContinuations(OP, { runId, status: "OPEN" }))[0];
          if (wait) await client!.invoke("governance.approval.resolve", { approvalId: (wait.condition as { approvalId: string }).approvalId, resolution: "approved" });
        }
        if (status === "failed" || status === "cancelled") throw new Error(`run ${runId} ended ${status}`);
        if (Date.now() > deadline) throw new Error(`run ${runId} did not complete (status ${status})`);
        await Bun.sleep(200);
      }
    };
    const statusOf = async (runId: string) => client!.invoke("settlement.status", { runId }) as Promise<{ operations: Record<string, any>[]; evidence: Record<string, any>[] }>;
    const settledOps = async (runId: string) => until(
      () => statusOf(runId),
      (s) => s.operations.length > 0 && s.operations.every((o) => o.final === true),
      "settlement recorded final", 180_000,
    );

    // -- Legacy phase: workspace proof declared, NO criterion approved (unbound run). ----------
    await client.invoke("workspace.proof.declare", { workspaceId, argv: ["python3", "-c", script], cwd: ".", timeoutS: 120 } as never);
    const run1 = await client.startRun("agent.coding", { sessionId, workspaceId, message: "[[scenario:config-migrate]] migrate config.json schemaVersion 1 to 2" } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` });
    await runToCompletion(run1.runId);
    expect(sha256(await readFile(join(dir, "config.json"), "utf8"))).toBe(REV2_SHA);
    const legacy = await settledOps(run1.runId);
    const legacyOp = legacy.operations[0]!;
    expect(legacyOp.status).toBe("settled");
    expect(legacyOp.criterionBasis).toBeUndefined();
    expect(legacyOp.writerEpoch).toBeUndefined(); // pre-cutover records byte-identical shape

    // -- Approve the criterion, reset the fixture, preflight + cut over. ------------------------
    await client.invoke("task.criterion.approve", {
      taskId, requirementSource: "issue:test#222-live",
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
    await writeFile(join(dir, "config.json"), REV1_BYTES);

    const preflight = (await client.invoke("workspace.settlement.preflight", { workspaceId })) as { eligible: boolean; blockers: { kind: string }[]; hardBlockers: { kind: string }[] };
    expect(preflight.hardBlockers).toEqual([]);
    const cutover = (await client.invoke("workspace.settlement.cutover", preflight.eligible ? { workspaceId } : { workspaceId, invalidate: true })) as { settlementWriter: string; writerEpoch: number };
    expect(cutover).toMatchObject({ settlementWriter: "converged", writerEpoch: 1 });
    await until(
      () => app!.runtime.service.readProjection(OP, { name: "workspaces" }).then((r) => r.rows.some((row) => (row.value as { settlementWriter?: string; writerEpoch?: number }).writerEpoch === 1)),
      Boolean, "converged row folded", 30_000,
    );

    // -- Converged phase: bound run settles on SEA's accepted criterion decision, epoch-stamped.
    const run2 = await client.startRun("agent.coding", { sessionId, workspaceId, message: "[[scenario:config-migrate]] migrate config.json schemaVersion 1 to 2" } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` });
    await runToCompletion(run2.runId);
    const converged = await settledOps(run2.runId);
    const op = converged.operations[0]!;
    expect(op.criterionBasis).toBe("sea-decision");
    expect(op.criterionDecision?.outcome).toBe("accepted");
    expect(op.settlementWriter).toBe("converged");
    expect(op.writerEpoch).toBe(1);
    expect(op.attemptId).toBe(`attempt-${run2.runId}`);

    const whyInput = {
      lookupId: `lookup-cge222-${randomUUID().slice(0, 8)}`, taskId, criterionId: "ac-1",
      attemptId: op.attemptId, invocationId: run2.runId, observationId: op.observationId,
      operationId: op.operationId, sessionId,
    };
    const why = (await client.invoke("evidence.why", whyInput)) as Record<string, any>;
    expect(why.result?.settled).toBe(true);

    // -- Restart: boundary + outcome + why survive a full server restart (AC7/AC5). -------------
    await client.close();
    await app.stop();
    ({ server: app, c: client } = await boot());
    const current = (await client.invoke("workspace.settlement.current", { workspaceId })) as { settlementWriter: string; writerEpoch: number };
    expect(current).toMatchObject({ settlementWriter: "converged", writerEpoch: 1 });
    const outcomeRow = (await until(
      () => app!.runtime.service.readProjection(OP, { name: "task-outcomes" }).then((r) => r.rows.find((row) => row.key === `outcome/task/${taskId}`)?.value as TaskOutcomeRow | undefined),
      (row) => row?.criteria?.some((c) => c.criterionId === "ac-1" && c.settled === true) ?? false,
      "criterion settled after restart", 60_000,
    ))!;
    expect(outcomeRow.criteria.find((c) => c.criterionId === "ac-1")!.settled).toBe(true);
    const whyAfter = (await client.invoke("evidence.why", whyInput)) as Record<string, any>;
    expect(whyAfter.duplicate).toBe(true); // duplicate delivery of the lookup: one recorded result
    expect(whyAfter.result?.settled).toBe(true);

    // -- Pause: bound starts refused, nothing new issued, prior decision still readable (R2). ---
    const paused = (await client.invoke("workspace.settlement.pause", { workspaceId })) as { settlementWriter: string; writerEpoch: number };
    expect(paused).toMatchObject({ settlementWriter: "paused", writerEpoch: 2 });
    const opsBefore = ((await client.invoke("settlement.status", { sessionId }) as { operations: Record<string, any>[] }).operations).length;
    const { sessionId: session2 } = await client.invoke("session.create", { workspaceId, requestId: randomUUID() }) as { sessionId: string };
    await client.invoke("session.task.bind", { sessionId: session2, taskId });
    let refused = false;
    try {
      const run3 = await client.startRun("agent.coding", { sessionId: session2, workspaceId, message: "[[scenario:config-migrate]] migrate config.json schemaVersion 1 to 2" } as never, { idempotencyKey: randomUUID(), correlationId: `session:${session2}` });
      const deadline = Date.now() + 90_000;
      for (;;) {
        const status = await app!.runtime.service.getRun(OP, { runId: run3.runId }).then((r) => r.status);
        if (status === "failed" || status === "cancelled") { refused = true; break; }
        if (status === "completed") break;
        if (Date.now() > deadline) break;
        await Bun.sleep(200);
      }
    } catch {
      refused = true; // start refused at admission
    }
    expect(refused).toBe(true);
    const opsAfter = ((await client.invoke("settlement.status", { sessionId: session2 }) as { operations: Record<string, any>[] }).operations).length;
    expect(opsAfter).toBe(0);
    const allOps = ((await client.invoke("settlement.status", {}) as { operations: Record<string, any>[] }).operations).filter((o) => o.workspaceId === workspaceId);
    expect(allOps.length).toBe(opsBefore);

    // -- Resume = cutover at epoch+1 (never a downgrade). ----------------------------------------
    const resumed = (await client.invoke("workspace.settlement.cutover", { workspaceId, expectedEpoch: 2 })) as { settlementWriter: string; writerEpoch: number };
    expect(resumed).toMatchObject({ settlementWriter: "converged", writerEpoch: 3 });
  } finally {
    await client?.close().catch(() => {});
    await app?.stop().catch(() => {});
    await aimock.stop();
    await cell?.stop();
  }
}, 900_000);
