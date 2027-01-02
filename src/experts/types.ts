// Native Expert identities outlive Cognate runs. Canonical state is a versioned Cognate thread,
// written through typed commands and reconstructed from state.changed events.
import type { HumanDecision } from "../domain/workStates.ts";
import type { ModelConfig } from "../components/providerRegistry.ts";
import type { ModelMessage } from "@godspeedai/cognate-capabilities";
import type { CaseContext } from "@godspeedai/cognate-runtime-api";
import type { ExpertModelBudget } from "./economics.ts";
import type { Arrangement } from "./arrangement.ts";

export const EXPERTS_THREAD = "experts:registry";
export const EXPERT_AGENT = "agent.expert";
export const EXPERT_TOOLS = ["read", "edit", "bash", "run_code", "team_delegate", "team_message", "team_member", "team_ask", "expert_memory_read", "expert_memory_write", "organization_overview", "expert_return"] as const;
export type ExpertTool = typeof EXPERT_TOOLS[number];
export type AssignmentStatus = "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "reconciliation-required";
export interface ExpertDefinition {
  id: string;
  specialization: string;
  instructions: string;
  route: ModelConfig | null;
  tools: ExpertTool[];
  contextBudget: number;
  maxSteps: number;
  budget?: ExpertModelBudget;
  /** Goes up by one each time the definition is changed. Work keeps the version it was given. */
  version?: number;
}
export interface Expert { id: string; name: string; definition: ExpertDefinition; lifecycle: "active" | "archived" }
export interface TeamMembership { expertId: string; role: "orchestrator" | "specialist"; tools: ExpertTool[] }
export interface Team {
  id: string; name: string; lifecycle: "draft" | "active" | "inactive";
  members: TeamMembership[]; tools: ExpertTool[];
  /** How the work is arranged. `team.delegate` keeps to it. Absent: the Orchestrator chooses freely. */
  arrangement?: Arrangement;
  limits: {
    maxDepth: number; maxAssignments: number; maxUnread: number; maxRounds: number;
    /** T2 admission policy: at most N of this Team's runs may be admitted concurrently. */
    maxConcurrentRuns: number;
    /** T2 batching policy: at most N queued runs of this Team are dispatched per dispatch pass. */
    admissionBatch: number;
  };
}
export interface Conversation {
  id: string; scope: "solo" | "team" | "private-team"; expertId: string | null; teamId: string | null;
  workspaceId: string; title: string; messageIds: string[]; assignmentIds: string[];
  createdAt?: string; updatedAt?: string;
}
export interface ExpertMessage {
  id: string; conversationId: string; assignmentId: string | null;
  sender: { kind: "human" | "expert"; id: string }; recipientId: string;
  text: string; correlationId: string; causationId: string | null;
  delivery: "queued" | "delivered" | "cancelled"; replyTo: string | null;
  /** Monotonic within the conversation; older snapshots may omit inbox metadata. */
  sequence?: number; targetAssignmentId?: string | null; targetRunId?: string | null;
  inboxStatus?: "queued" | "pending" | "incorporated" | "late" | "cancelled" | "superseded";
  incorporatedAtBoundary?: string | null; terminalAtBoundary?: string | null; supersedesId?: string | null;
  visibility?: "team" | "addressed";
}
/** One Expert speaking to another, addressed or handing work back. It stays out of what a person reads as their conversation, and is opened by inspection. */
export const isAgentToAgentMessage = (m: Pick<ExpertMessage, "sender" | "recipientId">): boolean =>
  m.sender.kind === "expert" && m.recipientId !== "human";
export interface Handoff {
  assignmentId: string; expertId: string; runId: string;
  disposition: "result" | "abstained" | "declined" | "failed";
  output: string; artifacts: string[]; evidence: string[]; uncertainties: string[];
  failures: string[]; followUp: string[];
  /** Duties of other teams that the report names and that its author says it does not meet. */ unaffected?: string[];
  /** What was named as proof in words. No record stands behind it, so it is kept and counts for nothing. */
  claims?: string[];
  observedFailures?: string[];
  /** J-RLM-CHILD-RUN: the recursive child runs this Assignment's run waited on, as observed on its run
   * stream by the completion bridge; absent for work that delegated none. */
  rlmChildren?: RlmChildOutcome[];
  /** A change to the organization, or a conflict between duties, that this Expert wants looked at. Words on a record: they
   *  grant nothing and start nothing. Only a case of an organization reads them (`src/institutions/changes.ts`). */
  proposal?: Record<string, unknown>; conflict?: Record<string, unknown>; /** More of them, where the work meets that of several teams. */ conflicts?: Record<string, unknown>[];
}
/** How a return that was sent back for this begins. Any other error is no question. */
export const NOT_TAKEN = "Your report is kept and not taken yet";
/** Everything a return says about its work and that of others. */
export const conflictsOf = (h: Pick<Handoff, "conflict" | "conflicts"> | null | undefined): Record<string, unknown>[] => [...(h?.conflict ? [h.conflict] : []), ...(h?.conflicts ?? [])];
/** The terminal outcome of one recursive child run, as the parent observed it. */
export interface RlmChildOutcome {
  invocationId: string; runId: string; providerId: string;
  /** `unknown` is never success: an outcome the host cannot establish stays ambiguous in the handoff. */
  status: "completed" | "failed" | "timedOut" | "cancelled" | "unknown";
  /** True when an operator recorded the outcome after the provider's own view was unknown. */
  reconciled?: boolean;
  resultRef?: string; evidence?: string[];
}
export interface ExpertExecution {
  expertId: string; assignmentId: string; conversationId: string; teamId?: string;
  /** Only shared Team conversations opt into live messages; private Expert-in-Team remains isolated. */
  liveInbox?: boolean; liveInboxClosed?: boolean;
  instructions: string; route: ModelConfig; tools: string[]; maxSteps: number; context: ModelMessage[];
  /** How many of the conversation's messages the context covered at admission, and the room it left. */
  contextThrough?: number; contextRoom?: number;
  budget?: ExpertModelBudget;
  /** This Assignment is a check: it is not finished before it says whether the work holds. */
  checks?: boolean;
  /** The Expert's name and instructions as they were when this was admitted, for showing what a retry runs. */
  definition?: { name: string; instructions: string; version?: number };
  /** J-TASK-expert-provenance: the Task this Assignment explicitly serves (stamped by the
   * validated `team.converse`/`expert.converse` command, inherited by delegated children). The
   * run freezes it into its evidence and attributes activity/usage — it grants no acceptance. */
  taskId?: string | null;
  /** J-HANDOFF-case-context: the validated CEP context this Assignment's run addresses, frozen at
   * assignment so it is stable for the run's life and forwarded into `startRun`. Absent keeps the
   * run case-free, exactly as before. */
  caseContext?: CaseContext;
  /** J-HANDOFF-case-context: the caller's attribution claim, recorded verbatim in the run's
   * evidence. It is never a refusal — the session actor remains the real attribution. */
  assertedBy?: string;
  /** J-HANDOFF-case-context: `verified` only when a real world-registry check ran; otherwise the
   * caller's context is `asserted`. Workbench runs no registry check, so it records `asserted`. */
  worldCorroboration?: "verified" | "asserted";
  /** J-RLM-CHILD-RUN: the recursive-execution provider the operator selected, frozen with the rest of the
   * snapshot (delegated children inherit it from their parent's snapshot, never from a model). Absent in
   * snapshots written before this field, which behave as no recursive execution. */
  rlm?: { providerId: string };
  /** SEA-Forge#142 S7: the validated W3C traceparent the hand-off arrived with, frozen at
   * assignment and passed to the run's `startRun` so its `run.started` carries one `traceId`.
   * Absent (or a snapshot written before this field) starts the run exactly as before. */
  traceparent?: string;
  /** Where a handed-over step came from, in the sender's words: shown to a person, never given to the model. */
  origin?: { caseTitle: string; stepTitle: string; returnUrl?: string };
  /** Standing responsibility owning this institutional case, inherited by delegated children for live spending enforcement. */
  mandate?: { mandateId: string; caseId: string };
}
export interface Assignment {
  id: string; expertId: string; conversationId: string; teamId: string | null; parentId: string | null;
  parentAttempt?: number | null;
  /** The attempt that was stopped because access was withdrawn. Whoever stops its run, now or after a crash, gives that reason. */
  withdrawnAttempt?: number;
  purpose: string; acceptance: string[]; depth: number; attempt: number; status: AssignmentStatus;
  workspaceId: string; mode: string; authorityTools: ExpertTool[];
  /** J-TASK-expert-provenance: the Task this Assignment serves, when the operator named one —
   * inherited by delegated children; distinct from the Assignment's own run lineage. */
  taskId: string | null;
  /** Stage 6: the id of the Assignment this one reviews; null for ordinary work (and for data saved before this field). */
  reviews: string | null;
  execution: ExpertExecution; runId: string | null; handoff: Handoff | null;
  /** A return that was not taken yet, for something it left unsaid. What comes after it is added to it. If nothing comes, it is the return, with `note` for what is open. */
  unsaid?: { handoff: Handoff; note: string; verdict?: "holds" | "fails" } | null; /** How often a return was sent back for that. */ sentBack?: number;
  /** The arrangement as it was when this objective was given, so that changing the Team does not change work under way. */
  arrangement?: { plan: Arrangement; words: string };
  /** What the person said would show it is done. These come first in `acceptance`, in the same order. */
  asked?: readonly string[];
  /** This check looks at everything the person asked for, so its verdict speaks for that Assignment's `asked` too. */
  covers?: string;
  /** Which step of its parent's arrangement this fills, with the round. */
  stepId?: string;
  /** For a step that checks other work: whether the work holds, said by the one who checked. */
  verdict?: "holds" | "fails";
  /** The run this attempt follows, when an ended one was tried again. */
  follows?: string;
  reconciled: boolean; review: { verdict: "revision" | "accept" | "escalate"; rationale: string; evidence: string[]; by: string } | null;
  effects?: Record<string,{commitmentId:string;state:string;tool:string;resolvedBy?:string}>;
  /** A person's acceptance of the returned work. Never settlement (`domain/workStates.ts`). */
  humanDecision: HumanDecision | null;
  /** SEA-Forge#145: gauntlet spend written back when the run has no native runtime Assignment
   * for `assignment.spend` to land on (bridge-started Expert runs). One entry per gauntlet
   * reservation; `costUsd: null` is the unknown/poison marker. Absent on pre-#145 records. */
  gauntletSpend?: readonly { readonly reservationId: string; readonly tokens: number; readonly costUsd: number | null; readonly at: string }[];
}
export interface ExpertMemory {
  id: string; expertId: string; teamId: string | null; scope: "personal" | "team" | "private-team";
  kind: "observation" | "assertion" | "inference" | "accepted";
  text: string; sources: string[]; pinned: boolean; by: string;
}
export interface ExpertState {
  schema: 1; experts: Record<string, Expert>; teams: Record<string, Team>;
  conversations: Record<string, Conversation>; assignments: Record<string, Assignment>;
  messages: Record<string, ExpertMessage>; memory: Record<string, ExpertMemory>;
  inboxReceipts?: Record<string, { assignmentId: string; runId: string; boundary: string; messageIds: string[]; lateMessageIds?: string[] }>;
  audit?: {id:string;capability:string;by:string;actorKind:string;runId:string|null;causationId:string|null}[];
  receipts: Record<string, { fingerprint: string; result: unknown }>;
  /** In the public view only: the position of the latest change, private ones included. It tells a page to ask again. */
  revision?: number;
}
export const emptyExpertState = (): ExpertState => ({schema:1,experts:{},teams:{},conversations:{},assignments:{},messages:{},memory:{},receipts:{}});
export const isUnfinished = (a: Assignment) => ["queued", "running", "waiting"].includes(a.status);

/** What work for a standing duty goes by when it is given out, or why it may not be. */
export type Dispatch = { readonly refused: string } | { readonly direction: string; readonly doneWhen: readonly string[]; readonly evidence?: string; readonly workspaceId?: string };
