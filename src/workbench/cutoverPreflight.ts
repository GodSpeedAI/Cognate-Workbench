// Cutover preflight enumeration (#222, R7): a pure, read-only inventory of everything in a
// workspace that could start or resume under a prior authority decision, classified as
//   - blockers: pending starts/resumptions that spend prior authority (started/waiting runs,
//     waiting continuations, cached bridge bindings + minted approvals, in-flight settlement
//     presentations, pending SXR measurements, non-final settlements, running tasks/nodes,
//     issued schedule occurrences) — the cutover refuses while any exist unless the operator
//     asserts invalidation (the epoch bump itself is the invalidation: cached admissions are
//     tagged by epoch and evicted, queued dispatch re-resolves fresh authority at start);
//   - hard blockers: kinds no invalidation can cure this slice — a non-bubblewrap execution
//     world (R3: the converged criterion path hard-refuses every other world kind) and the
//     host-wide dedicated receipt mode (R4: criterion presentation requires the direct
//     transport; the refusal names `COGNATE_RECEIPT_MODE`);
//   - remains: queue entries that stay valid because dispatch obtains fresh authority in the
//     new mode (backlog/ready tasks, active schedules, steer-next, not-yet-started workflow
//     instances).
//
// This is the WB-local drain gate: there is no Cognate runtime mode-change drain API at
// 0.21.0, so preflight enumeration + epoch invalidation + boot-rebuild ordering (a projection
// version bump rebuilds before runs resume) are the drain guarantee. The cross-process limit
// is recorded honestly in `writer.ts`: preflight reads one server's projections and in-process
// bridge/orchestrator snapshots; it cannot see another process's in-memory cache.
import type { WriterState } from "../settlement/writer.ts";

export interface PreflightBlocker {
  readonly kind: string;
  readonly reason: string;
  readonly id?: string;
}

export interface PreflightRemainder {
  readonly kind: string;
  readonly id?: string;
  readonly disposition: "remains-with-fresh-admission";
}

export interface CutoverPreflightInput {
  readonly workspaceId: string;
  /** The workspace execution world's kind (`linux-bubblewrap` is the only eligible kind, R3). */
  readonly worldKind?: string;
  /** Host dedicated receipt mode is on (`COGNATE_RECEIPT_MODE=dedicated`, R4). */
  readonly dedicatedReceiptMode?: boolean;
  readonly writer: WriterState;
  readonly runs?: readonly { readonly runId: string; readonly status: string; readonly workspaceId?: string }[];
  readonly continuations?: readonly { readonly id: string; readonly runId: string; readonly status: string }[];
  readonly sessions?: readonly { readonly sessionId: string; readonly workspaceId?: string; readonly lastStatus?: string }[];
  readonly bridgeCache?: readonly { readonly workspaceId?: string; readonly governingContext?: string; readonly invocationId?: string; readonly epoch?: number }[];
  readonly bridgeMinted?: readonly { readonly workspaceId?: string; readonly approvalId?: string; readonly epoch?: number }[];
  readonly steer?: readonly { readonly id?: string; readonly sessionId?: string; readonly workspaceId?: string }[];
  readonly schedules?: readonly { readonly id: string; readonly workspaceId?: string; readonly lifecycle?: string }[];
  readonly scheduleOccurrences?: readonly { readonly id: string; readonly workspaceId?: string; readonly status?: string }[];
  readonly workflows?: readonly { readonly id: string; readonly workspaceId?: string; readonly nodeStatuses?: Readonly<Record<string, string>> }[];
  readonly tasks?: readonly { readonly id: string; readonly workspaceId?: string; readonly status?: string }[];
  readonly settlements?: readonly { readonly operationId: string; readonly workspaceId?: string; readonly final?: boolean }[];
  readonly pendingSxr?: readonly { readonly workspaceId?: string; readonly runId?: string }[];
  readonly settlementInFlight?: { readonly busy?: boolean; readonly currentRunId?: string; readonly workspaceId?: string };
  /** Required inventory reads that failed (#73 T7): each becomes an `inventory_unavailable`
   *  hard blocker — a failed read must never masquerade as an empty inventory. */
  readonly inventoryFailures?: readonly string[];
  /** Whether the converged replacement writer is actually running on this host (#73 T8).
   *  `false` hard-blocks; `undefined` (unconfigured constructions) is not checked. */
  readonly writerActive?: boolean;
  /** Terminal runs whose consequential operations have no final settlement yet — queued
   *  settlement work, including operations with no settlement record at all (#73 T18). */
  readonly queuedSettlements?: readonly { readonly runId: string; readonly operationId: string; readonly workspaceId?: string }[];
}

export interface CutoverPreflight {
  readonly workspaceId: string;
  readonly currentMode: WriterState["mode"];
  readonly currentEpoch: number;
  readonly worldKind: string | null;
  readonly dedicatedReceiptMode: boolean;
  /** No blockers of any kind: a cutover may proceed without asserting invalidation. */
  readonly eligible: boolean;
  readonly blockers: readonly PreflightBlocker[];
  /** Blockers invalidation cannot cure (R3/R4). */
  readonly hardBlockers: readonly PreflightBlocker[];
  readonly remains: readonly PreflightRemainder[];
}

// Hard kinds refuse even with `invalidate:true`: inventory/identity failures cannot be
// enumerated away (T7/T8), and recorded-or-queued settlement work would be re-offered by the
// boot sweep under its started-position writer no matter what a cache eviction claims (T10/T18).
const HARD_KINDS = new Set(["non_bubblewrap_world", "dedicated_receipt_mode", "inventory_unavailable", "settlement_writer_inactive", "nonfinal_settlement", "queued_settlement"]);
const TERMINAL_TASK = new Set(["ACCEPTED", "OPERATIONALIZED"]);
const ISSUED_OCCURRENCE = new Set(["reserved", "queued", "issued", "waiting"]);

export function computeCutoverPreflight(input: CutoverPreflightInput): CutoverPreflight {
  const ws = input.workspaceId;
  const blockers: PreflightBlocker[] = [];
  const remains: PreflightRemainder[] = [];
  const block = (kind: string, reason: string, id?: string) => blockers.push({ kind, reason, ...(id ? { id } : {}) });
  const remain = (kind: string, id?: string) => remains.push({ kind, ...(id ? { id } : {}), disposition: "remains-with-fresh-admission" });

  if (input.worldKind !== "linux-bubblewrap") {
    block("non_bubblewrap_world", `execution world kind ${JSON.stringify(input.worldKind ?? null)} is not linux-bubblewrap: the converged criterion path refuses every other world kind (R3)`, ws);
  }
  if (input.dedicatedReceiptMode) {
    block("dedicated_receipt_mode", "dedicated receipt mode is on (COGNATE_RECEIPT_MODE=dedicated): criterion presentation requires the direct settle transport; no per-workspace override this slice (R4)", ws);
  }
  for (const failure of input.inventoryFailures ?? []) {
    block("inventory_unavailable", `required cutover inventory source failed: ${failure}`, ws);
  }
  if (input.writerActive === false) {
    block("settlement_writer_inactive", "no converged settlement writer is active on this host (configure COGNATE_GOVERNANCE=sea-forge with RealityTrace + host containment): cutover would retire the local settlement route without a replacement (#73 T8)", ws);
  }

  const workspaceRunIds = new Set<string>();
  for (const run of input.runs ?? []) {
    if (run.workspaceId !== ws) continue;
    workspaceRunIds.add(run.runId);
    if (run.status === "waiting") block("waiting_run", `run ${run.runId} is waiting and could resume under prior authority`, run.runId);
    else if (run.status === "running") block("running_run", `run ${run.runId} is running and could spend prior authority`, run.runId);
  }
  for (const cont of input.continuations ?? []) {
    if (cont.status === "OPEN" && workspaceRunIds.has(cont.runId)) {
      block("waiting_continuation", `continuation ${cont.id} for run ${cont.runId} is open and resumes after restart`, cont.id);
    }
  }
  for (const session of input.sessions ?? []) {
    if (session.workspaceId === ws && session.lastStatus === "waiting") {
      block("waiting_session", `session ${session.sessionId} is waiting in this workspace`, session.sessionId);
    }
  }
  for (const entry of input.bridgeCache ?? []) {
    if (entry.workspaceId === ws) {
      block("cached_admission_binding", `the admission bridge caches a frozen binding for ${entry.governingContext ?? "an unknown context"} (invocation ${entry.invocationId ?? "unknown"}, epoch ${entry.epoch ?? 0}) minted under prior authority`, entry.invocationId);
    }
  }
  for (const minted of input.bridgeMinted ?? []) {
    if (minted.workspaceId === ws) {
      block("minted_bridge_approval", `the admission bridge holds an unpresented minted approval ${minted.approvalId ?? "?"} from epoch ${minted.epoch ?? 0}`, minted.approvalId);
    }
  }
  for (const item of input.steer ?? []) {
    if (item.workspaceId === ws) remain("steer", item.id);
  }
  for (const schedule of input.schedules ?? []) {
    if (schedule.workspaceId === ws && schedule.lifecycle === "active") remain("schedule", schedule.id);
  }
  for (const occ of input.scheduleOccurrences ?? []) {
    if (occ.workspaceId === ws && occ.status && ISSUED_OCCURRENCE.has(occ.status)) {
      block("issued_schedule_occurrence", `schedule occurrence ${occ.id} is ${occ.status} and will dispatch under prior authority`, occ.id);
    }
  }
  for (const workflow of input.workflows ?? []) {
    if (workflow.workspaceId !== ws) continue;
    const running = Object.entries(workflow.nodeStatuses ?? {}).filter(([, s]) => s === "running").map(([n]) => n);
    if (running.length > 0) block("running_workflow_node", `workflow instance ${workflow.id} has running node(s): ${running.join(", ")}`, workflow.id);
    else remain("workflow", workflow.id);
  }
  for (const task of input.tasks ?? []) {
    if (task.workspaceId !== ws || !task.status || TERMINAL_TASK.has(task.status)) continue;
    if (task.status === "RUNNING") block("running_task", `task ${task.id} is RUNNING under prior authority`, task.id);
    else remain("task", task.id);
  }
  for (const settlement of input.settlements ?? []) {
    if (settlement.workspaceId === ws && settlement.final !== true) {
      block("nonfinal_settlement", `settlement for operation ${settlement.operationId} is recorded non-final and could be presented under the prior writer`, settlement.operationId);
    }
  }
  for (const queued of input.queuedSettlements ?? []) {
    if (queued.workspaceId === ws) {
      block("queued_settlement", `operation ${queued.operationId} of terminal run ${queued.runId} has no final settlement and will be offered under its started-position writer`, queued.operationId);
    }
  }
  for (const pending of input.pendingSxr ?? []) {
    if (pending.workspaceId === ws) {
      block("pending_sxr_observation", `a criterion measurement for run ${pending.runId ?? "?"} is persisted pending SXR ingest`, pending.runId);
    }
  }
  if (input.settlementInFlight?.busy && input.settlementInFlight.workspaceId === ws) {
    block("settlement_in_flight", `the settlement orchestrator is presenting run ${input.settlementInFlight.currentRunId ?? "?"} now`, input.settlementInFlight.currentRunId);
  }

  const hardBlockers = blockers.filter((b) => HARD_KINDS.has(b.kind));
  return {
    workspaceId: ws,
    currentMode: input.writer.mode,
    currentEpoch: input.writer.epoch,
    worldKind: input.worldKind ?? null,
    dedicatedReceiptMode: input.dedicatedReceiptMode === true,
    eligible: blockers.length === 0,
    blockers,
    hardBlockers,
    remains,
  };
}
