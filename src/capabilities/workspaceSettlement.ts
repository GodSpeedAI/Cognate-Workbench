// `workspace.settlement.*`: the operator surface for cutting one workspace over to the
// converged settlement writer (#222). Mirrors `workspaceManage.ts`: the handler validates
// against live projections and the durable event log, then starts a deterministic
// `agent.config` run whose boundary event the `workspaces` projection folds. The event log —
// not component memory — owns the writer mode/epoch.
//
//   workspace.settlement.current    read-only: mode/epoch/world kind for one workspace
//   workspace.settlement.preflight  read-only: the pending-authority enumeration (R7)
//   workspace.settlement.cutover    legacy|paused -> converged at epoch+1 (resume = cutover)
//   workspace.settlement.pause      converged -> paused at epoch+1 (rollback = pause, R6)
//
// Every face is operator-only and outside-run. Cutover refuses (zero effects) while soft
// blockers stand unless the operator asserts `invalidate:true` — invalidation IS the epoch
// bump (cached bridge admissions are epoch-tagged and evicted; queued dispatch re-resolves
// fresh authority at start). Hard blockers (non-bubblewrap world R3, dedicated receipt mode
// R4) refuse regardless: no per-workspace override this slice.
import { randomUUID } from "node:crypto";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { requireOperator } from "../workbench/operatorGuard.ts";
import {
  CUTOVER_EVENT,
  PAUSED_EVENT,
  writerStateAsOf,
  type SettlementWriterMode,
  type WorkspaceFence,
} from "../settlement/writer.ts";
import { computeCutoverPreflight, type CutoverPreflight } from "../workbench/cutoverPreflight.ts";
import { SETTLED_AGENTS, SETTLEMENT_EVIDENCE, SETTLEMENT_RECORDED } from "../settlement/orchestrator.ts";

export const SETTLEMENT_CURRENT = "workspace.settlement.current" as const;
export const SETTLEMENT_PREFLIGHT = "workspace.settlement.preflight" as const;
export const SETTLEMENT_CUTOVER = "workspace.settlement.cutover" as const;
export const SETTLEMENT_PAUSE = "workspace.settlement.pause" as const;

export interface BridgeCutoverSnapshot {
  readonly cachedBindings?: readonly { readonly workspaceId?: string; readonly governingContext?: string; readonly invocationId?: string; readonly epoch?: number }[];
  readonly minted?: readonly { readonly workspaceId?: string; readonly approvalId?: string; readonly epoch?: number }[];
}

export interface SettlementCutoverOptions {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  /** Host dedicated receipt mode (`COGNATE_RECEIPT_MODE=dedicated`) — a typed hard refusal (R4). */
  readonly dedicatedReceiptMode?: boolean;
  /** In-process admission-bridge snapshot for preflight (the cache is not in any fold). */
  readonly getBridgeSnapshot?: () => BridgeCutoverSnapshot;
  /** In-flight settlement snapshot for preflight. */
  readonly getSettlementSnapshot?: () => { readonly busy?: boolean; readonly currentRunId?: string; readonly workspaceId?: string };
  /** The durable schedules registry reader (best-effort: absent before boot completes). */
  readonly getSchedules?: () => { read(caller: Caller): Promise<{ state: { schedules: Record<string, { id: string; workspaceId?: string; lifecycle?: string }>; occurrences: Record<string, { id: string; status?: string; intent?: { workspaceId?: string } }> } }> } | undefined;
  /** Notified synchronously after a boundary event commits, so epoch-gated caches evict now. */
  readonly onEpochRecorded?: (workspaceId: string, epoch: number, mode: SettlementWriterMode) => void;
  /** Admission fence shared with dispatch (#73 T9): cutover/pause hold it from the final
   *  drain inventory until the boundary commits. */
  readonly fence?: WorkspaceFence;
  /** Whether the converged replacement writer is active on this host (#73 T8); evaluated per
   *  call because the orchestrator is constructed after this component registers. */
  readonly getWriterActive?: () => boolean;
  readonly semanticRefs?: Readonly<Record<string, SemanticRef | undefined>>;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** #73 T18 / SEA-Forge#118: queued settlement work, derived from the log with the orchestrator's own selection (SETTLED_AGENTS:
 *  an agent's run accounts for exactly the capabilities the orchestrator settles for that agent). A terminal run's operation with no
 *  final settlement record is queued. The run's workspace resolves as the runs inventory resolves it: the run input, else its
 *  `session:` correlation, else its input session; an unresolvable run has no workspace and so blocks no cutover. */
export function deriveQueuedSettlements(events: readonly StoredEvent[], sessionWorkspace: ReadonlyMap<string, string>): { runId: string; operationId: string; workspaceId?: string }[] {
  const TERMINAL_EVENTS = new Set(["run.completed", "run.failed", "run.cancelled"]);
  const runWorkspace = new Map<string, string>();
  const runAgent = new Map<string, string>();
  const terminalRuns = new Set<string>();
  const opsByRun = new Map<string, { operationId: string; capability: string }[]>();
  const finalOps = new Set<string>();
  for (const e of events) {
    const p = obj(e.payload);
    const meta = obj(e.metadata);
    if (e.eventType === "run.started" && e.runId) {
      const input = obj(p.input);
      const corr = str((e as { correlationId?: unknown }).correlationId);
      const correlationSession = corr?.startsWith("session:") ? corr.slice("session:".length) : undefined;
      const sessionId = str(input.sessionId);
      const ws = str(input.workspaceId) ?? (correlationSession ? sessionWorkspace.get(correlationSession) : undefined) ?? (sessionId ? sessionWorkspace.get(sessionId) : undefined);
      if (ws) runWorkspace.set(e.runId, ws);
      runAgent.set(e.runId, String(meta.agent));
    } else if (e.eventType === "run.invocation" && e.runId) {
      const authority = obj(obj(meta.decision).authority);
      if (meta.ok === true && typeof authority.operationId === "string") opsByRun.set(e.runId, [...(opsByRun.get(e.runId) ?? []), { operationId: authority.operationId, capability: String(meta.capability) }]);
    } else if (TERMINAL_EVENTS.has(e.eventType) && e.runId) {
      terminalRuns.add(e.runId);
    } else if (e.eventType === SETTLEMENT_RECORDED && p.final === true) {
      const op = str(p.operationId);
      if (op) finalOps.add(op);
    }
  }
  const queued: { runId: string; operationId: string; workspaceId?: string }[] = [];
  for (const runId of terminalRuns) {
    const accounted = SETTLED_AGENTS.get(runAgent.get(runId) ?? "");
    if (!accounted) continue;
    const ws = runWorkspace.get(runId);
    for (const { operationId, capability } of opsByRun.get(runId) ?? []) {
      if (accounted.has(capability) && !finalOps.has(operationId)) queued.push({ runId, operationId, ...(ws ? { workspaceId: ws } : {}) });
    }
  }
  return queued;
}

export function workspaceSettlementComponent(options: SettlementCutoverOptions): Component {
  const contract = (id: string) => ({ id, version: "1.0.0", ...(options.semanticRefs?.[id] ? { semanticRef: options.semanticRefs[id] } : {}) });
  const currentContract = contract(SETTLEMENT_CURRENT);
  const preflightContract = contract(SETTLEMENT_PREFLIGHT);
  const cutoverContract = contract(SETTLEMENT_CUTOVER);
  const pauseContract = contract(SETTLEMENT_PAUSE);
  const service = () => options.getService();

  async function collectEvents(): Promise<StoredEvent[]> {
    const out: StoredEvent[] = [];
    for await (const e of service().events(options.systemCaller, {})) out.push(e);
    return out;
  }

  async function workspaceRow(workspaceId: string): Promise<Record<string, unknown> | undefined> {
    const rows = (await service().readProjection(options.systemCaller, { name: "workspaces" })).rows;
    const row = rows.find((r) => r.key === `record/${workspaceId}` || r.key.endsWith(`/record/${workspaceId}`));
    return row?.value as Record<string, unknown> | undefined;
  }

  async function worldKindFor(executionWorldId: string | undefined): Promise<string | undefined> {
    if (!executionWorldId) return undefined;
    if (executionWorldId === "local") return "local";
    try {
      const rows = (await service().readProjection(options.systemCaller, { name: "execution-worlds" })).rows;
      const row = rows.find((r) => r.key === `record/${executionWorldId}` || r.key.endsWith(`/record/${executionWorldId}`));
      return str(obj(row?.value).kind);
    } catch {
      return undefined;
    }
  }

  async function assemblePreflight(workspaceId: string, events: readonly StoredEvent[]): Promise<CutoverPreflight> {
    const row = await workspaceRow(workspaceId);
    if (!row) throw new Error(`${SETTLEMENT_PREFLIGHT}: unknown workspace ${workspaceId}`);
    const executionWorldId = str(row.executionWorldId);
    const writer = writerStateAsOf(events, workspaceId);

    // #73 T7: a failed required inventory read is a hard `inventory_unavailable` blocker,
    // never an empty list. Successful empty reads still permit cutover.
    const inventoryFailures: string[] = [];
    const readRows = async (name: string): Promise<{ key: string; value: Json }[]> => {
      try {
        return [...(await service().readProjection(options.systemCaller, { name })).rows];
      } catch (error) {
        inventoryFailures.push(`${name} projection: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    };
    const sessionRows = await readRows("sessions");
    const sessions = sessionRows.map((r) => obj(r.value)).filter((s) => str(s.workspaceId) === workspaceId || str(s.id));
    const sessionWorkspace = new Map<string, string>();
    for (const s of sessionRows.map((r) => obj(r.value))) {
      const id = str(s.id); const ws = str(s.workspaceId);
      if (id && ws) sessionWorkspace.set(id, ws);
    }

    let runViews: Awaited<ReturnType<RuntimeService["listRuns"]>> = [];
    try {
      runViews = await service().listRuns(options.systemCaller, {});
    } catch (error) {
      inventoryFailures.push(`listRuns: ${error instanceof Error ? error.message : String(error)}`);
    }
    const runs = runViews.map((run) => {
      const input = obj(run.input);
      const correlationSession = run.correlationId?.startsWith("session:") ? run.correlationId.slice("session:".length) : undefined;
      const ws = str(input.workspaceId) ?? (correlationSession ? sessionWorkspace.get(correlationSession) : undefined) ?? (str(input.sessionId) ? sessionWorkspace.get(str(input.sessionId)!) : undefined);
      return { runId: run.runId, status: run.status, ...(ws ? { workspaceId: ws } : {}) };
    });

    let continuationViews: Awaited<ReturnType<RuntimeService["listContinuations"]>> = [];
    try {
      continuationViews = await service().listContinuations(options.systemCaller, { status: "OPEN" });
    } catch (error) {
      inventoryFailures.push(`listContinuations: ${error instanceof Error ? error.message : String(error)}`);
    }
    const continuations = continuationViews.map((c) => ({ id: c.id, runId: c.runId, status: c.status }));

    const wbRows = await readRows("workbench");
    const tasks: { id: string; workspaceId?: string; status?: string }[] = [];
    const workflows: { id: string; workspaceId?: string; nodeStatuses?: Record<string, string> }[] = [];
    const steer: { id?: string; sessionId?: string; workspaceId?: string }[] = [];
    for (const r of wbRows) {
      const v = obj(r.value);
      if (r.key.startsWith("task/")) tasks.push({ id: str(v.id) ?? r.key.slice("task/".length), ...(str(v.workspaceId) ? { workspaceId: str(v.workspaceId) } : {}), ...(str(v.status) ? { status: str(v.status) } : {}) });
      else if (r.key.startsWith("instance/")) workflows.push({ id: str(v.id) ?? r.key.slice("instance/".length), ...(str(v.workspaceId) ? { workspaceId: str(v.workspaceId) } : {}), nodeStatuses: obj(v.status) as Record<string, string> });
      else if (r.key.startsWith("inbox/")) {
        const sessionId = r.key.slice("inbox/".length);
        const ws = sessionWorkspace.get(sessionId);
        for (const bucket of [v.nextStep, v.nextTurn]) {
          if (!Array.isArray(bucket)) continue;
          for (const m of bucket as Record<string, unknown>[]) steer.push({ id: str(m.id), sessionId, ...(ws ? { workspaceId: ws } : {}) });
        }
      }
    }

    const settlementsByOp = new Map<string, { operationId: string; workspaceId?: string; final?: boolean }>();
    const evidenceByRun = new Map<string, { workspaceId?: string; runId?: string; pending: boolean }>();
    // #73 T18: queued settlement work — terminal coding runs whose consequential operations
    // have no final settlement record yet (including none at all). Derived from the log the
    // same way the orchestrator selects runs, so preflight sees work before its first record.
    const queuedSettlements = deriveQueuedSettlements(events, sessionWorkspace);
    for (const e of events) {
      const p = obj(e.payload);
      if (e.eventType === SETTLEMENT_RECORDED) {
        const op = str(p.operationId); const ws = str(p.workspaceId);
        if (op) settlementsByOp.set(`${ws ?? ""}:${op}`, { operationId: op, ...(ws ? { workspaceId: ws } : {}), final: p.final === true });
      } else if (e.eventType === SETTLEMENT_EVIDENCE) {
        const runId = str(p.runId); const ws = str(p.workspaceId);
        const pending = obj(p.sxr).status === "pending";
        if (runId) evidenceByRun.set(runId, { ...(ws ? { workspaceId: ws } : {}), runId, pending });
      }
    }

    let schedules: { id: string; workspaceId?: string; lifecycle?: string }[] = [];
    let scheduleOccurrences: { id: string; workspaceId?: string; status?: string }[] = [];
    try {
      const svc = options.getSchedules?.();
      if (svc) {
        const { state } = await svc.read(options.systemCaller);
        schedules = Object.values(state.schedules).map((s) => ({ id: s.id, ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}), ...(s.lifecycle ? { lifecycle: s.lifecycle } : {}) }));
        scheduleOccurrences = Object.values(state.occurrences).map((o) => ({ id: o.id, ...(o.intent?.workspaceId ? { workspaceId: o.intent.workspaceId } : {}), ...(o.status ? { status: o.status } : {}) }));
      }
    } catch (error) {
      inventoryFailures.push(`schedules: ${error instanceof Error ? error.message : String(error)}`);
      schedules = []; scheduleOccurrences = [];
    }

    const bridge = options.getBridgeSnapshot?.() ?? {};
    return computeCutoverPreflight({
      workspaceId,
      worldKind: await worldKindFor(executionWorldId),
      dedicatedReceiptMode: options.dedicatedReceiptMode === true,
      writer,
      runs,
      continuations,
      sessions: sessions.map((s) => ({ sessionId: str(s.id) ?? "", ...(str(s.workspaceId) ? { workspaceId: str(s.workspaceId) } : {}), ...(str(s.lastStatus) ? { lastStatus: str(s.lastStatus) } : {}) })).filter((s) => s.sessionId),
      bridgeCache: [...(bridge.cachedBindings ?? [])],
      bridgeMinted: [...(bridge.minted ?? [])],
      steer,
      schedules,
      scheduleOccurrences,
      workflows,
      tasks,
      settlements: [...settlementsByOp.values()],
      pendingSxr: [...evidenceByRun.values()].filter((e) => e.pending).map((e) => ({ ...(e.workspaceId ? { workspaceId: e.workspaceId } : {}), ...(e.runId ? { runId: e.runId } : {}) })),
      settlementInFlight: options.getSettlementSnapshot?.() ?? { busy: false },
      inventoryFailures,
      writerActive: options.getWriterActive?.(),
      queuedSettlements,
    });
  }

  async function recordBoundary(kind: typeof CUTOVER_EVENT | typeof PAUSED_EVENT, workspaceId: string, epoch: number): Promise<void> {
    const { runId } = await service().startRun(options.systemCaller, {
      agent: AGENT_CONFIG,
      input: { kind, workspaceId, epoch },
      idempotencyKey: randomUUID(),
    });
    for (let i = 0; i < 2000; i++) {
      const run = await service().getRun(options.systemCaller, { runId });
      if (run.status === "completed") return;
      if (run.status === "failed" || run.status === "cancelled") throw new Error(`${kind}: recording failed (${run.status})`);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`${kind}: recording timed out`);
  }

  function parseWorkspaceId(raw: unknown, cap: string): string {
    const v = obj(raw);
    const workspaceId = str(v.workspaceId);
    if (!workspaceId) throw new Error(`${cap}: workspaceId is required`);
    return workspaceId;
  }

  function parseExpectedEpoch(raw: unknown, cap: string): number | undefined {
    const v = obj(raw).expectedEpoch;
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new Error(`${cap}: expectedEpoch must be a non-negative integer`);
    return v;
  }

  return {
    id: "workspace:settlement",
    provides: [currentContract, preflightContract, cutoverContract, pauseContract],
    activate(fiber) {
      fiber.provide(currentContract, async (raw, ctx: HandlerContext) => {
        await requireOperator(ctx, SETTLEMENT_CURRENT);
        const workspaceId = parseWorkspaceId(raw, SETTLEMENT_CURRENT);
        const row = await workspaceRow(workspaceId);
        if (!row) throw new Error(`${SETTLEMENT_CURRENT}: unknown workspace ${workspaceId}`);
        const events = await collectEvents();
        const writer = writerStateAsOf(events, workspaceId);
        return {
          workspaceId,
          settlementWriter: writer.mode,
          writerEpoch: writer.epoch,
          executionWorldId: str(row.executionWorldId) ?? null,
          worldKind: (await worldKindFor(str(row.executionWorldId))) ?? null,
        } as unknown as Json;
      });

      fiber.provide(preflightContract, async (raw, ctx: HandlerContext) => {
        await requireOperator(ctx, SETTLEMENT_PREFLIGHT);
        const workspaceId = parseWorkspaceId(raw, SETTLEMENT_PREFLIGHT);
        const events = await collectEvents();
        const preflight = await assemblePreflight(workspaceId, events);
        return preflight as unknown as Json;
      });

      fiber.provide(cutoverContract, async (raw, ctx: HandlerContext) => {
        await requireOperator(ctx, SETTLEMENT_CUTOVER);
        const workspaceId = parseWorkspaceId(raw, SETTLEMENT_CUTOVER);
        const v = obj(raw);
        const invalidate = v.invalidate === true;
        if (v.invalidate !== undefined && typeof v.invalidate !== "boolean") throw new Error(`${SETTLEMENT_CUTOVER}: invalidate must be a boolean`);
        const expectedEpoch = parseExpectedEpoch(raw, SETTLEMENT_CUTOVER);
        // #73 T9: hold the workspace admission fence from the drain inventory until the
        // boundary commits, so no bound/coding start enters under the old mode mid-cutover
        // (the bridge refuses starts while the fence is held; brief and fail-closed).
        const releaseFence = options.fence ? await options.fence.acquire(workspaceId) : undefined;
        try {
        const events = await collectEvents();
        const current = writerStateAsOf(events, workspaceId);
        if (expectedEpoch !== undefined && expectedEpoch !== current.epoch) {
          throw new Error(`${SETTLEMENT_CUTOVER} refused: expectedEpoch ${expectedEpoch} does not match current writer epoch ${current.epoch} for workspace ${workspaceId}`);
        }
        if (current.mode === "converged") {
          throw new Error(`${SETTLEMENT_CUTOVER} refused: workspace ${workspaceId} is already converged at epoch ${current.epoch}`);
        }
        const preflight = await assemblePreflight(workspaceId, events);
        if (preflight.hardBlockers.length > 0) {
          throw new Error(`${SETTLEMENT_CUTOVER} refused: ${preflight.hardBlockers.map((b) => `${b.kind}: ${b.reason}`).join("; ")}`);
        }
        if (preflight.blockers.length > 0 && !invalidate) {
          throw new Error(`${SETTLEMENT_CUTOVER} refused: pending authority blockers (${preflight.blockers.map((b) => b.kind).join(", ")}): ${preflight.blockers.map((b) => b.reason).join("; ")} — drain them or retry with invalidate:true to invalidate by epoch bump`);
        }
        const epoch = current.epoch + 1;
        await recordBoundary(CUTOVER_EVENT, workspaceId, epoch);
        options.onEpochRecorded?.(workspaceId, epoch, "converged");
        return {
          ok: true,
          workspaceId,
          settlementWriter: "converged",
          writerEpoch: epoch,
          invalidatedBlockers: invalidate ? preflight.blockers.map((b) => b.kind) : [],
        } as unknown as Json;
        } finally {
          releaseFence?.();
        }
      });

      fiber.provide(pauseContract, async (raw, ctx: HandlerContext) => {
        await requireOperator(ctx, SETTLEMENT_PAUSE);
        const workspaceId = parseWorkspaceId(raw, SETTLEMENT_PAUSE);
        const expectedEpoch = parseExpectedEpoch(raw, SETTLEMENT_PAUSE);
        const releaseFence = options.fence ? await options.fence.acquire(workspaceId) : undefined;
        try {
        const events = await collectEvents();
        const current = writerStateAsOf(events, workspaceId);
        if (expectedEpoch !== undefined && expectedEpoch !== current.epoch) {
          throw new Error(`${SETTLEMENT_PAUSE} refused: expectedEpoch ${expectedEpoch} does not match current writer epoch ${current.epoch} for workspace ${workspaceId}`);
        }
        if (current.mode === "legacy") {
          throw new Error(`${SETTLEMENT_PAUSE} refused: workspace ${workspaceId} is not cut over (legacy writer at epoch ${current.epoch}); pause applies to a converged writer`);
        }
        if (current.mode === "paused") {
          throw new Error(`${SETTLEMENT_PAUSE} refused: workspace ${workspaceId} is already paused at epoch ${current.epoch}`);
        }
        const epoch = current.epoch + 1;
        await recordBoundary(PAUSED_EVENT, workspaceId, epoch);
        options.onEpochRecorded?.(workspaceId, epoch, "paused");
        return { ok: true, workspaceId, settlementWriter: "paused", writerEpoch: epoch } as unknown as Json;
        } finally {
          releaseFence?.();
        }
      });
    },
  };
}
