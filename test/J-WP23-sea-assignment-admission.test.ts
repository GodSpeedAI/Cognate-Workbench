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
import type { Caller, CaseContext, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { createRuntime, validateAdmissionBinding, type Runtime } from "@godspeedai/cognate-runtime-bun";
import { connectTransport, devAgentToken, devTokenAuthenticator, seaAssignmentAdmission, serveRuntime } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { buildActionPolicy, resolveSeaAssignmentAdmission, withAssignedStartScope, withWorkbenchTurnInput } from "../src/server.ts";
import { createCriterionBindingResolver } from "../src/workbench/criterionBinding.ts";
import { adoptCriterion, toApprovedCriterionView } from "../src/workbench/criterion.ts";
import { authenticateSessionToken, createSessionAuthenticator, ensureIdentity, issueSession, revokeSession } from "../src/auth/identity.ts";
import { identityAdminComponent } from "../src/capabilities/identityAdmin.ts";
import { GATE_G3_INSTRUCTION, approvedGateG3 } from "./handoff-fixture.ts";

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

/** The production `agent.coding` input contract (src/agents/agentCoding.ts:496): the turn needs
 *  sessionId/workspaceId/message and the handler trims the message — a bare `{brief}` input fails it. */
const codingTurn = {
  id: "agent.coding",
  version: "1.0.0",
  async run(input: unknown, ctx: { emit: (type: string, payload: Json) => Promise<unknown> }) {
    const turn = input as { sessionId?: unknown; workspaceId?: unknown; message?: unknown; taskId?: unknown };
    const trimmed = (turn.message as string).trim();
    await ctx.emit("probe.recorded", {
      sessionId: turn.sessionId ?? null,
      workspaceId: turn.workspaceId ?? null,
      message: trimmed,
      taskId: turn.taskId ?? null,
    } as unknown as Json);
    return { ok: true };
  },
};

const SYSTEM_CALLER: Caller = { actor: { id: "system", kind: "system" }, tenant: "local" };
const PROD_ENV = { COGNATE_SEA_FORGE_SOCKET: "/tmp/wp23.sock", COGNATE_SEMANTIC_REF: "fde-sop.work::Task" };
const ASSIGNMENT_REF = { caseId: "case-0001", assignmentId: ASSIGNMENT_ID, episodeRef: approved.assignment.episode_ref, linkId: LINK_ID };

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

const ROUTE = { providerId: "p", baseURL: "http://m.invalid/v1", model: "model-a", protocol: "openai-compatible" };
const readersWithState = {
  readProjection: async (_caller: Caller, name: string) => {
    if (name === "session-assignment-bindings") return [{ key: "local/s-wp23", value: { sessionId: "s-wp23", assignmentId: ASSIGNMENT_ID, runId: "run-prev", workspaceId: "w1", taskId: "t-wp23", route: ROUTE } }];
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

/** The production wiring (src/server.ts boot): admission built by `resolveSeaAssignmentAdmission`
 *  from env (+ the fake SFWP send seam), the real-shaped coding agent, and Connect authentication
 *  by durable session. A direct-provider test cannot stand in for this path. */
async function bootProd(readers: Parameters<typeof createCriterionBindingResolver>[0]) {
  const prodAdmission = resolveSeaAssignmentAdmission({ seaAssignmentSend: fakeSeaSend }, PROD_ENV, readers);
  expect(prodAdmission).toBeDefined();
  runtime = await createRuntime({
    store: ":memory:",
    agents: [codingTurn],
    policy: { authorize: () => ({ allow: true, policyId: "t", reason: "ok" }) } as never,
    actions: buildActionPolicy(),
    criterionBindingResolver: createCriterionBindingResolver(readers),
    seaAssignmentAdmission: prodAdmission,
  });
  return { rt: runtime, admission: prodAdmission! };
}

async function serveWithSessionAuth(rt: Runtime, prodAdmission: NonNullable<ReturnType<typeof resolveSeaAssignmentAdmission>>) {
  const sessionAuth = createSessionAuthenticator(rt.service, SYSTEM_CALLER);
  served = serveRuntime({
    service: rt.service,
    authenticate: (headers: Headers) => sessionAuth(/^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1]?.trim() ?? ""),
    assignmentAdmission: prodAdmission,
  });
  return served.url;
}

async function provisionSession(rt: Runtime, actorId: string, kind?: "user" | "agent") {
  const identity = await ensureIdentity(rt.service, SYSTEM_CALLER, { tenant: "local", actorId, ...(kind ? { kind } : {}) });
  return issueSession(rt.service, SYSTEM_CALLER, { identityId: identity.id });
}

function remoteWithToken(url: string, token: string) {
  return createRemoteRuntimeService(connectTransport(url), () => token);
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

// PR #70 review (src/server.ts:214/:1841): the two production-wiring gaps the direct-provider
// A4 test never exercised — (1) the env provider dispatching the raw SEA delegate id and
// returning only {brief} to an agent that needs a full turn, and (2) durable user sessions
// being denied by the agent-only SEA provider. B-cases run the production composition:
// resolveSeaAssignmentAdmission + registerRuntimeService-path serving + durable-session auth.
describe("#120 WP-23: production wiring — delegate mapping, turn adaptation, agent auth", () => {
  const expectedTurn = { sessionId: "s-wp23", workspaceId: "w1", message: GATE_G3_INSTRUCTION, taskId: "t-wp23", assignmentId: ASSIGNMENT_ID, route: ROUTE };

  test("B1: production wiring maps the unregistered delegate id to agent.coding and adapts the approved brief into the turn from admitted state", async () => {
    const { rt, admission: prodAdmission } = await bootProd(readersWithState);
    const url = await serveWithSessionAuth(rt, prodAdmission);
    const issued = await provisionSession(rt, DELEGATE.actor.id, "agent");
    const remote = remoteWithToken(url, issued.token);
    // The wire carries only the ref + idempotency key: no client input can steer the turn.
    const request = { agent: "agent.coding", input: {} as Json, idempotencyKey: "wp23-prod-1", assignmentRef: ASSIGNMENT_REF };
    const { runId } = await remote.startRun(DELEGATE, request);
    await waitComplete(rt, runId);

    const run = await rt.service.getRun(DELEGATE, { runId });
    expect(run.agent).toBe("agent.coding");
    expect(run.input).toEqual(expectedTurn);
    const events = await eventsOf(rt, runId);
    const probe = events.find((e) => e.eventType === "probe.recorded")!;
    const { assignmentId: _id, route: _route, ...turnOnly } = expectedTurn;
    expect(probe.payload).toMatchObject(turnOnly);
    const started = events.find((e) => e.eventType === "run.started")!;
    const metadata = started.metadata as { assignmentLinkId?: string; verifiedAssignment?: unknown };
    expect(metadata.assignmentLinkId).toBe(LINK_ID);
    expect(metadata.verifiedAssignment).toEqual({ owner: "sea-forge", kind: "case_assignment", identity: ASSIGNMENT_ID, revision: DIGEST });

    const replay = await remote.startRun(DELEGATE, request);
    expect(replay.runId).toBe(runId);
  }, 60_000);

  test("B2a: an operator user session is still denied assigned starts (agent-only admission unchanged)", async () => {
    const { rt, admission: prodAdmission } = await bootProd(readersWithState);
    const url = await serveWithSessionAuth(rt, prodAdmission);
    const issued = await provisionSession(rt, "operator");
    const remote = remoteWithToken(url, issued.token);
    const caller: Caller = { actor: { id: "operator", kind: "user" }, tenant: "local" };
    await expect(remote.startRun(caller, { agent: "agent.coding", input: {} as Json, idempotencyKey: "wp23-prod-user", assignmentRef: ASSIGNMENT_REF }))
      .rejects.toThrow(/assignment admission denied/);
    expect((await rt.service.listRuns(DELEGATE, {})).filter((r) => r.agent === "agent.coding")).toEqual([]);
  }, 60_000);

  test("B2b: a client-asserted dev agent token is refused without dev auth (no client-claimed agent identity)", async () => {
    const { rt, admission: prodAdmission } = await bootProd(readersWithState);
    const url = await serveWithSessionAuth(rt, prodAdmission);
    const remote = remoteWithToken(url, `agent:${DELEGATE.tenant}:${DELEGATE.actor.id}`);
    await expect(remote.startRun(DELEGATE, { agent: "agent.coding", input: {} as Json, idempotencyKey: "wp23-prod-forged", assignmentRef: ASSIGNMENT_REF }))
      .rejects.toThrow(/unauthenticated/);
  }, 60_000);

  test("B2c: an agent session for a different actor than the SEA link delegate is denied", async () => {
    const { rt, admission: prodAdmission } = await bootProd(readersWithState);
    const url = await serveWithSessionAuth(rt, prodAdmission);
    const issued = await provisionSession(rt, "delegate-2", "agent");
    const remote = remoteWithToken(url, issued.token);
    const caller: Caller = { actor: { id: "delegate-2", kind: "agent" }, tenant: "local" };
    await expect(remote.startRun(caller, { agent: "agent.coding", input: {} as Json, idempotencyKey: "wp23-prod-other", assignmentRef: ASSIGNMENT_REF }))
      .rejects.toThrow(/assignment admission denied/);
  }, 60_000);

  test("B2d: a revoked agent session is refused (server-issued and revocable)", async () => {
    const { rt, admission: prodAdmission } = await bootProd(readersWithState);
    const url = await serveWithSessionAuth(rt, prodAdmission);
    const issued = await provisionSession(rt, DELEGATE.actor.id, "agent");
    await revokeSession(rt.service, SYSTEM_CALLER, issued.session.sid, "wp23 test revocation");
    const remote = remoteWithToken(url, issued.token);
    await expect(remote.startRun(DELEGATE, { agent: "agent.coding", input: {} as Json, idempotencyKey: "wp23-prod-revoked", assignmentRef: ASSIGNMENT_REF }))
      .rejects.toThrow(/unauthenticated/);
  }, 60_000);

  test("B3: without admitted session state for the assignment, the production lookup fails closed (no invented turn)", async () => {
    const { rt, admission: prodAdmission } = await bootProd(emptyReaders);
    const url = await serveWithSessionAuth(rt, prodAdmission);
    const issued = await provisionSession(rt, DELEGATE.actor.id, "agent");
    const remote = remoteWithToken(url, issued.token);
    await expect(remote.startRun(DELEGATE, { agent: "agent.coding", input: {} as Json, idempotencyKey: "wp23-prod-nosession", assignmentRef: ASSIGNMENT_REF }))
      .rejects.toThrow(/assignment admission denied/);
    expect((await rt.service.listRuns(DELEGATE, {})).filter((r) => r.agent === "agent.coding")).toEqual([]);
  }, 60_000);

  test("B4: turn adaptation passes an already-complete turn through and refuses a coding brief with no admitted state", async () => {
    const briefInput = { assignment: approved.assignment, caseContext: CASE_CONTEXT, agent: "agent.coding", input: { brief: approved.assignment.brief } };
    const briefAdmission = { verify: async () => undefined, lookup: async () => briefInput };
    expect(await withWorkbenchTurnInput(briefAdmission as never, emptyReaders).lookup(DELEGATE, ASSIGNMENT_REF)).toBeUndefined();
    const adapted = await withWorkbenchTurnInput(briefAdmission as never, readersWithState).lookup(DELEGATE, ASSIGNMENT_REF);
    expect(adapted?.input).toEqual(expectedTurn);
    const completeTurn = { ...briefInput, input: { sessionId: "s-x", workspaceId: "w-x", message: "already a turn" } };
    const completeAdmission = { verify: async () => undefined, lookup: async () => completeTurn };
    expect((await withWorkbenchTurnInput(completeAdmission as never, emptyReaders).lookup(DELEGATE, ASSIGNMENT_REF))?.input)
      .toEqual({ sessionId: "s-x", workspaceId: "w-x", message: "already a turn" });
    const otherAgent = { verify: async () => undefined, lookup: async () => ({ ...briefInput, agent: "agent.other", input: { anything: 1 } }) };
    expect((await withWorkbenchTurnInput(otherAgent as never, emptyReaders).lookup(DELEGATE, ASSIGNMENT_REF))?.input).toEqual({ anything: 1 });
  }, 60_000);
});

describe("#120 WP-23: durable agent sessions and assigned-start scoping", () => {
  test("C1: an agent-kind durable identity authenticates as kind agent; the default stays user; kind cannot change under an existing identity", async () => {
    const rt = await boot(emptyReaders);
    const user = await provisionSession(rt, "operator");
    expect((await authenticateSessionToken(rt.service, SYSTEM_CALLER, user.token))?.caller).toEqual({ tenant: "local", actor: { id: "operator", kind: "user" } });
    const agent = await provisionSession(rt, "delegate-1", "agent");
    expect((await authenticateSessionToken(rt.service, SYSTEM_CALLER, agent.token))?.caller).toEqual({ tenant: "local", actor: { id: "delegate-1", kind: "agent" } });
    await expect(ensureIdentity(rt.service, SYSTEM_CALLER, { tenant: "local", actorId: "delegate-1" })).rejects.toThrow(/kind/);
    await expect(ensureIdentity(rt.service, SYSTEM_CALLER, { tenant: "local", actorId: "wb-agent:coding", kind: "agent" })).rejects.toThrow(/actorId/);
  }, 60_000);

  test("C2: identity administration issues agent sessions only from the operator, and the one-human rule still refuses a second user identity", async () => {
    const rt = await boot(emptyReaders);
    const handlers = new Map<string, (input: unknown, ctx: never) => Promise<unknown>>();
    const component = identityAdminComponent({ getService: () => rt.service, systemCaller: SYSTEM_CALLER, operatorTenant: "local", operatorActorId: "operator", semanticRefs: {} });
    component.activate({ provide: (contract: { id: string }, handler: never) => handlers.set(contract.id, handler) } as never);
    const issue = handlers.get("identity.session.issue")!;
    const operatorCtx = { actor: { id: "operator", kind: "user" }, tenant: "local" } as never;
    const issuedAgent = await issue({ tenant: "local", actorId: "delegate-1", kind: "agent", cause: "wp23 test" }, operatorCtx) as { token: string; kind: string };
    expect(issuedAgent.kind).toBe("agent");
    expect((await authenticateSessionToken(rt.service, SYSTEM_CALLER, issuedAgent.token))?.caller.actor).toEqual({ id: "delegate-1", kind: "agent" });
    await expect(issue({ tenant: "local", actorId: "second-human" }, operatorCtx)).rejects.toThrow(/exactly one human/);
    const agentCtx = { actor: { id: "delegate-1", kind: "agent" }, tenant: "local" } as never;
    await expect(issue({ tenant: "local", actorId: "delegate-9", kind: "agent" }, agentCtx)).rejects.toThrow(/direct human operator/);
  }, 60_000);

  test("C3: agent principals are scoped to assigned starts; internal wb-agent principals, the operator and the system are unchanged", async () => {
    const calls: unknown[] = [];
    const fake = { startRun: async (caller: Caller, request: unknown) => { calls.push([caller, request]); return { runId: "r-scoped" }; } };
    const scoped = withAssignedStartScope(fake as unknown as Pick<RuntimeService, "startRun">);
    const delegate: Caller = { actor: { id: "delegate-1", kind: "agent" }, tenant: "local" };
    const ordinary = { agent: "agent.coding", input: {} as Json, idempotencyKey: "k-ordinary" };
    await expect(scoped.startRun(delegate, ordinary)).rejects.toThrow(/assigned/);
    expect(calls).toHaveLength(0);
    await expect(scoped.startRun(delegate, { ...ordinary, assignmentLinkId: LINK_ID })).resolves.toMatchObject({ runId: "r-scoped" });
    await expect(scoped.startRun({ actor: { id: "wb-agent:coding", kind: "agent" }, tenant: "local" }, ordinary)).resolves.toMatchObject({ runId: "r-scoped" });
    await expect(scoped.startRun({ actor: { id: "operator", kind: "user" }, tenant: "local" }, ordinary)).resolves.toMatchObject({ runId: "r-scoped" });
    await expect(scoped.startRun(SYSTEM_CALLER, ordinary)).resolves.toMatchObject({ runId: "r-scoped" });
    expect(calls).toHaveLength(4);
  }, 60_000);
});
