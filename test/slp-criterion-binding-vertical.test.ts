// #214 vertical: the approved criterion is bound into the governed run from admitted state.
//
// Seams under test (pre-agreed in the lane brief):
//   - raw-runtime vertical mirroring slp-session-bindings-vertical: a booted runtime whose
//     `criterionBindingResolver` is the Workbench host resolver (`src/workbench/criterionBinding.ts`)
//     reads only established projection rows (session-task-bindings + the workbench task row).
//   - one full-boot smoke (bottom) proving `src/server.ts` actually supplies that resolver.
//
// The binder agent (`agent.config`, the established producer) seeds admitted state through the real
// append seam: task created, criterion approved, session bound. The coder agent (`agent.coding`)
// is the bound run under test; its appends must carry the frozen binding.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type { AgentDefinition, Caller, CaseContext } from "@godspeedai/cognate-runtime-api";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import {
  canonicalApprovedBinding,
  createRuntime,
  validateAdmissionBinding,
  type GovernedOperation,
  type Runtime,
} from "@godspeedai/cognate-runtime-bun";
import { buildActionPolicy, LOCAL_OPERATOR, PROJECTION_REGISTRY } from "../src/server.ts";
import { AGENT_CONFIG } from "../src/agents/agentConfig.ts";
import { ACCEPTANCE, bootApp, createTask, inv, seedWorkspaceOnly, waitUntil as waitWb, wbRows, withTempHome } from "./wb-helpers.ts";
import { createCriterionBindingResolver } from "../src/workbench/criterionBinding.ts";
import { adoptCriterion, toApprovedCriterionView, type CriterionInstrument } from "../src/workbench/criterion.ts";

const operator: Caller = LOCAL_OPERATOR as Caller;
const bindingsProjection = PROJECTION_REGISTRY.find((e) => e.projection.name === "session-task-bindings")!.projection;
const workbenchProjection = PROJECTION_REGISTRY.find((e) => e.projection.name === "workbench")!.projection;

const FAKE_PRINCIPAL = "principal:fake-authority";
const WORLD = `world:wbtest@sha256:${"a".repeat(64)}`;

interface RecordedInput { readonly events: readonly { readonly type: string; readonly payload: Json }[] }
const binder = (id: string): AgentDefinition => ({
  id,
  version: "1.0.0",
  async run(input, ctx) {
    for (const e of (input as unknown as RecordedInput).events) await ctx.emit(e.type, e.payload);
    return { ok: true };
  },
});

const coder: AgentDefinition = {
  id: "agent.coding",
  version: "1.0.0",
  async run(input, ctx) {
    const p = input as unknown as { readonly note?: string; readonly forged?: Json };
    await ctx.emit("probe.recorded", { note: p.note ?? "probe", ...(p.forged !== undefined ? { forged: p.forged } : {}) } as unknown as Json);
    return { ok: true };
  },
};

let runtime: Runtime | undefined;
afterEach(async () => { await runtime?.close(); runtime = undefined; });

interface CapturedAuthority {
  readonly operations: GovernedOperation[];
  readonly calls: number;
}

const boot = async (fakeAuthority: boolean) => {
  const captured: CapturedAuthority = { operations: [], calls: 0 };
  runtime = await createRuntime({
    store: ":memory:",
    agents: [binder("agent.config"), coder],
    policy: { authorize: () => ({ allow: true, policyId: "t", reason: "ok" }) } as never,
    actions: buildActionPolicy(),
    eventAuthority: "enforce",
    criterionBindingResolver: createCriterionBindingResolver({
      readProjection: async (caller, name) => (await runtime!.service.readProjection(caller, { name })).rows,
    }),
    ...(fakeAuthority
      ? {
          governance: {
            mode: "sea-forge" as const,
            worldRef: WORLD,
            authority: {
              decide(op: GovernedOperation) {
                captured.operations.push(op);
                (captured as { calls: number }).calls++;
                return {
                  disposition: "allow" as const,
                  reason: "fake authority allow",
                  ...(op.admissionBinding
                    ? { criterionBinding: { ...op.admissionBinding, principal: FAKE_PRINCIPAL } }
                    : {}),
                };
              },
            },
          },
        }
      : {}),
    projections: [
      { projection: bindingsProjection, public: true },
      { projection: workbenchProjection, public: true },
    ],
  });
  return { rt: runtime, captured };
};

const waitUntil = async <T>(what: string, probe: () => Promise<T | undefined | false>): Promise<T> => {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

const runAndWait = async (rt: Runtime, agent: string, input: Json, opts: { correlationId?: string; scopeId?: string } = {}): Promise<string> => {
  const { runId } = await rt.service.startRun(operator, {
    agent, input, idempotencyKey: randomUUID(),
    ...(opts.correlationId ? { correlationId: opts.correlationId } : {}),
    ...(opts.scopeId ? { scopeId: opts.scopeId } : {}),
  });
  await waitUntil(`run ${runId} completion`, async () => {
    const run = await rt.service.getRun(operator, { runId });
    return run.status === "completed" || run.status === "failed" || run.status === "cancelled" ? run : undefined;
  });
  return runId;
};

const eventsOf = async (rt: Runtime, runId: string): Promise<StoredEvent[]> =>
  (await rt.store.readAll({ afterPosition: 0, limit: 2000 })).filter((e) => e.runId === runId);

const startedBinding = async (rt: Runtime, runId: string) => {
  const started = (await eventsOf(rt, runId)).find((e) => e.eventType === "run.started");
  return (started?.metadata as { admissionBinding?: Record<string, unknown> } | undefined)?.admissionBinding;
};

const INSTRUMENT: CriterionInstrument = {
  identity: "instrument:json-check",
  revision: "rev-1",
  executable: "bun",
  controlledInputs: ["test", "test/config-parse.test.ts"],
  materialUnderTest: { identity: "material:config.json", revision: "rev-1" },
};

// Independent expected instrument digest: sha256 over the canonical (sorted-key, compact) bytes of
// the admitted instrument record {identity, revision} — computed here from a literal, not via the
// resolver's code path.
const instrumentDigestHex = createHash("sha256")
  .update('{"identity":"instrument:json-check","revision":"rev-1"}')
  .digest("hex");

function approveView(taskId: string, revisions: { criterion?: string; instrument?: CriterionInstrument; approvalRef?: string } = {}) {
  const criterionRevision = revisions.criterion ?? "rev-1";
  const instrument = revisions.instrument ?? INSTRUMENT;
  const approved = adoptCriterion(
    {
      task: { owner: "cognate-workbench", kind: "task", identity: `task:${taskId}`, revision: criterionRevision },
      contractRevision: "rev-2",
      criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: criterionRevision },
      declaration: {
        kind: "test", expectedProperty: "config parses", units: "boolean", requiredStatus: "required",
        measurementInputs: ["config.json"], effectiveInvocation: "bun test", containmentScope: "linux-bubblewrap", unobservedLimits: [],
      },
      instrument,
      approvalRef: revisions.approvalRef ?? `approval:test-${criterionRevision}`,
      requirementSource: "issue:test#214",
    },
    { id: "operator", kind: "user" },
  );
  return { approved, view: toApprovedCriterionView(approved) };
}

/** Seed admitted state through the real append seam: task row, optional approval, session binding. */
async function seedBoundSession(
  rt: Runtime,
  opts: { sessionId: string; workspaceId: string; taskId: string; approved?: ReturnType<typeof approveView> },
): Promise<void> {
  const events: RecordedInput["events"][number][] = [
    {
      type: "workbench.task.created",
      payload: {
        task: {
          id: opts.taskId, title: "Governed task", workspaceId: opts.workspaceId, status: "READY",
          contract: { acceptance: [{ id: "ac-1", kind: "test", description: "config parses", required: true }] },
          finished: false, produced: false, humanApproved: false, operationalized: false,
        },
      } as unknown as Json,
    },
  ];
  if (opts.approved) events.push({ type: "workbench.task.criterion.approved", payload: { taskId: opts.taskId, ...opts.approved.view } as unknown as Json });
  await runAndWait(rt, "agent.config", { events } as unknown as Json);
  await runAndWait(
    rt, "agent.config",
    { events: [{ type: "session.task.bound", payload: { sessionId: opts.sessionId, workspaceId: opts.workspaceId, taskId: opts.taskId } }] } as unknown as Json,
    { correlationId: `session:${opts.sessionId}`, scopeId: opts.sessionId },
  );
  await waitUntil("binding row established", async () => {
    const rows = (await rt.service.readProjection(operator, { name: "session-task-bindings" })).rows;
    return rows.some((r) => (r.value as { sessionId?: string; taskId?: string }).sessionId === opts.sessionId && (r.value as { taskId?: string }).taskId === opts.taskId) || undefined;
  });
  if (opts.approved) {
    const approvedView = opts.approved.view;
    await waitUntil("approved criterion folded", async () => {
      const rows = (await rt.service.readProjection(operator, { name: "workbench" })).rows;
      const row = rows.find((r) => r.key === `task/${opts.taskId}`)?.value as { approvedCriterion?: { criterionId?: string } } | undefined;
      return row?.approvedCriterion?.criterionId === approvedView.criterionId ? row : undefined;
    });
  }
}

const CASE: CaseContext = {
  worldRef: `world:wbtest@sha256:${"b".repeat(64)}`,
  semanticRef: "wb::task",
  caseId: "case-1",
  planItemId: "item-1",
  role: "primary",
  kind: "exploratory",
};

const startCoder = async (
  rt: Runtime,
  opts: { sessionId: string; input?: Json; caseContext?: CaseContext },
): Promise<string> => {
  const { runId } = await rt.service.startRun(operator, {
    agent: "agent.coding",
    input: (opts.input ?? { note: "probe" }) as Json,
    idempotencyKey: randomUUID(),
    correlationId: `session:${opts.sessionId}`,
    scopeId: opts.sessionId,
    ...(opts.caseContext ? { caseContext: opts.caseContext } : {}),
  });
  await waitUntil(`coder run ${runId} completion`, async () => {
    const run = await rt.service.getRun(operator, { runId });
    return run.status === "completed" || run.status === "failed" || run.status === "cancelled" ? run : undefined;
  });
  return runId;
};

describe("#214: bound session + approved criterion -> frozen admission binding", () => {
  test("a managed bound start carries the approved binding on run.started and appends; the authority sees it and its stamped principal is recorded", async () => {
    const { rt, captured } = await boot(true);
    const sessionId = "s-bound";
    const approval = approveView("t-bound");
    const { approved } = approval;
    await seedBoundSession(rt, { sessionId, workspaceId: "w1", taskId: "t-bound", approved: approval });

    const runId = await startCoder(rt, { sessionId, caseContext: CASE });
    const events = await eventsOf(rt, runId);
    const started = events.find((e) => e.eventType === "run.started")!;
    const binding = (started.metadata as { admissionBinding?: Record<string, unknown> }).admissionBinding;

    // Independent expectation: refs/digests from the admitted approval, ids from this start,
    // principal from the (fake) authority — never from the resolver or the payload.
    expect(binding).toEqual({
      version: "cge.admission-binding.v1",
      workspace: { owner: "cognate-workbench", kind: "workspace", identity: "workspace:w1", revision: "rev-1" },
      task: { owner: "cognate-workbench", kind: "task", identity: "task:t-bound", revision: "rev-1" },
      criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: "rev-1" },
      approval_ref: "approval:test-rev-1",
      criterion_digest: {
        algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: approved.digest.sha256,
        source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:ac-1", revision: "rev-1" },
      },
      instrument_digest: {
        algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: instrumentDigestHex,
        source: { owner: "cognate-workbench", kind: "instrument", identity: "instrument:json-check", revision: "rev-1" },
      },
      invocation_id: runId,
      attempt_id: `attempt-${runId}`,
      principal: FAKE_PRINCIPAL,
      governing_context: `session:${sessionId}`,
      case_or_plan_item: "case-1/item-1",
    });
    expect(validateAdmissionBinding(binding)).toBeNull();
    expect(validateAdmissionBinding(binding, { requirePrincipal: true })).toBeNull();

    // Frozen: every append of the run carries the same binding bytes.
    const probe = events.find((e) => e.eventType === "probe.recorded")!;
    expect(probe).toBeDefined();
    expect((probe.metadata as { admissionBinding?: unknown }).admissionBinding).toEqual(binding);

    // Authority agreement: the fake authority was asked with the resolved binding (principal not
    // yet stamped upstream), and the recorded binding matches it apart from that stamp.
    const startOp = captured.operations.find((o) => o.kind === "action" && o.action === "run.start" && o.resource === "agent.coding" && o.admissionBinding?.invocation_id === runId);
    expect(startOp).toBeDefined();
    expect(startOp!.admissionBinding?.principal).toBeUndefined();
    expect(canonicalApprovedBinding(startOp!.admissionBinding!)).toEqual(
      canonicalApprovedBinding(binding as never),
    );
  }, 30_000);

  test("a managed start whose bound Task has no approved criterion is refused before any run exists", async () => {
    const { rt } = await boot(false);
    await seedBoundSession(rt, { sessionId: "s-unapproved", workspaceId: "w1", taskId: "t-unapproved" });

    await expect(rt.service.startRun(operator, {
      agent: "agent.coding", input: { note: "x" } as Json, idempotencyKey: randomUUID(),
      correlationId: "session:s-unapproved", scopeId: "s-unapproved", caseContext: CASE,
    })).rejects.toThrow(/admission_binding_missing/);
    const runs = await rt.service.listRuns(operator, { correlationId: "session:s-unapproved" });
    expect(runs.filter((r) => r.agent === "agent.coding")).toEqual([]);
  }, 30_000);

  test("standalone starts are unchanged: no session correlation, and a bound-but-unapproved session without a case context, start unbound", async () => {
    const { rt } = await boot(false);
    await seedBoundSession(rt, { sessionId: "s-standalone", workspaceId: "w1", taskId: "t-standalone" });

    // Session-less: no correlation the resolver can bind, no case context.
    const loose = await runAndWait(rt, "agent.coding", { note: "loose" } as Json);
    expect(await startedBinding(rt, loose)).toBeUndefined();

    // Bound session, no approved criterion, no case context: proceeds unbound (the refusal is
    // the runtime's for managed starts only).
    const bound = await startCoder(rt, { sessionId: "s-standalone" });
    expect(await startedBinding(rt, bound)).toBeUndefined();
    const probe = (await eventsOf(rt, bound)).find((e) => e.eventType === "probe.recorded")!;
    expect((probe.metadata as { admissionBinding?: unknown }).admissionBinding).toBeUndefined();
  }, 30_000);
});

describe("#214: payload claims cannot substitute the binding; retries and new approvals", () => {
  test("a forged admissionBinding/principal in the request payload does not substitute the admitted binding or the authority-stamped principal", async () => {
    const { rt, captured } = await boot(true);
    await seedBoundSession(rt, { sessionId: "s-forged", workspaceId: "w1", taskId: "t-forged", approved: approveView("t-forged") });

    const forged = {
      version: "cge.admission-binding.v1",
      principal: "principal:forged",
      criterion: { owner: "evil", kind: "criterion", identity: "crit:forged", revision: "rev-9" },
      approval_ref: "approval:forged",
    } as unknown as Json;
    const runId = await startCoder(rt, {
      sessionId: "s-forged", caseContext: CASE,
      input: { note: "forged", forged, principal: "principal:forged" } as unknown as Json,
    });

    const binding = await startedBinding(rt, runId);
    expect(binding).toBeDefined();
    expect(binding!.principal).toBe(FAKE_PRINCIPAL);
    expect((binding!.criterion as { identity?: string }).identity).toBe("crit:ac-1");
    expect(binding!.approval_ref).toBe("approval:test-rev-1");
    // The authority was asked with the admitted binding, principal unstamped — never the forgery.
    const startOp = captured.operations.find((o) => o.kind === "action" && o.action === "run.start" && o.admissionBinding?.invocation_id === runId);
    expect(startOp!.admissionBinding?.principal).toBeUndefined();
    expect(startOp!.admissionBinding?.criterion.identity).toBe("crit:ac-1");
    // The forgery travelled only as inert payload data; appends carry the admitted binding.
    const probe = (await eventsOf(rt, runId)).find((e) => e.eventType === "probe.recorded")!;
    expect((probe.payload as { forged?: { principal?: string } }).forged?.principal).toBe("principal:forged");
    expect((probe.metadata as { admissionBinding?: Record<string, unknown> }).admissionBinding).toEqual(binding);
  }, 30_000);

  test("a retry under the same approved revision is a fresh attempt with the same approved fields; a newly approved revision changes the binding", async () => {
    const { rt } = await boot(false);
    const approval1 = approveView("t-retry");
    await seedBoundSession(rt, { sessionId: "s-retry", workspaceId: "w1", taskId: "t-retry", approved: approval1 });

    const first = await startedBinding(rt, await startCoder(rt, { sessionId: "s-retry", caseContext: CASE }));
    const secondRun = await startCoder(rt, { sessionId: "s-retry", caseContext: CASE });
    const second = await startedBinding(rt, secondRun);
    expect(first).toBeDefined();
    expect(secondRun).not.toBe(first!.invocation_id);
    expect(second!.invocation_id).toBe(secondRun);
    expect(second!.attempt_id).toBe(`attempt-${secondRun}`);
    // Governance off: no authority stamps a principal, and the resolver never sets one.
    expect(first!.principal).toBeUndefined();
    expect(canonicalApprovedBinding(second as never)).toEqual(canonicalApprovedBinding(first as never));

    // A changed revision needs (and rides) its own approval.
    const approval2 = approveView("t-retry", { criterion: "rev-2", approvalRef: "approval:test-rev-2" });
    await runAndWait(rt, "agent.config", {
      events: [{ type: "workbench.task.criterion.approved", payload: { taskId: "t-retry", ...approval2.view } }],
    } as unknown as Json);
    await waitUntil("rev-2 folded", async () => {
      const rows = (await rt.service.readProjection(operator, { name: "workbench" })).rows;
      const row = rows.find((r) => r.key === "task/t-retry")?.value as { approvedCriterion?: { criterionRevision?: string } } | undefined;
      return row?.approvedCriterion?.criterionRevision === "rev-2" ? row : undefined;
    });
    const third = await startedBinding(rt, await startCoder(rt, { sessionId: "s-retry", caseContext: CASE }));
    expect((third!.criterion as { revision?: string }).revision).toBe("rev-2");
    expect(third!.approval_ref).toBe("approval:test-rev-2");
    expect(third!.criterion_digest).toMatchObject({ sha256: approval2.approved.digest.sha256 });
    expect(canonicalApprovedBinding(third as never)).not.toEqual(canonicalApprovedBinding(first as never));
  }, 30_000);
});

describe("#214: expert-assignment resolution at the resolver seam", () => {
  test("an expert correlation resolves via the admitted assignment's Task; an assignment with no Task (or no approval) resolves to undefined", async () => {
    const approval = approveView("t-expert");
    const readers = {
      readProjection: async (_caller: Caller, name: string) => {
        if (name === "experts") return [{ key: "current", value: { assignments: { "a-1": { id: "a-1", taskId: "t-expert", workspaceId: "w1" }, "a-2": { id: "a-2", taskId: null, workspaceId: "w1" } } } }];
        if (name === "workbench") return [{ key: "task/t-expert", value: { workspaceId: "w1", approvedCriterion: approval.view } }];
        return [];
      },
    };
    const resolver = createCriterionBindingResolver(readers);
    const base = { caller: operator, agent: "wb-agent:builder", runId: "run-x", caseContext: CASE };
    const binding = await resolver({ ...base, correlationId: "expert:a-1:1" });
    expect(binding).toMatchObject({
      task: { identity: "task:t-expert" },
      criterion: { identity: "crit:ac-1" },
      governing_context: "expert:a-1",
      case_or_plan_item: "case-1/item-1",
    });
    expect(validateAdmissionBinding({ ...binding, invocation_id: "run-x", attempt_id: "attempt-run-x" })).toBeNull();
    expect(await resolver({ ...base, correlationId: "expert:a-2:1" })).toBeUndefined();
    expect(await resolver({ ...base, correlationId: "expert:missing:1" })).toBeUndefined();
    expect(await resolver({ ...base, correlationId: "unrelated:corr" })).toBeUndefined();
  }, 30_000);

  test("a managed start polls briefly for a just-committed assignment fold; a standalone start never polls", async () => {
    const approval = approveView("t-expert");
    let expertsReads = 0;
    const readers = {
      readProjection: async (_caller: Caller, name: string) => {
        if (name === "experts") {
          expertsReads++;
          // Simulate projection lag: the assignment row lands only after a few reads.
          return expertsReads <= 4 ? [] : [{ key: "current", value: { assignments: { "a-9": { id: "a-9", taskId: "t-expert", workspaceId: "w1" } } } }];
        }
        if (name === "workbench") return [{ key: "task/t-expert", value: { workspaceId: "w1", approvedCriterion: approval.view } }];
        return [];
      },
    };
    const resolver = createCriterionBindingResolver(readers);
    const managed = await resolver({ caller: operator, agent: "wb-agent:builder", runId: "run-lag", correlationId: "expert:a-9:1", caseContext: CASE });
    expect(managed?.governing_context).toBe("expert:a-9");
    expect(expertsReads).toBeGreaterThan(1);

    // Standalone (no caseContext): one read, immediate undefined — interactive turns never wait.
    expertsReads = 0;
    const emptyReaders = {
      readProjection: async (_caller: Caller, name: string) => {
        if (name === "experts") expertsReads++;
        return [];
      },
    };
    const started = Date.now();
    expect(await createCriterionBindingResolver(emptyReaders)({ caller: operator, agent: "agent.coding", runId: "run-plain", correlationId: "expert:a-9:1" })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(expertsReads).toBe(1);
  }, 30_000);
});

describe("#120 WP-23: assignmentId-keyed resolution at the resolver seam", () => {
  const CASE_ASSIGNMENT_ID = "assign:case-0001:item-03:1:1";

  test("an assignmentId-keyed managed start resolves via the session-assignment-bindings row, with no verified_assignment claimed", async () => {
    const approval = approveView("t-expert");
    const readers = {
      readProjection: async (_caller: Caller, name: string) => {
        if (name === "session-assignment-bindings") return [{ key: "local/s-1", value: { sessionId: "s-1", assignmentId: CASE_ASSIGNMENT_ID, runId: "run-prev" } }];
        if (name === "session-task-bindings") return [{ key: "local/s-1", value: { sessionId: "s-1", workspaceId: "w1", taskId: "t-expert" } }];
        if (name === "workbench") return [{ key: "task/t-expert", value: { workspaceId: "w1", approvedCriterion: approval.view } }];
        return [];
      },
    };
    const resolver = createCriterionBindingResolver(readers);
    const binding = await resolver({ caller: operator, agent: "wb-agent:builder", runId: "run-assigned", correlationId: "9b0c1a2e", assignmentId: CASE_ASSIGNMENT_ID, caseContext: CASE });
    expect(binding).toMatchObject({
      task: { identity: "task:t-expert" },
      criterion: { identity: "crit:ac-1" },
      governing_context: "session:s-1",
      case_or_plan_item: "case-1/item-1",
    });
    // The Cognate runtime synthesizes verified_assignment from its own SEA read and merges it;
    // the host resolver must never claim it from admitted state or payload.
    expect(binding && "verified_assignment" in binding).toBe(false);
    expect(validateAdmissionBinding({ ...binding, invocation_id: "run-assigned", attempt_id: "attempt-run-assigned" })).toBeNull();
  }, 30_000);

  test("an assignmentId-keyed managed start resolves via an experts row naming that assignment, with no verified_assignment claimed", async () => {
    const approval = approveView("t-expert");
    const readers = {
      readProjection: async (_caller: Caller, name: string) => {
        if (name === "experts") return [{ key: "current", value: { assignments: { "a-77": { id: "a-77", taskId: "t-expert", workspaceId: "w1" } } } }];
        if (name === "workbench") return [{ key: "task/t-expert", value: { workspaceId: "w1", approvedCriterion: approval.view } }];
        return [];
      },
    };
    const resolver = createCriterionBindingResolver(readers);
    const binding = await resolver({ caller: operator, agent: "wb-agent:builder", runId: "run-assigned", correlationId: "9b0c1a2e", assignmentId: "a-77", caseContext: CASE });
    expect(binding).toMatchObject({
      task: { identity: "task:t-expert" },
      governing_context: "expert:a-77",
    });
    expect(binding && "verified_assignment" in binding).toBe(false);

    // An experts row whose frozen case context names the Case Assignment resolves the same way,
    // governing under the expert assignment that carries that context.
    const viaContext = await resolver({ caller: operator, agent: "wb-agent:builder", runId: "run-assigned", correlationId: "9b0c1a2e", assignmentId: CASE_ASSIGNMENT_ID, caseContext: CASE });
    expect(viaContext).toBeUndefined();
    const ctxReaders = {
      readProjection: async (_caller: Caller, name: string) => {
        if (name === "experts") return [{ key: "current", value: { assignments: { "a-88": { id: "a-88", taskId: null, workspaceId: "w1", execution: { taskId: "t-expert", caseContext: { assignmentId: CASE_ASSIGNMENT_ID } } } } } }];
        if (name === "workbench") return [{ key: "task/t-expert", value: { workspaceId: "w1", approvedCriterion: approval.view } }];
        return [];
      },
    };
    const byContext = await createCriterionBindingResolver(ctxReaders)({ caller: operator, agent: "wb-agent:builder", runId: "run-assigned", correlationId: "9b0c1a2e", assignmentId: CASE_ASSIGNMENT_ID, caseContext: CASE });
    expect(byContext).toMatchObject({ task: { identity: "task:t-expert" }, governing_context: "expert:a-88" });
    expect(byContext && "verified_assignment" in byContext).toBe(false);
  }, 30_000);

  test("an assignmentId-keyed managed start polls briefly for a just-committed fold; a standalone assignmentId start never polls", async () => {
    const approval = approveView("t-expert");
    let expertsReads = 0;
    const readers = {
      readProjection: async (_caller: Caller, name: string) => {
        if (name === "experts") {
          expertsReads++;
          return expertsReads <= 4 ? [] : [{ key: "current", value: { assignments: { "a-99": { id: "a-99", taskId: "t-expert", workspaceId: "w1" } } } }];
        }
        if (name === "workbench") return [{ key: "task/t-expert", value: { workspaceId: "w1", approvedCriterion: approval.view } }];
        return [];
      },
    };
    const binding = await createCriterionBindingResolver(readers)({ caller: operator, agent: "wb-agent:builder", runId: "run-lag", correlationId: "9b0c1a2e", assignmentId: "a-99", caseContext: CASE });
    expect(binding?.governing_context).toBe("expert:a-99");
    expect(expertsReads).toBeGreaterThan(1);

    expertsReads = 0;
    const emptyReaders = {
      readProjection: async (_caller: Caller, name: string) => {
        if (name === "experts") expertsReads++;
        return [];
      },
    };
    const started = Date.now();
    expect(await createCriterionBindingResolver(emptyReaders)({ caller: operator, agent: "wb-agent:builder", runId: "run-plain", correlationId: "9b0c1a2e", assignmentId: "a-99" })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(expertsReads).toBe(1);
  }, 30_000);
});

describe("#214: the booted server supplies the resolver (and consumes the row-8 guard)", () => {
  test("a bound, approved session's managed run carries the frozen binding; agent rebind/criterion-change attempts are refused and change nothing; a standalone start is unbound", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const { sessionId } = (await inv(client, "session.create", { workspaceId, requestId: randomUUID() })) as { sessionId: string };
        const taskId = await createTask(app, client, workspaceId, "Bound task", { acceptance: ACCEPTANCE });
        await inv(client, "session.task.bind", { sessionId, taskId });
        await waitWb("session bound to task", async () => {
          const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-task-bindings" })).rows;
          return rows.some((r) => (r.value as { sessionId?: string; taskId?: string }).sessionId === sessionId && (r.value as { taskId?: string }).taskId === taskId) || undefined;
        });
        const view = await inv(client, "task.criterion.approve", { taskId, requirementSource: "issue:test#214", instrument: INSTRUMENT }) as { criterionId: string; digest: string };
        await waitWb("approved criterion on task row", async () => {
          const row = (await wbRows(app)).get(`task/${taskId}`) as { approvedCriterion?: { criterionId?: string } } | undefined;
          return row?.approvedCriterion?.criterionId === view.criterionId ? row : undefined;
        });

        // (f) consumption, not a second guard: the row-8 operator guard (#60) refuses an agent's
        // rebind and criterion change; the established binding/approval are unchanged afterwards.
        const agentClient = { actor: { id: "wb-agent:coding", kind: "agent" as const }, tenant: "local" };
        await expect(app.runtime.service.invoke(agentClient as never, { capability: "session.task.bind", input: { sessionId, taskId: null } as never })).rejects.toThrow();
        await expect(app.runtime.service.invoke(agentClient as never, { capability: "task.criterion.approve", input: { taskId, requirementSource: "issue:forged", instrument: { ...INSTRUMENT, revision: "rev-9" } } as never })).rejects.toThrow();
        const rowAfter = (await wbRows(app)).get(`task/${taskId}`) as { approvedCriterion?: { criterionRevision?: string; digest?: string } };
        expect(rowAfter.approvedCriterion?.digest).toBe(view.digest);

        const startAndBind = async (extra: { correlationId?: string; scopeId?: string; caseContext?: CaseContext }) => {
          const { runId } = await app.runtime.service.startRun(LOCAL_OPERATOR, {
            agent: AGENT_CONFIG,
            input: { kind: "workbench.recorded", events: [] } as unknown as Json,
            idempotencyKey: randomUUID(),
            ...extra,
          });
          await waitWb("recording run completes", async () => {
            const run = await app.runtime.service.getRun(LOCAL_OPERATOR, { runId });
            return run.status === "completed" || run.status === "failed" || run.status === "cancelled" ? run : undefined;
          });
          const events: StoredEvent[] = [];
          for await (const e of app.runtime.service.events(LOCAL_OPERATOR, { runId })) events.push(e);
          return (events.find((e) => e.eventType === "run.started")?.metadata as { admissionBinding?: Record<string, unknown> } | undefined)?.admissionBinding;
        };

        const binding = await startAndBind({ correlationId: `session:${sessionId}`, scopeId: sessionId, caseContext: CASE });
        expect(binding).toMatchObject({
          version: "cge.admission-binding.v1",
          task: { owner: "cognate-workbench", kind: "task", identity: `task:${taskId}`, revision: "rev-1" },
          criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: "rev-1" },
          governing_context: `session:${sessionId}`,
          case_or_plan_item: "case-1/item-1",
        });
        expect((binding!.criterion_digest as { sha256?: string }).sha256).toBe(view.digest);
        expect(binding!.principal).toBeUndefined();
        expect(typeof binding!.approval_ref).toBe("string");
        expect(validateAdmissionBinding(binding)).toBeNull();

        // Standalone: no session correlation, no case context — unchanged, unbound.
        expect(await startAndBind({})).toBeUndefined();
      } finally {
        await app.runtime.idle().catch(() => {});
        await app.stop();
      }
    });
  }, 180_000);
});
