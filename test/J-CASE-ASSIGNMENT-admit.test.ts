// SEA-Forge#226 Route A, WB L2 (owner ruling 2026-12-11, R2/R4 WB side): delegate-first
// establishment. A Horizon-first delegated start cannot have a prior in-process handoff, so the
// admitted state the resolver and the turn adaptation read (`session-assignment-bindings` row)
// must be established by a verify-then-establish step BEFORE StartAssignedRun:
//
//   session.caseAssignment.admit {assignmentRef, sessionId, taskId?, delegateId?}
//
// The caller presents only a ref; every verified fact comes from the configured SEA assignment
// admission provider's answer over a fake SFWP `assignment_binding_get` seam (the same seam as
// J-WP23-sea-assignment-admission). No HandoffSource is involved. Invariants:
//  D1 an agent-kind delegate admits its own assignment -> the binding row folds; a re-admit is
//     idempotent (existing row returned, exactly one establishing event).
//  D2 an unverified/forged assignment is refused with ZERO rows written (state snapshot proof).
//  D3 an expired link is refused, zero rows.
//  D4 a wrong-delegate caller is refused, zero rows (provider-enforced, never payload-trusted).
//  D5 the local operator may admit for a delegate principal; a non-operator user is refused
//     before any provider read; payload-supplied assignment material is refused before any read.
//  D6 conflicting re-admits (same assignment, different session; same session, different
//     assignment) are refused and write nothing.
//  D7 an addressed taskId must match the session's admitted task binding; in-run calls and a
//     host with no admission provider are refused.
//  E1 end-to-end over the real server: admit (agent-kind session) -> Connect StartAssignedRun
//     -> the coding turn receives the adapted {sessionId, workspaceId, message (+taskId)} from
//     the approved Brief, and run.started retains the assignment and the runtime-synthesized
//     `verified_assignment`. Before admission the same start fails closed (the #70 gap).
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { createClient } from "@godspeedai/cognate-client";
import type { Caller } from "@godspeedai/cognate-runtime-api";
import type { Json, NewEvent } from "@godspeedai/cognate-events";
import { ProjectionRunner } from "@godspeedai/cognate-projections";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import { createRuntime, type Runtime } from "@godspeedai/cognate-runtime-bun";
import { connectTransport, seaAssignmentAdmission } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { buildActionPolicy, buildPolicy, LOCAL_OPERATOR, startServer, type AppServer } from "../src/server.ts";
import { sessionCaseAssignmentComponent } from "../src/capabilities/sessionCaseAssignment.ts";
import { agentConfigAgent, AGENT_CONFIG } from "../src/agents/agentConfig.ts";
import { sessionsProjection } from "../src/projections/sessions.ts";
import { sessionTaskBindingsProjection } from "../src/projections/sessionTaskBindings.ts";
import { sessionAssignmentBindingsProjection, type SessionAssignmentBindingRow } from "../src/projections/sessionAssignmentBindings.ts";
import { GATE_G3_INSTRUCTION, approvedGateG3, approvedSlowGate } from "./handoff-fixture.ts";
import { bootAimock, withTempHome } from "./helpers.ts";
import { ACCEPTANCE, createTask, inv, seed, waitUntil, wbRows } from "./wb-helpers.ts";

const SYSTEM_CALLER: Caller = { actor: { id: "system", kind: "system" }, tenant: "local" };
const OPERATOR_CTX = { actor: { id: "operator", kind: "user" }, tenant: "local" };
const DELEGATE_CTX = { actor: { id: "delegate-1", kind: "agent" }, tenant: "local" };
const DELEGATE_CALLER: Caller = { actor: { id: "delegate-1", kind: "agent" }, tenant: "local" };
const LINK_ID = "link-226-1";
const DIGEST = "e".repeat(64);
const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2000-01-01T00:00:00.000Z";

const gateG3 = approvedGateG3();
const REF = { caseId: "case-0001", assignmentId: gateG3.assignment.assignment_id, episodeRef: gateG3.assignment.episode_ref, linkId: LINK_ID };

// Mutable served-binding seam: each test re-points what SEA "serves" before acting.
let servedDelegate = "delegate-1";
let servedLinkId = LINK_ID;
let servedExpiresAt = FUTURE;
let serveBinding = true;
const sentRequests: unknown[] = [];
const servedAssignments = new Map<string, ReturnType<typeof approvedGateG3>>([[gateG3.assignment.assignment_id, gateG3]]);
const fakeSeaSend = async (request: unknown) => {
  sentRequests.push(request);
  const assignmentId = (request as { assignment_id?: string }).assignment_id ?? "";
  const candidate = servedAssignments.get(assignmentId);
  if (!serveBinding || !candidate) return {};
  return {
    binding: {
      assignment: candidate.assignment,
      link: { link_id: servedLinkId, delegate: servedDelegate, delegator: "operator-1", expires_at: servedExpiresAt },
      world_ref: candidate.caseContext.worldRef,
      episode_kind: candidate.caseContext.kind,
      binding_digest: DIGEST,
    },
  };
};
const fakeAdmission = () => seaAssignmentAdmission({
  endpoint: "/nonexistent/226-fake.sock",
  principal: { actorId: "operator-1", role: "service" },
  semanticRef: "fde-sop.work::Task",
  tenantOf: () => "local",
  agentOf: () => "agent.coding",
  send: fakeSeaSend,
});

/** Barrier admission provider: `verify` holds each caller at a gate until both concurrent admits
 *  have arrived, so the race window (both verified, neither yet folded) is entered deterministically
 *  rather than by scheduling luck (the containedProfileAuthority barrier pattern). */
const barrierAdmission = (parties = 2) => {
  const base = fakeAdmission();
  let arrivals = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return {
    verify: async (...args: Parameters<typeof base.verify>) => {
      arrivals++;
      if (arrivals >= parties) release();
      await held;
      return base.verify(...args);
    },
    lookup: (...args: Parameters<typeof base.lookup>) => base.lookup(...args),
  } as unknown as ReturnType<typeof fakeAdmission>;
};

let runtimes: Runtime[] = [];
let apps: AppServer[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  for (const rt of runtimes.splice(0)) await rt.close().catch(() => {});
  servedDelegate = "delegate-1";
  servedLinkId = LINK_ID;
  servedExpiresAt = FUTURE;
  serveBinding = true;
  sentRequests.length = 0;
  servedAssignments.clear();
  servedAssignments.set(gateG3.assignment.assignment_id, gateG3);
});

type AdmitHandler = (input: unknown, ctx: never) => Promise<unknown>;

/** A minimal real runtime: the recording agent, the three session projections, and the
 *  case-assignment component's handlers captured directly (the identity-admin C2 pattern). */
async function bootHarness(admission: ReturnType<typeof fakeAdmission> | null = fakeAdmission(), expertIds: readonly string[] = []) {
  const rt = await createRuntime({
    store: ":memory:",
    agents: [agentConfigAgent], execution: { recorders: [AGENT_CONFIG] },
    policy: { authorize: () => ({ allow: true, policyId: "t", reason: "ok" }) } as never,
    actions: buildActionPolicy(),
    projections: [
      { projection: sessionsProjection, public: true },
      { projection: sessionTaskBindingsProjection, public: true },
      { projection: sessionAssignmentBindingsProjection, public: true },
    ],
  });
  runtimes.push(rt);
  const handlers = new Map<string, AdmitHandler>();
  const component = sessionCaseAssignmentComponent({
    getService: () => rt.service,
    systemCaller: SYSTEM_CALLER,
    handoffSource: null,
    expertAssignmentIds: async () => expertIds,
    candidatesRef: undefined,
    handoffRef: undefined,
    admitRef: undefined,
    seaAssignmentAdmission: admission,
  } as never);
  component.activate({ provide: (contract: { id: string }, handler: AdmitHandler) => handlers.set(contract.id, handler) } as never);
  const admit = handlers.get("session.caseAssignment.admit")!;
  expect(admit).toBeDefined();

  const waitRow = async (name: string, sessionId: string) => waitUntil(`a folded ${name} row for ${sessionId}`, async () => {
    const rows = (await rt.service.readProjection(SYSTEM_CALLER, { name })).rows;
    return rows.find((r) => {
      const v = r.value as { sessionId?: string; id?: string };
      return v?.sessionId === sessionId || v?.id === sessionId;
    })?.value;
  }, 30_000);

  const record = async (input: Json, correlationId: string, idempotencyKey: string) => {
    const { runId } = await rt.service.startRun(SYSTEM_CALLER, { agent: AGENT_CONFIG, input, correlationId, scopeId: correlationId.slice("session:".length), idempotencyKey });
    for (;;) {
      const run = await rt.service.getRun(SYSTEM_CALLER, { runId });
      if (run.status === "completed") return runId;
      if (run.status === "failed" || run.status === "cancelled") throw new Error(`recording run ${runId} ${run.status}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  const seedSession = async (sessionId: string, workspaceId = "w1") => {
    await record({ kind: "session.created", sessionId, workspaceId, title: "New Session" } as unknown as Json, `session:${sessionId}`, `seed-session:${sessionId}`);
    await waitRow("sessions", sessionId);
  };
  const seedTaskBinding = async (sessionId: string, taskId: string, workspaceId = "w1") => {
    await record({ kind: "session.recorded", events: [{ type: "session.task.bound", payload: { sessionId, workspaceId, taskId } }] } as unknown as Json, `session:${sessionId}`, `seed-task:${sessionId}`);
    await waitRow("session-task-bindings", sessionId);
  };
  const snapshot = async () => ({
    sessions: (await rt.service.readProjection(SYSTEM_CALLER, { name: "sessions" })).rows.map((r) => r.value),
    taskBindings: (await rt.service.readProjection(SYSTEM_CALLER, { name: "session-task-bindings" })).rows.map((r) => r.value),
    assignmentBindings: (await rt.service.readProjection(SYSTEM_CALLER, { name: "session-assignment-bindings" })).rows.map((r) => r.value),
    runs: (await rt.service.listRuns(SYSTEM_CALLER, {})).map((r) => r.runId).sort(),
  });
  const boundEvents = async () => (await rt.store.readAll({ afterPosition: 0, limit: 2000 })).filter((e) => e.eventType === "session.assignment.bound").length;
  const assignmentRow = async (sessionId?: string) => {
    const rows = (await rt.service.readProjection(SYSTEM_CALLER, { name: "session-assignment-bindings" })).rows.map((r) => r.value) as unknown as SessionAssignmentBindingRow[];
    return sessionId ? rows.find((r) => r.sessionId === sessionId) : rows[0];
  };
  return { rt, admit, seedSession, seedTaskBinding, snapshot, boundEvents, assignmentRow, waitRow };
}

const admitInput = (sessionId: string, extra: Record<string, unknown> = {}) => ({ assignmentRef: { ...REF }, sessionId, ...extra });

describe("#226 WB L2: delegate-first admit at the handler seam", () => {
  test("D1: an agent-kind delegate admits its own assignment; re-admit is idempotent with one establishing event", async () => {
    const h = await bootHarness();
    await h.seedSession("s-226-1");
    const first = await h.admit(admitInput("s-226-1"), DELEGATE_CTX as never) as Record<string, unknown>;
    expect(first).toMatchObject({ sessionId: "s-226-1", workspaceId: "w1", assignmentId: REF.assignmentId, caseId: "case-0001", delegateId: "delegate-1", alreadyAdmitted: false });
    await h.waitRow("session-assignment-bindings", "s-226-1");
    expect(await h.assignmentRow("s-226-1")).toMatchObject({ sessionId: "s-226-1", assignmentId: REF.assignmentId });
    expect(await h.boundEvents()).toBe(1);

    const again = await h.admit(admitInput("s-226-1"), DELEGATE_CTX as never) as Record<string, unknown>;
    expect(again).toMatchObject({ alreadyAdmitted: true, sessionId: "s-226-1", assignmentId: REF.assignmentId });
    expect(await h.boundEvents()).toBe(1);
    expect((await h.snapshot()).assignmentBindings).toHaveLength(1);
  }, 60_000);

  test("D2: an unverified assignment is refused and writes zero rows", async () => {
    serveBinding = false;
    const h = await bootHarness();
    await h.seedSession("s-226-2");
    const before = await h.snapshot();
    await expect(h.admit(admitInput("s-226-2"), DELEGATE_CTX as never)).rejects.toThrow(/not verified|refused/);
    expect(await h.snapshot()).toEqual(before);
    expect(await h.boundEvents()).toBe(0);
  }, 60_000);

  test("D3: an expired link is refused and writes zero rows", async () => {
    servedExpiresAt = PAST;
    const h = await bootHarness();
    await h.seedSession("s-226-3");
    const before = await h.snapshot();
    await expect(h.admit(admitInput("s-226-3"), DELEGATE_CTX as never)).rejects.toThrow(/expired|not verified|refused/);
    expect(await h.snapshot()).toEqual(before);
    expect(await h.boundEvents()).toBe(0);
  }, 60_000);

  test("D4: a wrong-delegate caller is refused and writes zero rows", async () => {
    const h = await bootHarness();
    await h.seedSession("s-226-4");
    const before = await h.snapshot();
    // Another agent principal than the served link's delegate: the provider refuses it.
    await expect(h.admit(admitInput("s-226-4"), { actor: { id: "delegate-2", kind: "agent" }, tenant: "local" } as never)).rejects.toThrow(/not verified|refused|delegate/);
    // The delegate itself naming a different delegate principal is refused before any read.
    const reads = sentRequests.length;
    await expect(h.admit(admitInput("s-226-4", { delegateId: "delegate-2" }), DELEGATE_CTX as never)).rejects.toThrow(/delegate/);
    expect(sentRequests.length).toBe(reads);
    expect(await h.snapshot()).toEqual(before);
    expect(await h.boundEvents()).toBe(0);
  }, 60_000);

  test("D5: the operator admits for a delegate; a non-operator user and payload-carried assignment material are refused pre-read", async () => {
    const h = await bootHarness();
    await h.seedSession("s-226-5");
    const admitted = await h.admit(admitInput("s-226-5", { delegateId: "delegate-1" }), OPERATOR_CTX as never) as Record<string, unknown>;
    expect(admitted).toMatchObject({ delegateId: "delegate-1", alreadyAdmitted: false });
    await h.waitRow("session-assignment-bindings", "s-226-5");

    await h.seedSession("s-226-5b");
    const before = await h.snapshot();
    const reads = sentRequests.length;
    await expect(h.admit(admitInput("s-226-5b"), { actor: { id: "alice", kind: "user" }, tenant: "local" } as never)).rejects.toThrow(/delegate|operator|may admit|refused/);
    await expect(h.admit(admitInput("s-226-5b", { assignment: gateG3.assignment }), DELEGATE_CTX as never)).rejects.toThrow(/never supplied|refused/);
    expect(sentRequests.length).toBe(reads);
    expect(await h.snapshot()).toEqual(before);
  }, 60_000);

  test("D6: conflicting re-admits are refused and write nothing", async () => {
    const h = await bootHarness();
    await h.seedSession("s-226-6a");
    await h.seedSession("s-226-6b");
    await h.admit(admitInput("s-226-6a"), DELEGATE_CTX as never);
    await h.waitRow("session-assignment-bindings", "s-226-6a");
    const before = await h.snapshot();
    // Same assignment, different session.
    await expect(h.admit(admitInput("s-226-6b"), DELEGATE_CTX as never)).rejects.toThrow(/conflict/);
    expect(await h.snapshot()).toEqual(before);

    // Same session, different assignment.
    const slow = approvedSlowGate();
    servedAssignments.set(slow.assignment.assignment_id, slow);
    const slowRef = { caseId: "case-0001", assignmentId: slow.assignment.assignment_id, episodeRef: slow.assignment.episode_ref, linkId: LINK_ID };
    await expect(h.admit({ assignmentRef: slowRef, sessionId: "s-226-6a" }, DELEGATE_CTX as never)).rejects.toThrow(/conflict/);
    expect(await h.snapshot()).toEqual(before);
    expect(await h.boundEvents()).toBe(1);
  }, 60_000);

  test("D7: task addressing must match the admitted binding; in-run calls and an unconfigured host are refused", async () => {
    const h = await bootHarness();
    await h.seedSession("s-226-7");
    const before = await h.snapshot();
    await expect(h.admit(admitInput("s-226-7", { taskId: "t-other" }), DELEGATE_CTX as never)).rejects.toThrow(/task/);
    expect(await h.snapshot()).toEqual(before);
    await h.seedTaskBinding("s-226-7", "t-226");
    const ok = await h.admit(admitInput("s-226-7", { taskId: "t-226" }), DELEGATE_CTX as never) as Record<string, unknown>;
    expect(ok).toMatchObject({ taskId: "t-226", alreadyAdmitted: false });

    await h.seedSession("s-226-7b");
    await expect(h.admit(admitInput("s-226-7b"), { actor: { id: "delegate-1", kind: "agent" }, tenant: "local", runId: "run-inside" } as never)).rejects.toThrow(/run|direct/);
    await expect(h.admit(admitInput("s-226-7b"), { actor: { id: "wb-agent:coding", kind: "agent" }, tenant: "local", runId: "run-inside" } as never)).rejects.toThrow();

    const unconfigured = await bootHarness(null);
    await unconfigured.seedSession("s-226-7c");
    const beforeUnconfigured = await unconfigured.snapshot();
    await expect(unconfigured.admit(admitInput("s-226-7c"), DELEGATE_CTX as never)).rejects.toThrow(/not configured|refused/);
    expect(await unconfigured.snapshot()).toEqual(beforeUnconfigured);
  }, 60_000);

  test("D8: concurrent admits of one assignment to two sessions bind exactly once; the loser conflicts", async () => {
    const h = await bootHarness(barrierAdmission());
    await h.seedSession("s-226-8a");
    await h.seedSession("s-226-8b");
    // Both admits are in flight past verification before either establishes (barrier in verify).
    const settled = await Promise.allSettled([
      h.admit(admitInput("s-226-8a"), DELEGATE_CTX as never),
      h.admit(admitInput("s-226-8b"), DELEGATE_CTX as never),
    ]);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/conflict/);
    expect(await h.boundEvents()).toBe(1);
    const rows = (await h.snapshot()).assignmentBindings;
    expect(rows).toHaveLength(1);
    // The winner's re-admit stays idempotent: still one row, still one establishing event.
    const winner = (fulfilled[0] as PromiseFulfilledResult<Record<string, unknown>>).value;
    expect(rows).toMatchObject([{ sessionId: winner.sessionId as string, assignmentId: REF.assignmentId }]);
    const again = await h.admit(admitInput(winner.sessionId as string), DELEGATE_CTX as never) as Record<string, unknown>;
    expect(again).toMatchObject({ alreadyAdmitted: true });
    expect(await h.boundEvents()).toBe(1);
    expect((await h.snapshot()).assignmentBindings).toHaveLength(1);
  }, 60_000);

  test("D9: concurrent admits of two assignments to one session bind exactly once; the loser conflicts", async () => {
    const slow = approvedSlowGate();
    servedAssignments.set(slow.assignment.assignment_id, slow);
    const slowRef = { caseId: "case-0001", assignmentId: slow.assignment.assignment_id, episodeRef: slow.assignment.episode_ref, linkId: LINK_ID };
    const h = await bootHarness(barrierAdmission());
    await h.seedSession("s-226-9");
    const settled = await Promise.allSettled([
      h.admit(admitInput("s-226-9"), DELEGATE_CTX as never),
      h.admit({ assignmentRef: slowRef, sessionId: "s-226-9" }, DELEGATE_CTX as never),
    ]);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/conflict/);
    expect(await h.boundEvents()).toBe(1);
    expect((await h.snapshot()).assignmentBindings).toHaveLength(1);
  }, 60_000);

  test("policy: admit is granted to the operator and to agent principals, never to a non-operator user", async () => {
    const policy = buildPolicy();
    const decide = async (actor: Caller["actor"]) => (await policy.authorize({ caller: { actor, tenant: "local" }, actor, tenant: "local", action: "capability.invoke", resource: "session.caseAssignment.admit", capability: { id: "session.caseAssignment.admit", version: "1.0.0" } } as never)).allow;
    expect(await decide({ id: "operator", kind: "user" })).toBe(true);
    expect(await decide({ id: "delegate-1", kind: "agent" })).toBe(true);
    expect(await decide({ id: "alice", kind: "user" })).toBe(false);
  }, 60_000);
});

describe("#226 delegate-first run.started fold: upgrades the admitted row, handoff unchanged", () => {
  const at = "2026-12-11T00:00:00.000Z";
  const ev = (partial: Partial<NewEvent>): NewEvent => ({
    eventType: "session.assignment.bound", schemaVersion: 1, occurredAt: at, tenant: "local",
    correlationId: "session:s-fold", causationId: null, runId: null, scopeId: "s-fold",
    payload: {}, metadata: {}, ...partial,
  });
  const admitted = (sessionId: string, assignmentId: string) => ev({
    eventType: "session.assignment.bound",
    correlationId: `session:${sessionId}`, scopeId: sessionId,
    payload: { sessionId, assignmentId, workspaceId: "w1" } as unknown as Json,
  });
  // A delegate-first start carries no `session:` correlation (the Connect handler passes none and
  // the runtime generates one — or the assignment id via the start helper). Its assignment is in
  // metadata, and the governed start freezes `session:<id>` as the admission binding's governing
  // context in metadata; the adapted turn input also names the session.
  const delegateStarted = (sessionId: string, assignmentId: string, runId: string, extra: { governing?: string; inputSession?: string } = {}) => ev({
    eventType: "run.started",
    correlationId: assignmentId, runId, scopeId: "runtime",
    payload: { input: { sessionId: extra.inputSession ?? sessionId, workspaceId: "w1", message: "brief" } } as unknown as Json,
    metadata: {
      assignment: { assignment_id: assignmentId },
      ...(extra.governing === undefined ? {} : { admissionBinding: { governing_context: extra.governing } }),
    } as unknown as { readonly [key: string]: Json },
  });
  const handOffStarted = (sessionId: string, assignmentId: string, runId: string) => ev({
    eventType: "run.started",
    correlationId: `session:${sessionId}`, runId, scopeId: sessionId,
    payload: { input: { sessionId, workspaceId: "w1", message: "brief" } } as unknown as Json,
    metadata: { assignment: { assignment_id: assignmentId } } as unknown as { readonly [key: string]: Json },
  });

  const seededStore = async (events: readonly NewEvent[]) => {
    const store = createMemoryStore();
    await store.commit({
      appends: [{ streamId: "seed", expectedVersion: 0, events: [...events] }],
      idempotency: { scope: "seed", key: randomUUID(), fingerprint: createHash("sha256").update(JSON.stringify(events)).digest("hex") },
    });
    return store;
  };
  const rowsOf = async (store: ReturnType<typeof createMemoryStore>) =>
    (await store.listProjection("session-assignment-bindings")).sort((a, b) => a.key.localeCompare(b.key));

  test("admitted rows gain runId from a delegate-first run.started (governing-context and input paths); mismatches and replay/rebuild agree; handoff rows unchanged", async () => {
    const events: readonly NewEvent[] = [
      admitted("s-fold", "assign-a"),
      // Governing-context path: metadata assignment + session both match the admitted row.
      delegateStarted("s-fold", "assign-a", "run-fold-1", { governing: "session:s-fold" }),
      // Mismatch on governing session: must not upgrade s-fold nor create an s-other row.
      delegateStarted("s-fold", "assign-a", "run-other", { governing: "session:s-other", inputSession: "s-other" }),
      // Mismatch on assignment: must not upgrade s-fold.
      delegateStarted("s-fold", "assign-z", "run-wrong-assignment", { governing: "session:s-fold" }),
      admitted("s-fold2", "assign-b"),
      // Input-session path: no governing context frozen, the adapted turn names the session.
      delegateStarted("s-fold2", "assign-b", "run-fold-2"),
      // Handoff-shaped start with no prior admitted row: creates its row exactly as before.
      handOffStarted("s-hand", "assign-c", "run-hand-1"),
    ];
    const expected: { key: string; value: Json }[] = [
      { key: "local/s-fold", value: { sessionId: "s-fold", assignmentId: "assign-a", runId: "run-fold-1", workspaceId: "w1" } },
      { key: "local/s-fold2", value: { sessionId: "s-fold2", assignmentId: "assign-b", runId: "run-fold-2", workspaceId: "w1" } },
      { key: "local/s-hand", value: { sessionId: "s-hand", assignmentId: "assign-c", runId: "run-hand-1" } },
    ];

    const store = await seededStore(events);
    const runner = new ProjectionRunner(store, sessionAssignmentBindingsProjection);
    expect((await runner.catchUp()).status).toBe("ok");
    expect(await rowsOf(store)).toEqual(expected);
    // Retry (no-op from checkpoint) and rebuild reach the same rows.
    expect((await runner.retry()).status).toBe("ok");
    expect(await rowsOf(store)).toEqual(expected);
    expect((await runner.rebuild()).status).toBe("ok");
    expect(await rowsOf(store)).toEqual(expected);

    // Replay: a fresh store rebuilt from position 0 over the same events agrees.
    const fresh = await seededStore(events);
    const replay = new ProjectionRunner(fresh, sessionAssignmentBindingsProjection);
    expect((await replay.rebuild()).status).toBe("ok");
    expect(await rowsOf(fresh)).toEqual(expected);
  }, 60_000);
});

describe("one execution per case step", () => {
  test("a session is not admitted to a step an Expert already has", async () => {
    const h = await bootHarness(fakeAdmission(), ["assign:case-0001:item-03"]);
    await h.seedSession("s-taken");
    await expect(h.admit(admitInput("s-taken"), DELEGATE_CTX as never)).rejects.toThrow(/already been given to an agent/);
    expect(await h.assignmentRow("s-taken")).toBeUndefined();
  });
});

describe("#226 WB L2: delegate-first end-to-end over the real server", () => {
  test("E1: admit -> Connect StartAssignedRun adapts the brief into the coding turn and freezes the synthesized verified_assignment", async () => {
    await withTempHome(async (home) => {
      const aimock = await bootAimock();
      const app = await startServer({ executionPosture: "uncontained-local", port: 0, home, seaAssignmentAdmission: fakeAdmission() });
      apps.push(app);
      try {
        const operatorClient = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => app.operatorSessionToken), caller: LOCAL_OPERATOR });
        const { workspaceId } = await seed(operatorClient, home, aimock.port);
        const taskId = await createTask(app, operatorClient, workspaceId, "Governed delegate-first task", { acceptance: ACCEPTANCE });
        await inv(operatorClient, "task.criterion.approve", {
          taskId, requirementSource: "issue:test#226",
          instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:config", revision: "rev-1" } },
        });
        await waitUntil("criterion approved on the task row", async () => {
          const row = (await wbRows(app)).get(`task/${taskId}`) as { approvedCriterion?: { criterionId?: string } } | undefined;
          return row?.approvedCriterion?.criterionId ? row : undefined;
        });
        const newGovernedSession = async () => {
          const { sessionId } = (await inv(operatorClient, "session.create", { workspaceId, requestId: randomUUID() })) as unknown as { sessionId: string };
          await waitUntil("session row folded", async () => ((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "sessions" })).rows.some((r) => r.key === sessionId) || undefined));
          await inv(operatorClient, "session.task.bind", { sessionId, taskId });
          await waitUntil("session bound to the governed task", async () => ((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-task-bindings" })).rows.some((r) => (r.value as { sessionId?: string }).sessionId === sessionId) || undefined));
          return sessionId;
        };
        const sessionId = await newGovernedSession();

        const issued = (await inv(operatorClient, "identity.session.issue", { tenant: "local", actorId: "delegate-1", kind: "agent", cause: "226 delegate-first test" })) as unknown as { token: string };
        const remote = createRemoteRuntimeService(connectTransport(app.url), () => issued.token);
        const delegateClient = createClient({ service: remote, caller: DELEGATE_CALLER });
        const unknownSession = await newGovernedSession();
        void unknownSession;

        // Before establishment the delegate-first start fails closed: no admitted turn state.
        await expect(remote.startRun(DELEGATE_CALLER, { agent: "agent.coding", input: {} as Json, idempotencyKey: "226-pre-admit", assignmentRef: REF })).rejects.toThrow(/assignment admission denied/);

        // Admission refuses an agent the person was not shown, and freezes the model for the run.
        const chosen = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "model-config" })).rows.find((r) => r.key.endsWith("current"))!.value as unknown as { providerId: string; baseURL: string; protocol: string; model: string };
        const expectedRoute = { providerId: chosen.providerId, baseURL: chosen.baseURL, model: chosen.model };
        const { agent } = (await inv(operatorClient, "case.handoff.status", { handoffs: [], agent: { sessionId, delegateId: "delegate-1", taskId } })) as unknown as { agent: { digest: string; model: typeof expectedRoute } };
        expect(agent.model).toEqual(expectedRoute);
        await expect(inv(delegateClient, "session.caseAssignment.admit", { assignmentRef: REF, sessionId, taskId, expectedDefinition: "shown-before-a-change" }))
          .rejects.toThrow(/not the one you were shown/);
        const admitted = (await inv(delegateClient, "session.caseAssignment.admit", { assignmentRef: REF, sessionId, taskId, expectedDefinition: agent.digest, origin: { caseTitle: "Case", stepTitle: "Step" } })) as unknown as Record<string, unknown>;
        expect(admitted).toMatchObject({ sessionId, workspaceId, assignmentId: REF.assignmentId, taskId, delegateId: "delegate-1", alreadyAdmitted: false });
        await waitUntil("the admitted assignment binding row", async () => {
          const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-assignment-bindings" })).rows;
          return rows.find((r) => (r.value as unknown as SessionAssignmentBindingRow).sessionId === sessionId)?.value;
        });

        // The step is now this session's: the Expert route cannot start it a second time.
        await expect(inv(operatorClient, "expert.converse", { id: "assign:case-0001:item-03", requestId: "again", expertId: "product-manager", workspaceId, message: "Do it again." }))
          .rejects.toThrow(/already been given to an agent/);

        // A wrong-delegate caller cannot admit (production auth + handler scope), and writes nothing.
        const other = (await inv(operatorClient, "identity.session.issue", { tenant: "local", actorId: "delegate-2", kind: "agent", cause: "226 wrong delegate" })) as unknown as { token: string };
        const otherClient = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => other.token), caller: { actor: { id: "delegate-2", kind: "agent" }, tenant: "local" } });
        const rowsBefore = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-assignment-bindings" })).rows.map((r) => r.value);
        await expect(inv(otherClient, "session.caseAssignment.admit", { assignmentRef: REF, sessionId: unknownSession })).rejects.toThrow();
        expect((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-assignment-bindings" })).rows.map((r) => r.value)).toEqual(rowsBefore);

        const { runId } = await remote.startRun(DELEGATE_CALLER, { agent: "agent.coding", input: {} as Json, idempotencyKey: "226-admit-e2e-1", assignmentRef: REF });
        const run = await waitUntil(`assigned run ${runId} to settle`, async () => {
          const current = await app.runtime.service.getRun(LOCAL_OPERATOR, { runId });
          return current.status === "running" ? undefined : current;
        }, 60_000);
        expect(run.status).toBe("completed");
        expect(run.input).toMatchObject({ sessionId, workspaceId, message: GATE_G3_INSTRUCTION, taskId });
        // The delegate-first run's start must have upgraded the admitted row with its runId
        // (AssignmentChip reads binding.runId for the view and interrupt/resume/spend controls).
        const boundRow = await waitUntil("the admitted binding row carries the delegate-first runId", async () => {
          const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-assignment-bindings" })).rows;
          const row = rows.find((r) => (r.value as unknown as SessionAssignmentBindingRow).sessionId === sessionId)?.value as unknown as SessionAssignmentBindingRow | undefined;
          return row?.runId === runId ? row : undefined;
        }, 30_000);
        expect(boundRow.runId).toBe(runId);

        // The operator, whose delegate this is, reads the step back; another delegate is refused.
        const ask = { handoffs: [{ caseId: REF.caseId, planItemId: "item-03" }] };
        const read = (await inv(operatorClient, "case.handoff.status", ask)) as unknown as { handoffs: { state: string; link: string; place?: unknown }[] };
        expect(read.handoffs[0]!.state).toBe("answered");
        expect(read.handoffs[0]!.place).toEqual({ sessionId });
        await expect(inv(delegateClient, "case.handoff.status", ask)).rejects.toThrow();

        const events = [];
        for await (const event of app.runtime.service.events(LOCAL_OPERATOR, { runId })) events.push(event);
        const started = events.find((e) => e.eventType === "run.started")!;
        const metadata = started.metadata as { assignment?: Record<string, unknown>; assignmentLinkId?: string; verifiedAssignment?: unknown; admissionBinding?: Record<string, unknown> };
        expect(metadata.assignment?.assignment_id).toBe(REF.assignmentId);
        expect(metadata.assignment?.brief).toBeUndefined();
        expect(metadata.assignmentLinkId).toBe(LINK_ID);
        const expectedVerified = { owner: "sea-forge", kind: "case_assignment", identity: REF.assignmentId, revision: DIGEST };
        expect(metadata.verifiedAssignment).toEqual(expectedVerified);
        expect(metadata.admissionBinding?.verified_assignment).toEqual(expectedVerified);
        const turn = events.find((e) => e.eventType === "session.turn.started")!;
        expect(turn.payload).toMatchObject({ sessionId, workspaceId, message: GATE_G3_INSTRUCTION });

        const replay = await remote.startRun(DELEGATE_CALLER, { agent: "agent.coding", input: {} as Json, idempotencyKey: "226-admit-e2e-1", assignmentRef: REF });
        expect(replay.runId).toBe(runId);
      } finally {
        await aimock.stop();
      }
    });
  }, 120_000);
});

/** An OpenAI-compatible endpoint that counts what it is sent. It can fail its first request, which the run retries. */
function countingModel(afterFailing?: () => void) {
  const got: unknown[] = [];
  const server = Bun.serve({ port: 0, async fetch(request) {
    got.push(await request.json().catch(() => null));
    if (afterFailing && got.length === 1) { afterFailing(); return Response.json({ error: { message: "try again" } }, { status: 503 }); }
    return Response.json({ id: "r", object: "chat.completion", created: 0, model: "counted", choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  } });
  return { got, baseURL: `http://127.0.0.1:${server.port}/v1`, stop: () => void server.stop(true) };
}

describe("what was admitted is what runs", () => {
  test("a session given another task, and another provider made current mid-run, change nothing for the admitted run", async () => {
    await withTempHome(async (home) => {
      const aimock = await bootAimock();
      const app = await startServer({ executionPosture: "uncontained-local", port: 0, home, seaAssignmentAdmission: fakeAdmission() });
      apps.push(app);
      let switchProvider = () => {};
      const backoff = process.env.MODEL_RETRY_BACKOFF_MS;
      process.env.MODEL_RETRY_BACKOFF_MS = "3000";
      // Made current while the run waits to try its failed request again.
      const admittedModel = countingModel(() => switchProvider());
      const otherModel = countingModel();
      try {
        const operatorClient = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => app.operatorSessionToken), caller: LOCAL_OPERATOR });
        const { workspaceId } = await seed(operatorClient, home, aimock.port);
        const current = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "model-config" })).rows.find((r) => r.key.endsWith("current"))!.value as unknown as { providerId: string; protocol: string; model: string };
        const route = { providerId: current.providerId, protocol: current.protocol, model: current.model };
        await inv(operatorClient, "model.configure", { ...route, baseURL: admittedModel.baseURL });
        let switched: Promise<unknown> | undefined;
        switchProvider = () => { switched = inv(operatorClient, "model.configure", { ...route, baseURL: otherModel.baseURL }).catch((error) => error); };
        const governedTask = async (title: string) => {
          const taskId = await createTask(app, operatorClient, workspaceId, title, { acceptance: ACCEPTANCE });
          await inv(operatorClient, "task.criterion.approve", { taskId, requirementSource: "issue:test#frozen", instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:config", revision: "rev-1" } } });
          await waitUntil("criterion approved", async () => ((await wbRows(app)).get(`task/${taskId}`) as { approvedCriterion?: { criterionId?: string } } | undefined)?.approvedCriterion?.criterionId || undefined);
          return taskId;
        };
        const confirmed = await governedTask("The task that was confirmed");
        const later = await governedTask("Another task");
        const { sessionId } = (await inv(operatorClient, "session.create", { workspaceId, requestId: randomUUID() })) as unknown as { sessionId: string };
        await waitUntil("session row folded", async () => ((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "sessions" })).rows.some((r) => r.key === sessionId) || undefined));
        const bind = async (taskId: string) => {
          await inv(operatorClient, "session.task.bind", { sessionId, taskId });
          await waitUntil("session bound", async () => ((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-task-bindings" })).rows.some((r) => (r.value as { sessionId?: string; taskId?: string }).sessionId === sessionId && (r.value as { taskId?: string }).taskId === taskId) || undefined));
        };
        await bind(confirmed);
        const issued = (await inv(operatorClient, "identity.session.issue", { tenant: "local", actorId: "delegate-1", kind: "agent", cause: "frozen test" })) as unknown as { token: string };
        const remote = createRemoteRuntimeService(connectTransport(app.url), () => issued.token);
        const delegateClient = createClient({ service: remote, caller: DELEGATE_CALLER });

        // Another product's request without what the person was shown admits nothing.
        const origin = { caseTitle: "Case", stepTitle: "Step" };
        await expect(inv(delegateClient, "session.caseAssignment.admit", { assignmentRef: REF, sessionId, taskId: confirmed, origin })).rejects.toThrow(/must say which agent definition/);
        const { agent } = (await inv(operatorClient, "case.handoff.status", { handoffs: [], agent: { sessionId, delegateId: "delegate-1", taskId: confirmed } })) as unknown as { agent: { digest: string } };
        await inv(delegateClient, "session.caseAssignment.admit", { assignmentRef: REF, sessionId, taskId: confirmed, origin, expectedDefinition: agent.digest });
        await bind(later);

        const { runId } = await remote.startRun(DELEGATE_CALLER, { agent: "agent.coding", input: {} as Json, idempotencyKey: "frozen-1", assignmentRef: REF });
        const run = await waitUntil("the run settles", async () => {
          const now = await app.runtime.service.getRun(LOCAL_OPERATOR, { runId });
          return now.status === "running" ? undefined : now;
        }, 60_000);
        await switched;
        expect({ status: run.status, task: (run.input as { taskId?: string }).taskId, admitted: admittedModel.got.length, other: otherModel.got.length })
          .toEqual({ status: "completed", task: confirmed, admitted: 2, other: 0 });
      } finally {
        admittedModel.stop(); otherModel.stop();
        if (backoff === undefined) delete process.env.MODEL_RETRY_BACKOFF_MS; else process.env.MODEL_RETRY_BACKOFF_MS = backoff;
        await aimock.stop?.();
      }
    });
  }, 120_000);

  test("a network failure names the provider the run used, not the one made current since", async () => {
    await withTempHome(async (home) => {
      const aimock = await bootAimock();
      const app = await startServer({ executionPosture: "uncontained-local", port: 0, home, seaAssignmentAdmission: fakeAdmission() });
      apps.push(app);
      const backoff = process.env.MODEL_RETRY_BACKOFF_MS;
      process.env.MODEL_RETRY_BACKOFF_MS = "10";
      const gone = countingModel();
      const other = countingModel();
      try {
        const operatorClient = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => app.operatorSessionToken), caller: LOCAL_OPERATOR });
        const { workspaceId } = await seed(operatorClient, home, aimock.port);
        const current = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "model-config" })).rows.find((r) => r.key.endsWith("current"))!.value as unknown as { providerId: string; protocol: string; model: string };
        const route = { providerId: current.providerId, protocol: current.protocol, model: current.model };
        await inv(operatorClient, "model.configure", { ...route, baseURL: gone.baseURL });
        const taskId = await createTask(app, operatorClient, workspaceId, "The task that was confirmed", { acceptance: ACCEPTANCE });
        await inv(operatorClient, "task.criterion.approve", { taskId, requirementSource: "issue:test#gone", instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:config", revision: "rev-1" } } });
        await waitUntil("criterion approved", async () => ((await wbRows(app)).get(`task/${taskId}`) as { approvedCriterion?: { criterionId?: string } } | undefined)?.approvedCriterion?.criterionId || undefined);
        const { sessionId } = (await inv(operatorClient, "session.create", { workspaceId, requestId: randomUUID() })) as unknown as { sessionId: string };
        await waitUntil("session row folded", async () => ((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "sessions" })).rows.some((r) => r.key === sessionId) || undefined));
        await inv(operatorClient, "session.task.bind", { sessionId, taskId });
        await waitUntil("session bound", async () => ((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-task-bindings" })).rows.some((r) => (r.value as { sessionId?: string }).sessionId === sessionId) || undefined));
        const issued = (await inv(operatorClient, "identity.session.issue", { tenant: "local", actorId: "delegate-1", kind: "agent", cause: "network test" })) as unknown as { token: string };
        const remote = createRemoteRuntimeService(connectTransport(app.url), () => issued.token);
        const delegateClient = createClient({ service: remote, caller: DELEGATE_CALLER });
        await inv(delegateClient, "session.caseAssignment.admit", { assignmentRef: REF, sessionId, taskId });
        gone.stop();
        await inv(operatorClient, "model.configure", { ...route, baseURL: other.baseURL });

        const { runId } = await remote.startRun(DELEGATE_CALLER, { agent: "agent.coding", input: {} as Json, idempotencyKey: "gone-1", assignmentRef: REF });
        await waitUntil("the run settles", async () => ((await app.runtime.service.getRun(LOCAL_OPERATOR, { runId })).status === "running" ? undefined : true), 60_000);
        const said: string[] = [];
        for await (const event of app.runtime.service.events(LOCAL_OPERATOR, { runId })) {
          said.push(JSON.stringify(event));
          if (["run.completed", "run.failed", "run.cancelled"].includes(event.eventType)) break;
        }
        expect(said.join("\n")).toContain(`(${new URL(gone.baseURL).host})`);
        expect(said.join("\n")).not.toContain(`(${new URL(other.baseURL).host})`);
        expect(other.got.length).toBe(0);
      } finally {
        gone.stop(); other.stop();
        if (backoff === undefined) delete process.env.MODEL_RETRY_BACKOFF_MS; else process.env.MODEL_RETRY_BACKOFF_MS = backoff;
        await aimock.stop?.();
      }
    });
  }, 120_000);
});

type Sent = { readonly messages: readonly { readonly role: string; readonly content: unknown }[] };
/** A counting endpoint whose first reply asks for a subagent when told to. */
function delegatingModel(delegate: boolean) {
  const got: Sent[] = [];
  const server = Bun.serve({ port: 0, async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 404 }); // the model list
    const body = await request.json() as Sent & { readonly stream?: boolean };
    got.push(body);
    const calls = delegate && got.length === 1
      ? [{ index: 0, id: "call-1", type: "function", function: { name: "subagent", arguments: JSON.stringify({ description: "part", prompt: "Do the child part." }) } }] : undefined;
    const message = { role: "assistant", content: calls ? "" : "Done.", ...(calls ? { tool_calls: calls } : {}) };
    const finish = calls ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    if (!body.stream) return Response.json({ id: "r", object: "chat.completion", created: 0, model: "counted", choices: [{ index: 0, message, finish_reason: finish }], usage });
    const chunk = (choice: unknown, extra: object = {}) => `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 0, model: "counted", choices: [choice], ...extra })}\n\n`;
    return new Response(chunk({ index: 0, delta: message }) + chunk({ index: 0, delta: {}, finish_reason: finish }, { usage }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  } });
  return { got, baseURL: `http://127.0.0.1:${server.port}/v1`, stop: () => void server.stop(true) };
}

/** A delegate step admitted on `admitted`, with `other` made the current provider before the run starts. */
async function onAdmittedRoute(options: { readonly delegate?: boolean; readonly prices?: { inputUsdPerMillion: number; outputUsdPerMillion: number }; readonly spending?: { globalUsd: number } }) {
  let out!: { status: string; admitted: Sent[]; other: Sent[]; said: string; children: { status: string; input: Record<string, unknown> }[] };
  await withTempHome(async (home) => {
    const aimock = await bootAimock();
    const app = await startServer({ executionPosture: "uncontained-local", port: 0, home, seaAssignmentAdmission: fakeAdmission() });
    apps.push(app);
    const admitted = delegatingModel(options.delegate === true);
    const other = delegatingModel(false);
    try {
      const operatorClient = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => app.operatorSessionToken), caller: LOCAL_OPERATOR });
      const { workspaceId } = await seed(operatorClient, home, aimock.port);
      const current = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "model-config" })).rows.find((r) => r.key.endsWith("current"))!.value as unknown as { providerId: string; protocol: string; model: string };
      const route = { providerId: current.providerId, protocol: current.protocol, model: current.model };
      await inv(operatorClient, "model.configure", { ...route, baseURL: admitted.baseURL, ...(options.prices ? { prices: options.prices } : {}) });
      if (options.spending) await inv(operatorClient, "settings.changeSpending", { spending: options.spending });
      const taskId = await createTask(app, operatorClient, workspaceId, "The task that was confirmed", { acceptance: ACCEPTANCE });
      await inv(operatorClient, "task.criterion.approve", { taskId, requirementSource: "issue:test#route", instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:config", revision: "rev-1" } } });
      await waitUntil("criterion approved", async () => ((await wbRows(app)).get(`task/${taskId}`) as { approvedCriterion?: { criterionId?: string } } | undefined)?.approvedCriterion?.criterionId || undefined);
      const { sessionId } = (await inv(operatorClient, "session.create", { workspaceId, requestId: randomUUID() })) as unknown as { sessionId: string };
      await waitUntil("session row folded", async () => ((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "sessions" })).rows.some((r) => r.key === sessionId) || undefined));
      await inv(operatorClient, "session.task.bind", { sessionId, taskId });
      await waitUntil("session bound", async () => ((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-task-bindings" })).rows.some((r) => (r.value as { sessionId?: string }).sessionId === sessionId) || undefined));
      const issued = (await inv(operatorClient, "identity.session.issue", { tenant: "local", actorId: "delegate-1", kind: "agent", cause: "route test" })) as unknown as { token: string };
      const remote = createRemoteRuntimeService(connectTransport(app.url), () => issued.token);
      await inv(createClient({ service: remote, caller: DELEGATE_CALLER }), "session.caseAssignment.admit", { assignmentRef: REF, sessionId, taskId });
      await inv(operatorClient, "model.configure", { ...route, baseURL: other.baseURL });

      const { runId } = await remote.startRun(DELEGATE_CALLER, { agent: "agent.coding", input: {} as Json, idempotencyKey: "route-1", assignmentRef: REF });
      const settled = (id: string) => waitUntil("the run settles", async () => {
        const now = await app.runtime.service.getRun(LOCAL_OPERATOR, { runId: id });
        return now.status === "running" ? undefined : now;
      }, 60_000);
      const run = await settled(runId);
      const children = [];
      for (const view of await app.runtime.service.listRuns(LOCAL_OPERATOR, { agent: "agent.coding" })) if (view.runId !== runId) {
        const child = await settled(view.runId);
        children.push({ status: child.status, input: child.input as Record<string, unknown> });
      }
      out = { status: run.status, admitted: admitted.got, other: other.got, said: String(run.error ?? ""), children };
    } finally {
      admitted.stop(); other.stop();
      await aimock.stop?.();
    }
  });
  return out;
}

describe("everything the admitted run asks of a model goes where it was admitted", () => {
  test("a subagent keeps the admitted provider and task", async () => {
    const run = await onAdmittedRoute({ delegate: true });
    expect({ status: run.status, children: run.children.map((c) => c.status), other: run.other.length }).toEqual({ status: "completed", children: ["completed"], other: 0 });
    expect(run.admitted.some((r) => JSON.stringify(r.messages).includes("Do the child part."))).toBe(true);
    expect(run.children[0]!.input.taskId).toEqual(expect.stringMatching(/^task-/));
  }, 120_000);

  test("a priced delegate under a spending ceiling runs, reserved at the frozen prices", async () => {
    const run = await onAdmittedRoute({ prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, spending: { globalUsd: 100 } });
    expect({ status: run.status, said: run.said, asked: run.admitted.length }).toEqual({ status: "completed", said: "", asked: 1 });
  }, 120_000);

  test("a priced delegate over the ceiling that applies is refused before the provider is asked", async () => {
    const run = await onAdmittedRoute({ prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, spending: { globalUsd: 0.000001 } });
    expect({ status: run.status, asked: run.admitted.length + run.other.length }).toEqual({ status: "failed", asked: 0 });
    expect(run.said).toContain("Global spending ceiling exceeded");
  }, 120_000);

  test("only the one helper asks a run's model", async () => {
    // Registries, observers and the two providers name the capabilities; only modelCallFor may choose one to call.
    const allowed = new Set(["assignments/frozenRoute.ts", "server.ts", "observations.ts", "workbench/steerRecords.ts", "capabilities/ambiguousStep.ts", "capabilities/modelHistory.ts", "capabilities/expertModel.ts", "components/modelProvider.ts", "experts/economics.ts", "experts/service.ts", "experts/billing.ts",
      "ui/App.tsx", "ui/experts/AssignmentUsage.tsx", "capabilities/modelConfigure.ts", "projections/sessionTrace.ts"]);
    const naming: string[] = [];
    const calling: string[] = [];
    for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: new URL("../src", import.meta.url).pathname })) {
      const text = (await Bun.file(new URL(`../src/${file}`, import.meta.url)).text()).split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
      if (/["'`](expert\.)?model\.generate["'`]/.test(text) && !allowed.has(file)) naming.push(file);
      if (/invoke\(\s*["'`](expert\.)?model\.generate|capability:\s*["'`](expert\.)?model\.generate["'`],\s*input/.test(text) && file !== "assignments/frozenRoute.ts") calling.push(file);
    }
    expect({ naming, calling }).toEqual({ naming: [], calling: [] });
  });
});
