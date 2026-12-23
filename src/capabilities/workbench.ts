// Workbench capabilities (Unified Harness Experience Model v2). Same shape as `workspace.rename`:
// each handler validates against the live `workbench` projection with the pure modules in
// `src/workbench/`, then starts a deterministic `agent.config` run whose `workbench.*` events the
// projection folds. The durable event log, never component memory, owns the state.
//
// Human-only decisions (`task.review.decide`, `authority.elevate`) require a `user` actor: an agent
// run invokes capabilities as a non-user principal, so it cannot accept its own work.
import { randomUUID } from "node:crypto";
import type { Json } from "@godspeedai/cognate-events";
import type { CapabilityContract, Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { decideRead, decideShell, decideWrite, type Decision } from "../workbench/authority.ts";
import { advance as advanceAutomation, deliveryReceipt, newAutomation, nextFire, type AutomationRun, type Schedule } from "../workbench/automation.ts";
import { contractMissing, defaultAuthority } from "../workbench/contract.ts";
import { adoptCriterion, toApprovedCriterionView, validateInstrumentArgv, type CriterionDeclaration, type CriterionInstrument } from "../workbench/criterion.ts";
import { requireOperator } from "../workbench/operatorGuard.ts";
import { SANDBOX_ROOT } from "../workbench/gitSandbox.ts";
import { validateGroundedFeedback, type GroundedFeedback } from "../workbench/grounded.ts";
import { reviewReadiness, settledAcceptanceReady } from "../workbench/ledger.ts";
import { normCriterionId, type TaskOutcomeRow } from "../workbench/outcomeProjection.ts";
import { planParallelism, type WorkUnit } from "../workbench/parallelism.ts";
import type { BindingRecord, CapabilityRecord, ElevationRecord, ScopedTaskRecord, TaskRecord, WorkflowInstanceRecord } from "../workbench/state.ts";
import { enqueue, emptyInbox, type Inbox } from "../workbench/steering.ts";
import { advanceLifecycle, checkSubstitution, detectConflicts, seedBindings, seedCatalog } from "../workbench/skillOs.ts";
import {
  CONTRACT_FIELDS,
  type AuthorityScopes,
  type CapabilityContractDef,
  type CapabilityState,
  type EvidenceEntry,
  type EvidenceKind,
  type ImplementationBinding,
  type NodeStatus,
  type SteerMode,
  type TaskContract,
  type TaskStatus,
  type WorkerReturn,
  type WorkflowDefinition,
} from "../workbench/types.ts";
import { documentWorkflow, frontendProductActualization, nodeDone, readyNodes, validateWorkflow } from "../workbench/workflow.ts";

export const WORKBENCH_CAPABILITY_IDS = [
  "task.create",
  "task.list",
  "task.move",
  "task.contract.update",
  "task.criterion.approve",
  "task.criterion.human-close",
  "task.status.change",
  "task.review.request",
  "task.review.decide",
  "worker.return",
  "evidence.record",
  "authority.check",
  "authority.elevate",
  "workflow.define",
  "workflow.instantiate",
  "workflow.node.advance",
  "skill.register",
  "skill.bind",
  "skill.lifecycle.advance",
  "automation.create",
  "automation.advance",
  "usage.record",
  "parallelism.plan",
  "steer.enqueue",
  "steer.pending",
  "feedback.record",
  "workbench.seed",
] as const;
export type WorkbenchCapabilityId = (typeof WORKBENCH_CAPABILITY_IDS)[number];

interface WorkspaceRoot { readonly root: string; readonly executionWorldId?: string }
/** A path as it is inside the workspace, however it was spelled: whole on the host, or as the sandbox mounts it.
 *  Protection cannot be sidestepped by writing the path differently. */
export function insideWorkspace(workspace: WorkspaceRoot | undefined, path: string): string {
  const roots = [workspace?.root, workspace?.executionWorldId?.startsWith("contained-") ? SANDBOX_ROOT : undefined];
  for (const root of roots) {
    const folder = root?.replace(/\/+$/, "");
    if (folder && path.startsWith(`${folder}/`)) return path.slice(folder.length + 1);
  }
  return path;
}

const TERMINAL_TASK: ReadonlySet<TaskStatus> = new Set(["ACCEPTED", "OPERATIONALIZED"]);
// Capability-bundles tranche P (§1.6.i): the ALL_ALLOWED fallback is retired — unbound calls
// clamp to the operator's NAMED runtime ceiling instead of an anonymous everything. The ceiling
// preserves the product's operational baseline (in-workspace builds run; destructive shell
// commands remain mediated by the existing risk.assess/Sentinel gate, not double-gated here) —
// authorized flows stay frictionless per D2. The genuine tightenings: outside-workspace writes
// land on approval (were "yes"), extension install/enable is gated (was "yes"/"yes"), and
// run_code is consulted at all. Per-principal tightening arrives with grant records (T1); this
// constant is the operator-permission leg until then.
const OPERATOR_RUNTIME_CEILING: AuthorityScopes = {
  filesystem: { read: "yes", write: "yes", outsideWorkspace: "approval" },
  shell: { run: "yes", destructive: "yes" },
  network: { outbound: "yes" },
  packages: { install: "yes" },
  extensions: { install: "approval", enable: "no" },
  protectedPaths: [],
};
type Grant = "yes" | "approval" | "no";
const STRICTER: Record<Grant, number> = { yes: 0, approval: 1, no: 2 };
const stricter = (a: Grant, b: Grant): Grant => (STRICTER[b] > STRICTER[a] ? b : a);
/** Declared ∩ ceiling (§1.4): per surface the stricter grant wins; protected paths union. */
const clampScopes = (declared: AuthorityScopes, ceiling: AuthorityScopes): AuthorityScopes => ({
  filesystem: {
    read: stricter(declared.filesystem.read, ceiling.filesystem.read),
    write: stricter(declared.filesystem.write, ceiling.filesystem.write),
    outsideWorkspace: stricter(declared.filesystem.outsideWorkspace, ceiling.filesystem.outsideWorkspace),
  },
  shell: { run: stricter(declared.shell.run, ceiling.shell.run), destructive: stricter(declared.shell.destructive, ceiling.shell.destructive) },
  network: { outbound: stricter(declared.network.outbound, ceiling.network.outbound) },
  packages: { install: stricter(declared.packages.install, ceiling.packages.install) },
  extensions: { install: stricter(declared.extensions.install, ceiling.extensions.install), enable: stricter(declared.extensions.enable, ceiling.extensions.enable) },
  protectedPaths: declared.protectedPaths,
});

interface RecordedEvent {
  readonly type: string;
  readonly payload: Json;
}

export function workbenchComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  /** One semantic ref per capability id (explicit bindings; see `domain/index.ts`). */
  readonly semanticRefs: Readonly<Record<string, SemanticRef | undefined>>;
  /** Workspaces this process already knows — the `workspaces` projection fold is asynchronous, so
   *  existence checks consult it too (J-TASK-scope: task.create right after workspace.select). */
  readonly getKnownWorkspaceIds?: () => ReadonlySet<string>;
}): Component {
  const contracts: CapabilityContract[] = WORKBENCH_CAPABILITY_IDS.map((id) => ({ id, version: "1.0.0", semanticRef: options.semanticRefs[id] }));
  const contractOf = (id: WorkbenchCapabilityId): CapabilityContract => contracts.find((c) => c.id === id) as CapabilityContract;

  const readRows = async (prefix: string): Promise<{ key: string; value: unknown }[]> => {
    const rows = (await options.getService().readProjection(options.systemCaller, { name: "workbench" })).rows;
    return rows.filter((r) => r.key.startsWith(prefix)).map((r) => ({ key: r.key.slice(prefix.length), value: r.value }));
  };
  const readOne = async <T>(key: string, projection = "workbench"): Promise<T | undefined> => {
    const rows = (await options.getService().readProjection(options.systemCaller, { name: projection })).rows;
    return rows.find((r) => r.key === key)?.value as T | undefined;
  };
  const record = async (events: readonly RecordedEvent[]): Promise<void> => {
    await options.getService().startRun(options.systemCaller, {
      agent: AGENT_CONFIG,
      // Pure-module results may carry `undefined` fields; the event envelope requires strict JSON.
      input: { kind: "workbench.recorded", events: JSON.parse(JSON.stringify(events)) as Json },
      idempotencyKey: randomUUID(),
    });
  };
  // J-TASK-scope: like `record`, but waits for the deterministic recording run to settle before
  // the capability returns. Used ONLY by client-invoked capabilities (task.create) whose result
  // other capabilities immediately validate against the folded projection — never from a path an
  // agent run could invoke, which would deadlock the single admission slot on its own child run.
  const recordAndWait = async (events: readonly RecordedEvent[], correlationId?: string): Promise<void> => {
    const service = options.getService();
    const { runId } = await service.startRun(options.systemCaller, {
      agent: AGENT_CONFIG,
      input: { kind: "workbench.recorded", events: JSON.parse(JSON.stringify(events)) as Json },
      idempotencyKey: randomUUID(),
      ...(correlationId ? { correlationId } : {}),
    });
    for (let i = 0; i < 400; i++) {
      const run = await service.getRun(options.systemCaller, { runId });
      if (run.status === "completed") return;
      if (run.status === "failed" || run.status === "cancelled") throw new Error(`workbench: recording failed (${run.status})`);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error("workbench: it is not known yet whether this was recorded. Reload before you try again.");
  };
  // J-TASK-scope/link: session-surface events (task bindings, binding invalidations) recorded by
  // validated workbench mutations, through the same deterministic `agent.config` seam. Correlated
  // to the session so event history answers "which task did this conversation serve".
  const recordSessionEvents = async (sessionId: string, events: readonly RecordedEvent[]): Promise<void> => {
    await options.getService().startRun(options.systemCaller, {
      agent: AGENT_CONFIG,
      input: { kind: "session.recorded", events: JSON.parse(JSON.stringify(events)) as Json },
      idempotencyKey: randomUUID(),
      correlationId: `session:${sessionId}`,
      scopeId: sessionId,
    });
  };
  // §1.6.iii: the shared operator guard (kind !== "user" || runId) replaces the kind-only check —
  // the runId leg closes the user-kind masquerade (a run inheriting its starter's user actor).
  // In-run refusals record `authority.decision.recorded` (the P evidence matrix).
  const requireUser = (ctx: HandlerContext, what: string): Promise<void> =>
    requireOperator(ctx, what, (event) => record([event as unknown as RecordedEvent]));
  // #218 (R6): one in-process lock serialises review decides — with `recordAndWait` below, a
  // concurrent duplicate (same decisionId) observes the first decision's folded disposition
  // and returns it instead of recording a second one.
  let decideChain: Promise<void> = Promise.resolve();
  const withDecideLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const run = decideChain.then(fn);
    decideChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const readOutcomeRow = async (taskId: string): Promise<TaskOutcomeRow | undefined> =>
    readOne<TaskOutcomeRow>(`outcome/task/${taskId}`, "task-outcomes");
  // The views run behind the event log. A review is decided on them only once they include everything
  // recorded before the decision came in: an older row can still show a superseded approval as settled, or
  // a criterion the person just closed as open.
  const reviewViewsCaughtUp = async (deadline: number): Promise<void> => {
    const service = options.getService();
    const head = await service.headPosition(options.systemCaller);
    for (;;) {
      const views = await Promise.all(["workbench", "task-outcomes"].map(async (name) => (await service.readProjection(options.systemCaller, { name })).checkpoint));
      if (views.every((view) => (view?.position ?? 0) >= head)) return;
      // A view that stopped on an error does not catch up by waiting.
      if (views.some((view) => view?.status === "error") || Date.now() >= deadline) {
        throw new Error("task.review.decide: Workbench is still catching up with what was just recorded. Try again in a moment.");
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  const getTask = async (taskId: string): Promise<ScopedTaskRecord> => {
    const task = await readOne<ScopedTaskRecord>(`task/${taskId}`);
    if (!task) throw new Error(`unknown task ${taskId}`);
    return task;
  };
  const evidenceOf = async (taskId: string): Promise<EvidenceEntry[]> => (await readRows(`evidence/${taskId}/`)).map((r) => r.value as EvidenceEntry);
  /** Workspace existence without the fold race: the projection row, or a workspace this process
   *  validated through `workspace.select` (which notes ids synchronously). */
  const workspaceKnown = async (workspaceId: string): Promise<boolean> => {
    if (options.getKnownWorkspaceIds?.().has(workspaceId)) return true;
    const workspaces = (await options.getService().readProjection(options.systemCaller, { name: "workspaces" })).rows;
    return workspaces.some((r) => r.key === `record/${workspaceId}`);
  };

  return {
    id: "workbench:manage",
    provides: contracts,
    activate(fiber) {
      const provide = <I, O>(id: WorkbenchCapabilityId, handler: (input: I, ctx: HandlerContext) => Promise<O>) =>
        fiber.provide(contractOf(id), async (raw, ctx) => handler(raw as I, ctx));

      // ---- Task Contract (J-WB-task-contract) ---------------------------------------------------
      provide("task.create", async (input: { title: string; workspaceId: string; contract?: Partial<TaskContract>; scope?: "workspace" | "session"; sessionId?: string }, ctx: HandlerContext) => {
        // SLP (default 8): creating a Task establishes governing context — its contract authority,
        // and, at session scope, the session's Task binding itself. A direct-operator act (D26).
        await requireUser(ctx, "task.create");
        const title = (input.title ?? "").trim();
        if (!title) throw new Error("task.create: a title is required");
        if (!(await workspaceKnown(input.workspaceId))) throw new Error(`task.create: unknown workspace ${input.workspaceId} — a task must bind to an explicit workspace`);
        // J-TASK-scope: one Task entity; `scope` is visibility (where the task is available for
        // binding), never an automatic active association. Workspace scope is the default for
        // Workbench-created tasks; session scope requires an existing session of the same
        // workspace and binds that session — the explicit choice the scope itself expresses.
        const scope = input.scope === "session" ? "session" : "workspace";
        let owningSessionId: string | undefined;
        if (scope === "session") {
          if (typeof input.sessionId !== "string" || !input.sessionId.trim()) throw new Error("task.create: a session task requires the sessionId of its owning session");
          const sessions = (await options.getService().readProjection(options.systemCaller, { name: "sessions" })).rows;
          const session = sessions.find((r) => r.key === input.sessionId)?.value as { readonly workspaceId: string } | undefined;
          if (!session) throw new Error(`task.create: unknown session ${input.sessionId} — a session task must be created inside an existing conversation`);
          if (session.workspaceId !== input.workspaceId) throw new Error("task.create: a session task must be created inside a session of the same workspace");
          owningSessionId = input.sessionId;
        } else if (input.sessionId !== undefined && input.sessionId !== null) {
          throw new Error("task.create: a workspace task has no owning session — pass scope 'session' with a sessionId instead");
        }
        const id = `task-${randomUUID().slice(0, 8)}`;
        const contract: Partial<TaskContract> = {
          ...(input.contract ?? {}),
          context: { ...(input.contract?.context ?? { files: [] }), workspaceId: input.workspaceId, files: input.contract?.context?.files ?? [] },
          authority: input.contract?.authority ?? defaultAuthority(),
        };
        const task: ScopedTaskRecord = {
          id,
          title,
          workspaceId: input.workspaceId,
          status: "BRIEFING",
          contract,
          finished: false,
          produced: false,
          humanApproved: false,
          operationalized: false,
          createdAt: "",
          scope,
          ...(owningSessionId ? { sessionId: owningSessionId } : {}),
        };
        await recordAndWait([{ type: "workbench.task.created", payload: { task } as unknown as Json }]);
        if (owningSessionId) {
          // The "This session" choice IS the binding decision — record it durably, same as an
          // explicit composer attach. Nothing is bound for workspace-scope tasks.
          await recordAndWait(
            [{ type: "session.task.bound", payload: { sessionId: owningSessionId, workspaceId: input.workspaceId, taskId: id } }],
            `session:${owningSessionId}`,
          );
        }
        return { taskId: id, scope, missing: contractMissing(contract) };
      });

      // ---- Task visibility and movement (J-TASK-scope / J-TASK-move) ----------------------------
      provide("task.list", async (input: { workspaceId: string; sessionId?: string }) => {
        if (!(await workspaceKnown(input.workspaceId))) throw new Error(`task.list: unknown workspace ${input.workspaceId}`);
        const all = (await readRows("task/")).map((r) => r.value as ScopedTaskRecord);
        // A workspace task is available from every session of its workspace (but is never
        // auto-bound); a session task only from its owning session. Legacy tasks without a scope
        // are workspace tasks. Availability is a read — it grants no authority and binds nothing.
        const tasks = all
          .filter((t) => t.workspaceId === input.workspaceId)
          .filter((t) => (t.scope ?? "workspace") !== "session" || (typeof input.sessionId === "string" && t.sessionId === input.sessionId))
          .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1));
        return { tasks };
      });

      provide("task.move", async (input: { taskId: string; to: { workspaceId?: string; sessionId?: string } }, ctx: HandlerContext) => {
        // SLP (default 8, D26 shape): moving rewrites which Task a run answers to and detaches every
        // other bound session to explicit no-task — an agent run must not move its own governing
        // context. Refused (and recorded) from inside any run.
        await requireUser(ctx, "task.move");
        const task = await getTask(input.taskId);
        if (task.status === "RUNNING") throw new Error("task.move: the task is RUNNING — stop it before moving it; in-flight work is never silently reassigned");
        const destination = input.to ?? {};
        const hasWorkspace = typeof destination.workspaceId === "string" && destination.workspaceId.trim().length > 0;
        const hasSession = typeof destination.sessionId === "string" && destination.sessionId.trim().length > 0;
        if (hasWorkspace === hasSession) throw new Error("task.move: name exactly one destination — to.workspaceId or to.sessionId");
        let toWorkspaceId: string;
        let toScope: ScopedTaskRecord["scope"];
        let toSessionId: string | undefined;
        if (hasWorkspace) {
          if (!(await workspaceKnown(destination.workspaceId as string))) throw new Error(`task.move: unknown workspace ${destination.workspaceId} — a task can only move to an existing workspace`);
          toWorkspaceId = destination.workspaceId as string;
          // A cross-workspace move promotes a session task to workspace scope: its owning
          // session belongs to the old workspace and cannot follow. A same-workspace move keeps
          // the task's scope.
          toScope = toWorkspaceId === task.workspaceId ? ((task.scope ?? "workspace") as ScopedTaskRecord["scope"]) : "workspace";
        } else {
          const sessions = (await options.getService().readProjection(options.systemCaller, { name: "sessions" })).rows;
          const session = sessions.find((r) => r.key === destination.sessionId)?.value as { readonly workspaceId: string } | undefined;
          if (!session) throw new Error(`task.move: unknown session ${destination.sessionId} — a task can only move to an existing conversation`);
          if (session.workspaceId !== task.workspaceId) throw new Error("task.move: moving a task into another workspace's session is a cross-workspace move — name the workspace destination instead");
          toWorkspaceId = session.workspaceId;
          toScope = "session";
          toSessionId = destination.sessionId as string;
        }
        if (toWorkspaceId === task.workspaceId && toScope === (task.scope ?? "workspace") && toSessionId === task.sessionId) {
          return { taskId: task.id, workspaceId: toWorkspaceId, scope: toScope, invalidatedBindings: 0, moved: false };
        }
        // Stale bindings are invalidated, never silently kept: every session currently bound to
        // this task falls back to an explicit "no task" (its own runs keep their frozen history).
        const bindings = (await options.getService().readProjection(options.systemCaller, { name: "session-task-bindings" })).rows
          .map((r) => r.value as { readonly sessionId: string; readonly taskId: string | null })
          .filter((b) => b.taskId === task.id);
        const recordTaskMoved = record([{ type: "workbench.task.moved", payload: { taskId: task.id, workspaceId: toWorkspaceId, scope: toScope, ...(toSessionId ? { sessionId: toSessionId } : {}) } as unknown as Json }]);
        const recordInvalidations = Promise.all(
          bindings
            .filter((b) => !(toScope === "session" && b.sessionId === toSessionId))
            .map((b) => recordSessionEvents(b.sessionId, [{ type: "session.task.bound", payload: { sessionId: b.sessionId, workspaceId: task.workspaceId, taskId: null } }])),
        );
        await recordTaskMoved;
        await recordInvalidations;
        return { taskId: task.id, workspaceId: toWorkspaceId, scope: toScope, invalidatedBindings: bindings.length, moved: true };
      });

      provide("task.contract.update", async (input: { taskId: string; contract: Partial<TaskContract> }, ctx: HandlerContext) => {
        // SLP (default 8): the contract carries the authority scopes a run is evaluated against, so
        // rewriting it from inside a run would widen the run's own ceiling. A direct-operator act.
        await requireUser(ctx, "task.contract.update");
        const task = await getTask(input.taskId);
        if (task.status === "RUNNING") throw new Error("task.contract.update: the contract cannot change while the task is RUNNING — stop it first");
        if (TERMINAL_TASK.has(task.status)) throw new Error(`task.contract.update: task is ${task.status}`);
        const patch: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(input.contract ?? {})) {
          if (!(CONTRACT_FIELDS as readonly string[]).includes(k) && k !== "context") continue;
          patch[k] = v;
        }
        // The workspace binding is fixed at creation (workspace existence is not task scope).
        const ctxPatch = patch.context as TaskContract["context"] | undefined;
        if (ctxPatch) patch.context = { ...ctxPatch, workspaceId: task.workspaceId };
        await record([{ type: "workbench.task.contract.updated", payload: { taskId: task.id, contract: patch } as unknown as Json }]);
        const merged = { ...task.contract, ...patch } as Partial<TaskContract>;
        return { taskId: task.id, missing: contractMissing(merged) };
      });

      // #211: the operator adopts a Task criterion and pins its scoring instrument. The contract's
      // `acceptance` entries stay editable drafts in the contract; this is the one operator act that makes a
      // criterion effective and records the approved snapshot (digest computed from the
      // authenticated record source under the contracts' `jcs-nfc-v1` encoding). Both this handler
      // and `task.contract.update` are direct-operator acts (SLP default 8): a run must not rewrite
      // the contract it is itself evaluated against.
      provide(
        "task.criterion.approve",
        async (
          input: {
            taskId: string;
            criterionId?: string;
            criterionRevision?: string;
            contractRevision?: string;
            approvalRef?: string;
            requirementSource?: string;
            instrument: CriterionInstrument;
            declaration?: Partial<Omit<CriterionDeclaration, "kind" | "requiredStatus">>;
          },
          ctx,
        ) => {
          await requireUser(ctx, "task.criterion.approve");
          const task = await getTask(input.taskId);
          if (task.status === "RUNNING") throw new Error("task.criterion.approve: the criterion cannot be adopted while the task is RUNNING — stop it first");
          // #218 (R3): approving a new revision on an ACCEPTED task is allowed — it opens a new
          // review cycle for the new material (reducer: ACCEPTED→READY_FOR_REVIEW, history kept).
          // OPERATIONALIZED stays terminal.
          if (task.status === "OPERATIONALIZED") throw new Error(`task.criterion.approve: task is ${task.status}`);
          const acceptance = task.contract.acceptance ?? [];
          // Adopt the FIRST effective criterion by default; a named criterion must exist.
          const criterion = (input.criterionId ? acceptance.find((c) => c.id === input.criterionId) : acceptance.find((c) => c.required) ?? acceptance[0]);
          if (!criterion) throw new Error(`task.criterion.approve: task ${task.id} has no criterion to adopt`);
          if (!input.instrument?.identity?.trim()) throw new Error("task.criterion.approve: a pinned instrument with an identity is required");
          if (!input.requirementSource?.trim()) throw new Error("task.criterion.approve: the requirement source is required");
          // #215: the pinned instrument must be launchable as argv — executable is argv[0], the
          // controlled inputs are its tail. An unusable shape is refused at approval, never
          // discovered at settlement.
          try { validateInstrumentArgv(input.instrument); }
          catch (error) { throw new Error(`task.criterion.approve: ${(error as Error).message}`); }
          const approved = adoptCriterion(
            {
              task: { owner: "cognate-workbench", kind: "task", identity: `task:${task.id}`, revision: input.criterionRevision ?? "rev-1" },
              contractRevision: input.contractRevision ?? "rev-1",
              criterion: { owner: "cognate-workbench", kind: "criterion", identity: `crit:${criterion.id}`, revision: input.criterionRevision ?? "rev-1" },
              declaration: {
                kind: criterion.kind,
                expectedProperty: input.declaration?.expectedProperty ?? criterion.description,
                units: input.declaration?.units ?? "boolean",
                requiredStatus: criterion.required ? "required" : "optional",
                measurementInputs: input.declaration?.measurementInputs ?? [],
                effectiveInvocation: input.declaration?.effectiveInvocation ?? "",
                containmentScope: input.declaration?.containmentScope ?? "",
                unobservedLimits: input.declaration?.unobservedLimits ?? [],
              },
              instrument: input.instrument,
              approvalRef: input.approvalRef ?? `approval:${randomUUID().slice(0, 8)}`,
              requirementSource: input.requirementSource,
            },
            { id: ctx.actor.id, kind: ctx.actor.kind, ...(ctx.runId ? { runId: ctx.runId } : {}) },
          );
          const view = toApprovedCriterionView(approved);
          // Answered only once it is recorded: a decision right after it must find it.
          await recordAndWait([{ type: "workbench.task.criterion.approved", payload: { taskId: task.id, ...view } as unknown as Json }]);
          // The board follows the record. A run started before it does would be held to the earlier approval.
          for (const deadline = Date.now() + 10_000; ; await Bun.sleep(15)) {
            if ((await getTask(task.id)).approvedCriterion?.approvalRef === view.approvalRef) return view;
            if (Date.now() > deadline) throw new Error("task.criterion.approve: the approval is recorded, but the board does not show it yet. Reload the task before you approve again.");
          }
        },
      );

      provide("task.status.change", async (input: { taskId: string; to: TaskStatus; note?: string }) => {
        const task = await getTask(input.taskId);
        const allowed: Partial<Record<TaskStatus, readonly TaskStatus[]>> = {
          BACKLOG: ["BRIEFING"],
          BRIEFING: ["READY", "BACKLOG"],
          READY: ["RUNNING", "BRIEFING"],
          RUNNING: ["BLOCKED", "READY", "READY_FOR_REVIEW"],
          BLOCKED: ["RUNNING", "READY"],
          REWORK: ["RUNNING", "READY", "BRIEFING"],
          ACCEPTED: ["OPERATIONALIZED"],
        };
        if (input.to === "READY_FOR_REVIEW") throw new Error("task.status.change: use task.review.request — readiness is evaluated, not declared");
        if (input.to === "ACCEPTED" || input.to === "REWORK") throw new Error("task.status.change: use task.review.decide — acceptance is a human decision");
        if (!(allowed[task.status] ?? []).includes(input.to)) throw new Error(`task.status.change: ${task.status} -> ${input.to} is not a valid transition`);
        if (input.to === "READY") {
          const missing = contractMissing(task.contract);
          if (missing.length > 0) throw new Error(`task.status.change: the task contract is incomplete — missing ${missing.join(", ")}`);
        }
        if (input.to === "OPERATIONALIZED" && !task.humanApproved) throw new Error("task.status.change: only an accepted task can be operationalized");
        await record([{ type: "workbench.task.status.changed", payload: { taskId: task.id, status: input.to, ...(input.note ? { note: input.note } : {}) } as unknown as Json }]);
        return { taskId: task.id, status: input.to };
      });

      // ---- Evidence, worker return, review gate (J-WB-review-gate) -------------------------------
      provide("evidence.record", async (input: { taskId: string; kind: EvidenceKind; status: EvidenceEntry["status"]; summary: string; criterionId?: string; source?: string }, ctx) => {
        const task = await getTask(input.taskId);
        if (!input.summary?.trim()) throw new Error("evidence.record: a summary is required");
        if (input.kind === "human") throw new Error("evidence.record: human evidence is recorded by task.criterion.human-close");
        if (input.criterionId && !(task.contract.acceptance ?? []).some((c) => c.id === input.criterionId)) throw new Error(`evidence.record: task ${task.id} has no acceptance criterion ${input.criterionId}`);
        // #211: evidence written by an acting agent (not a direct operator) is an assertion. It is
        // recorded and shown, but it never closes a criterion.
        const assertion = ctx.actor.kind !== "user";
        const entry: EvidenceEntry = {
          id: `ev-${randomUUID().slice(0, 8)}`,
          taskId: task.id,
          kind: input.kind,
          status: input.status,
          summary: input.summary.trim(),
          ...(input.criterionId ? { criterionId: input.criterionId } : {}),
          ...(input.source ? { source: input.source } : {}),
          ...(assertion ? { assertion: true } : {}),
        };
        await record([{ type: "workbench.evidence.recorded", payload: { entry } as unknown as Json }]);
        return { evidenceId: entry.id, ...(assertion ? { assertion: true } : {}) };
      });

      // #218 (R1/H1): a human closes a criterion designated for human judgment DIRECTLY — a
      // criterion-scoped operator act, distinct from task acceptance (no status change; the
      // acceptance itself never auto-closes human criteria). A test (or any non-human) criterion
      // can never be closed this way; only SEA settlement settles those.
      provide("task.criterion.human-close", async (input: { taskId: string; criterionId: string; note?: string }, ctx) => {
        await requireUser(ctx, "task.criterion.human-close");
        const task = await getTask(input.taskId);
        const criterion = (task.contract.acceptance ?? []).find((c) => c.id === input.criterionId);
        if (!criterion) throw new Error(`task.criterion.human-close: task ${task.id} has no acceptance criterion ${input.criterionId}`);
        if (criterion.kind !== "human") {
          throw new Error(`task.criterion.human-close: criterion ${criterion.id} is a ${criterion.kind} criterion — only a human-judgment (human) criterion can be closed directly by a human`);
        }
        const entry: EvidenceEntry = {
          id: `ev-${randomUUID().slice(0, 8)}`,
          taskId: task.id,
          kind: "human",
          status: "pass",
          summary: input.note?.trim() || "closed by reviewer",
          criterionId: criterion.id,
          source: `user:${ctx.actor.id}`,
        };
        await recordAndWait([{ type: "workbench.evidence.recorded", payload: { entry } as unknown as Json }]);
        return { taskId: task.id, criterionId: criterion.id, humanClosed: true };
      });

      provide("worker.return", async (input: { taskId: string; workerReturn: WorkerReturn }) => {
        const task = await getTask(input.taskId);
        const r = input.workerReturn;
        if (!r || !Array.isArray(r.changed) || !Array.isArray(r.tested) || !Array.isArray(r.evidence) || !Array.isArray(r.remaining) || !Array.isArray(r.risks)) throw new Error("worker.return: changed, tested, evidence, remaining and risks must all be declared (arrays, possibly empty)");
        await record([{ type: "workbench.worker.returned", payload: { taskId: task.id, workerReturn: { ...r, readyForReview: r.readyForReview === true } } as unknown as Json }]);
        return { taskId: task.id };
      });

      provide("task.review.request", async (input: { taskId: string }) => {
        const task = await getTask(input.taskId);
        if (TERMINAL_TASK.has(task.status)) throw new Error(`task.review.request: task is already ${task.status}`);
        const missing = contractMissing(task.contract);
        if (missing.length > 0) throw new Error(`task.review.request: the task contract is incomplete — missing ${missing.join(", ")}`);
        const readiness = reviewReadiness({ acceptance: task.contract.acceptance ?? [], entries: await evidenceOf(task.id), ...(task.workerReturn ? { workerReturn: task.workerReturn } : {}) });
        if (!readiness.ready) throw new Error(`task.review.request: not ready for review — ${readiness.blockers.join("; ")}`);
        await record([{ type: "workbench.review.requested", payload: { taskId: task.id } as unknown as Json }]);
        return { taskId: task.id, status: "READY_FOR_REVIEW" };
      });

      // #218: review is a human disposition over SETTLED evidence. Plain acceptance requires
      // fold-settled readiness (`settledAcceptanceReady` over the task-outcomes row: every
      // required non-human criterion settled for the currently approved revision, every required
      // human criterion directly human-closed). While anything is unsettled, the only acceptance
      // path is an explicit override with a reason; the unsettled set and the material binding
      // are derived SERVER-SIDE here, never trusted from the client. Acceptance records NO
      // synthetic evidence (the pre-#218 accept-synthetic human pass is removed entirely — it
      // could masquerade as criterion closure); rework keeps its fail entry as before.
      provide(
        "task.review.decide",
        async (
          input: { taskId: string; decision: "accept" | "rework"; note?: string; decisionId?: string; override?: { reason?: string } },
          ctx,
        ) => {
          await requireUser(ctx, "task.review.decide");
          // Counted from here, so that decisions queued behind a view that is stuck do not each wait in turn.
          const deadline = Date.now() + 5000;
          // An acceptance only counts if nothing it rests on was recorded after this position, also while it was
          // waiting for another decision (projections/reviewBasis.ts).
          const basis = await options.getService().headPosition(options.systemCaller);
          return withDecideLock(async () => {
            await reviewViewsCaughtUp(deadline);
            const task = await getTask(input.taskId);
            if (input.decision !== "accept" && input.decision !== "rework") throw new Error("task.review.decide: decision must be accept or rework");
            const accept = input.decision === "accept";
            // R6: the caller mints one decisionId per intent (stable across retries of that
            // intent); a duplicate returns the existing disposition and records nothing.
            const decisionId = input.decisionId?.trim() || randomUUID();
            const row = await readOutcomeRow(task.id);
            const existing =
              row?.dispositions?.find((d) => d.decisionId === decisionId) ?? task.reviewDispositions?.find((d) => d.decisionId === decisionId);
            if (existing) {
              return { taskId: task.id, status: existing.decision === "accept" ? "ACCEPTED" : "REWORK", decisionId, duplicate: true };
            }
            if (task.status !== "READY_FOR_REVIEW") throw new Error(`task.review.decide: task is ${task.status}, not READY_FOR_REVIEW`);
            if (accept && !row) {
              throw new Error(`task.review.decide: the outcome row for task ${task.id} is not available yet — retry shortly; settled evidence cannot be verified without it`);
            }
            if (!accept) {
              const entry: EvidenceEntry = {
                id: `ev-${randomUUID().slice(0, 8)}`,
                taskId: task.id,
                kind: "human",
                status: "fail",
                summary: input.note?.trim() || "rework requested",
                source: `user:${ctx.actor.id}`,
              };
              await recordAndWait([
                { type: "workbench.evidence.recorded", payload: { entry } as unknown as Json },
                { type: "workbench.review.decided", payload: { taskId: task.id, decisionId, decision: "rework", ...(input.note ? { note: input.note } : {}) } as unknown as Json },
              ]);
              return { taskId: task.id, status: "REWORK", decisionId };
            }
            const readiness = settledAcceptanceReady(row!);
            const overrideReason = input.override?.reason?.trim() ?? "";
            if (!readiness.ready && !overrideReason) {
              throw new Error(
                `task.review.decide: cannot accept — ${readiness.blockers.join("; ")}; accept by explicit override with a reason, or settle and close the unsettled criteria first`,
              );
            }
            // An earlier approval that was sent again is the task's current one, but its outcome is still that of the later one.
            const [onTask, onOutcome] = [task.approvedCriterion, row!.approvedCriterion];
            if (readiness.ready && onTask && onOutcome && (onTask.digest !== onOutcome.digest || onTask.criterionRevision !== onOutcome.criterionRevision)) {
              throw new Error(`task.review.decide: the results shown are for version ${onOutcome.criterionRevision}, not for ${onTask.criterionRevision}, which was approved last. Approve the version you want to accept again.`);
            }
            const override = readiness.ready ? undefined : { reason: overrideReason, unsettledCriteria: readiness.unsettledCriteria };
            const approved = task.approvedCriterion ?? row!.approvedCriterion;
            const approvedNormId = approved ? normCriterionId(approved.criterionId) ?? approved.criterionId : undefined;
            const measuredMaterial = approvedNormId
              ? row!.criteria.find((c) => (normCriterionId(c.criterionId) ?? c.criterionId) === approvedNormId)?.basis.material
              : undefined;
            await recordAndWait([
              {
                type: "workbench.review.decided",
                payload: {
                  taskId: task.id,
                  decisionId,
                  decision: "accept",
                  basis,
                  ...(input.note ? { note: input.note } : {}),
                  ...(approved ? { materialUnderTest: approved.materialUnderTest } : {}),
                  ...(measuredMaterial ? { measuredMaterial } : {}),
                  ...(approved ? { criterionRevision: approved.criterionRevision } : {}),
                  ...(override ? { override } : {}),
                } as unknown as Json,
              },
            ]);
            await reviewViewsCaughtUp(Date.now() + 5000);
            if (!(await getTask(task.id)).reviewDispositions?.some((d) => d.decisionId === decisionId)) {
              throw new Error("task.review.decide: the contract, the approved criterion, evidence or a result changed while this was being decided, so the task is not accepted. Look at it again.");
            }
            return { taskId: task.id, status: "ACCEPTED", decisionId, ...(override ? { override: true } : {}) };
          });
        },
      );

      // ---- Authority plane + protected evidence (J-WB-protected-evidence) ------------------------
      provide("authority.check", async (input: { workspaceId: string; taskId?: string; tool: string; args: Record<string, unknown> }): Promise<Decision & { taskId?: string }> => {
        const tasks = (await readRows("task/")).map((r) => r.value as TaskRecord).filter((t) => t.workspaceId === input.workspaceId && !TERMINAL_TASK.has(t.status));
        const own = input.taskId ? tasks.find((t) => t.id === input.taskId) : undefined;
        const protectedPaths = [...new Set(tasks.flatMap((t) => t.contract.authority?.protectedPaths ?? []))];
        // §1.6.i: declared authority is a declarative hint, clamped to the operator runtime
        // ceiling; the ALL_ALLOWED fallback is retired — unbound calls get the ceiling.
        const base = own?.contract.authority ?? OPERATOR_RUNTIME_CEILING;
        const scopes: AuthorityScopes = { ...clampScopes(base, OPERATOR_RUNTIME_CEILING), protectedPaths };
        const elevated = (await readOne<ElevationRecord>(`elevation/${input.workspaceId}`))?.paths ?? [];
        const owner = own?.id ?? tasks.find((t) => (t.contract.authority?.protectedPaths ?? []).length > 0)?.id;
        const withTask = <T extends object>(d: T): T & { taskId?: string } => (owner ? { ...d, taskId: owner } : d);
        if (input.tool === "edit") {
          const path = insideWorkspace(await readOne<WorkspaceRoot>(`record/${input.workspaceId}`, "workspaces"), String(input.args.file_path ?? ""));
          return withTask({ ...decideWrite(scopes, path, { elevatedPaths: elevated }) });
        }
        if (input.tool === "read") {
          // SLP (G1): the read grant the contract declares is now applied, so a read is decided and recorded like any
          // other tool call instead of falling through as not-applicable.
          const path = insideWorkspace(await readOne<WorkspaceRoot>(`record/${input.workspaceId}`, "workspaces"), String(input.args.file_path ?? ""));
          return withTask({ ...decideRead(scopes, path) });
        }
        if (input.tool === "bash") {
          return withTask({ ...decideShell(scopes, String(input.args.command ?? ""), { elevatedPaths: elevated }) });
        }
        // §1.6.i: run_code joins the authority plane (it was previously unconsulted). Its shell
        // grants decide: `sandbox_permissions` escalations ride the destructive grant.
        if (input.tool === "run_code") {
          const escalated = input.args?.sandbox_permissions !== undefined && input.args.sandbox_permissions !== "none";
          const outcome: Decision["outcome"] = scopes.shell.run === "no" ? "deny" : scopes.shell.run === "approval" || (escalated && scopes.shell.destructive !== "yes") ? "approval" : "allow";
          return withTask({
            outcome,
            rule: "shell.run",
            reason: outcome === "allow"
              ? "code execution permitted under the shell grant"
              : outcome === "approval"
                ? "code execution requires approval (shell grant or escalation beyond the destructive grant)"
                : "code execution denied: the shell grant is not given",
          });
        }
        return { outcome: "allow", rule: "not-applicable", reason: `${input.tool} is not path-mutating` };
      });

      provide("authority.elevate", async (input: { workspaceId: string; path: string }, ctx) => {
        await requireUser(ctx, "authority.elevate");
        if (!input.path?.trim()) throw new Error("authority.elevate: an exact path is required (elevation is per path, never blanket)");
        if (/[*?[{]/.test(input.path)) throw new Error("authority.elevate: globs cannot be elevated; name the exact path");
        await record([{ type: "workbench.authority.elevated", payload: { workspaceId: input.workspaceId, path: input.path.trim() } as unknown as Json }]);
        return { ok: true };
      });

      // ---- Workflow graph (J-WB-workflow) ---------------------------------------------------------
      provide("workflow.define", async (input: { definition: WorkflowDefinition }) => {
        const errors = validateWorkflow(input.definition);
        if (errors.length > 0) throw new Error(`workflow.define: invalid workflow — ${errors.join("; ")}`);
        const prev = await readOne<WorkflowDefinition>(`workflow/${input.definition.id}`);
        const definition = { ...input.definition, version: prev ? Math.max(prev.version + 1, input.definition.version) : input.definition.version };
        await record([{ type: "workbench.workflow.defined", payload: { definition } as unknown as Json }]);
        return { workflowId: definition.id, version: definition.version };
      });

      provide("workflow.instantiate", async (input: { workflowId: string; workspaceId: string }) => {
        if (!(await readOne<WorkflowDefinition>(`workflow/${input.workflowId}`))) throw new Error(`workflow.instantiate: unknown workflow ${input.workflowId}`);
        const workspaces = (await options.getService().readProjection(options.systemCaller, { name: "workspaces" })).rows;
        if (!workspaces.some((r) => r.key === `record/${input.workspaceId}`)) throw new Error(`workflow.instantiate: unknown workspace ${input.workspaceId}`);
        const instanceId = `wi-${randomUUID().slice(0, 8)}`;
        await record([{ type: "workbench.workflow.instantiated", payload: { instanceId, workflowId: input.workflowId, workspaceId: input.workspaceId } as unknown as Json }]);
        return { instanceId };
      });

      provide("workflow.node.advance", async (input: { instanceId: string; nodeId: string; to: NodeStatus; closedEvidence?: EvidenceKind[] }) => {
        const inst = await readOne<WorkflowInstanceRecord>(`instance/${input.instanceId}`);
        if (!inst) throw new Error(`workflow.node.advance: unknown instance ${input.instanceId}`);
        const def = await readOne<WorkflowDefinition>(`workflow/${inst.workflowId}`);
        if (!def) throw new Error(`workflow.node.advance: unknown workflow ${inst.workflowId}`);
        const node = def.nodes.find((n) => n.id === input.nodeId);
        if (!node) throw new Error(`workflow.node.advance: unknown node ${input.nodeId}`);
        if (input.to === "running" || input.to === "review" || input.to === "done") {
          const ready = readyNodes(def, inst.status, inst.closed);
          const alreadyActive = inst.status[node.id] === "running" || inst.status[node.id] === "review";
          if (!ready.includes(node.id) && !alreadyActive) throw new Error(`workflow.node.advance: ${node.id} is not unlocked — its dependencies are not satisfied with closed evidence`);
        }
        if (input.to === "done" && node.review && inst.status[node.id] !== "review") throw new Error(`workflow.node.advance: ${node.id} is a review gate — it must go through review before done`);
        if (input.to === "done") {
          const closed = new Set([...(inst.closed[node.id] ?? []), ...(input.closedEvidence ?? [])]);
          const missing = node.acceptance.filter((k) => !closed.has(k));
          if (missing.length > 0) throw new Error(`workflow.node.advance: ${node.id} cannot be done — evidence not closed: ${missing.join(", ")}`);
        }
        await record([{ type: "workbench.workflow.node.changed", payload: { instanceId: inst.id, nodeId: node.id, status: input.to, ...(input.closedEvidence ? { closedEvidence: input.closedEvidence } : {}) } as unknown as Json }]);
        return { nodeId: node.id, status: input.to, done: input.to === "done" && nodeDone(def, node.id, { ...inst.status, [node.id]: "done" }, { ...inst.closed, [node.id]: [...(inst.closed[node.id] ?? []), ...(input.closedEvidence ?? [])] }) };
      });

      // ---- Skill OS (J-WB-capability-lifecycle) ---------------------------------------------------
      provide("skill.register", async (input: { def: CapabilityContractDef }) => {
        if (!input.def?.id?.startsWith("capability.")) throw new Error('skill.register: capability ids start with "capability."');
        // Capability-bundles tranche M (§4.4 namespace partition): seeded built-in ids are
        // reserved — a bundle-owner registration may never shadow them; bundle ids carry owner
        // "bundle" and a version (the deterministic reload identity).
        const seeded = await readOne<{ def?: { owner?: string } }>(`capability/${input.def.id}`);
        if (input.def.owner === "bundle" && seeded?.def?.owner === "builtin") throw new Error(`skill.register: ${input.def.id} is a reserved built-in id and cannot be shadowed by a bundle`);
        if (input.def.owner === "bundle" && !input.def.version) throw new Error(`skill.register: ${input.def.id} is bundle-owned and must carry a version (manifest version + payload hash)`);
        await record([{ type: "workbench.capability.registered", payload: { def: input.def } as unknown as Json }]);
        return { capabilityId: input.def.id };
      });

      provide("skill.bind", async (input: { binding: ImplementationBinding; replaces?: string }) => {
        const cap = await readOne<CapabilityRecord>(`capability/${input.binding.capabilityId}`);
        if (!cap) throw new Error(`skill.bind: unknown capability ${input.binding.capabilityId}`);
        let substitution: unknown;
        if (input.replaces) {
          const old = await readOne<BindingRecord>(`binding/${cap.def.id}/${input.replaces}`);
          if (!old) throw new Error(`skill.bind: ${input.replaces} is not bound to ${cap.def.id}`);
          const check = checkSubstitution(cap.def, old.binding, input.binding);
          if (!check.compatible) throw new Error(`skill.bind: incompatible substitution — ${check.problems.join("; ")}`);
          substitution = check;
        }
        await record([{ type: "workbench.capability.bound", payload: { binding: input.binding, ...(substitution ? { substitution } : {}) } as unknown as Json }]);
        return { capabilityId: cap.def.id, implementationId: input.binding.implementationId, ...(substitution ? { substitution } : {}) };
      });

      provide("skill.lifecycle.advance", async (input: { capabilityId: string; implementationId: string; to: CapabilityState }, ctx) => {
        const row = await readOne<BindingRecord>(`binding/${input.capabilityId}/${input.implementationId}`);
        if (!row) throw new Error(`skill.lifecycle.advance: ${input.implementationId} is not bound to ${input.capabilityId}`);
        if (input.to === "AUTHORITY_GRANTED" || input.to === "REVIEWED" || input.to === "INSTALLED") await requireUser(ctx, `granting ${input.to}`);
        const result = advanceLifecycle(row.state, input.to);
        if (!result.ok) throw new Error(`skill.lifecycle.advance: ${result.error}`);
        if (input.to === "ENABLED") {
          const catalog = (await readRows("capability/")).map((r) => (r.value as CapabilityRecord).def);
          const active = (await readRows("binding/")).filter((r) => (r.value as BindingRecord).state === "ENABLED" || (r.value as BindingRecord).state === "EXERCISED" || (r.value as BindingRecord).state === "VERIFIED" || (r.value as BindingRecord).state === "AVAILABLE").map((r) => (r.value as BindingRecord).binding.capabilityId);
          const conflicts = detectConflicts(catalog, [...new Set([...active, input.capabilityId])]);
          const mine = conflicts.filter((c) => c.capabilities.includes(input.capabilityId));
          if (mine.length > 0) throw new Error(`skill.lifecycle.advance: enabling ${input.capabilityId} conflicts on ${mine.map((c) => `${c.surface} (${c.capabilities.join(", ")})`).join("; ")}`);
        }
        await record([{ type: "workbench.capability.lifecycle.advanced", payload: { capabilityId: input.capabilityId, implementationId: input.implementationId, state: result.state } as unknown as Json }]);
        return { state: result.state };
      });

      // ---- Automation (J-WB-automation) ------------------------------------------------------------
      provide("automation.create", async (input: { name: string; schedule: Schedule; substrate: AutomationRun["substrate"]; inputs?: Record<string, string>; capabilities?: string[]; acceptance: string[]; workflowId?: string; sourceTaskId?: string; now?: string }) => {
        if (!input.name?.trim()) throw new Error("automation.create: a name is required");
        if (!input.acceptance || input.acceptance.length === 0) throw new Error("automation.create: an outcome gate (acceptance) is required — dispatch is not completion");
        if (input.sourceTaskId) {
          const src = await getTask(input.sourceTaskId);
          // #218 (R4): only a PLAIN acceptance sets humanApproved (reducer) — an override-accepted
          // task is never seeded as an automation source, exactly like an unaccepted one.
          if (!src.humanApproved) throw new Error("automation.create: only an accepted workflow can be operationalized");
        }
        const id = `auto-${randomUUID().slice(0, 8)}`;
        const run = newAutomation({ id, name: input.name.trim(), substrate: input.substrate, inputs: input.inputs ?? {}, capabilities: input.capabilities ?? [], acceptance: input.acceptance });
        const fire = nextFire(input.schedule, new Date(input.now ?? Date.now()));
        const events: RecordedEvent[] = [{ type: "workbench.automation.created", payload: { id, run, schedule: input.schedule, nextFire: fire.toISOString(), ...(input.workflowId ? { workflowId: input.workflowId } : {}) } as unknown as Json }];
        if (input.sourceTaskId) events.push({ type: "workbench.task.status.changed", payload: { taskId: input.sourceTaskId, status: "OPERATIONALIZED" } as unknown as Json });
        await record(events);
        return { automationId: id, nextFire: fire.toISOString() };
      });

      provide("automation.advance", async (input: { id: string; to: AutomationRun["state"] | "receipt"; outputs?: string[]; closedAcceptance?: string[]; failure?: string }) => {
        const row = await readOne<{ run: AutomationRun }>(`automation/${input.id}`);
        if (!row) throw new Error(`automation.advance: unknown automation ${input.id}`);
        const result =
          input.to === "receipt"
            ? deliveryReceipt(row.run)
            : advanceAutomation(row.run, input.to, { ...(input.outputs ? { outputs: input.outputs } : {}), ...(input.closedAcceptance ? { closedAcceptance: input.closedAcceptance } : {}), ...(input.failure ? { failure: input.failure } : {}) });
        if (!result.ok) throw new Error(`automation.advance: ${result.error}`);
        await record([{ type: "workbench.automation.advanced", payload: { id: input.id, run: result.run } as unknown as Json }]);
        return { state: result.run.state };
      });

      // ---- Economics, parallelism, steering, grounded feedback --------------------------------------
      provide("usage.record", async (input: { sessionId?: string; record: Json }) => {
        await record([{ type: "workbench.usage.recorded", payload: { ...(input.sessionId ? { sessionId: input.sessionId } : {}), record: input.record } as unknown as Json }]);
        return { ok: true };
      });

      provide("parallelism.plan", async (input: { units: WorkUnit[]; maxConcurrency?: number }) => planParallelism(input.units, input.maxConcurrency ? { maxConcurrency: input.maxConcurrency } : {}) as unknown as Json);

      provide("steer.enqueue", async (input: { sessionId: string; mode: SteerMode; text: string; id?: string }, ctx: HandlerContext) => {
        if (input.mode !== "steer-now" && input.mode !== "queue-next") throw new Error("steer.enqueue: mode must be steer-now or queue-next");
        if (!input.text?.trim()) throw new Error("steer.enqueue: text is required");
        // SLP (default 12): the message carries the principal that enqueued it, read from the run context rather than
        // the input, so an agent-originated steer cannot be represented as operator instruction. The message object is
        // rebuilt from known fields, so an `origin` in the payload is discarded rather than trusted.
        const message = {
          id: input.id ?? `st-${randomUUID().slice(0, 8)}`,
          mode: input.mode,
          text: input.text.trim(),
          origin: { kind: ctx.actor.kind === "user" ? "operator" as const : "agent" as const, id: ctx.actor.id },
        };
        enqueue(emptyInbox(), message); // validates
        await record([{ type: "workbench.steer.enqueued", payload: { sessionId: input.sessionId, message } as unknown as Json }]);
        return { messageId: message.id };
      });

      provide("steer.pending", async (input: { sessionId: string }) => {
        const inbox = (await readOne<Inbox>(`inbox/${input.sessionId}`)) ?? emptyInbox();
        return { steer: inbox.nextStep, queued: inbox.nextTurn } as unknown as Json;
      });

      provide("feedback.record", async (input: { feedback: GroundedFeedback; taskId?: string }) => {
        const errors = validateGroundedFeedback(input.feedback);
        if (errors.length > 0) throw new Error(`feedback.record: ${errors.join("; ")}`);
        const id = `fb-${randomUUID().slice(0, 8)}`;
        await record([{ type: "workbench.feedback.recorded", payload: { id, feedback: input.feedback, ...(input.taskId ? { taskId: input.taskId } : {}) } as unknown as Json }]);
        return { feedbackId: id };
      });

      // ---- Seed (idempotent): the catalog, example bindings and the two reference workflows -------------
      provide("workbench.seed", async () => {
        const existing = await readRows("capability/");
        if (existing.length > 0) return { seeded: false, capabilities: existing.length };
        const events: RecordedEvent[] = [];
        for (const def of seedCatalog()) events.push({ type: "workbench.capability.registered", payload: { def } as unknown as Json });
        for (const binding of seedBindings()) events.push({ type: "workbench.capability.bound", payload: { binding } as unknown as Json });
        for (const definition of [frontendProductActualization(), documentWorkflow()]) {
          const errors = validateWorkflow(definition);
          if (errors.length > 0) throw new Error(`workbench.seed: built-in workflow ${definition.id} invalid — ${errors.join("; ")}`);
          events.push({ type: "workbench.workflow.defined", payload: { definition } as unknown as Json });
        }
        await record(events);
        return { seeded: true, capabilities: seedCatalog().length };
      });
    },
  };
}
