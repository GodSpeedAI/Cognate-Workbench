// WP-23 (#120): an assigned start through the real Cognate 0.20.0 runtime admission port
// (the production `seaAssignmentAdmission` provider over a fake SFWP `assignment_binding_get`
// answer), the Workbench criterion resolver answering by assignmentId, and the runtime
// synthesizing `verified_assignment` — never the host resolver, never the payload.
//
// Invariants:
//  A1 an assigned start freezes the assignment (sans brief), the exact link and the synthesized
//    verified_assignment on run.started, merged into the resolver's approved parts; a replay
//    under the same idempotency key returns the same run and retains them.
//  A2 a resolver that returns nothing refuses the assigned managed start
//    (`admission_binding_missing`) and starts nothing.
//  A3 a binding that does not name the claimed link is denied by the runtime's re-verification.
//  A4 the same start over the Connect protocol (`assignmentRef` only on the wire) retains the
//    binding and replays to the same run.
//  A5 the Workbench host wiring resolves SEA admission from env only when socket + semantic
//    ref are set; an explicit `null` disables it even then.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Caller, CaseContext } from "@godspeedai/cognate-runtime-api";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { createRuntime, validateAdmissionBinding, type Runtime } from "@godspeedai/cognate-runtime-bun";
import { connectTransport, devAgentToken, devTokenAuthenticator, seaAssignmentAdmission, serveRuntime } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { buildActionPolicy, resolveSeaAssignmentAdmission } from "../src/server.ts";
import { createCriterionBindingResolver } from "../src/workbench/criterionBinding.ts";
import { adoptCriterion, toApprovedCriterionView } from "../src/workbench/criterion.ts";
import { approvedGateG3 } from "./handoff-fixture.ts";

const approved = approvedGateG3();
const ASSIGNMENT_ID = approved.assignment.assignment_id;
const LINK_ID = "link-wp23-1";
const EXPIRES = approved.linkExpiresAt!;
const DIGEST = "e".repeat(64);
const DELEGATE: Caller = { actor: { id: "delegate-1", kind: "agent" }, tenant: "local" };
const CASE_CONTEXT: CaseContext = {
  ...approved.caseContext,
  episodeRef: approved.assignment.episode_ref,
  assignmentId: ASSIGNMENT_ID,
};

let servedLinkId = LINK_ID;
const sentRequests: unknown[] = [];
const fakeSeaSend = async (request: unknown) => {
  sentRequests.push(request);
  return {
    binding: {
      assignment: approved.assignment,
      link: { link_id: servedLinkId, delegate: DELEGATE.actor.id, delegator: "operator-1", expires_at: EXPIRES },
      world_ref: approved.caseContext.worldRef,
      episode_kind: approved.caseContext.kind,
      binding_digest: DIGEST,
    },
  };
};
const admission = seaAssignmentAdmission({
  endpoint: "/nonexistent/wp23-fake.sock",
  principal: { actorId: "operator-1", role: "service" },
  semanticRef: "fde-sop.work::Task",
  tenantOf: () => DELEGATE.tenant,
  agentOf: () => "agent.coding",
  send: fakeSeaSend,
});

const coder = {
  id: "agent.coding",
  version: "1.0.0",
  async run(input: unknown, ctx: { emit: (type: string, payload: Json) => Promise<unknown> }) {
    await ctx.emit("probe.recorded", { note: (input as { note?: string }).note ?? "probe" } as unknown as Json);
    return { ok: true };
  },
};

let runtime: Runtime | undefined;
let served: { url: string; stop(): Promise<void> } | undefined;
afterEach(async () => {
  await served?.stop().catch(() => {});
  served = undefined;
  await runtime?.close().catch(() => {});
  runtime = undefined;
  servedLinkId = LINK_ID;
  sentRequests.length = 0;
});

function approvedView(taskId: string) {
  return toApprovedCriterionView(adoptCriterion(
    {
      task: { owner: "cognate-workbench", kind: "task", identity: `task:${taskId}`, revision: "rev-1" },
      contractRevision: "rev-2",
      criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: "rev-1" },
      declaration: {
        kind: "test", expectedProperty: "config parses", units: "boolean", requiredStatus: "required",
        measurementInputs: ["config.json"], effectiveInvocation: "bun test", containmentScope: "linux-bubblewrap", unobservedLimits: [],
      },
      instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:config.json", revision: "rev-1" } },
      approvalRef: "approval:test-wp23",
      requirementSource: "issue:test#120",
    },
    { id: "operator", kind: "user" },
  ));
}

const readersWithState = {
  readProjection: async (_caller: Caller, name: string) => {
    if (name === "session-assignment-bindings") return [{ key: "local/s-wp23", value: { sessionId: "s-wp23", assignmentId: ASSIGNMENT_ID, runId: "run-prev" } }];
    if (name === "session-task-bindings") return [{ key: "local/s-wp23", value: { sessionId: "s-wp23", workspaceId: "w1", taskId: "t-wp23" } }];
    if (name === "workbench") return [{ key: "task/t-wp23", value: { workspaceId: "w1", approvedCriterion: approvedView("t-wp23") } }];
    return [];
  },
};
const emptyReaders = { readProjection: async () => [] };

async function boot(readers: Parameters<typeof createCriterionBindingResolver>[0]) {
  runtime = await createRuntime({
    store: ":memory:",
    agents: [coder],
    policy: { authorize: () => ({ allow: true, policyId: "t", reason: "ok" }) } as never,
    actions: buildActionPolicy(),
    criterionBindingResolver: createCriterionBindingResolver(readers),
    seaAssignmentAdmission: admission,
  });
  return runtime;
}

async function waitComplete(rt: Runtime, runId: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = await rt.service.getRun(DELEGATE, { runId });
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for run ${runId}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const eventsOf = async (rt: Runtime, runId: string): Promise<StoredEvent[]> =>
  (await rt.store.readAll({ afterPosition: 0, limit: 2000 })).filter((e) => e.runId === runId);

const assignedRequest = (idempotencyKey: string) => ({
  agent: "agent.coding",
  input: { note: "assigned" } as unknown as Json,
  idempotencyKey,
  assignment: approved.assignment,
  caseContext: CASE_CONTEXT,
  assignmentLinkId: LINK_ID,
  linkExpiresAt: EXPIRES,
});

describe("#120 WP-23: assigned start at the fake-SEA seam", () => {
  test("A1: assigned start retains assignment, link and synthesized verified_assignment; replay retains them", async () => {
    const rt = await boot(readersWithState);
    const { runId } = await rt.service.startRun(DELEGATE, assignedRequest("wp23-assigned-1"));
    await waitComplete(rt, runId);

    expect(sentRequests[0]).toMatchObject({
      verb: "assignment_binding_get",
      case_id: "case-0001",
      assignment_id: ASSIGNMENT_ID,
      actor: { actor_id: "operator-1" },
    });
    const events = await eventsOf(rt, runId);
    const started = events.find((e) => e.eventType === "run.started")!;
    const metadata = started.metadata as {
      assignment?: Record<string, unknown>;
      assignmentLinkId?: string;
      linkExpiresAt?: string;
      verifiedAssignment?: unknown;
      admissionBinding?: Record<string, unknown>;
    };
    expect(metadata.assignment?.assignment_id).toBe(ASSIGNMENT_ID);
    expect(metadata.assignment?.brief).toBeUndefined();
    expect(metadata.assignmentLinkId).toBe(LINK_ID);
    expect(metadata.linkExpiresAt).toBe(EXPIRES);
    const expectedVerified = { owner: "sea-forge", kind: "case_assignment", identity: ASSIGNMENT_ID, revision: DIGEST };
    expect(metadata.verifiedAssignment).toEqual(expectedVerified);
    expect(metadata.admissionBinding?.verified_assignment).toEqual(expectedVerified);
    expect(metadata.admissionBinding?.governing_context).toBe("session:s-wp23");
    expect(validateAdmissionBinding(metadata.admissionBinding as never)).toBeNull();
    const probe = events.find((e) => e.eventType === "probe.recorded")!;
    expect((probe.metadata as { admissionBinding?: unknown }).admissionBinding).toEqual(metadata.admissionBinding);

    const replay = await rt.service.startRun(DELEGATE, assignedRequest("wp23-assigned-1"));
    expect(replay.runId).toBe(runId);
    const afterReplay = await eventsOf(rt, runId);
    expect(afterReplay.filter((e) => e.eventType === "run.started")).toHaveLength(1);
    expect((afterReplay.find((e) => e.eventType === "run.started")!.metadata as typeof metadata).verifiedAssignment).toEqual(expectedVerified);
  }, 60_000);

  test("A2: a resolver returning nothing refuses the assigned start and starts nothing", async () => {
    const rt = await boot(emptyReaders);
    await expect(rt.service.startRun(DELEGATE, assignedRequest("wp23-assigned-refused"))).rejects.toThrow(/admission_binding_missing/);
    const runs = await rt.service.listRuns(DELEGATE, {});
    expect(runs.filter((r) => r.agent === "agent.coding")).toEqual([]);
  }, 60_000);

  test("A3: a served binding naming a different link is denied", async () => {
    servedLinkId = "link-other";
    const rt = await boot(readersWithState);
    await expect(rt.service.startRun(DELEGATE, assignedRequest("wp23-assigned-wrong-link"))).rejects.toThrow(/assignment admission denied/);
    const runs = await rt.service.listRuns(DELEGATE, {});
    expect(runs.filter((r) => r.agent === "agent.coding")).toEqual([]);
  }, 60_000);

  test("A4: the same assigned start over Connect (assignmentRef only) retains the binding and replays", async () => {
    const rt = await boot(readersWithState);
    served = serveRuntime({ service: rt.service, authenticate: devTokenAuthenticator, assignmentAdmission: admission });
    const remote = createRemoteRuntimeService(connectTransport(served.url), (caller) =>
      caller.actor.kind === "agent" ? devAgentToken(caller) : `${caller.tenant}:${caller.actor.id}`);
    const ref = { caseId: "case-0001", assignmentId: ASSIGNMENT_ID, episodeRef: approved.assignment.episode_ref, linkId: LINK_ID };
    const request = { agent: "agent.coding", input: {} as Json, idempotencyKey: "wp23-protocol-1", assignmentRef: ref };
    const { runId } = await remote.startRun(DELEGATE, request);
    await waitComplete(rt, runId);
    const started = (await eventsOf(rt, runId)).find((e) => e.eventType === "run.started")!;
    const metadata = started.metadata as { assignmentLinkId?: string; verifiedAssignment?: unknown; admissionBinding?: Record<string, unknown> };
    expect(metadata.assignmentLinkId).toBe(LINK_ID);
    expect(metadata.verifiedAssignment).toEqual({ owner: "sea-forge", kind: "case_assignment", identity: ASSIGNMENT_ID, revision: DIGEST });
    expect(metadata.admissionBinding?.verified_assignment).toEqual(metadata.verifiedAssignment);
    const replay = await remote.startRun(DELEGATE, request);
    expect(replay.runId).toBe(runId);
  }, 60_000);
});

describe("#120 WP-23: host SEA admission wiring", () => {
  const envSet = { COGNATE_SEA_FORGE_SOCKET: "/tmp/wp23.sock", COGNATE_SEMANTIC_REF: "fde-sop.work::Task" };

  test("A5: env wiring is opt-in on socket + semantic ref; explicit null disables; an instance passes through", () => {
    expect(resolveSeaAssignmentAdmission({}, {})).toBeUndefined();
    expect(resolveSeaAssignmentAdmission({}, { COGNATE_SEA_FORGE_SOCKET: "/tmp/wp23.sock" })).toBeUndefined();
    expect(resolveSeaAssignmentAdmission({}, { COGNATE_SEMANTIC_REF: "fde-sop.work::Task" })).toBeUndefined();
    const fromEnv = resolveSeaAssignmentAdmission({}, envSet);
    expect(fromEnv).toBeDefined();
    expect(typeof fromEnv!.verify).toBe("function");
    expect(typeof fromEnv!.lookup).toBe("function");
    expect(resolveSeaAssignmentAdmission({ seaAssignmentAdmission: null }, envSet)).toBeUndefined();
    const instance = { verify: async () => undefined, lookup: async () => undefined };
    expect(resolveSeaAssignmentAdmission({ seaAssignmentAdmission: instance }, {})).toBe(instance);
    expect(randomUUID()).toBeTruthy();
  });
});
