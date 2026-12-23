// Shapes of the rows the public `workbench` projection holds (and the UI reads). Pure types; the
// durable truth is the `workbench.*` event log, these rows are derived and rebuildable.
import type { Inbox } from "./steering.ts";
import type { AutomationRun, Schedule } from "./automation.ts";
import type { UsageRecord } from "./economics.ts";
import type { GroundedFeedback } from "./grounded.ts";
import type { Substitution } from "./skillOs.ts";
import type { ApprovedCriterionView } from "./criterion.ts";
import type { ReviewOverride, TaskDispositionRecord } from "./outcomeProjection.ts";
import type {
  CapabilityContractDef,
  CapabilityState,
  EvidenceEntry,
  EvidenceKind,
  ImplementationBinding,
  NodeStatus,
  TaskContract,
  TaskStatus,
  WorkerReturn,
  WorkflowDefinition,
} from "./types.ts";

export interface TaskRecord {
  readonly id: string;
  readonly title: string;
  readonly workspaceId: string;
  readonly status: TaskStatus;
  readonly contract: Partial<TaskContract>;
  /** #211: the operator-approved criterion and its pinned instrument, if one was adopted. Absent on
   *  tasks that predate that approval or have none; the task's `contract.acceptance` stays the
   *  editable drafts. */
  readonly approvedCriterion?: ApprovedCriterionView;
  readonly workerReturn?: WorkerReturn;
  /** §24 "done" components, kept separate on purpose. */
  readonly finished: boolean;
  readonly produced: boolean;
  readonly humanApproved: boolean;
  readonly operationalized: boolean;
  readonly reviewNote?: string;
  readonly reviewRequestedAt?: string;
  /** #218: the frozen override of the latest acceptance disposition, when it was one. An
   *  override acceptance never sets `humanApproved` (no operationalize/automation seeding). */
  readonly reviewOverride?: ReviewOverride;
  /** #218: the measured material the latest acceptance bound to, when the payload carried it. */
  readonly acceptedMaterial?: { readonly identity: string; readonly revision: string };
  /** #218: the client-minted id of the latest review decision (idempotent retries reuse it). */
  readonly reviewDecisionId?: string;
  /** #218: every review disposition in order, preserved across rework and revision-B cycles. */
  readonly reviewDispositions?: readonly TaskDispositionRecord[];
  /** Log position of the last event an acceptance rests on (REVIEW_BASIS_EVENTS). */
  readonly reviewBasisAt?: number;
  /** What the agent actually did for this task (from tool events), used to prefill the return contract. */
  readonly activity?: { readonly changed: readonly string[]; readonly commands: readonly string[] };
  readonly createdAt: string;
}

/**
 * J-TASK-scope: a Task's visibility. One Task entity — `scope` is where the task is *available
 * for binding*, never an automatic active association. A workspace task is available from every
 * session of its workspace; a session task (the `sessionId` of its owning session) is available
 * only there until promoted or moved. `originWorkspaceId` preserves the source-workspace
 * provenance a move must never erase (J-TASK-move).
 */
export type TaskScope = "workspace" | "session";
export interface ScopedTaskRecord extends TaskRecord {
  readonly scope: TaskScope;
  readonly sessionId?: string;
  readonly originWorkspaceId?: string;
}

export interface WorkflowInstanceRecord {
  readonly id: string;
  readonly workflowId: string;
  readonly workspaceId: string;
  readonly status: Readonly<Record<string, NodeStatus>>;
  readonly closed: Readonly<Record<string, readonly EvidenceKind[]>>;
}

export interface CapabilityRecord {
  readonly def: CapabilityContractDef;
  /** The implementation currently selected for this capability (substitution swaps it). */
  readonly activeImplementation?: string;
}

export interface BindingRecord {
  readonly binding: ImplementationBinding;
  readonly state: CapabilityState;
  readonly substitution?: Substitution;
}

export interface AutomationRecord {
  readonly run: AutomationRun;
  readonly schedule: Schedule;
  readonly nextFire?: string;
  readonly workflowId?: string;
}

export interface UsageRow {
  readonly records: readonly UsageRecord[];
}

export interface FeedbackRecord {
  readonly id: string;
  readonly taskId?: string;
  readonly feedback: GroundedFeedback;
}

export interface ElevationRecord {
  readonly paths: readonly string[];
}

export interface BlockedRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly taskId?: string;
  readonly tool: string;
  readonly path: string;
  readonly pattern: string;
  readonly reason: string;
}

/** J-TERMINAL-session: the durable metadata of one interactive terminal session. */
export interface TerminalRow {
  readonly sessionId: string;
  readonly worldId: string;
  readonly worldKind: string;
  readonly workspaceId?: string;
  readonly workspaceLabel?: string;
  readonly worldLabel?: string;
  readonly cwd: string;
  readonly shell: string;
  readonly status: "running" | "exited";
  readonly openedAt: string;
  readonly closedAt?: string;
  readonly reason?: string;
  readonly exitCode?: number | null;
  readonly message?: string;
  readonly ownerActorId?: string;
}

/** J-BROWSER-inspect: one durable element annotation. `navigationsAtCapture` is the staleness
 *  token — the row's `navigations` counter passing it means later navigation moved the page. */
export interface BrowserAnnotationRow {
  readonly annotationId: string;
  readonly note: string;
  readonly url: string;
  readonly capturedAt?: string;
  readonly navigationsAtCapture?: number;
  readonly evidencePath?: string;
  readonly element: { readonly tag: string; readonly role: string; readonly name?: string; readonly text?: string };
  readonly candidates: readonly { readonly kind: string; readonly value: string }[];
  readonly annotatedAt: string;
}

/** J-BROWSER-session: the durable metadata of one shared browser session. */
export interface BrowserRow {
  readonly sessionId: string;
  readonly providerId: string;
  readonly url?: string;
  readonly title?: string;
  readonly controller: "human" | "agent";
  readonly status: "running" | "closed";
  readonly workspaceId?: string;
  readonly openedAt: string;
  readonly navigatedAt?: string;
  readonly closedAt?: string;
  readonly reason?: string;
  readonly screenshots?: readonly { readonly path: string; readonly url?: string; readonly takenAt: string }[];
  readonly annotations?: readonly BrowserAnnotationRow[];
  /** J-BROWSER-inspect: monotonic navigations folded from browser.navigated events. */
  readonly navigations?: number;
}

/** J-PREVIEW-register: one governed development-server preview. */
export interface PreviewRow {
  readonly previewId: string;
  readonly worldId: string;
  readonly worldKind: string;
  readonly viewUrl: string;
  readonly originUrl: string;
  readonly status: "ready" | "stopped";
  readonly workspaceId?: string;
  readonly ownerSessionId?: string;
  readonly ownerTaskId?: string;
  readonly ownerRunId?: string;
  readonly pid?: number;
  readonly registeredAt: string;
  readonly stoppedAt?: string;
  readonly reason?: string;
}

/** Staleness of an annotation against its row: later navigation (by counter or by URL) marks it. */
export const annotationIsStale = (annotation: BrowserAnnotationRow, row: BrowserRow): boolean =>
  (annotation.navigationsAtCapture !== undefined && (row.navigations ?? 0) > annotation.navigationsAtCapture) ||
  (annotation.navigationsAtCapture === undefined && row.url !== undefined && row.url !== annotation.url);

export type { EvidenceEntry, Inbox, WorkflowDefinition, ApprovedCriterionView };
