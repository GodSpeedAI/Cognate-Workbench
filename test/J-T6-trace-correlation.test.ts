// SEA-Forge#142 T6 (S5 + S7): one trace from the hand-off to the settlement's SXR observation.
//
// FAKE (always) — a recording Connect transport against a booted Workbench:
//   * the same W3C traceparent rides expert.converse, session.caseAssignment.admit and
//     StartAssignedRun; the runtime freezes its trace-id part as `traceId` on `run.started`,
//     beside the frozen `caseContext`/`admissionBinding`;
//   * the criterion candidate (S5) is built from that frozen state: the REAL caseId / planItemId /
//     episodeRef / assignmentId, with `assignment_id` + `trace_id` as correlation only (R6 — the
//     six required observation references are unchanged) and the synthetic case labelled only
//     for a standalone run;
//   * a malformed worldRef (a local sha256 digest presented as a CEP world) is refused.
// LIVE (gated): the real stack's criterion settlement records the traced, cased observation and
// SEA-Forge accepts it. The Horizon-desk leg needs the owner's installed gateway — NOT_RUN until
// it exists, and a required run fails rather than skipping when it is named but unusable.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Ajv2020 from "ajv/dist/2020";
import type { StoredEvent } from "@godspeedai/cognate-events";
import type { Json } from "@godspeedai/cognate-events";
import type { Caller } from "@godspeedai/cognate-runtime-api";
import type { Transport } from "@connectrpc/connect";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport, devToken, seaAssignmentAdmission } from "@godspeedai/cognate-protocol-connect-bun";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { buildCriterionObservationCandidate } from "../src/settlement/sxrIngest.ts";
import { configureDefaultRoutes, invoke, waitForAssignment, withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { approvedGateG3 } from "./handoff-fixture.ts";
import { gatedTest } from "./support/bwrapGate.ts";

const HEX = "a".repeat(64);
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN_ID = "00f067aa0ba902b7";
const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;
const DIGEST = "e".repeat(64);

/** The real frozen anchor a delegated, evaluated run carries (Cognate fills episode/assignment from the Assignment). */
const caseContext = {
  worldRef: `world:horizon@sha256:${HEX}`,
  semanticRef: "horizon.interaction::CaseRecord",
  caseId: "case_142",
  planItemId: "item_142",
  role: "executor",
  kind: "evaluated",
  episodeRef: `episode:case_142:item_142:1@sha256:${"c".repeat(64)}`,
  assignmentId: "assign:case_142:item_142:1:1",
} as const;

const responder = async (route: { model: string }) => ({
  message: { role: "assistant" as const, content: "Explored the case." },
  toolCalls: [], finishReason: "stop" as const, model: route.model,
});

/** A Connect transport that records the `traceparent` header of every request and passes it through. */
function recordingTransport(base: Transport) {
  const seen: (string | null)[] = [];
  const record = (header: HeadersInit | undefined) => { seen.push(new Headers(header).get("traceparent")); };
  const transport: Transport = {
    unary: (method, signal, timeoutMs, header, input, contextValues) => {
      record(header);
      return base.unary(method, signal, timeoutMs, header, input, contextValues);
    },
    stream: (method, signal, timeoutMs, header, input, contextValues) => {
      record(header);
      return base.stream(method, signal, timeoutMs, header, input, contextValues);
    },
  };
  return { seen, transport };
}

async function runEvents(app: ExpertTestApp, runId: string): Promise<StoredEvent[]> {
  const events: StoredEvent[] = [];
  for await (const event of app.app.runtime.service.events(LOCAL_OPERATOR, { runId })) events.push(event);
  return events;
}

/** #214: a managed (case-carrying) expert start needs the assignment's named Task approved. */
async function approvedTask(app: ExpertTestApp): Promise<string> {
  const { taskId } = (await invoke(app, "task.create", {
    title: "Trace handoff task", workspaceId: app.workspaceId,
    contract: { acceptance: [{ id: "ac-1", kind: "test", description: "case explored", required: true }] },
  })) as { taskId: string };
  const rowDeadline = Date.now() + 8_000;
  for (;;) {
    const rows = (await app.app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workbench" })).rows;
    if (rows.some((r) => r.key === `task/${taskId}`)) break;
    if (Date.now() > rowDeadline) throw new Error("timed out waiting for the task row fold");
    await Bun.sleep(15);
  }
  await invoke(app, "task.criterion.approve", {
    taskId, requirementSource: "issue:test#142",
    instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:case", revision: "rev-1" } },
  });
  const deadline = Date.now() + 8_000;
  for (;;) {
    const rows = (await app.app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workbench" })).rows;
    const row = rows.find((r) => r.key === `task/${taskId}`)?.value as { approvedCriterion?: { criterionId?: string } } | undefined;
    if (row?.approvedCriterion?.criterionId) return taskId;
    if (Date.now() > deadline) throw new Error("timed out waiting for the approved criterion fold");
    await Bun.sleep(15);
  }
}

/** The candidate input the settlement orchestrator assembles from the run's frozen facts (S5). */
function candidateFromFrozen(runId: string, started: StoredEvent) {
  const metadata = started.metadata as {
    caseContext?: typeof caseContext & { principal?: string };
    traceId?: string;
    admissionBinding?: {
      criterion: { identity: string };
      criterion_digest: { sha256: string };
      invocation_id: string;
      attempt_id: string;
      approval_ref: string;
    };
  };
  const binding = metadata.admissionBinding!;
  return {
    metadata,
    candidate: buildCriterionObservationCandidate({
      worldRef: caseContext.worldRef, decisionId: "not_required", runId,
      taskIdentity: binding.criterion.identity, binding,
      instrumentIdentity: "instrument:json-check", exitCode: 0, timedOut: false,
      recordedAt: "2026-12-12T00:00:00Z",
      caseContext: metadata.caseContext,
      traceId: metadata.traceId,
    }, undefined),
  };
}

const schema = JSON.parse(readFileSync(join(import.meta.dir, "../node_modules/@godspeedai/cognate-realitytrace/schemas/godspeed.interaction_event.v1.json"), "utf8")) as object;
const ajv = new Ajv2020({ strict: false, allErrors: true });
const validateEvent = ajv.compile(schema);

/** A fake SEA assignment-admission answer for the delegate-first admit/start leg. */
function fakeAdmission() {
  const gate = approvedGateG3();
  const sent: unknown[] = [];
  const load = seaAssignmentAdmission({
    endpoint: "/nonexistent/142-fake.sock",
    principal: { actorId: "operator-1", role: "service" },
    semanticRef: "fde-sop.work::Task",
    tenantOf: () => "local",
    agentOf: () => "agent.coding",
    send: async (request) => {
      sent.push(request);
      const assignmentId = (request as { assignment_id?: string }).assignment_id ?? "";
      if (assignmentId !== gate.assignment.assignment_id) return {};
      return {
        binding: {
          assignment: gate.assignment,
          link: { link_id: "link-142-1", delegate: "delegate-1", delegator: "operator-1", expires_at: "2099-01-01T00:00:00.000Z" },
          world_ref: gate.caseContext.worldRef,
          episode_kind: gate.caseContext.kind,
          binding_digest: DIGEST,
        },
      };
    },
  });
  return { admission: load, sent, gate };
}

describe("#142 S5: the criterion candidate carries the run's frozen case anchor", () => {
  test("a frozen real caseContext supplies case/item/episode/assignment; assignment_id and trace_id stay correlation-only", () => {
    const { candidate } = candidateFromFrozen("run-142-1", {
      eventType: "run.started",
      metadata: {
        caseContext: { ...caseContext, principal: "wb-agent:builder" },
        traceId: TRACE_ID,
        admissionBinding: {
          criterion: { identity: "crit:ac-1" }, criterion_digest: { sha256: DIGEST },
          invocation_id: "run-142-1", attempt_id: "attempt-run-142-1", approval_ref: "approval:test-142",
        },
      },
    } as unknown as StoredEvent);
    const event = candidate.event as { context: Record<string, unknown>; correlation: Record<string, unknown> };
    expect(event.context).toEqual({
      case_id: caseContext.caseId, plan_item_id: caseContext.planItemId,
      episode_ref: caseContext.episodeRef, assignment_id: caseContext.assignmentId,
    });
    expect(event.correlation).toEqual({
      case_id: caseContext.caseId, run_id: "run-142-1",
      episode_ref: caseContext.episodeRef, assignment_id: caseContext.assignmentId, trace_id: TRACE_ID,
    });
    // R6: the six required observation references are exactly as before — no assignment/trace in them.
    expect(Object.keys(candidate.references).sort()).toEqual(["attempt", "criterion", "expectation", "instrument", "invocation", "run"]);
    expect(candidate.references).not.toHaveProperty("assignment");
    expect(candidate.references).not.toHaveProperty("trace");
    // The 0.6.1 extension schema accepts the enriched event (closed: no invented fields).
    expect(validateEvent(candidate.event)).toBe(true);
  });

  test("a standalone run keeps a labelled synthetic case and no assignment/trace correlation", () => {
    const candidate = buildCriterionObservationCandidate({
      worldRef: caseContext.worldRef, decisionId: "not_required", runId: "run-142-standalone",
      taskIdentity: "task:t", binding: {
        criterion: { identity: "crit:ac-1" }, criterion_digest: { sha256: DIGEST },
        invocation_id: "run-142-standalone", attempt_id: "attempt-run-142-standalone", approval_ref: "approval:test-142",
      },
      instrumentIdentity: "instrument:json-check", exitCode: 0, timedOut: false, recordedAt: "2026-12-12T00:00:00Z",
    }, undefined);
    const event = candidate.event as { context: Record<string, unknown>; correlation: Record<string, unknown> };
    expect(event.context.case_id).toBe("case-synthetic-run-142-standalone");
    expect(event.context).not.toHaveProperty("assignment_id");
    expect(event.correlation).toEqual({
      case_id: "case-synthetic-run-142-standalone", run_id: "run-142-standalone",
      episode_ref: `episode:case-synthetic-run-142-standalone:attempt-run-142-standalone:1@sha256:${DIGEST}`,
    });
    expect(validateEvent(candidate.event)).toBe(true);
  });

  test("a malformed trace_id is ignored, never emitted", () => {
    const candidate = buildCriterionObservationCandidate({
      worldRef: caseContext.worldRef, decisionId: "not_required", runId: "run-142-bad-trace",
      taskIdentity: "task:t", binding: {
        criterion: { identity: "crit:ac-1" }, criterion_digest: { sha256: DIGEST },
        invocation_id: "run-142-bad-trace", attempt_id: "attempt-run-142-bad-trace", approval_ref: "approval:test-142",
      },
      instrumentIdentity: "instrument:json-check", exitCode: 0, timedOut: false, recordedAt: "2026-12-12T00:00:00Z",
      traceId: "NOT-HEX",
    }, undefined);
    expect((candidate.event as { correlation: Record<string, unknown> }).correlation).not.toHaveProperty("trace_id");
  });

  test("an incomplete frozen context falls back to the labelled synthetic case", () => {
    const candidate = buildCriterionObservationCandidate({
      worldRef: caseContext.worldRef, decisionId: "not_required", runId: "run-142-partial",
      taskIdentity: "task:t", binding: {
        criterion: { identity: "crit:ac-1" }, criterion_digest: { sha256: DIGEST },
        invocation_id: "run-142-partial", attempt_id: "attempt-run-142-partial", approval_ref: "approval:test-142",
      },
      instrumentIdentity: "instrument:json-check", exitCode: 0, timedOut: false, recordedAt: "2026-12-12T00:00:00Z",
      caseContext: { caseId: "", planItemId: "" },
    }, undefined);
    expect((candidate.event as { context: Record<string, unknown> }).context.case_id).toBe("case-synthetic-run-142-partial");
  });
});

describe("#142 S7: one traceparent across converse/admit/start, frozen for the run", () => {
  test("expert.converse carries the request's traceparent into run.started and the candidate", async () => {
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      const recorded = recordingTransport(connectTransport(app.app.url));
      const remote = createRemoteRuntimeService(recorded.transport, () => devToken(LOCAL_OPERATOR));
      const taskId = await approvedTask(app);
      const result = (await remote.invoke(LOCAL_OPERATOR, {
        capability: "expert.converse",
        input: {
          expertId: "builder", workspaceId: app.workspaceId, message: "Explore the case.",
          requestId: "trace-converse", taskId, caseContext, assertedBy: "horizon:operator:win-1",
        } as unknown as Json,
        traceparent: TRACEPARENT,
      })) as { assignmentId: string };
      expect(recorded.seen).toContain(TRACEPARENT);
      const assignment = await waitForAssignment(app, result.assignmentId, (a) => !!a.runId);
      const started = (await runEvents(app, assignment.runId!)).find((e) => e.eventType === "run.started")!;
      const metadata = started.metadata as {
        caseContext?: typeof caseContext & { principal?: string };
        traceId?: string;
        admissionBinding?: { governing_context?: string; invocation_id?: string };
      };
      // Frozen beside the case anchor for the run's life (S2) and the admission binding echo.
      expect(metadata.traceId).toBe(TRACE_ID);
      expect(metadata.caseContext).toMatchObject({ ...caseContext, principal: "wb-agent:builder" });
      expect(metadata.admissionBinding?.governing_context).toBe(`expert:${result.assignmentId}`);
      expect(metadata.admissionBinding?.invocation_id).toBe(assignment.runId!);

      // S5: the criterion candidate is built from exactly these frozen facts.
      const { candidate } = candidateFromFrozen(assignment.runId!, started);
      const event = candidate.event as { context: Record<string, unknown>; correlation: Record<string, unknown> };
      expect(event.context).toMatchObject({
        case_id: caseContext.caseId, plan_item_id: caseContext.planItemId,
        episode_ref: caseContext.episodeRef, assignment_id: caseContext.assignmentId,
      });
      expect(event.correlation).toMatchObject({ case_id: caseContext.caseId, assignment_id: caseContext.assignmentId, trace_id: TRACE_ID, run_id: assignment.runId });
      expect(validateEvent(candidate.event)).toBe(true);
    });
  });

  test("session.caseAssignment.admit and the assigned start reuse the same traceparent", async () => {
    const fake = fakeAdmission();
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      // An admitted step runs on the model frozen when it was admitted, so one has to be configured.
      await invoke(app, "model.configure", { providerId: "p", protocol: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", model: "m" });
      const recorded = recordingTransport(connectTransport(app.app.url));
      const remote = createRemoteRuntimeService(recorded.transport, () => devToken(LOCAL_OPERATOR));
      const { sessionId } = (await invoke(app, "session.create", { workspaceId: app.workspaceId, requestId: randomUUID() })) as { sessionId: string };
      const deadline = Date.now() + 8_000;
      for (;;) {
        const rows = (await app.app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "sessions" })).rows;
        if (rows.some((r) => r.key.slice(r.key.indexOf("/") + 1) === sessionId || r.key === sessionId)) break;
        if (Date.now() > deadline) throw new Error("timed out waiting for the session row fold");
        await Bun.sleep(15);
      }
      // A managed (case-carrying) assigned start is judged by the session's bound, approved Task (#214).
      const taskId = await approvedTask(app);
      await invoke(app, "session.task.bind", { sessionId, taskId });
      const bindingDeadline = Date.now() + 8_000;
      for (;;) {
        const rows = (await app.app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-task-bindings" })).rows;
        if (rows.some((r) => (r.value as { sessionId?: string; taskId?: string }).sessionId === sessionId && (r.value as { taskId?: string }).taskId === taskId)) break;
        if (Date.now() > bindingDeadline) throw new Error("timed out waiting for the session-task binding fold");
        await Bun.sleep(15);
      }
      const ref = { caseId: "case-0001", assignmentId: fake.gate.assignment.assignment_id, episodeRef: fake.gate.assignment.episode_ref, linkId: "link-142-1" };
      const admitted = (await remote.invoke(LOCAL_OPERATOR, {
        capability: "session.caseAssignment.admit",
        input: { assignmentRef: ref, sessionId, delegateId: "delegate-1" } as unknown as Json,
        traceparent: TRACEPARENT,
      })) as { sessionId: string; assignmentId: string };
      expect(admitted).toMatchObject({ sessionId, assignmentId: ref.assignmentId });

      // The admit's establishment run freezes the same trace-id on its run.started. It is the
      // agent.config run that recorded `session.assignment.bound` (session.create records its own).
      const runs = await app.app.runtime.service.listRuns(LOCAL_OPERATOR, { correlationId: `session:${sessionId}` });
      let establishment: StoredEvent | undefined;
      for (const run of runs) {
        const startedEvent = (await runEvents(app, run.runId)).find((e) => e.eventType === "run.started");
        const payload = startedEvent?.payload as { input?: { events?: { type?: string }[] } } | undefined;
        if (payload?.input?.events?.some((event) => event.type === "session.assignment.bound")) { establishment = startedEvent; break; }
      }
      expect(establishment).toBeDefined();
      expect((establishment!.metadata as { traceId?: string }).traceId).toBe(TRACE_ID);

      // StartAssignedRun over Connect: the same header, one frozen trace, the resolved real case.
      const issued = (await invoke(app, "identity.session.issue", { tenant: "local", actorId: "delegate-1", kind: "agent", cause: "142 trace test" })) as { token: string };
      const delegate: Caller = { actor: { id: "delegate-1", kind: "agent" }, tenant: "local" };
      const delegateRemote = createRemoteRuntimeService(recorded.transport, () => issued.token);
      const { runId } = await delegateRemote.startRun(delegate, {
        agent: "agent.coding", input: {} as Json, idempotencyKey: "142-admit-start-1",
        assignmentRef: ref, traceparent: TRACEPARENT,
      });
      const started = (await runEvents(app, runId)).find((e) => e.eventType === "run.started")!;
      const metadata = started.metadata as {
        traceId?: string;
        caseContext?: { caseId?: string; planItemId?: string; episodeRef?: string; assignmentId?: string };
        admissionBinding?: { verified_assignment?: { identity?: string }; criterion?: { identity?: string } };
      };
      expect(metadata.traceId).toBe(TRACE_ID);
      // Cognate filled episodeRef/assignmentId from the admitted Assignment (the real frozen anchor).
      expect(metadata.caseContext).toMatchObject({
        caseId: "case-0001", planItemId: fake.gate.assignment.step_id,
        episodeRef: fake.gate.assignment.episode_ref, assignmentId: ref.assignmentId,
      });
      expect(metadata.admissionBinding?.verified_assignment?.identity).toBe(ref.assignmentId);
      // The same traceparent rode every request shape in this leg (admit + StartAssignedRun); the
      // converse shape is the test above — together one trace across all three hand-off shapes.
      expect(recorded.seen.filter((h) => h === TRACEPARENT).length).toBeGreaterThanOrEqual(2);
    }, { seaAssignmentAdmission: fake.admission });
  }, 90_000);

  test("a local execution digest presented as a CEP worldRef is refused (tampered world, fake level)", async () => {
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      const recorded = recordingTransport(connectTransport(app.app.url));
      const remote = createRemoteRuntimeService(recorded.transport, () => devToken(LOCAL_OPERATOR));
      const before = (await app.state()).assignments;
      await expect(remote.invoke(LOCAL_OPERATOR, {
        capability: "expert.converse",
        input: {
          expertId: "builder", workspaceId: app.workspaceId, message: "Tampered world.",
          requestId: "trace-tampered", caseContext: { ...caseContext, worldRef: `sha256:${HEX}` }, assertedBy: "horizon:operator",
        } as unknown as Json,
        traceparent: TRACEPARENT,
      })).rejects.toThrow(/worldRef/);
      expect(Object.keys((await app.state()).assignments)).toEqual(Object.keys(before));
    });
  });
});

// ---------------------------------------------------------------------------------------------
// LIVE (gated): real SEA-Forge + RealityTrace + bubblewrap. NOT_RUN unless the stack env is
// provisioned; fails instead of skipping under COGNATE_REQUIRE_SEA_STACK=1.
// ---------------------------------------------------------------------------------------------
const liveTraceTest = gatedTest({ attestation: true, binaries: ["sea-forge", "realitytrace"] });

liveTraceTest("#142 S7 (live): the traced, cased criterion observation qualifies and SEA-Forge accepts the settlement", async () => {
  const { startLiveCell, gitWorkspace, until } = await import("./liveSettlement.ts");
  const { startServer } = await import("../src/server.ts");
  const { createClient } = await import("@godspeedai/cognate-client");
  const { bootAimock } = await import("./helpers.ts");
  let cell: Awaited<ReturnType<typeof startLiveCell>> | undefined;
  let app: Awaited<ReturnType<typeof startServer>> | undefined;
  const aimock = await bootAimock();
  try {
    cell = await startLiveCell("wb-cge142", { provisionSigner: true });
    const home = join(cell.root, "home");
    app = await startServer({ devAuth: true, port: 0, home, containmentConfig: cell.containmentConfig, externalAuthority: cell.externalAuthority, realitytrace: cell.realitytrace });
    const client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });
    const dir = join(cell.root, "ws-142");
    await gitWorkspace(dir, { "src/greet.ts": "export const greet = () => \"Hello\";\n", "marker.txt": "Hello\n" });
    const { workspaceId } = await client.invoke("workspace.contained.select", { path: dir }) as { workspaceId: string };
    const { sessionId } = await client.invoke("session.create", { workspaceId, requestId: randomUUID() }) as { sessionId: string };
    await until(() => app!.runtime.service.readProjection(LOCAL_OPERATOR, { name: "sessions" }).then((r) => r.rows.some((row) => row.key === sessionId)), Boolean, "session row folded", 30_000);
    const { taskId } = await client.invoke("task.create", {
      title: "Traced criterion task", workspaceId,
      contract: { acceptance: [{ id: "ac-1", kind: "test", description: "marker says Hello", required: true }] },
    }) as { taskId: string };
    await until(() => app!.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}`)), Boolean, "task row folded", 30_000);
    await client.invoke("session.task.bind", { sessionId, taskId });
    await until(() => app!.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-task-bindings" }).then((r) => r.rows.some((row) => (row.value as { sessionId?: string; taskId?: string }).sessionId === sessionId && (row.value as { taskId?: string }).taskId === taskId)), Boolean, "session binding folded", 30_000);
    await client.invoke("task.criterion.approve", {
      taskId, requirementSource: "issue:test#142-live",
      instrument: { identity: "instrument:marker-check", revision: "rev-1", executable: "python3", controlledInputs: ["-c", 'import sys; sys.exit(0 if open("marker.txt","rb").read()==b"Hello\\n" else 1)'], materialUnderTest: { identity: "material:marker.txt", revision: "rev-1" } },
    });
    await until(() => app!.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}` && (row.value as { approvedCriterion?: { criterionId?: string } }).approvedCriterion?.criterionId === "crit:ac-1")), Boolean, "approved criterion folded", 30_000);

    // One traceparent on the start, exactly as the Workbench opens a session-bound run; its
    // trace-id is frozen on run.started. (A case-anchored start is the delegated-assignment
    // journey: its CaseContext must agree with the admitted criterion's case/plan item, which only
    // a real SEA assignment supplies — that is the owner-gateway leg below, NOT_RUN here.)
    const { runId } = await client.startRun("agent.coding", { sessionId, workspaceId, message: "[[scenario:edit]] change the greeting" } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}`, traceparent: TRACEPARENT });
    const started = await until(async () => {
      const events: StoredEvent[] = [];
      for await (const e of app!.runtime.service.events(LOCAL_OPERATOR, { runId })) events.push(e);
      return events.find((e) => e.eventType === "run.started");
    }, Boolean, "run.started", 30_000);
    expect((started!.metadata as { traceId?: string }).traceId).toBe(TRACE_ID);

    const runDeadline = Date.now() + 300_000;
    for (;;) {
      const status = await app.runtime.service.getRun(LOCAL_OPERATOR, { runId }).then((r) => r.status);
      if (status === "completed") break;
      if (status === "waiting") {
        const wait = (await app.runtime.service.listContinuations(LOCAL_OPERATOR, { runId, status: "OPEN" }))[0];
        if (wait) await client.invoke("governance.approval.resolve", { approvalId: (wait.condition as { approvalId: string }).approvalId, resolution: "approved" });
      }
      if (Date.now() > runDeadline) throw new Error(`run did not complete (status ${status})`);
      await Bun.sleep(200);
    }
    const statusOf = async () => client.invoke("settlement.status", { runId }) as Promise<{ operations: Record<string, unknown>[]; evidence: Record<string, unknown>[] }>;
    const settled = await until(statusOf, (s) => s.operations.length > 0 && s.operations.every((o) => o.final === true), "criterion settlement recorded", 180_000);
    const op = settled.operations[0]! as { criterionBasis?: string; criterionDecision?: { outcome?: string }; caseId?: string; traceId?: string };
    expect(op.criterionBasis, JSON.stringify(op)).toBe("sea-decision");
    expect(op.criterionDecision?.outcome, JSON.stringify({ decision: op.criterionDecision, evidence: settled.evidence })).toBe("accepted");
    // The trace that started the run is the one recorded at settlement (no hop loses it).
    expect(op.traceId).toBe(TRACE_ID);
    // This run carries no CaseContext (the delegated-assignment journey does), so the candidate's
    // case anchor is the labelled synthetic fallback — never a fabricated real case id.
    expect(op.caseId).toBe(`case-synthetic-${runId}`);
    const evidence = settled.evidence.filter((e) => (e as { path?: string }).path === "criterion").at(-1) as { sxr?: { qualified?: boolean; status?: string } } | undefined;
    expect(evidence?.sxr).toMatchObject({ qualified: true, status: "accepted" });
  } finally {
    await app?.stop().catch(() => {});
    await cell?.stop().catch(() => {});
    await aimock.stop();
  }
});

