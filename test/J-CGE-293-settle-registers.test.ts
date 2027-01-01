// J-CGE-293 (SEA-Forge#293): settling accepted work registers its artifact in the same step. Real Workbench, real
// sea-forge-server, a RealityTrace that keeps `measured_content_sha256` (RealityTrace#42) and real bubblewrap; only the
// model is mocked. No `artifact_register` is sent: the operator's settle carries the registration.
//   1. The Workbench runs the approved verifier over `marker.txt` and SEA-Forge accepts the criterion decision.
//      The evidence chain it presented is copied off the socket, unchanged.
//   2. The operator hands over the file's bytes, then settles that operation with the same chain and the artifact's
//      terms. The cell policy needs `artifact_lifecycle` for the operator.
// Opt-in as the other live journeys, plus REALITYTRACE_DIGEST_BIN while no RealityTrace release has #42.
import { randomUUID } from "node:crypto";
import { connect, createServer, type Server } from "node:net";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { externalAuthorityFromEnv } from "../src/capabilities/governance.ts";
import { seaStackRequired } from "./support/bwrapGate.ts";
import { seaForgeCall } from "./support/sea-forge-raw.ts";
import { bootAimock } from "./helpers.ts";

const digestRt = process.env.REALITYTRACE_DIGEST_BIN;
if (digestRt) process.env.REALITYTRACE_BIN = digestRt;
const { gitWorkspace, liveSettlementTest, SETTLEMENT_POLICY, startLiveCell, until } = await import("./liveSettlement.ts");
const journey = digestRt || seaStackRequired() ? liveSettlementTest : test.skip;

const POLICY = `${SETTLEMENT_POLICY}  - { name: operator-settles, verdict: allow, actor_role: operator, operation_kind: settlement_declaration }
  - { name: operator-registers, verdict: allow, actor_role: operator, operation_kind: artifact_lifecycle }
`;

journey("J-CGE-293 (live): an operator's settle of accepted work registers its artifact with no separate register command", async () => {
  expect(digestRt, "REALITYTRACE_DIGEST_BIN must name a RealityTrace with #42").toBeTruthy();
  let cell: Awaited<ReturnType<typeof startLiveCell>> | undefined;
  let app: Awaited<ReturnType<typeof import("../src/server.ts").startServer>> | undefined;
  let client: ReturnType<typeof createClient> | undefined;
  let proxy: Server | undefined;
  const aimock = await bootAimock();
  try {
    cell = await startLiveCell("wb-cge293", { provisionSigner: true, policy: POLICY });
    const socket = cell.socket, proxied = join(cell.scratch, "sf.sock"), sent: string[] = [];
    proxy = createServer((from) => {
      const to = connect(socket);
      let buffered = "";
      from.setEncoding("utf8");
      from.on("data", (chunk: string) => {
        to.write(chunk);
        const lines = (buffered += chunk).split("\n");
        buffered = lines.pop()!;
        sent.push(...lines);
      });
      to.pipe(from);
      from.on("end", () => to.end());
      from.on("error", () => to.destroy());
      to.on("error", () => from.destroy());
    });
    await new Promise<void>((done) => proxy!.listen(proxied, done));

    const { startServer, LOCAL_OPERATOR: OP } = await import("../src/server.ts");
    app = await startServer({
      devAuth: true, port: 0, home: join(cell.root, "home"),
      containmentConfig: cell.containmentConfig,
      externalAuthority: externalAuthorityFromEnv({ COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: proxied, COGNATE_WORLD_REF: cell.worldRef, COGNATE_SEA_FORGE_OPERATOR: "operator" })!,
      realitytrace: cell.realitytrace,
    });
    client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(OP)), caller: OP });
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });
    const dir = join(cell.root, "ws-live");
    const measured = "Hello\n";
    await gitWorkspace(dir, { "src/greet.ts": "export const greet = () => \"Hello\";\n", "marker.txt": measured });
    const { workspaceId } = await client.invoke("workspace.contained.select", { path: dir }) as { workspaceId: string };
    const rows = (name: string) => app!.runtime.service.readProjection(OP, { name }).then((r) => r.rows);
    const { sessionId } = await client.invoke("session.create", { workspaceId, requestId: randomUUID() }) as { sessionId: string };
    await until(() => rows("sessions"), (all) => all.some((row) => row.key === sessionId), "session row folded");
    const { taskId } = await client.invoke("task.create", {
      title: "Registered artifact task", workspaceId,
      contract: { acceptance: [{ id: "ac-1", kind: "test", description: "marker says Hello", required: true }] },
    }) as { taskId: string };
    await until(() => rows("workbench"), (all) => all.some((row) => row.key === `task/${taskId}`), "task row folded");
    await client.invoke("session.task.bind", { sessionId, taskId });
    await until(() => rows("session-task-bindings"), (all) => all.some((row) => (row.value as { sessionId?: string; taskId?: string }).sessionId === sessionId && (row.value as { taskId?: string }).taskId === taskId), "session binding folded");
    await client.invoke("task.criterion.approve", {
      taskId, requirementSource: "issue:SEA-Forge#293",
      instrument: { identity: "instrument:marker-check", revision: "rev-1", executable: "grep", controlledInputs: ["-q", "Hello", "marker.txt"], materialUnderTest: { identity: "material:marker.txt", revision: "rev-1" } },
    });
    await until(() => rows("workbench"), (all) => all.some((row) => row.key === `task/${taskId}` && (row.value as { approvedCriterion?: { criterionId?: string } }).approvedCriterion?.criterionId === "crit:ac-1"), "approved criterion folded");
    const { runId } = await client.startRun("agent.coding", { sessionId, workspaceId, message: "[[scenario:edit]] change the greeting" } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` });
    await until(async () => {
      const { status } = await app!.runtime.service.getRun(OP, { runId });
      if (status === "waiting") {
        const wait = (await app!.runtime.service.listContinuations(OP, { runId, status: "OPEN" }))[0];
        if (wait) await client!.invoke("governance.approval.resolve", { approvalId: (wait.condition as { approvalId: string }).approvalId, resolution: "approved" });
      }
      return status;
    }, (status) => status === "completed", "the run completes", 300_000);
    const settled = await until(
      async () => client!.invoke("settlement.status", { runId }) as Promise<{ operations: Record<string, any>[] }>,
      (s) => s.operations.length > 0 && s.operations.every((o) => o.final === true), "criterion settlement recorded", 180_000,
    );
    expect(settled.operations[0]!.criterionDecision?.outcome).toBe("accepted");

    const presented = sent.map((line) => JSON.parse(line) as Record<string, any>).find((r) => r.verb === "authority_settle" && r.criterion_evidence);
    expect(presented, "the Workbench presented its evidence chain").toBeTruthy();
    // The operator acts through the Workbench's delegating identity, as the cell binds them.
    const delegated = { actor: { actor_id: "cognate-service", role: "service" }, on_behalf_of: { actor_id: "operator", role: "operator" } };
    const ask = (request: Record<string, unknown>) => seaForgeCall(socket, { ...request, request_id: `t-${randomUUID()}`, ...delegated }, 60_000) as Promise<Record<string, any>>;
    const submitted = await ask({ verb: "artifact_submit", submission: { name: "marker.txt", artifact_type: "evidence_file", content: measured, license: "internal", source_refs: [] } });
    expect(submitted, JSON.stringify(submitted)).toMatchObject({ ok: true });
    expect(submitted.candidate.artifact_id ?? null).toBeNull();

    const done = await ask({
      verb: "authority_settle", operation_id: presented!.operation_id, criterion_evidence: presented!.criterion_evidence,
      artifact_registration: { evidence_id: submitted.candidate.evidence_id, name: "marker.txt", version: "1", rights_profile_ref: "rights@1", case_id: "", derived_from: [] },
    });
    expect(done.criterion_decision?.outcome, JSON.stringify(done)).toBe("accepted");
    expect(done.artifact_registration_refused, JSON.stringify(done)).toBeUndefined();
    expect(done.artifact_registration, JSON.stringify(done)).toBeTruthy();
    const listed = await ask({ verb: "artifact_candidates" });
    expect(listed.candidates.find((c: Record<string, unknown>) => c.evidence_id === submitted.candidate.evidence_id)?.artifact_id).toBeTruthy();
    expect(sent.some((line) => line.includes("\"artifact_register\""))).toBe(false);
  } finally {
    await client?.close().catch(() => {});
    await app?.stop().catch(() => {});
    proxy?.close();
    await aimock.stop();
    await cell?.stop();
  }
}, 600_000);
