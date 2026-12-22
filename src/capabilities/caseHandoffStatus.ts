// `case.handoff.status`: the steps another product handed over, as they stand now. It reads recorded
// facts and starts, resumes or changes nothing. A caller sees only what it handed over itself; someone
// else's step and a step that was never handed over get the same answer.
import type { Component, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RunView, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { readArrival } from "../assignments/handoffArrival.ts";
import { accessOf, currentDefinition, delegateDefinition, frozenDefinition, type ShownDefinition, type ShownModel } from "../experts/definition.ts";
import { currentRouteOf } from "../assignments/frozenRoute.ts";
import { deriveHandoff, plainReason, type HandoffFacts, type HandoffState } from "../assignments/handoffState.ts";
import { bookedCostUsd, readBillingState, type BillingReservation } from "../experts/billing.ts";
import type { ExpertState } from "../experts/types.ts";
import type { SessionAssignmentBindingRow } from "../projections/sessionAssignmentBindings.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";

export const HANDOFF_STATUS_CAPABILITY = "case.handoff.status";
export const HANDOFF_STATUS_LIMIT = 50;
const ID_LIMIT = 200;

export interface HandoffRef {
  readonly caseId: string;
  readonly planItemId: string;
}

export interface HandoffStatus extends HandoffRef {
  readonly state: HandoffState;
  readonly needs?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly workspace?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  /** The latest run, and the ended run it was started after. */
  readonly runId?: string;
  readonly follows?: string;
  /** Which try of the step this describes, counted from 1. */
  readonly attempt?: number;
  readonly access?: string;
  /** For a step that may be tried again: what that would run, and whether the Expert has been changed since. */
  readonly definition?: ShownDefinition & { readonly changed: boolean };
  /** Whether the sender may start it again. */
  readonly retry?: boolean;
  readonly answer?: string;
  /** Any further execution of the same step this caller started. */
  readonly others?: readonly { readonly state: HandoffState; readonly agent: string }[];
  readonly answerTruncated?: boolean;
  readonly reason?: string;
  readonly cost?: { readonly usd: number };
  /** Where the work is, inside Workbench. */
  readonly link: string;
  /** For Workbench's own screens: the place `link` opens, and what the sender said about the step. */
  readonly place?: { readonly sessionId: string } | { readonly conversationId: string };
  readonly origin?: { readonly caseTitle: string; readonly stepTitle: string; readonly returnUrl?: string };
}

export const handoffLink = (caseId: string, planItemId: string): string =>
  `#handoffs/${encodeURIComponent(caseId)}/${encodeURIComponent(planItemId)}`;

/** Who would take a new hand-off: an Expert in a folder, or the person's delegate in its session's folder. */
export type AgentRef = { readonly expertId: string; readonly workspaceId: string } | { readonly sessionId: string; readonly delegateId: string; readonly taskId?: string };

function agentRef(raw: unknown): AgentRef | undefined {
  const agent = (raw as { readonly agent?: unknown } | null)?.agent as { expertId?: unknown; workspaceId?: unknown; sessionId?: unknown; delegateId?: unknown; taskId?: unknown } | null | undefined;
  if (agent === undefined || agent === null) return undefined;
  const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= ID_LIMIT;
  if (id(agent.sessionId) && id(agent.delegateId)) return { sessionId: agent.sessionId, delegateId: agent.delegateId, ...(id(agent.taskId) ? { taskId: agent.taskId } : {}) };
  if (id(agent.expertId) && id(agent.workspaceId)) return { expertId: agent.expertId, workspaceId: agent.workspaceId };
  throw new Error(`${HANDOFF_STATUS_CAPABILITY}: agent must be { expertId, workspaceId } or { sessionId, delegateId, taskId? }`);
}

/** Undefined when Workbench cannot say what would run. */
export async function agentDefinition(options: CaseHandoffStatusOptions, tenant: string, wanted: AgentRef): Promise<ShownDefinition | undefined> {
  const service = options.getService();
  const rowsOf = async (name: string) => (await service.readProjection({ ...options.systemCaller, tenant }, { name })).rows;
  const fallback = async (): Promise<ShownModel | undefined> => currentRouteOf(await rowsOf("model-config"));
  if ("sessionId" in wanted) {
    const workspaceId = ((await rowsOf("sessions")).find((row) => row.key === wanted.sessionId || row.key.endsWith(`/${wanted.sessionId}`))?.value as { readonly workspaceId?: string } | undefined)?.workspaceId;
    const model = await fallback();
    const held = ((await rowsOf("session-task-bindings")).map((row) => row.value as { readonly sessionId?: string; readonly workspaceId?: string; readonly taskId?: string | null })
      .find((v) => v?.sessionId === wanted.sessionId && v.workspaceId === workspaceId))?.taskId;
    const taskId = wanted.taskId ?? (typeof held === "string" && held ? held : undefined);
    return workspaceId && model ? delegateDefinition({ delegateId: wanted.delegateId, sessionId: wanted.sessionId, workspaceId, model, taskId }) : undefined;
  }
  const expert = (await options.getExperts(tenant)).experts[wanted.expertId];
  const model = expert?.definition.route ?? await fallback();
  return expert && model ? currentDefinition(expert, model, wanted.workspaceId) : undefined;
}

function refs(raw: unknown): readonly HandoffRef[] {
  const list = (raw as { readonly handoffs?: unknown } | null)?.handoffs;
  const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= ID_LIMIT && !value.includes(":");
  if (Array.isArray(list) && list.length === 0 && (raw as { readonly agent?: unknown }).agent !== undefined) return [];
  if (!Array.isArray(list) || list.length === 0 || list.length > HANDOFF_STATUS_LIMIT
    || !list.every((item) => item && typeof item === "object" && id(item.caseId) && id(item.planItemId))) {
    throw new Error(`${HANDOFF_STATUS_CAPABILITY}: handoffs must be a list of 1 to ${HANDOFF_STATUS_LIMIT} { caseId, planItemId }`);
  }
  return list.map((item) => ({ caseId: item.caseId as string, planItemId: item.planItemId as string }));
}

/** Every case assignment of this step (`assign:<case>:<step>:<episode>:<instance>`) this caller admitted, newest first. */
function delegatedRows(rows: readonly SessionAssignmentBindingRow[], prefix: string, sent: (admittedBy: string) => boolean): SessionAssignmentBindingRow[] {
  const order = (row: SessionAssignmentBindingRow) => row.assignmentId.slice(prefix.length).split(":").map(Number) as [number, number];
  return rows
    .filter((row) => row.admittedBy !== undefined && sent(row.admittedBy) && row.assignmentId.startsWith(prefix) && /^\d+:\d+$/.test(row.assignmentId.slice(prefix.length)))
    .sort((a, b) => order(b)[0] - order(a)[0] || order(b)[1] - order(a)[1]);
}

/** States in which a run can still change the workspace or wants a person. */
const LIVE: readonly string[] = ["working", "waiting", "uncertain", "queued"];

function costOf(rows: readonly BillingReservation[]): { readonly usd: number } | undefined {
  if (rows.length === 0) return undefined;
  let usd = 0;
  for (const row of rows) {
    // One call with no known price makes the total unknown, and unknown is left out rather than shown as less.
    const booked = bookedCostUsd(row);
    if (booked === null || (row.status !== "settled" && row.status !== "released")) return undefined;
    usd += booked;
  }
  return { usd };
}

interface RunRecord {
  readonly run: RunView;
  readonly waits: readonly { readonly type: string; readonly status: string }[];
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly lastMessage?: string;
}

async function readRun(service: RuntimeService, caller: Caller, runId: string): Promise<RunRecord> {
  const run = await service.getRun(caller, { runId });
  const waits = (await service.listContinuations(caller, { runId })).map((wait) => ({ type: wait.type, status: wait.status }));
  let startedAt: string | undefined, endedAt: string | undefined, lastMessage: string | undefined;
  for await (const event of service.events(caller, { runId, follow: false })) {
    if (event.eventType === "run.started") startedAt ??= event.recordedAt;
    if (["run.completed", "run.failed", "run.cancelled"].includes(event.eventType)) endedAt = event.recordedAt;
    if (event.eventType === "message.completed") {
      const text = (event.payload as { readonly text?: unknown } | null)?.text;
      if (typeof text === "string") lastMessage = text;
    }
  }
  return { run, waits, ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}), ...(lastMessage === undefined ? {} : { lastMessage }) };
}

export interface CaseHandoffStatusOptions {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly getExperts: (tenant: string) => Promise<ExpertState>;
  /** Whether a handed-over step that has arrived is still being admitted in this process. */
  readonly arriving?: (step: string) => boolean;
  /** The person who provisions delegate agents, and so whose hand-offs theirs are. */
  readonly operator: { readonly tenant: string; readonly actorId: string };
  readonly semanticRef?: SemanticRef;
}

export async function handoffStatuses(options: CaseHandoffStatusOptions, tenant: string, actorId: string, wanted: readonly HandoffRef[]): Promise<HandoffStatus[]> {
  const service = options.getService();
  const system: Caller = { ...options.systemCaller, tenant };
  const rowsOf = async (name: string) => (await service.readProjection(system, { name })).rows;
  const [experts, bindings, workspaces, billing] = await Promise.all([
    options.getExperts(tenant),
    rowsOf("session-assignment-bindings"),
    rowsOf("workspaces"),
    readBillingState(service, system),
  ]);
  const bindingRows = bindings.map((row) => row.value as unknown as SessionAssignmentBindingRow);
  const workspaceName = (id: string): string =>
    (workspaces.find((row) => row.key === `record/${id}` || row.key.endsWith(`/record/${id}`))?.value as { readonly title?: string } | undefined)?.title ?? id;
  const reservations = Object.values(billing.state.reservations);

  return Promise.all(wanted.map(async ({ caseId, planItemId }): Promise<HandoffStatus> => {
    const base = { caseId, planItemId, link: handoffLink(caseId, planItemId) };
    const id = `assign:${caseId}:${planItemId}`;

    const runs: HandoffStatus[] = [];
    const assignment = experts.assignments[id];
    const asked = experts.messages[`message:${id}`];
    if (assignment && asked?.sender.kind === "human" && asked.sender.id === actorId) {
      const record = assignment.runId ? await readRun(service, system, assignment.runId) : undefined;
      const facts: HandoffFacts = {
        assignment: {
          status: assignment.status,
          ...(assignment.handoff ? { disposition: assignment.handoff.disposition, output: assignment.handoff.output, failures: assignment.handoff.failures } : {}),
          unknownEffects: Object.values(assignment.effects ?? {}).filter((effect) => effect.state === "UNKNOWN_RECONCILIATION_REQUIRED").length,
        },
        ...(record ? { run: record.run, waits: record.waits } : {}),
      };
      let derived: ReturnType<typeof deriveHandoff> = deriveHandoff(facts);
      if (derived.state === "queued" && derived.needs === undefined) {
        const busy = Object.values(experts.assignments).some((other) => other.id !== id && other.workspaceId === assignment.workspaceId && (other.status === "running" || other.status === "waiting"));
        derived = { ...derived, needs: busy ? `Waiting for the folder ${workspaceName(assignment.workspaceId)}: another run is using it.` : "Waiting to start." };
      }
      const cost = costOf(reservations.filter((row) => row.assignmentId === id));
      const retry = (derived.state === "failed" || derived.state === "cancelled") && (assignment.status === "failed" || assignment.status === "cancelled") && !assignment.parentId && assignment.attempt < 3;
      const expert = experts.experts[assignment.expertId];
      const frozen = retry ? frozenDefinition(assignment) : undefined;
      // Compared on what the person wrote for the Expert; the model and folder stay the frozen ones either way.
      const changed = frozen !== undefined && (expert === undefined || currentDefinition(expert, assignment.execution.route, assignment.workspaceId).digest !== frozen.digest);
      const origin = assignment.execution.origin;
      runs.push({
        ...base, ...derived,
        // A retry runs what was frozen, so it is named as it was then.
        agent: frozen?.name || (expert?.name ?? "Agent"),
        model: assignment.execution.route.model,
        ...(assignment.runId ? { runId: assignment.runId } : {}),
        ...(assignment.follows ? { follows: assignment.follows } : {}),
        attempt: assignment.attempt,
        access: accessOf(assignment.execution.tools),
        ...(frozen ? { retry: true, definition: { ...frozen, changed } } : {}),
        workspace: workspaceName(assignment.workspaceId),
        ...(record?.startedAt ? { startedAt: record.startedAt } : {}),
        ...(record?.endedAt ? { endedAt: record.endedAt } : {}),
        ...(cost ? { cost } : {}),
        place: { conversationId: assignment.conversationId },
        ...(origin ? { origin } : {}),
      });
    }


    // A delegate admits its own assignment with a key only the operator can issue, so to the operator it is their own.
    const isOperator = tenant === options.operator.tenant && actorId === options.operator.actorId;
    for (const row of delegatedRows(bindingRows, `${id}:`, (by) => by === actorId || isOperator)) {
    const record = row.runId ? await readRun(service, system, row.runId) : undefined;
    const derived = deriveHandoff(record ? { run: record.run, waits: record.waits, ...(record.lastMessage === undefined ? {} : { lastMessage: record.lastMessage }) } : {});
    const cost = row.runId ? costOf(reservations.filter((entry) => entry.runId === row.runId)) : undefined;
    const session = (await rowsOf("sessions")).find((entry) => entry.key === row.sessionId || entry.key.endsWith(`/${row.sessionId}`))?.value as { readonly workspaceId?: string } | undefined;
    runs.push({
      ...base, ...derived,
      agent: "Agent",
      ...(session?.workspaceId ? { workspace: workspaceName(session.workspaceId) } : {}),
      ...(record?.startedAt ? { startedAt: record.startedAt } : {}),
      ...(record?.endedAt ? { endedAt: record.endedAt } : {}),
      ...(cost ? { cost } : {}),
      place: { sessionId: row.sessionId },
      ...(row.origin ? { origin: row.origin } : {}),
    });
    }
    // One run speaks for the step: one still going if there is one. The others are listed, never hidden.
    const first = runs.find((run) => LIVE.includes(run.state)) ?? runs[0];
    if (!first) {
      const { arrival } = await readArrival(service, system, id);
      if (!arrival || (arrival.actorId !== actorId && !isOperator)) return { ...base, state: "not-found" };
      const origin = arrival.origin ? { origin: arrival.origin } : {};
      if (arrival.refused !== undefined) return { ...base, ...origin, state: "failed", reason: plainReason(arrival.refused.replace(/^[a-z_]+: /, "")), retry: true };
      // Written down but neither admitted nor being admitted: Workbench stopped in between, and it did not start.
      return options.arriving?.(id) ? { ...base, ...origin, state: "queued", needs: "Waiting for Workbench to record it." } : { ...base, state: "not-found" };
    }
    const others = runs.filter((run) => run !== first).map((run) => ({ state: run.state, agent: run.agent ?? "Agent" }));
    return others.length === 0 ? first : { ...first, others };
  }));
}

export function caseHandoffStatusComponent(options: CaseHandoffStatusOptions): Component {
  const capability = { id: HANDOFF_STATUS_CAPABILITY, version: "1.0.0", semanticRef: options.semanticRef };
  return {
    id: "cases:handoff-status",
    provides: [capability],
    activate(fiber) {
      fiber.provide(capability, async (rawInput, ctx) => {
        await operatorOnly(ctx, HANDOFF_STATUS_CAPABILITY);
        if (!ctx.tenant || !ctx.actor) throw new Error(`${HANDOFF_STATUS_CAPABILITY}: a tenant and an actor are required`);
        const wanted = agentRef(rawInput);
        const [handoffs, agent] = await Promise.all([
          handoffStatuses(options, ctx.tenant, ctx.actor.id, refs(rawInput)),
          wanted ? agentDefinition(options, ctx.tenant, wanted) : undefined,
        ]);
        return { handoffs, ...(agent ? { agent } : {}) } as unknown as Record<string, never>;
      });
    },
  };
}
