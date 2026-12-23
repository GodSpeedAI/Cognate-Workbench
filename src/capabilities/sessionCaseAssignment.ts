// `session.caseAssignment.candidates` and `session.caseAssignment.handoff` (WP-23,
// J-CASE-ASSIGNMENT-handoff): the operator hands an approved case assignment to a session.
//
// The request names a candidate. The approved Brief, Budget and case context are resolved from the
// host's hand-off source on the server, and a request that carries its own is refused:
// caller-supplied authority fails closed. The session's run is opened through `startAssignedRun`,
// so there is one run per assignment id (a repeated hand-off replays that run), correlated to the
// session like any turn. That run's own `run.started` event is the binding: it carries the
// session, the run id and the assignment, and the `session-assignment-bindings` projection folds
// it. Nothing else is recorded, so the binding is visible the moment the run starts.
//
// Both are human decisions of the local operator (`localOperatorOnly`). With no hand-off source the host offers nothing: the
// candidates read reports the control unavailable and a hand-off is refused.
//
// `session.caseAssignment.admit` (#226 Route A, L2; R2/R4 WB side) is the delegate-first
// establishment step: a Horizon-first delegated start has no prior handed-off run, so neither
// admitted-state reader (the criterion resolver's assignmentId path, the coding-turn adaptation)
// can find the assignment's session. Admit closes that gap by verify-then-establish: the caller
// presents only an assignment ref and a target session; the Workbench verifies the ref against
// SEA through the configured assignment-admission provider (the same lookup + verified-delegation
// checks the 0.20.0 assigned-start handler runs) and, only on success, records a
// `session.assignment.bound` event through the `agent.config` seam — the same establishment shape
// `session.task.bind` uses. No payload-supplied assignment material is ever trusted, and every
// refusal writes nothing. The delegate caller admits its own assignment (the provider enforces
// delegate == caller); the local operator may admit for a delegate principal. No `HandoffSource`
// is involved: that deferral stands. Establishment creates no session and no task binding —
// those stay the operator's existing acts, exactly as for a hand-off.
import { currentRouteOf } from "../assignments/frozenRoute.ts";
import { DEFINITION_CHANGED, DEFINITION_REQUIRED, delegateDefinition } from "../experts/definition.ts";
import { caseStepOf, stepTakenBy, STEP_ALREADY_STARTED } from "../assignments/caseStep.ts";
import { handoffOrigin } from "../assignments/handoffOrigin.ts";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { AssignmentAdmission, Caller, RuntimeService, SeaAssignmentRef } from "@godspeedai/cognate-runtime-api";
import { assignmentBindingMatches, synthesizeVerifiedAssignment, verifiedAssignmentMatches } from "@godspeedai/cognate-runtime-api";
import type { Json } from "@godspeedai/cognate-events";
import { isLocalOperator, startAssignedRun } from "../assignments/assignmentBinding.ts";
import { handoffCandidateView, type HandoffCandidate, type HandoffSource } from "../assignments/handoffSource.ts";
import { AGENT_CODING, type AgentCodingInput } from "../agents/agentCoding.ts";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";
import { createRuntimeMutex } from "../workbench/runtimeMutex.ts";
import { currentTraceparent } from "../workbench/requestTrace.ts";

export interface CaseAssignmentHandoffInput {
  readonly sessionId: string;
  readonly candidateId: string;
  /** The run's message; defaults to the approved Brief's instruction. */
  readonly message?: string;
  /** The session's access mode and agent preset, as the composer would send them. */
  readonly mode?: string;
  readonly preset?: string;
}

/** `session.caseAssignment.admit` input: a SEA assignment ref plus the target session (and,
 *  optionally, the task the session is already bound to). The ref is the only assignment
 *  material a caller may present — every verified fact is read back from SEA, never trusted
 *  from the payload. `delegateId` names the delegate principal to admit for: an agent caller
 *  defaults to (and must match) itself; the operator must name it. */
export interface CaseAssignmentAdmitInput {
  readonly assignmentRef: SeaAssignmentRef;
  readonly sessionId: string;
  readonly taskId?: string;
  readonly delegateId?: string;
  /** Where the step came from, in the sender's words; shown to a person, never trusted. */
  readonly origin?: unknown;
  readonly expectedDefinition?: unknown;
}

/** The delegate-principal form a durable agent session can actually be provisioned under
 *  (`src/auth/identity.ts` ACTOR; #226 R1): SEA record-only admission writes exactly this form. */
const DELEGATE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A human decision by the one local operator, outside any run. Checked before any system-identity lookup, so a
 *  refused caller learns nothing about which sessions exist. */
async function localOperatorOnly(ctx: HandlerContext, capability: string): Promise<void> {
  await operatorOnly(ctx, capability);
  if (!isLocalOperator(ctx)) throw new Error(`${capability}: only the local operator may do this`);
}

const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function sessionCaseAssignmentComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  /** The host's hand-off source; `null` or absent means the host offers no assignments. */
  readonly handoffSource: HandoffSource | null | undefined;
  /** One lock for every path that starts a case step, and the Expert executions already on record. */
  readonly caseStepGate?: <T>(work: () => Promise<T>) => Promise<T>;
  readonly expertAssignmentIds?: (tenant: string) => Promise<readonly string[]>;
  /** The RAW (unwrapped) SEA assignment-admission provider for delegate-first admission.
   *  `null` or absent means SEA admission is not configured: an admit is refused and writes
   *  nothing. It must be the raw provider, never the turn-adapted wrapper — admission verifies
   *  before any admitted state exists, so the wrapper's lookup would refuse its own genesis. */
  readonly seaAssignmentAdmission?: AssignmentAdmission | null;
  readonly candidatesRef: SemanticRef | undefined;
  readonly handoffRef: SemanticRef | undefined;
  readonly admitRef?: SemanticRef;
}): Component {
  const candidatesContract = { id: "session.caseAssignment.candidates", version: "1.0.0", semanticRef: options.candidatesRef };
  const handoffContract = { id: "session.caseAssignment.handoff", version: "1.0.0", semanticRef: options.handoffRef };
  const admitContract = { id: "session.caseAssignment.admit", version: "1.0.0", semanticRef: options.admitRef };
  // Serializes the admit tail (conflict reads, recording, fold wait) across concurrent admits:
  // without it two admits can both read an empty binding projection before either row folds and
  // bind one assignment to two sessions (or one session to two assignments). The verify phase
  // above stays outside the lock — it is read-only — so the next admit inside the lock reads the
  // folded row and conflicts or returns the idempotent re-admission.
  const admitMutex = createRuntimeMutex();
  const gate = options.caseStepGate ?? (<T>(work: () => Promise<T>): Promise<T> => work());
  /** Refuses a second execution of a case step, whether it would come from a session or from an Expert. */
  const stepIsFree = async (tenant: string, assignmentId: string, admitted: Iterable<string>): Promise<void> => {
    const step = caseStepOf(assignmentId);
    if (step === null) return;
    const experts = options.expertAssignmentIds ? await options.expertAssignmentIds(tenant) : [];
    if (experts.includes(step) || stepTakenBy(assignmentId, admitted)) throw new Error(STEP_ALREADY_STARTED);
  };
  return {
    id: "session:case-assignment",
    provides: [candidatesContract, handoffContract, admitContract],
    activate(fiber) {
      fiber.provide(candidatesContract, async (_rawInput, ctx) => {
        await localOperatorOnly(ctx, candidatesContract.id);
        const source = options.handoffSource;
        if (!source) return { available: false, candidates: [] };
        const offered = await source.list();
        return { available: true, candidates: offered.map(handoffCandidateView) };
      });

      fiber.provide(handoffContract, async (rawInput, ctx) => {
        await localOperatorOnly(ctx, handoffContract.id);
        const input = (rawInput ?? {}) as CaseAssignmentHandoffInput & Record<string, unknown>;
        for (const member of ["assignment", "caseContext", "linkExpiresAt", "budget", "brief"]) {
          if (member in input) throw new Error(`session.caseAssignment.handoff: the request carries "${member}"; the approved assignment is resolved by the server, never supplied`);
        }
        const traceparent = currentTraceparent();
        if (!text(input.sessionId)) throw new Error("session.caseAssignment.handoff: a sessionId is required");
        if (!text(input.candidateId)) throw new Error("session.caseAssignment.handoff: a candidateId is required");
        const source = options.handoffSource;
        if (!source) throw new Error("session.caseAssignment.handoff: this host offers no case assignments to hand off");
        const candidate: HandoffCandidate | undefined = await source.get(input.candidateId);
        if (!candidate) throw new Error(`session.caseAssignment.handoff: ${input.candidateId} is no longer offered for hand-off`);

        const service = options.getService();
        const sessionRows = (await service.readProjection(options.systemCaller, { name: "sessions" })).rows;
        const session = sessionRows.find((r) => r.key.slice(r.key.indexOf("/") + 1) === input.sessionId)?.value as { readonly workspaceId?: string } | undefined;
        if (!session?.workspaceId) throw new Error(`session.caseAssignment.handoff: unknown session ${input.sessionId}`);

        // The invoking operator opens the run, exactly as the composer's send would; the
        // assignment makes it one run per assignment id.
        const caller: Caller = { actor: ctx.actor, tenant: ctx.tenant };
        const turn: AgentCodingInput = {
          sessionId: input.sessionId,
          workspaceId: session.workspaceId,
          message: text(input.message) ? input.message : candidate.assignment.brief.instruction,
          // A hand-off runs on the native agent, so it starts only in a session that uses it.
          writtenFor: "native",
          ...(text(input.mode) ? { mode: input.mode } : {}),
          ...(text(input.preset) ? { preset: input.preset } : {}),
        };
        const run = await gate(async () => {
          // Each approved assignment is its own authority for another try, so only an Expert's run of the step is refused.
          await stepIsFree(ctx.tenant, candidate.assignment.assignment_id, []);
          return startAssignedRun(service, caller, {
          agent: AGENT_CODING,
          input: turn as unknown as Json,
          idempotencyKey: candidate.assignment.assignment_id,
          correlationId: `session:${input.sessionId}`,
          scopeId: input.sessionId,
          state: { steer: [] } as unknown as Json,
          caseContext: candidate.caseContext,
          assignment: candidate.assignment,
          linkExpiresAt: candidate.linkExpiresAt,
          ...(traceparent ? { traceparent } : {}),
          });
        });
        return { runId: run.runId, sessionId: input.sessionId, assignmentId: candidate.assignment.assignment_id, candidate: handoffCandidateView(candidate) };
      });

      fiber.provide(admitContract, async (rawInput, ctx) => {
        const cap = admitContract.id;
        // A direct client act, never a step inside a run: establishment precedes the run it
        // admits, so a run (including a delegate's own) can never use it to widen its context.
        if (ctx.runId) throw new Error(`${cap}: establishment is a direct client act, not a step inside run ${ctx.runId}`);
        const input = (rawInput ?? {}) as Record<string, unknown>;
        if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error(`${cap}: an assignmentRef and a sessionId are required`);
        for (const member of ["assignment", "caseContext", "linkExpiresAt", "budget", "brief", "verifiedAssignment", "verified_assignment"]) {
          if (member in input) throw new Error(`${cap}: the request carries "${member}"; verified assignment facts come from the SEA admission read, never supplied`);
        }
        for (const key of Object.keys(input)) {
          if (!["assignmentRef", "sessionId", "taskId", "delegateId", "origin", "expectedDefinition"].includes(key)) throw new Error(`${cap}: unknown field "${key}"; accepts assignmentRef, sessionId, taskId, delegateId, origin and expectedRoute only`);
        }
        if (!text(input.sessionId)) throw new Error(`${cap}: a sessionId is required`);
        const sessionId = input.sessionId;
        const origin = handoffOrigin(input.origin);
        if (input.taskId !== undefined && !text(input.taskId)) throw new Error(`${cap}: taskId must be a task id when present`);
        const taskId = text(input.taskId) ? input.taskId : undefined;
        if (input.delegateId !== undefined && !text(input.delegateId)) throw new Error(`${cap}: delegateId must be a delegate principal id when present`);

        // Caller scope, before any provider read or session lookup, so a refused caller learns
        // nothing: the local operator admits for a named delegate; an agent-kind principal in
        // the local tenant admits only its own assignment (delegate == caller, provider-enforced
        // below as well). Internal `wb-agent:*` principals are run-constructed and can never
        // present as a durable delegate session.
        const operator = isLocalOperator(ctx);
        const agentDelegate = ctx.actor.kind === "agent" && ctx.tenant === "local" && !ctx.actor.id.startsWith("wb-agent:");
        if (!operator && !agentDelegate) {
          throw new Error(`${cap}: only the local operator (for a delegate principal) or the delegate agent itself may admit an assignment`);
        }
        let delegateId: string;
        if (operator) {
          if (!text(input.delegateId)) throw new Error(`${cap}: an operator admitting for a delegate must name delegateId`);
          delegateId = input.delegateId;
        } else {
          if (text(input.delegateId) && input.delegateId !== ctx.actor.id) {
            throw new Error(`${cap}: a delegate may admit only its own assignment; delegateId ${input.delegateId} is not the caller ${ctx.actor.id}`);
          }
          delegateId = ctx.actor.id;
        }
        if (!DELEGATE_ID.test(delegateId)) throw new Error(`${cap}: delegate ${delegateId} is not a provisionable delegate principal id`);

        const traceparent = currentTraceparent();
        const refRaw = input.assignmentRef as Record<string, unknown> | undefined;
        if (!refRaw || typeof refRaw !== "object" || Array.isArray(refRaw)) throw new Error(`${cap}: an assignmentRef is required`);
        for (const key of Object.keys(refRaw)) {
          if (!["caseId", "assignmentId", "episodeRef", "linkId"].includes(key)) throw new Error(`${cap}: assignmentRef carries unknown field "${key}"`);
        }
        const ref: SeaAssignmentRef = {
          caseId: text(refRaw.caseId) ? refRaw.caseId : "",
          assignmentId: text(refRaw.assignmentId) ? refRaw.assignmentId : "",
          episodeRef: text(refRaw.episodeRef) ? refRaw.episodeRef : "",
          linkId: text(refRaw.linkId) ? refRaw.linkId : "",
        };
        if (!ref.caseId || !ref.assignmentId || !ref.episodeRef || !ref.linkId) {
          throw new Error(`${cap}: assignmentRef requires caseId, assignmentId, episodeRef and linkId — the exact link SEA serves is what verification checks`);
        }

        const admission = options.seaAssignmentAdmission;
        if (!admission) throw new Error(`${cap}: SEA assignment admission is not configured on this host; nothing was admitted`);

        // Verify-then-establish, with the 0.20.0 handler's own checks: lookup must match the
        // ref, and the verified delegation must name this delegate, tenant and link within
        // its expiry (the provider itself refuses any other delegate). Facts used below come
        // from these answers only; the resolved assignment/brief is never written anywhere.
        const delegateCaller: Caller = { actor: { id: delegateId, kind: "agent" }, tenant: "local" };
        const refused = (why: string) => new Error(`${cap}: assignment admission refused for ${ref.assignmentId}: ${why}`);
        let verified: Awaited<ReturnType<AssignmentAdmission["verify"]>>;
        try {
          verified = await admission.verify(delegateCaller, ref);
        } catch {
          verified = undefined;
        }
        if (!verifiedAssignmentMatches(ref, delegateCaller, verified, Date.now())) {
          throw refused(`the SEA binding is not verified for delegate ${delegateId} (unverified, mismatched or expired)`);
        }
        if (!synthesizeVerifiedAssignment(verified)) throw refused("the SEA binding carries no usable binding digest");
        let resolved: Awaited<ReturnType<AssignmentAdmission["lookup"]>>;
        try {
          resolved = await admission.lookup(delegateCaller, ref);
        } catch {
          resolved = undefined;
        }
        if (!assignmentBindingMatches(ref, resolved)) throw refused("the resolved SEA assignment does not match the presented assignmentRef");

        const service = options.getService();
        const sessionRows = (await service.readProjection(options.systemCaller, { name: "sessions" })).rows;
        const session = sessionRows.find((r) => r.key.slice(r.key.indexOf("/") + 1) === sessionId)?.value as { readonly workspaceId?: string } | undefined;
        if (!session?.workspaceId) throw new Error(`${cap}: unknown session ${sessionId}`);
        const workspaceId = session.workspaceId;

        // Task addressing is checked against admitted state, never created here (binding a
        // task is the operator's `session.task.bind`, exactly as for a hand-off).
        if (taskId) {
          const taskRows = (await service.readProjection(options.systemCaller, { name: "session-task-bindings" })).rows;
          const bound = taskRows.map((r) => r.value as { readonly sessionId?: string; readonly workspaceId?: string; readonly taskId?: string | null }).find((v) => v?.sessionId === sessionId);
          if (!bound || bound.taskId !== taskId || bound.workspaceId !== workspaceId) {
            throw new Error(`${cap}: task ${taskId} is not bound to session ${sessionId}; bind it first with session.task.bind`);
          }
        }

        return admitMutex.run(() => gate(async () => {
          const bindingRows = (await service.readProjection(options.systemCaller, { name: "session-assignment-bindings" })).rows
            .map((r) => r.value as { readonly sessionId?: string; readonly assignmentId?: string; readonly runId?: string });
          const admitted = bindingRows.filter((r) => typeof r?.sessionId === "string" && typeof r?.assignmentId === "string");
          if (admitted.some((r) => r.assignmentId === ref.assignmentId && r.sessionId !== sessionId)) {
            throw new Error(`${cap}: conflict: assignment ${ref.assignmentId} is already admitted to a different session`);
          }
          if (admitted.some((r) => r.sessionId === sessionId && r.assignmentId !== ref.assignmentId)) {
            throw new Error(`${cap}: conflict: session ${sessionId} is already bound to a different assignment`);
          }
          const result = (alreadyAdmitted: boolean, runId: string | null) => ({
            sessionId,
            workspaceId,
            ...(taskId ? { taskId } : {}),
            assignmentId: ref.assignmentId,
            caseId: ref.caseId,
            delegateId,
            expiresAt: verified!.expiresAt,
            alreadyAdmitted,
            runId,
          });
          const existing = admitted.find((r) => r.sessionId === sessionId && r.assignmentId === ref.assignmentId);
          if (existing) return result(true, existing.runId ?? null);
          await stepIsFree(ctx.tenant, ref.assignmentId, admitted.map((r) => r.assignmentId!));
          // Everything the run will use is decided here, inside the mutex that admits, and written on the binding:
          // the workspace, the task (named, or the one the session holds now) and the model route.
          // A host with no model configured admits nothing that could run: the start says so.
          const route = currentRouteOf((await service.readProjection(options.systemCaller, { name: "model-config" }).catch(() => ({ rows: [] }))).rows);
          const heldTask = ((await service.readProjection(options.systemCaller, { name: "session-task-bindings" })).rows
            .map((r) => r.value as { readonly sessionId?: string; readonly workspaceId?: string; readonly taskId?: string | null })
            .find((v) => v?.sessionId === sessionId && v.workspaceId === workspaceId))?.taskId;
          const frozenTask = taskId ?? (typeof heldTask === "string" && heldTask ? heldTask : undefined);
          if (origin && input.expectedDefinition === undefined) throw new Error(DEFINITION_REQUIRED);
          if (input.expectedDefinition !== undefined
            && (!route || delegateDefinition({ delegateId, sessionId, workspaceId, model: route, taskId: frozenTask }).digest !== input.expectedDefinition)) {
            throw new Error(DEFINITION_CHANGED);
          }

          // Establish through the recording seam (`session.recorded`), deterministically keyed so
          // a retried admit replays the same recording run instead of recording twice. Then wait
          // for the fold: the next StartAssignedRun's turn adaptation reads this row without
          // polling, so admission must not return before the row it promises is visible. The wait
          // runs inside the mutex, so a concurrent admit cannot check conflicts against a
          // projection that has not folded this row yet.
          const recording = await service.startRun(options.systemCaller, {
            agent: AGENT_CONFIG,
            input: {
              kind: "session.recorded",
              events: [{ type: "session.assignment.bound", payload: { sessionId, assignmentId: ref.assignmentId, workspaceId, ...(frozenTask ? { taskId: frozenTask } : {}), ...(route ? { route: { ...route } } : {}), admittedBy: ctx.actor.id, ...(origin ? { origin } : {}) } }],
            } as unknown as Json,
            idempotencyKey: `session-assignment-admit:${ref.assignmentId}:${sessionId}`,
            correlationId: `session:${sessionId}`,
            scopeId: sessionId,
            ...(traceparent ? { traceparent } : {}),
          });
          // The step stays held while the write is under way: let go earlier, another start could claim it and both would run.
          let deadline: number | undefined;
          for (;;) {
            const rows = (await service.readProjection(options.systemCaller, { name: "session-assignment-bindings" })).rows;
            const folded = rows.some((r) => {
              const v = r.value as { readonly sessionId?: string; readonly assignmentId?: string };
              return v?.sessionId === sessionId && v?.assignmentId === ref.assignmentId;
            });
            if (folded) break;
            const { status } = await service.getRun(options.systemCaller, { runId: recording.runId });
            if (status === "failed" || status === "cancelled") throw new Error(`${cap}: the admission could not be recorded, so nothing was admitted`);
            if (status === "completed") deadline ??= Date.now() + 5_000;
            if (deadline !== undefined && Date.now() >= deadline) throw new Error(`${cap}: establishment recorded but the binding row has not folded yet; retry the admit (it is idempotent)`);
            await new Promise((resolve) => setTimeout(resolve, 15));
          }
          return result(false, null);
        }));
      });
    },
  };
}
