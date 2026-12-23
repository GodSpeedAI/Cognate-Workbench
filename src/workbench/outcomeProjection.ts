// The outcome ladder fold (SEA-Forge#217, design §Outcome and Conversation projections).
//
// One pure fold turns attributed records into per-Task, per-attempt and per-operation
// rows: the highest established rung (Proposed -> Authorised -> Attempted -> Observed ->
// Verified -> Settled -> Disposed) with any applicable exit (Refused, Failed,
// Contradicted, Inconclusive) retained alongside it. Workflow status stays on the
// `workbench` projection; human disposition is attached independently after the
// evidence progress is computed.
//
// Standing discipline (coordinator ruling Q1): this fold is registered non-strict
// (fold-and-mark at the wrapper, which also bumps the legacy provenance counter) and
// demotes internally — `decision`/`enforcement` facts may advance the authoritative
// rung; `legacy` facts are historical labelled rows only; claim/undefined facts never
// reach `apply` under the wrapper (they are refused there, or arrive via `record()`
// under an enforcing runner as assertion rows only). A recorded establishment refusal
// in metadata demotes a fact whatever its standing says.
import type { Json } from "@godspeedai/cognate-events";
import { readApprovedCriterionView, type ApprovedCriterionView } from "./criterion.ts";
import { recordedEstablishmentDenies } from "./establishment.ts";
import { settlementStanding, type SettlementStanding } from "../settlement/provenance.ts";

/** The `task-outcomes` projection registration version (`src/projections/outcome.ts` reads it
 *  from here): pinned SemanticRefs minted over outcome material carry it as their
 *  `projectionVersion` (#220 R-220-1) — one source, never invented per-builder. */
export const TASK_OUTCOMES_PROJECTION_VERSION = "1.0.0" as const;

export type OutcomeRung = "Proposed" | "Authorised" | "Attempted" | "Observed" | "Verified" | "Settled" | "Disposed";
export type OutcomeExitKind = "Refused" | "Failed" | "Contradicted" | "Inconclusive";
export interface OutcomeExit {
  readonly kind: OutcomeExitKind;
  readonly reason?: string;
}

/** The event types the outcome fold consumes authoritatively (producer rows in `src/server.ts`). */
/** What an acceptance rests on. One that names the log position it was decided at (`basis`) is void in both
 *  views when any of these was recorded for its task after that position: whoever wrote it, the acceptance did
 *  not see it. Nothing is kept of a void acceptance, so the same decision can be sent again. */
export const REVIEW_BASIS_EVENTS: ReadonlySet<string> = new Set([
  "workbench.settlement.recorded",
  "workbench.task.contract.updated",
  "workbench.task.criterion.approved",
]);

export const OUTCOME_AUTHORITATIVE_EVENT_TYPES = [
  "authority.decision.recorded",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "run.invocation",
  "run.started",
  "session.task.bound",
  "tool.approval.decided",
  "tool.approval.requested",
  "tool.call.failed",
  "workbench.evidence.recorded",
  "workbench.proof.declared",
  "workbench.review.decided",
  "workbench.review.requested",
  "workbench.settlement.evidence",
  "workbench.settlement.recorded",
  "workbench.task.contract.updated",
  "workbench.task.created",
  "workbench.task.criterion.approved",
  "world.settled",
] as const;

/** Q3/Q22 label for a settlement that predates convergence (local scope, or legacy standing). */
export const LOCAL_SETTLEMENT_LABEL = "settled locally (before convergence)" as const;
export const ACCEPTED_NOT_SETTLED_LABEL = "accepted, not settled" as const;

const RUNGS: readonly OutcomeRung[] = ["Proposed", "Authorised", "Attempted", "Observed", "Verified", "Settled", "Disposed"];
const rungIdx = (r: OutcomeRung | undefined): number => (r === undefined ? -1 : RUNGS.indexOf(r));

type StandingClass = "authoritative" | "legacy" | "assertion";

export interface OutcomeFact {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly cls: StandingClass;
  readonly recordedAt?: string;
  readonly position?: number;
  readonly runId?: string;
  readonly taskId?: string;
  readonly criterionId?: string;
  readonly criterionRevision?: string;
  readonly criterionDigest?: string;
  readonly approvalRef?: string;
  readonly attemptId?: string;
  readonly invocationId?: string;
  readonly observationId?: string;
  readonly operationId?: string;
  readonly operationIds?: readonly string[];
  readonly decisionId?: string;
  readonly toolCallId?: string;
  readonly sessionId?: string;
  readonly caseId?: string;
  readonly worldHash?: string;
  readonly outcome?: string;
  readonly status?: string;
  readonly final?: boolean;
  readonly settlementScope?: string;
  /** #117: local | attempt | receipt, computed once from the recorded payload (settlementStanding). */
  readonly receiptStanding?: SettlementStanding;
  readonly criterionBasis?: string;
  readonly reasons?: readonly string[];
  readonly reason?: string;
  readonly material?: { readonly identity: string; readonly revision: string };
  readonly qualified?: boolean;
  readonly sxrStatus?: string;
  /** #220 R-220-2: record-time candidate fingerprint (sha256 of the observation candidate line),
   *  persisted by the orchestrator on the evidence payload; absent on legacy records (never
   *  recomputed from ids at read time). */
  readonly observationDigest?: string;
  readonly repoId?: string;
  readonly showingId?: string;
  readonly receiptRef?: string;
  readonly ledgerEntry?: string;
  readonly showingEligible?: boolean;
  readonly timedOut?: boolean;
  readonly exitCode?: number;
  readonly capability?: string;
  readonly entryId?: string;
  readonly entryStatus?: string;
  readonly entryKind?: string;
  readonly source?: string;
  readonly summary?: string;
  readonly evidenceClass?: "assertion" | "human-pass" | "human-fail";
  readonly requiredCriteria?: readonly { readonly criterionId: string; readonly kind: string; readonly required: boolean; readonly description?: string }[];
  readonly approval?: ApprovedCriterionView;
  readonly disposition?: "accept" | "rework";
  readonly dispositionUnbound?: boolean;
  readonly override?: ReviewOverride;
  readonly approved?: boolean;
  readonly pendingApproval?: boolean;
  readonly terminal?: "completed" | "failed" | "cancelled";
}

export interface CriterionBasis {
  readonly attemptId?: string;
  readonly invocationId?: string;
  readonly observationId?: string;
  readonly operationIds?: readonly string[];
  readonly material?: { readonly identity: string; readonly revision: string };
  /** #220: approved criterion revision/digest for this criterion (pinned-ref minting, R-220-1). */
  readonly criterionRevision?: string;
  readonly criterionDigest?: string;
  /** #220 R-220-2: record-time observation digest + SXR repo, merged from the agreeing
   *  evidence fact (the settlement fact alone does not carry them). */
  readonly observationDigest?: string;
  readonly repoId?: string;
}

export interface CriterionOutcome {
  readonly criterionId: string;
  readonly kind?: string;
  readonly required: boolean;
  readonly rung?: OutcomeRung;
  readonly exit?: OutcomeExit;
  readonly settled: boolean;
  readonly verified: boolean;
  /** #218: latest human pass/fail for this criterion (last-wins), distinct from `settled`
   *  which stays SEA-only. A direct human close sets it; a later human fail clears it. */
  readonly humanClosed?: boolean;
  readonly superseded?: boolean;
  readonly basis: CriterionBasis;
  readonly assertions: readonly string[];
  readonly humanAssertions: readonly string[];
}

/** One criterion an override acceptance left unsettled, frozen on the disposition (#218). */
export interface ReviewOverrideUnsettledCriterion {
  readonly criterionId: string;
  readonly kind?: string;
  readonly required?: boolean;
  readonly rung?: OutcomeRung;
  readonly exit?: OutcomeExit;
}

/** The explicit Q25 override recorded on an acceptance disposition (#218). */
export interface ReviewOverride {
  readonly reason: string;
  readonly unsettledCriteria: readonly ReviewOverrideUnsettledCriterion[];
}

/** One recorded review disposition, retained in order (#218 AC6). */
export interface TaskDispositionRecord {
  readonly decisionId?: string;
  readonly decision: "accept" | "rework";
  readonly note?: string;
  readonly unbound: boolean;
  readonly material?: { readonly identity: string; readonly revision: string };
  readonly criterionRevision?: string;
  readonly override?: ReviewOverride;
  readonly eventId: string;
  readonly recordedAt?: string;
}

export interface OutcomeAssertion {
  readonly entryId: string;
  readonly criterionId?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly summary?: string;
  readonly source?: string;
  /** Q2: an operator (`user:*`) decision-standing pass is a human assertion, labelled as such. */
  readonly human: boolean;
  readonly eventId: string;
}

export interface OutcomeHistoricalFact {
  readonly label: string;
  readonly eventType: string;
  readonly eventId: string;
}

export interface OutcomeLocalSettlement {
  readonly label: typeof LOCAL_SETTLEMENT_LABEL;
  readonly eventId: string;
  readonly operationId?: string;
  readonly caseId?: string;
  readonly worldHash?: string;
}

export interface OutcomeHistoryEntry {
  readonly eventId: string;
  readonly eventType: string;
  readonly reason: string;
  readonly at?: string;
  readonly fromRung?: OutcomeRung;
  readonly toRung?: OutcomeRung;
  readonly fromExit?: OutcomeExitKind;
  readonly toExit?: OutcomeExitKind;
}

export interface OutcomeUnjoinedFact {
  readonly factId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly reason: string;
  readonly criterionId?: string;
  readonly operationId?: string;
}

export interface TaskOutcomeRow {
  readonly scope: "task";
  readonly taskId: string;
  readonly rung?: OutcomeRung;
  /** Evidence progress before any disposition overlay: a Disposed rung must never
   *  imply Verified/Settled stages the evidence did not reach. */
  readonly evidenceRung?: OutcomeRung;
  readonly exit?: OutcomeExit;
  readonly criteria: readonly CriterionOutcome[];
  readonly requiredCriteria: readonly { readonly criterionId: string; readonly kind: string; readonly required: boolean; readonly description?: string }[];
  readonly approvedCriterion?: ApprovedCriterionView;
  readonly disposition?: { readonly decision: "accept" | "rework"; readonly note?: string; readonly unbound: boolean; readonly material?: { readonly identity: string; readonly revision: string }; readonly decisionId?: string; readonly criterionRevision?: string; readonly override?: ReviewOverride };
  /** #218: every recorded disposition in order (rework cycles and revision B included). */
  readonly dispositions: readonly TaskDispositionRecord[];
  readonly acceptedNotSettled: boolean;
  readonly overrideLabel?: typeof ACCEPTED_NOT_SETTLED_LABEL;
  readonly assertions: readonly OutcomeAssertion[];
  readonly historical: readonly OutcomeHistoricalFact[];
  readonly localSettlements: readonly OutcomeLocalSettlement[];
  readonly history: readonly OutcomeHistoryEntry[];
  readonly unjoined: readonly OutcomeUnjoinedFact[];
  readonly facts: readonly OutcomeFact[];
}

export interface AttemptOutcomeRow {
  readonly scope: "attempt";
  readonly attemptId: string;
  readonly taskId?: string;
  readonly criterionId?: string;
  readonly invocationId?: string;
  readonly runId?: string;
  readonly rung?: OutcomeRung;
  readonly exit?: OutcomeExit;
  readonly historical: readonly OutcomeHistoricalFact[];
  readonly history: readonly OutcomeHistoryEntry[];
  readonly facts: readonly OutcomeFact[];
}

export interface OperationOutcomeRow {
  readonly scope: "operation";
  readonly operationId: string;
  readonly taskId?: string;
  readonly criterionId?: string;
  readonly attemptId?: string;
  readonly runId?: string;
  readonly rung?: OutcomeRung;
  readonly exit?: OutcomeExit;
  readonly localLabel?: typeof LOCAL_SETTLEMENT_LABEL;
  readonly pendingApproval?: boolean;
  readonly settled?: boolean;
  /** #117: standing of the latest governed settlement record: "attempt" (never counted as settled) or "receipt" (relay-verified). */
  readonly receiptStanding?: "attempt" | "receipt";
  readonly historical: readonly OutcomeHistoricalFact[];
  readonly history: readonly OutcomeHistoryEntry[];
  readonly facts: readonly OutcomeFact[];
}

export interface OutcomeRunIndexRow {
  readonly scope: "run";
  readonly runId: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly criterionId?: string;
  readonly invocationId?: string;
}

export interface OutcomeSessionIndexRow {
  readonly scope: "session";
  readonly sessionId: string;
  readonly taskId: string;
}

export interface Write {
  readonly key: string;
  readonly value: Json | null;
}
type Get = (key: string) => unknown;

export interface OutcomeFoldContext {
  readonly eventId: string;
  readonly recordedAt?: string;
  readonly position?: number;
  readonly runId?: string;
  readonly correlationId?: string;
}

const j = (v: unknown): Json => v as Json;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

/** `task:<id>` / bare `<id>` both read as the bare task id; `crit:<id>` likewise. */
export const normTaskId = (v: unknown): string | undefined => {
  const s = str(v);
  return s ? (s.startsWith("task:") ? s.slice("task:".length) : s) || undefined : undefined;
};
export const normCriterionId = (v: unknown): string | undefined => {
  const s = str(v);
  return s ? (s.startsWith("crit:") ? s.slice("crit:".length) : s) || undefined : undefined;
};

function materialOf(...candidates: unknown[]): { readonly identity: string; readonly revision: string } | undefined {
  for (const c of candidates) {
    const m = obj(c);
    const identity = str(m.identity);
    const revision = str(m.revision);
    if (identity && revision) return { identity, revision };
  }
  return undefined;
}

export function standingClassOf(standing: string | undefined, metadata: unknown, recordOnly: boolean): StandingClass {
  if (recordOnly) return "assertion";
  // A recorded establishment refusal demotes whatever the standing alone would permit.
  if (recordedEstablishmentDenies({ metadata: obj(metadata) } as never)) return "assertion";
  if (standing === "decision" || standing === "enforcement") return "authoritative";
  if (standing === "legacy") return "legacy";
  return "assertion";
}

/** Natural (dedupe) id for one fact: duplicate delivery of the same record folds once. */
function factId(eventType: string, p: Record<string, unknown>, ctx: OutcomeFoldContext): string {
  switch (eventType) {
    case "workbench.evidence.recorded": {
      const entry = obj(p.entry);
      return entry.id ? `evidence:${String(entry.id)}` : `event:${ctx.eventId}`;
    }
    case "workbench.settlement.recorded": {
      // Distinct retries for one operation (e.g. successive transport refusals with different
      // errors) are distinct facts; only a redelivery of the same record dedupes.
      const decision = obj(p.criterionDecision);
      const reasons = Array.isArray(decision.reasons) ? decision.reasons.join(",") : "";
      return `settlement-recorded:${str(p.operationId) ?? ctx.eventId}:${str(p.attemptId) ?? ""}:${str(p.observationId) ?? ""}:${str(p.status) ?? ""}:${p.final === true}:${str(p.criterionBasis) ?? ""}:${str(decision.outcome) ?? ""}:${reasons}:${str(p.reason) ?? ""}`;
    }
    case "workbench.settlement.evidence": {
      const sxr = obj(p.sxr);
      return `settlement-evidence:${str(p.observationId) ?? ctx.eventId}:${str(sxr.status) ?? ""}:${typeof p.exitCode === "number" ? p.exitCode : ""}:${sxr.qualified === true}`;
    }
    case "authority.decision.recorded":
      return `authority:${str(p.decisionId) ?? ctx.eventId}`;
    case "run.started":
      return `run-started:${ctx.runId ?? ctx.eventId}`;
    case "run.invocation":
      return `event:${ctx.eventId}`;
    case "run.completed":
    case "run.failed":
    case "run.cancelled":
      return `run-terminal:${ctx.runId ?? ctx.eventId}:${eventType}`;
    case "workbench.task.created":
      return `task-created:${normTaskId(obj(p.task).id) ?? normTaskId(p.taskId) ?? ctx.eventId}`;
    case "workbench.task.criterion.approved": {
      const view = readApprovedCriterionView(p);
      return view ? `approved:${view.criterionId}:${view.criterionRevision}:${view.digest}:${view.approvalRef}` : `event:${ctx.eventId}`;
    }
    case "world.settled":
      return `world-settled:${str(p.worldHash) ?? str(p.caseId) ?? ctx.eventId}`;
    case "tool.approval.decided":
      return `event:${ctx.eventId}`;
    case "workbench.review.decided": {
      // #218 AC7: a retried decision (new eventId, same client-minted decisionId) is the same
      // disposition; the natural id dedupes it in the fold. Legacy facts keep the event id.
      const decisionId = str(p.decisionId);
      return decisionId ? `review-decided:${decisionId}` : `event:${ctx.eventId}`;
    }
    default:
      return `event:${ctx.eventId}`;
  }
}

// Mutable accumulators while folding one event; rows are rewritten whole (bounded,
// derived-and-rebuildable), matching the reducer's style.
interface TaskAcc {
  taskId: string;
  facts: OutcomeFact[];
  history: OutcomeHistoryEntry[];
  prevRung?: OutcomeRung;
  prevExit?: OutcomeExitKind;
  prevSettled: Map<string, boolean>;
  prevApprovedRevision?: string;
}
interface AttemptAcc {
  attemptId: string;
  facts: OutcomeFact[];
  history: OutcomeHistoryEntry[];
  prevRung?: OutcomeRung;
  prevExit?: OutcomeExitKind;
}
interface OperationAcc {
  operationId: string;
  facts: OutcomeFact[];
  history: OutcomeHistoryEntry[];
  prevRung?: OutcomeRung;
  prevExit?: OutcomeExitKind;
}

const exitOf = (kind: OutcomeExitKind, reasons: readonly string[] | undefined, reason: string | undefined): OutcomeExit => {
  const r = (reasons && reasons.length > 0 ? reasons.join("; ") : reason) || undefined;
  return r ? { kind, reason: r } : { kind };
};

export function settlementExit(f: OutcomeFact): OutcomeExit | undefined {
  const basis = f.criterionBasis;
  const decision = f.outcome;
  if (basis === "sea-decision") {
    if (decision === "contradicted") return exitOf("Contradicted", f.reasons, f.reason);
    if (decision === "failed") return exitOf("Failed", f.reasons, f.reason);
    if (decision === "inconclusive") return exitOf("Inconclusive", f.reasons, f.reason);
    if (decision === "accepted") return f.status === "settled" ? undefined : exitOf("Inconclusive", f.reasons, f.reason ?? `settlement status ${f.status ?? "unknown"} is not settled`);
    return exitOf("Inconclusive", f.reasons, f.reason);
  }
  if (basis === "sea-none" || basis === "sea-refused" || basis === "local-refusal") {
    return exitOf("Inconclusive", f.reasons, f.reason);
  }
  if (f.status === "refused" || f.status === "rejected") return exitOf("Inconclusive", f.reasons, f.reason ?? `settlement ${f.status}`);
  if (f.status === "unsettled" || f.status === "not-attempted") return exitOf("Inconclusive", f.reasons, f.reason);
  return undefined;
}

interface DerivedTask {
  rung?: OutcomeRung;
  evidenceRung?: OutcomeRung;
  exit?: OutcomeExit;
  criteria: CriterionOutcome[];
  requiredCriteria: TaskOutcomeRow["requiredCriteria"];
  approvedCriterion?: ApprovedCriterionView;
  disposition?: TaskOutcomeRow["disposition"];
  dispositions: readonly TaskDispositionRecord[];
  acceptedNotSettled: boolean;
  assertions: OutcomeAssertion[];
  historical: OutcomeHistoricalFact[];
  localSettlements: OutcomeLocalSettlement[];
  unjoined: OutcomeUnjoinedFact[];
}

function deriveTask(facts: readonly OutcomeFact[]): DerivedTask {
  const auth = facts.filter((f) => f.cls === "authoritative");

  let requiredCriteria: TaskOutcomeRow["requiredCriteria"] = [];
  for (const f of auth) if (f.requiredCriteria) requiredCriteria = f.requiredCriteria;

  const approvals = auth.filter((f) => f.eventType === "workbench.task.criterion.approved" && f.approval);
  const currentByCriterion = new Map<string, ApprovedCriterionView>();
  for (const f of approvals) currentByCriterion.set(normCriterionId(f.approval!.criterionId) ?? f.approval!.criterionId, f.approval!);
  const approvedCriterion = approvals.length > 0 ? approvals[approvals.length - 1]!.approval : undefined;

  const assertions: OutcomeAssertion[] = [];
  for (const f of facts) {
    if (f.eventType !== "workbench.evidence.recorded" || !f.entryId || !f.evidenceClass) continue;
    assertions.push({
      entryId: f.entryId,
      ...(f.criterionId ? { criterionId: f.criterionId } : {}),
      ...(f.entryKind ? { kind: f.entryKind } : {}),
      ...(f.entryStatus ? { status: f.entryStatus } : {}),
      ...(f.summary ? { summary: f.summary } : {}),
      ...(f.source ? { source: f.source } : {}),
      human: f.evidenceClass !== "assertion",
      eventId: f.eventId,
    });
  }

  const historical: OutcomeHistoricalFact[] = [];
  for (const f of facts) {
    if (f.cls === "legacy") historical.push({ label: `historical (${f.eventType}) — legacy standing, labelled only, never advances the authoritative rung`, eventType: f.eventType, eventId: f.eventId });
    else if (f.cls === "assertion" && (f.eventType === "workbench.settlement.recorded" || f.eventType === "workbench.settlement.evidence"))
      historical.push({ label: `assertion (${f.eventType}) — claim standing, recorded as evidence only, never establishes`, eventType: f.eventType, eventId: f.eventId });
  }

  const localSettlements: OutcomeLocalSettlement[] = [];
  for (const f of facts) {
    if (f.eventType === "workbench.settlement.recorded" && f.status === "settled" && f.cls !== "assertion" && (f.cls === "legacy" || f.settlementScope !== "governed")) {
      localSettlements.push({ label: LOCAL_SETTLEMENT_LABEL, eventId: f.eventId, ...(f.operationId ? { operationId: f.operationId } : {}) });
    }
  }

  const attempts = auth.filter((f) => f.eventType === "run.started");
  const authorityAllowed = auth.some((f) => f.eventType === "authority.decision.recorded" && (f.outcome === "allowed" || f.outcome === "approved"));
  const proposed = auth.some((f) => f.eventType === "workbench.task.created" || f.eventType === "workbench.task.contract.updated");

  const observations = auth.filter((f) => f.eventType === "workbench.settlement.evidence" && f.criterionId);
  const settlements = auth.filter((f) => f.eventType === "workbench.settlement.recorded" && f.criterionId && f.settlementScope === "governed");

  // Join discipline: a settlement counts for a criterion only when its bindings agree
  // with the currently approved revision and with the evidence it purports to judge.
  const unjoined: OutcomeUnjoinedFact[] = [];
  const joined = new Map<string, OutcomeFact[]>();
  for (const f of settlements) {
    const crit = f.criterionId!;
    const problem = ((): string | undefined => {
      const approval = currentByCriterion.get(crit);
      if (approval) {
        if (f.criterionRevision && f.criterionRevision !== approval.criterionRevision) {
          const old = approvals.filter((a) => normCriterionId(a.approval!.criterionId) === crit).some((a) => a.approval!.criterionRevision === f.criterionRevision);
          return old
            ? `superseded criterion revision ${f.criterionRevision} (currently approved: ${approval.criterionRevision}) — join-mismatch`
            : `criterionRevision ${f.criterionRevision} does not agree with the approved revision ${approval.criterionRevision} — join-mismatch`;
        }
        if (f.approvalRef && approval.approvalRef && f.approvalRef !== approval.approvalRef) return `approvalRef ${f.approvalRef} does not agree with the approved ${approval.approvalRef} — join-mismatch`;
        if (f.criterionDigest && approval.digest && f.criterionDigest !== approval.digest) return `criterion digest does not agree with the approved digest — join-mismatch`;
        const am = approval.materialUnderTest;
        if (f.material && am.identity && (f.material.identity !== am.identity || f.material.revision !== am.revision))
          return `measured material ${f.material.identity}@${f.material.revision} does not agree with the approved material ${am.identity}@${am.revision} — join-mismatch`;
      }
      if (f.observationId) {
        const matching = observations.find((o) => o.observationId === f.observationId);
        if (matching) {
          if (f.attemptId && matching.attemptId && f.attemptId !== matching.attemptId) return `attempt ${f.attemptId} does not agree with the evidence attempt ${matching.attemptId} — join-mismatch`;
          if (f.invocationId && matching.invocationId && f.invocationId !== matching.invocationId) return `invocation ${f.invocationId} does not agree with the evidence invocation ${matching.invocationId} — join-mismatch`;
        } else if (observations.length > 0) {
          const critObs = observations.filter((o) => o.criterionId === crit);
          if (critObs.some((o) => o.attemptId === f.attemptId)) return `observation ${f.observationId} has no agreeing evidence record — join-mismatch`;
          const knownAttempts = attempts.filter((a) => !a.criterionId || a.criterionId === crit).map((a) => a.attemptId).filter(Boolean);
          if (f.attemptId && knownAttempts.length > 0 && !knownAttempts.includes(f.attemptId) && critObs.some((o) => o.attemptId && o.attemptId !== f.attemptId))
            return `attempt ${f.attemptId} is not the attempt the evidence was measured under — join-mismatch`;
        }
      }
      return undefined;
    })();
    if (problem) {
      unjoined.push({ factId: f.id, eventId: f.eventId, eventType: f.eventType, reason: problem, criterionId: crit, ...(f.operationId ? { operationId: f.operationId } : {}) });
    } else {
      joined.set(crit, [...(joined.get(crit) ?? []), f]);
    }
  }

  const humanPassCrits = new Set(facts.filter((f) => f.evidenceClass === "human-pass" && f.criterionId).map((f) => f.criterionId!));
  const critIds: string[] = [];
  const addCrit = (id: string | undefined): void => { if (id && !critIds.includes(id)) critIds.push(id); };
  for (const r of requiredCriteria) addCrit(r.criterionId);
  for (const f of facts) if (f.criterionId) addCrit(f.criterionId);

  const exitSeqByCrit = new Map<string, number>();
  const settlementSeqByCrit = new Map<string, number>();
  const criteria: CriterionOutcome[] = critIds.map((crit) => {
    const req = requiredCriteria.find((r) => r.criterionId === crit);
    const critJoined = joined.get(crit) ?? [];
    const finals = critJoined.filter((f) => f.final === true);
    const decisionFact = (finals.length > 0 ? finals[finals.length - 1] : critJoined[critJoined.length - 1]) as OutcomeFact | undefined;
    const critObs = observations.filter((o) => o.criterionId === crit);
    const latestObs = critObs.length > 0 ? critObs[critObs.length - 1] : undefined;
    const obsEstablishes = latestObs !== undefined && latestObs.sxrStatus !== "pending";
    const attemptForCrit = attempts.some((a) => !a.criterionId || a.criterionId === crit);

    let verified = false;
    let settled = false;
    let exit: OutcomeExit | undefined;
    if (decisionFact) {
      exit = settlementExit(decisionFact);
      if (decisionFact.criterionBasis === "sea-decision") {
        if (decisionFact.outcome === "accepted") { verified = true; settled = decisionFact.status === "settled"; }
        else if (decisionFact.outcome === "contradicted") { verified = true; }
      }
    }
    if (!exit && !decisionFact && latestObs) {
      if (latestObs.sxrStatus === "pending") exit = exitOf("Inconclusive", undefined, "measurement recording pending");
      else if (latestObs.qualified === false) exit = exitOf("Inconclusive", undefined, "unqualified observation");
    }
    if (!exit && !decisionFact) {
      const unjoinedForCrit = unjoined.find((u) => u.criterionId === crit);
      if (unjoinedForCrit) exit = exitOf("Inconclusive", undefined, unjoinedForCrit.reason);
    }
    // Record which fact produced this criterion's exit/settlement so Task-level
    // precedence can compare fact order across criteria, observations and runs.
    if (decisionFact) {
      const seq = facts.indexOf(decisionFact);
      settlementSeqByCrit.set(crit, seq);
      if (exit) exitSeqByCrit.set(crit, seq);
    } else if (exit && latestObs) {
      exitSeqByCrit.set(crit, facts.indexOf(latestObs));
    } else if (exit) {
      const unjoinedForCrit = unjoined.find((u) => u.criterionId === crit);
      const source = unjoinedForCrit ? facts.find((f) => f.id === unjoinedForCrit.factId) : undefined;
      if (source) exitSeqByCrit.set(crit, facts.indexOf(source));
    }

    let rung: OutcomeRung | undefined;
    if (settled) rung = "Settled";
    else if (verified) rung = "Verified";
    else if (obsEstablishes || humanPassCrits.has(crit)) rung = "Observed";
    else if (attemptForCrit) rung = "Attempted";
    else if (authorityAllowed) rung = "Authorised";
    else if (proposed) rung = "Proposed";

    const basisFact = decisionFact ?? (obsEstablishes ? latestObs : undefined);
    // #220: pinned-ref material merges across the agreeing facts — the settlement fact carries
    // attempt/invocation/observation/material, the evidence fact carries the observation digest
    // and repo, and the approval carries the criterion revision/digest. Each field is taken
    // only from a fact that actually recorded it (legacy absence stays absent).
    const approvalForCrit = currentByCriterion.get(crit);
    // PR69: the orchestrator records pending evidence before completed evidence for one
    // observation, so the LATEST agreeing fact carries repoId/digest (the first may be the
    // repo-less pending one). An explicit observation id with no agreeing fact omits the
    // supplemental provenance instead of borrowing another observation's.
    const obsForBasis = basisFact?.observationId
      ? [...critObs].reverse().find((o) => o.observationId === basisFact.observationId)
      : latestObs;
    const superseded = unjoined.some((u) => u.criterionId === crit && u.reason.startsWith("superseded"));
    // #218: human closure is last-wins over human pass/fail for this criterion and never settles it.
    const latestHuman = [...facts].reverse().find((f) => f.criterionId === crit && (f.evidenceClass === "human-pass" || f.evidenceClass === "human-fail"));
    return {
      criterionId: crit,
      ...(req?.kind ? { kind: req.kind } : {}),
      required: req?.required ?? false,
      ...(rung ? { rung } : {}),
      ...(exit ? { exit } : {}),
      settled,
      verified,
      humanClosed: latestHuman?.evidenceClass === "human-pass",
      ...(superseded ? { superseded: true } : {}),
      basis: {
        ...(basisFact?.attemptId ? { attemptId: basisFact.attemptId } : {}),
        ...(basisFact?.invocationId ? { invocationId: basisFact.invocationId } : {}),
        ...(basisFact?.observationId ? { observationId: basisFact.observationId } : {}),
        ...(basisFact?.operationId || basisFact?.operationIds ? { operationIds: [...new Set([...(basisFact.operationId ? [basisFact.operationId] : []), ...(basisFact.operationIds ?? [])])] } : {}),
        ...((basisFact?.material ?? obsForBasis?.material) ? { material: (basisFact?.material ?? obsForBasis?.material)! } : {}),
        ...((approvalForCrit?.criterionRevision ?? basisFact?.criterionRevision ?? obsForBasis?.criterionRevision) ? { criterionRevision: (approvalForCrit?.criterionRevision ?? basisFact?.criterionRevision ?? obsForBasis?.criterionRevision)! } : {}),
        ...((approvalForCrit?.digest ?? basisFact?.criterionDigest) ? { criterionDigest: (approvalForCrit?.digest ?? basisFact?.criterionDigest)! } : {}),
        ...((basisFact?.observationDigest ?? obsForBasis?.observationDigest) ? { observationDigest: (basisFact?.observationDigest ?? obsForBasis?.observationDigest)! } : {}),
        ...((basisFact?.repoId ?? obsForBasis?.repoId) ? { repoId: (basisFact?.repoId ?? obsForBasis?.repoId)! } : {}),
      },
      assertions: assertions.filter((a) => a.criterionId === crit && !a.human).map((a) => a.entryId),
      humanAssertions: assertions.filter((a) => a.criterionId === crit && a.human).map((a) => a.entryId),
    };
  });

  const dispositionFacts = auth.filter((f) => f.eventType === "workbench.review.decided" && f.disposition);
  const dispositions: TaskDispositionRecord[] = dispositionFacts.map((f) => ({
    ...(f.decisionId ? { decisionId: f.decisionId } : {}),
    decision: f.disposition!,
    ...(f.reason ? { note: f.reason } : {}),
    unbound: f.dispositionUnbound ?? true,
    ...(f.material ? { material: f.material } : {}),
    ...(f.criterionRevision ? { criterionRevision: f.criterionRevision } : {}),
    ...(f.override ? { override: f.override } : {}),
    eventId: f.eventId,
    ...(f.recordedAt ? { recordedAt: f.recordedAt } : {}),
  }));
  const dispositionFact = dispositionFacts[dispositionFacts.length - 1];
  const disposition = dispositionFact
    ? {
        decision: dispositionFact.disposition!,
        ...(dispositionFact.reason ? { note: dispositionFact.reason } : {}),
        unbound: dispositionFact.dispositionUnbound ?? true,
        ...(dispositionFact.material ? { material: dispositionFact.material } : {}),
        ...(dispositionFact.decisionId ? { decisionId: dispositionFact.decisionId } : {}),
        ...(dispositionFact.criterionRevision ? { criterionRevision: dispositionFact.criterionRevision } : {}),
        ...(dispositionFact.override ? { override: dispositionFact.override } : {}),
      }
    : undefined;

  let consideration = criteria.filter((c) => c.required && c.kind !== "human");
  if (consideration.length === 0 && requiredCriteria.length === 0) consideration = criteria;
  else if (consideration.length === 0) consideration = criteria.filter((c) => c.required);

  let evidenceRung: OutcomeRung | undefined;
  if (consideration.length > 0) {
    let min = Number.POSITIVE_INFINITY;
    for (const c of consideration) min = Math.min(min, rungIdx(c.rung));
    evidenceRung = min === Number.POSITIVE_INFINITY || min < 0 ? undefined : RUNGS[min];
    if (evidenceRung === undefined && proposed && consideration.every((c) => c.rung === undefined)) evidenceRung = "Proposed";
  } else if (attempts.length > 0) evidenceRung = "Attempted";
  else if (authorityAllowed) evidenceRung = "Authorised";
  else if (proposed) evidenceRung = "Proposed";

  const rung = disposition ? "Disposed" : evidenceRung;
  // #218 AC4: an override recorded on the disposition freezes "accepted, not settled" for THAT
  // disposition forever — later settlement raises evidenceRung beside the label, never instead
  // of it. Legacy accept facts without an override field keep the #217 derived behaviour.
  const derivedUnsettled = consideration.length > 0 && consideration.some((c) => !c.settled);
  const acceptedNotSettled = disposition?.decision === "accept" && (disposition.override !== undefined || derivedUnsettled);

  // Task exit precedence: Contradicted coexists with Verified; otherwise the latest
  // exit-bearing fact wins (including observation-driven exits, whose producing fact
  // is tracked per criterion above). A run failure only becomes the Task exit when it
  // follows the effective settlement — an older run's failure stays on its attempt row
  // and must not resurrect beside a later Settled rung.
  let exit: OutcomeExit | undefined;
  const contradicted = consideration.find((c) => c.exit?.kind === "Contradicted");
  if (contradicted) exit = contradicted.exit;
  else {
    let bestSeq = -1;
    for (const c of consideration) {
      if (!c.exit) continue;
      const seqOf = exitSeqByCrit.get(c.criterionId) ?? -1;
      if (seqOf > bestSeq) { bestSeq = seqOf; exit = c.exit; }
    }
    let settlementSeq = -1;
    for (const c of consideration) settlementSeq = Math.max(settlementSeq, settlementSeqByCrit.get(c.criterionId) ?? -1);
    const runFailure = [...auth].reverse().find((f) => f.eventType === "run.failed" || f.eventType === "run.cancelled");
    if (runFailure) {
      const failureSeq = facts.indexOf(runFailure);
      if (failureSeq > bestSeq && failureSeq > settlementSeq) {
        exit = exitOf("Failed", undefined, runFailure.reason ?? `${runFailure.eventType.replace("run.", "")} run`);
      }
    }
  }

  return {
    ...(rung ? { rung } : {}),
    ...(evidenceRung ? { evidenceRung } : {}),
    ...(exit ? { exit } : {}),
    criteria,
    requiredCriteria,
    ...(approvedCriterion ? { approvedCriterion } : {}),
    ...(disposition ? { disposition } : {}),
    dispositions,
    acceptedNotSettled,
    assertions,
    historical,
    localSettlements,
    unjoined,
  };
}

function deriveAttempt(facts: readonly OutcomeFact[]): { rung?: OutcomeRung; exit?: OutcomeExit; historical: OutcomeHistoricalFact[] } {
  const auth = facts.filter((f) => f.cls === "authoritative");
  const historical: OutcomeHistoricalFact[] = facts
    .filter((f) => f.cls === "legacy")
    .map((f) => ({ label: `historical (${f.eventType}) — legacy standing, labelled only`, eventType: f.eventType, eventId: f.eventId }));
  const started = auth.some((f) => f.eventType === "run.started");
  const obs = auth.find((f) => f.eventType === "workbench.settlement.evidence" && f.sxrStatus !== "pending");
  const critSettlements = auth.filter((f) => f.eventType === "workbench.settlement.recorded" && f.criterionId && f.settlementScope === "governed");
  const finals = critSettlements.filter((f) => f.final === true);
  const decisionFact = finals[finals.length - 1] ?? critSettlements[critSettlements.length - 1];
  let rung: OutcomeRung | undefined;
  let exit: OutcomeExit | undefined;
  if (decisionFact) {
    exit = settlementExit(decisionFact);
    if (decisionFact.criterionBasis === "sea-decision" && decisionFact.outcome === "accepted" && decisionFact.status === "settled") rung = "Settled";
    else if (decisionFact.criterionBasis === "sea-decision" && decisionFact.outcome === "contradicted") rung = "Verified";
    else if (obs) rung = "Observed";
    else if (started) rung = "Attempted";
  } else if (obs) rung = "Observed";
  else if (started) rung = "Attempted";
  if (!exit) {
    const runFailure = [...auth].reverse().find((f) => f.eventType === "run.failed" || f.eventType === "run.cancelled" || f.eventType === "tool.call.failed");
    if (runFailure) exit = exitOf("Failed", undefined, runFailure.reason ?? runFailure.eventType);
  }
  return { ...(rung ? { rung } : {}), ...(exit ? { exit } : {}), historical };
}

function governedStanding(facts: readonly OutcomeFact[]): "attempt" | "receipt" | undefined {
  const g = facts.filter((f) => f.eventType === "workbench.settlement.recorded" && f.settlementScope === "governed");
  const last = g[g.length - 1];
  return last ? (last.receiptStanding === "receipt" ? "receipt" : "attempt") : undefined;
}

function deriveOperation(facts: readonly OutcomeFact[]): { rung?: OutcomeRung; exit?: OutcomeExit; localLabel?: typeof LOCAL_SETTLEMENT_LABEL; pendingApproval?: boolean; settled?: boolean } {
  const auth = facts.filter((f) => f.cls === "authoritative");
  let rung: OutcomeRung | undefined;
  let exit: OutcomeExit | undefined;
  let pendingApproval: boolean | undefined;
  let settled: boolean | undefined;
  let local = false;
  let deniedApproval = false;
  const bump = (r: OutcomeRung): void => { if (rungIdx(r) > rungIdx(rung)) rung = r; };
  for (const f of facts) {
    // Assertion-only records (claim path) never publish the historical local label;
    // only actual legacy/local settlements do.
    if (f.cls === "assertion") continue;
    if (f.eventType === "world.settled") local = true;
    if (f.eventType === "workbench.settlement.recorded" && f.status === "settled" && (f.cls === "legacy" || f.settlementScope !== "governed")) local = true;
  }
  for (const f of auth) {
    switch (f.eventType) {
      case "authority.decision.recorded":
        if (f.outcome === "allowed" || f.outcome === "approved") bump("Authorised");
        else if (f.outcome === "refused") exit = exitOf("Refused", f.reasons, f.reason);
        break;
      case "run.invocation":
        bump("Authorised");
        break;
      case "tool.approval.requested":
        pendingApproval = true;
        deniedApproval = false;
        break;
      case "tool.approval.decided":
        pendingApproval = false;
        if (f.approved) { bump("Authorised"); deniedApproval = false; }
        else { exit = exitOf("Refused", f.reasons, f.reason ?? "approval refused"); deniedApproval = true; }
        break;
      case "tool.call.failed":
        // A denial is followed by a synthetic tool.call.failed for a tool that never ran;
        // that pair stays Refused. A tool that was approved and ran then failed is Failed.
        if (!deniedApproval) exit = exitOf("Failed", f.reasons, f.reason ?? "tool call failed");
        break;
      case "workbench.settlement.recorded": {
        if (f.settlementScope !== "governed") break;
        const e = settlementExit(f);
        // #117: a governed record without a relay-verified receipt is an attempt: its exits still show, but it never counts as settled.
        if (f.receiptStanding !== "receipt") {
          if (e) exit = e;
          if (f.status === "refused") settled = false;
          break;
        }
        if (e) exit = e;
        else if (f.status === "settled") exit = undefined; // a successful retry clears the prior exit (kept in history)
        if (f.criterionBasis === "sea-decision" && f.outcome === "accepted" && f.status === "settled") { bump("Settled"); settled = true; }
        else if (f.criterionBasis === "sea-decision" && f.outcome === "contradicted") { bump("Verified"); settled = false; }
        else if (f.status === "settled") { bump("Settled"); settled = true; }
        else if (f.status === "rejected" || f.status === "refused") settled = false;
        break;
      }
      default:
        break;
    }
  }
  return {
    ...(rung ? { rung } : {}),
    ...(exit ? { exit } : {}),
    ...(local ? { localLabel: LOCAL_SETTLEMENT_LABEL } : {}),
    ...(pendingApproval !== undefined ? { pendingApproval } : {}),
    ...(settled !== undefined ? { settled } : {}),
  };
}

/** One-line basis text for the ladder surface (attempt · observation · material), or undefined. */
export function outcomeBasisText(row: TaskOutcomeRow): string | undefined {
  const crit = [...row.criteria].find((c) => c.basis.attemptId || c.basis.observationId || c.basis.material) ?? row.criteria[0];
  const parts: string[] = [];
  if (crit?.basis.attemptId) parts.push(`attempt ${crit.basis.attemptId}`);
  if (crit?.basis.observationId) parts.push(`observation ${crit.basis.observationId}`);
  if (crit?.basis.material) parts.push(`material ${crit.basis.material.identity}@${crit.basis.material.revision}`);
  if (row.approvedCriterion) parts.push(`approved ${normCriterionId(row.approvedCriterion.criterionId) ?? row.approvedCriterion.criterionId}@${row.approvedCriterion.criterionRevision}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Bounded fact retention for stored rows (#1166): whole-row writes rewrite the fact
 * array on every event, so retained facts are capped at the most recent entries plus
 * the verdict anchors reclassification needs (every approval and run start, the latest
 * proposed/disposition/authority facts, the latest final and non-final settlement per
 * criterion/operation, the latest observation per observation id, the latest run
 * terminal per run, the latest human pass/fail per criterion, every review disposition).
 * Derivation from the retained
 * set matches derivation from the full set for these latest-wins semantics; older
 * non-verdict facts (bulk assertions, superseded observations) drop out of the stored
 * row while history entries keep explaining the transitions they caused.
 */
const FACT_RETENTION_RECENT = 100;
const FACT_RETENTION_SOFT_CAP = 200;
function retainedFacts(facts: readonly OutcomeFact[]): OutcomeFact[] {
  if (facts.length <= FACT_RETENTION_SOFT_CAP) return [...facts];
  const keep = new Set<number>();
  const lastIndexWhere = (pred: (f: OutcomeFact) => boolean): number => {
    for (let i = facts.length - 1; i >= 0; i--) if (pred(facts[i]!)) return i;
    return -1;
  };
  facts.forEach((f, i) => {
    // #218: every disposition stays (they are few and dispositions[] is history, AC6).
    if (f.eventType === "workbench.task.criterion.approved" || f.eventType === "run.started" || f.eventType === "workbench.review.decided") keep.add(i);
  });
  for (const idx of [
    lastIndexWhere((f) => f.requiredCriteria !== undefined),
    lastIndexWhere((f) => f.eventType === "workbench.review.decided"),
    lastIndexWhere((f) => f.eventType === "authority.decision.recorded" && (f.outcome === "allowed" || f.outcome === "approved")),
  ]) if (idx >= 0) keep.add(idx);
  const latestPerKey = (keyOf: (f: OutcomeFact) => string | undefined): void => {
    const seen = new Set<string>();
    for (let i = facts.length - 1; i >= 0; i--) {
      const k = keyOf(facts[i]!);
      if (k !== undefined && !seen.has(k)) { seen.add(k); keep.add(i); }
    }
  };
  latestPerKey((f) => (f.eventType === "workbench.settlement.recorded" ? `${f.criterionId ?? f.operationId ?? ""}:${f.final === true}` : undefined));
  latestPerKey((f) => (f.eventType === "workbench.settlement.evidence" ? f.observationId : undefined));
  latestPerKey((f) => (f.eventType.startsWith("run.") && f.eventType !== "run.started" ? f.runId : undefined));
  // #218: humanClosed is last-wins, so retain the latest human pass/fail per criterion.
  latestPerKey((f) => (f.evidenceClass === "human-pass" || f.evidenceClass === "human-fail" ? f.criterionId : undefined));
  for (let i = Math.max(0, facts.length - FACT_RETENTION_RECENT); i < facts.length; i++) keep.add(i);
  return facts.filter((_, i) => keep.has(i));
}

function historyReason(eventType: string, fact: OutcomeFact, prevSettledFlip: string | undefined): string {
  if (eventType === "workbench.task.criterion.approved") {
    return `criterion approved (${fact.approval?.criterionRevision ?? "rev-?"}) supersedes the previous approved revision; earlier closure no longer counts for the currently approved revision`;
  }
  if (prevSettledFlip) return `late settlement record reopens criterion ${prevSettledFlip}: settled -> not settled (${fact.outcome ?? fact.status ?? "recorded"})`;
  if (eventType === "workbench.settlement.recorded") return `settlement recorded (${fact.outcome ?? fact.criterionBasis ?? fact.status ?? "recorded"})`;
  return `${eventType} recorded`;
}

interface FoldOptions {
  readonly recordOnly?: boolean;
}

export function reduceOutcome(
  eventType: string,
  payload: unknown,
  metadata: unknown,
  standing: string | undefined,
  ctx: OutcomeFoldContext,
  get: Get,
  options: FoldOptions = {},
): Write[] {
  const p = obj(payload);
  const md = obj(metadata);
  const cls = standingClassOf(standing, metadata, options.recordOnly === true);
  // `run.invocation` facts arrive through metadata (the runtime executor's decision envelope).
  const writes = new Map<string, { key: string; value: Json | null }>();
  const setWrite = (key: string, value: Json | null): void => { writes.set(key, { key, value }); };

  const makeFact = (fields: Record<string, unknown>): OutcomeFact => {
    const fact: Record<string, unknown> = { id: factId(eventType, p, ctx), eventId: ctx.eventId, eventType, cls };
    if (ctx.recordedAt) fact.recordedAt = ctx.recordedAt;
    if (ctx.position !== undefined) fact.position = ctx.position;
    const runId = (fields.runId as string | undefined) ?? ctx.runId;
    if (runId) fact.runId = runId;
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && k !== "runId" && k !== "id") fact[k] = v;
    return fact as unknown as OutcomeFact;
  };

  const taskAccs = new Map<string, TaskAcc>();
  const attemptAccs = new Map<string, AttemptAcc>();
  const operationAccs = new Map<string, OperationAcc>();
  const dirtyTasks = new Set<string>();
  const dirtyAttempts = new Set<string>();
  const dirtyOperations = new Set<string>();

  const taskAcc = (taskId: string): TaskAcc => {
    const existing = taskAccs.get(taskId);
    if (existing) return existing;
    const prev = get(`outcome/task/${taskId}`) as TaskOutcomeRow | undefined;
    const acc: TaskAcc = {
      taskId,
      facts: [...(prev?.facts ?? [])],
      history: [...(prev?.history ?? [])],
      ...(prev?.rung ? { prevRung: prev.rung } : {}),
      ...(prev?.exit ? { prevExit: prev.exit.kind } : {}),
      prevSettled: new Map((prev?.criteria ?? []).map((c) => [c.criterionId, c.settled])),
      ...(prev?.approvedCriterion ? { prevApprovedRevision: prev.approvedCriterion.criterionRevision } : {}),
    };
    taskAccs.set(taskId, acc);
    return acc;
  };
  const attemptAcc = (attemptId: string): AttemptAcc => {
    const existing = attemptAccs.get(attemptId);
    if (existing) return existing;
    const prev = get(`outcome/attempt/${attemptId}`) as AttemptOutcomeRow | undefined;
    const acc: AttemptAcc = {
      attemptId,
      facts: [...(prev?.facts ?? [])],
      history: [...(prev?.history ?? [])],
      ...(prev?.rung ? { prevRung: prev.rung } : {}),
      ...(prev?.exit ? { prevExit: prev.exit.kind } : {}),
    };
    attemptAccs.set(attemptId, acc);
    return acc;
  };
  const operationAcc = (operationId: string): OperationAcc => {
    const existing = operationAccs.get(operationId);
    if (existing) return existing;
    const prev = get(`outcome/operation/${operationId}`) as OperationOutcomeRow | undefined;
    const acc: OperationAcc = {
      operationId,
      facts: [...(prev?.facts ?? [])],
      history: [...(prev?.history ?? [])],
      ...(prev?.rung ? { prevRung: prev.rung } : {}),
      ...(prev?.exit ? { prevExit: prev.exit.kind } : {}),
    };
    operationAccs.set(operationId, acc);
    return acc;
  };

  const addTaskFact = (fact: OutcomeFact): void => {
    if (!fact.taskId) return;
    const acc = taskAcc(fact.taskId);
    if (acc.facts.some((f) => f.id === fact.id)) return;
    acc.facts.push(fact);
    dirtyTasks.add(fact.taskId);
  };
  const addAttemptFact = (fact: OutcomeFact): void => {
    if (!fact.attemptId) return;
    const acc = attemptAcc(fact.attemptId);
    if (acc.facts.some((f) => f.id === fact.id)) return;
    acc.facts.push(fact);
    dirtyAttempts.add(fact.attemptId);
  };
  const addOperationFact = (fact: OutcomeFact): void => {
    if (!fact.operationId) return;
    const acc = operationAcc(fact.operationId);
    if (acc.facts.some((f) => f.id === fact.id)) return;
    acc.facts.push(fact);
    dirtyOperations.add(fact.operationId);
  };

  const runIndex = (runId: string | undefined): OutcomeRunIndexRow | undefined =>
    runId ? (get(`outcome/run/${runId}`) as OutcomeRunIndexRow | undefined) : undefined;
  const sessionIndex = (sessionId: string | undefined): OutcomeSessionIndexRow | undefined =>
    sessionId ? (get(`outcome/session/${sessionId}`) as OutcomeSessionIndexRow | undefined) : undefined;

  switch (eventType) {
    case "session.task.bound": {
      const sessionId = str(p.sessionId);
      const taskId = normTaskId(p.taskId);
      if (!sessionId) break;
      // The session join index is attribution infrastructure: only authoritative
      // binds/detaches may change it (a claim or legacy bind must never re-attribute runs).
      if (cls !== "authoritative") break;
      if (taskId) setWrite(`outcome/session/${sessionId}`, j({ scope: "session", sessionId, taskId } satisfies OutcomeSessionIndexRow));
      else setWrite(`outcome/session/${sessionId}`, null);
      break;
    }
    case "workbench.task.created": {
      const task = obj(p.task);
      const taskId = normTaskId(task.id) ?? normTaskId(p.taskId);
      if (!taskId) break;
      const acceptanceList = Array.isArray(obj(task.contract).acceptance) ? (obj(task.contract).acceptance as Record<string, unknown>[]) : [];
      addTaskFact(makeFact({
        taskId,
        requiredCriteria: acceptanceList.map((c) => ({
          criterionId: normCriterionId(c.id) ?? String(c.id ?? ""),
          kind: String(c.kind ?? "test"),
          required: c.required === true,
          ...(str(c.description) ? { description: str(c.description) } : {}),
        })),
      }));
      break;
    }
    case "workbench.task.contract.updated": {
      const taskId = normTaskId(p.taskId);
      if (!taskId) break;
      const acceptanceList = Array.isArray(obj(p.contract).acceptance) ? (obj(p.contract).acceptance as Record<string, unknown>[]) : undefined;
      addTaskFact(makeFact({
        taskId,
        ...(acceptanceList ? {
          requiredCriteria: acceptanceList.map((c) => ({
            criterionId: normCriterionId(c.id) ?? String(c.id ?? ""),
            kind: String(c.kind ?? "test"),
            required: c.required === true,
            ...(str(c.description) ? { description: str(c.description) } : {}),
          })),
        } : {}),
      }));
      break;
    }
    case "workbench.task.criterion.approved": {
      const taskId = normTaskId(p.taskId);
      const view = readApprovedCriterionView(p);
      if (!taskId || !view) break;
      addTaskFact(makeFact({
        taskId,
        criterionId: normCriterionId(view.criterionId),
        criterionRevision: view.criterionRevision,
        criterionDigest: view.digest,
        approvalRef: view.approvalRef,
        approval: view,
      }));
      break;
    }
    case "authority.decision.recorded": {
      const decisionId = str(p.decisionId) ?? ctx.eventId;
      const taskId = normTaskId(p.taskId);
      const operationId = str(p.operationId) ?? decisionId;
      const fact = makeFact({
        taskId,
        operationId,
        decisionId,
        outcome: str(p.outcome),
        reason: str(p.reason),
        capability: str(p.capability),
        runId: str(p.runId) ?? ctx.runId,
      });
      addOperationFact(fact);
      if (taskId) addTaskFact(fact);
      const idx = runIndex(fact.runId);
      if (idx?.attemptId) addAttemptFact({ ...fact, attemptId: idx.attemptId, taskId: fact.taskId ?? idx.taskId });
      break;
    }
    case "tool.approval.requested":
    case "tool.approval.decided": {
      const toolCallId = str(p.toolCallId);
      if (!toolCallId) break;
      // Tool call ids are not globally unique (adapters pass through ids like "fc1" in
      // every run), so approval operations are scoped to their run; SEA operation ids are not.
      const operationId = ctx.runId ? `${ctx.runId}:${toolCallId}` : toolCallId;
      addOperationFact(makeFact({
        operationId,
        toolCallId,
        sessionId: str(p.sessionId),
        pendingApproval: eventType === "tool.approval.requested",
        ...(eventType === "tool.approval.decided" ? { approved: p.approved === true, reason: p.approved === true ? undefined : "approval refused" } : {}),
      }));
      break;
    }
    case "run.started": {
      const binding = obj(md.admissionBinding);
      const input = obj(obj(p.input));
      const runId = ctx.runId ?? str(p.runId);
      const sessionId = str(input.sessionId) ?? (ctx.correlationId?.startsWith("session:") ? ctx.correlationId.slice("session:".length) : undefined);
      // Recording runs (agent.config) start session-correlated to emit a bind/detach/record
      // event; they are not Task execution. Session correlation is retained above for
      // recording, but a recording run never resolves a Task attempt (binding, input or
      // session index alike) and never writes join indexes.
      if (str(md.agent) === "agent.config") break;
      const taskId = normTaskId(obj(binding.task).identity) ?? normTaskId(input.taskId) ?? sessionIndex(sessionId)?.taskId;
      const attemptId = str(binding.attempt_id) ?? str(obj(binding).attemptId) ?? runId;
      const criterionId = normCriterionId(obj(binding.criterion).identity);
      const invocationId = str(binding.invocation_id) ?? runId;
      if (cls === "authoritative" && runId && (taskId || attemptId)) {
        setWrite(`outcome/run/${runId}`, j({
          scope: "run", runId,
          ...(taskId ? { taskId } : {}),
          ...(attemptId ? { attemptId } : {}),
          ...(criterionId ? { criterionId } : {}),
          ...(invocationId ? { invocationId } : {}),
        } satisfies OutcomeRunIndexRow));
      }
      if (attemptId) {
        addAttemptFact(makeFact({ attemptId, taskId, criterionId, invocationId, runId }));
      }
      if (taskId) {
        addTaskFact(makeFact({ taskId, attemptId, criterionId, invocationId, runId }));
      }
      break;
    }
    case "run.invocation": {
      const authority = obj(obj(md.decision).authority);
      const operationId = str(authority.operationId);
      if (!operationId) break;
      const idx = runIndex(ctx.runId);
      const fact = makeFact({
        operationId,
        taskId: idx?.taskId,
        criterionId: idx?.criterionId,
        attemptId: idx?.attemptId,
        invocationId: idx?.invocationId,
        capability: str(md.capability),
        outcome: md.ok === false ? "refused" : "allowed",
        reason: md.ok === false ? str(md.error) : undefined,
      });
      addOperationFact(fact);
      if (idx?.attemptId) addAttemptFact({ ...fact, attemptId: idx.attemptId });
      break;
    }
    case "run.completed":
    case "run.failed":
    case "run.cancelled": {
      const idx = runIndex(ctx.runId);
      if (!idx?.attemptId && !idx?.taskId) break;
      const terminal = eventType === "run.completed" ? "completed" : eventType === "run.failed" ? "failed" : "cancelled";
      const reason = str(obj(p).error) ?? str(obj(p).reason) ?? (terminal !== "completed" ? `${terminal} run` : undefined);
      const fact = makeFact({ taskId: idx.taskId, attemptId: idx.attemptId, criterionId: idx.criterionId, invocationId: idx.invocationId, terminal, reason });
      if (idx.attemptId) addAttemptFact(fact);
      if (idx.taskId) addTaskFact(fact);
      break;
    }
    case "tool.call.failed": {
      const rawToolCallId = str(p.toolCallId);
      const operationId = rawToolCallId && ctx.runId ? `${ctx.runId}:${rawToolCallId}` : (rawToolCallId ?? ctx.eventId);
      const idx = runIndex(ctx.runId);
      addOperationFact(makeFact({ operationId, taskId: idx?.taskId, attemptId: idx?.attemptId, toolCallId: str(p.toolCallId), reason: str(p.error) ?? "tool call failed" }));
      break;
    }
    case "workbench.evidence.recorded": {
      const entry = obj(p.entry);
      const taskId = normTaskId(entry.taskId);
      if (!taskId || !str(entry.id)) break;
      const status = str(entry.status);
      const humanSourced = str(entry.source)?.startsWith("user:") === true;
      // Q2: assertion iff assertion===true, standing non-authoritative, or a pass-shaped
      // entry without a user:* source. A user:* decision-standing pass is a human
      // assertion (supports Observed at most); every other pass entry is an agent
      // assertion that never advances the ladder.
      const evidenceClass = ((): OutcomeFact["evidenceClass"] => {
        if (status === "pass") {
          return cls === "authoritative" && entry.assertion !== true && humanSourced ? "human-pass" : "assertion";
        }
        if (entry.assertion === true || cls !== "authoritative" || !humanSourced) return "assertion";
        return "human-fail";
      })();
      addTaskFact(makeFact({
        taskId,
        criterionId: normCriterionId(entry.criterionId),
        entryId: str(entry.id),
        entryStatus: status,
        entryKind: str(entry.kind),
        source: str(entry.source),
        summary: str(entry.summary),
        evidenceClass,
      }));
      break;
    }
    case "workbench.worker.returned": {
      const taskId = normTaskId(p.taskId);
      if (!taskId) break;
      addTaskFact(makeFact({ taskId }));
      break;
    }
    case "workbench.review.requested": {
      const taskId = normTaskId(p.taskId);
      if (!taskId) break;
      addTaskFact(makeFact({ taskId }));
      break;
    }
    case "workbench.review.decided": {
      const taskId = normTaskId(p.taskId);
      const decision = p.decision === "accept" || p.decision === "rework" ? p.decision : undefined;
      if (!taskId || !decision) break;
      const basis = typeof p.basis === "number" ? p.basis : undefined;
      if (basis !== undefined && taskAcc(taskId).facts.some((f) => f.cls === "authoritative" && REVIEW_BASIS_EVENTS.has(f.eventType) && (f.position ?? 0) > basis)) break;
      const material = materialOf(p.materialUnderTest, p.measuredMaterial, p.material, obj(p.materialUnderTest));
      // #218: the override block freezes acceptedNotSettled for this disposition; the unsettled
      // set is recorded data (server-derived at decide time), parsed defensively here.
      const ovr = obj(p.override);
      const overrideReason = str(ovr.reason);
      const override: ReviewOverride | undefined = overrideReason
        ? {
            reason: overrideReason,
            unsettledCriteria: (Array.isArray(ovr.unsettledCriteria) ? ovr.unsettledCriteria : []).flatMap((raw) => {
              const u = obj(raw);
              const criterionId = str(u.criterionId);
              if (!criterionId) return [];
              const exitKind = str(obj(u.exit).kind);
              return [{
                criterionId,
                ...(str(u.kind) ? { kind: str(u.kind) } : {}),
                ...(typeof u.required === "boolean" ? { required: u.required } : {}),
                ...(typeof u.rung === "string" && (RUNGS as readonly string[]).includes(u.rung) ? { rung: u.rung as OutcomeRung } : {}),
                ...(exitKind && (["Refused", "Failed", "Contradicted", "Inconclusive"] as const).includes(exitKind as OutcomeExitKind)
                  ? { exit: { kind: exitKind as OutcomeExitKind, ...(str(obj(u.exit).reason) ? { reason: str(obj(u.exit).reason) } : {}) } }
                  : {}),
              }];
            }),
          }
        : undefined;
      addTaskFact(makeFact({
        taskId,
        disposition: decision,
        dispositionUnbound: material === undefined,
        material,
        decisionId: str(p.decisionId),
        criterionRevision: str(p.criterionRevision),
        override,
        reason: str(p.note),
      }));
      break;
    }
    case "workbench.settlement.evidence": {
      const runId = str(p.runId) ?? ctx.runId;
      const sxr = obj(p.sxr);
      if (str(p.path) === "criterion") {
        const taskId = normTaskId(p.taskId);
        const criterionId = normCriterionId(p.criterionId);
        const attemptId = str(p.attemptId) ?? runIndex(runId)?.attemptId;
        const fact = makeFact({
          taskId,
          criterionId,
          criterionRevision: str(p.criterionRevision),
          attemptId,
          invocationId: str(p.invocationId) ?? runIndex(runId)?.invocationId ?? runId,
          observationId: str(p.observationId) ?? str(sxr.observationId),
          sxrStatus: str(sxr.status),
          qualified: sxr.qualified === true,
          observationDigest: str(p.observationDigest) ?? str(p.candidateFingerprint) ?? str(sxr.observationDigest) ?? str(sxr.candidateFingerprint),
          repoId: str(sxr.repoId) ?? str(p.repoId),
          showingId: str(p.showingId) ?? str(obj(p.showing).id),
          showingEligible: p.showingEligible === true || obj(p.showing).evidenceEligible === true,
          exitCode: typeof p.exitCode === "number" ? p.exitCode : undefined,
          timedOut: p.timedOut === true,
          material: materialOf(p.materialUnderTest, p.measuredMaterial),
          runId,
        });
        if (taskId) addTaskFact(fact);
        if (attemptId) addAttemptFact({ ...fact, taskId: taskId ?? runIndex(runId)?.taskId });
      } else {
        // Legacy workspace-proof evidence (Q4): attempt-scope only, via the agreeing run
        // binding; it can never close a criterion or settle a Task.
        const idx = runIndex(runId);
        const attemptId = idx?.attemptId ?? runId;
        if (attemptId) {
          addAttemptFact(makeFact({
            attemptId,
            taskId: idx?.taskId,
            invocationId: idx?.invocationId ?? runId,
            observationId: str(p.observationId),
            observationDigest: str(p.observationDigest) ?? str(p.candidateFingerprint),
            repoId: str(p.repoId),
            exitCode: typeof p.exitCode === "number" ? p.exitCode : undefined,
            qualified: undefined,
            runId,
          }));
        }
      }
      break;
    }
    case "workbench.settlement.recorded": {
      const decision = obj(p.criterionDecision);
      const refused = obj(p.criterionDecisionRefused);
      const operationId = str(p.operationId);
      const taskId = normTaskId(p.taskId);
      const criterionId = normCriterionId(p.criterionId);
      const reasons = [...(Array.isArray(decision.reasons) ? decision.reasons.filter((r): r is string => typeof r === "string") : []), ...(Array.isArray(refused.reasons) ? refused.reasons.filter((r): r is string => typeof r === "string") : [])];
      const fact = makeFact({
        taskId,
        criterionId,
        criterionRevision: str(p.criterionRevision),
        criterionDigest: str(p.criterionDigest) ?? str(p.digest) ?? str(obj(p.criterion_digest).sha256),
        approvalRef: str(p.approvalRef) ?? str(p.approval_ref),
        attemptId: str(p.attemptId) ?? str(decision.attempt_id) ?? runIndex(str(p.runId) ?? ctx.runId)?.attemptId,
        invocationId: str(p.invocationId) ?? runIndex(str(p.runId) ?? ctx.runId)?.invocationId,
        observationId: str(p.observationId) ?? str(obj(decision.observation).identity),
        operationId,
        operationIds: Array.isArray(decision.operation_receipts) ? decision.operation_receipts.filter((r): r is string => typeof r === "string") : undefined,
        outcome: str(decision.outcome),
        status: str(p.status),
        final: p.final === true,
        settlementScope: str(p.settlementScope),
        ...(eventType === "workbench.settlement.recorded" ? { receiptStanding: settlementStanding(p) } : {}),
        criterionBasis: str(p.criterionBasis),
        reasons: reasons.length > 0 ? reasons : undefined,
        reason: str(p.reason) ?? str(refused.reason) ?? str(refused.message),
        material: materialOf(p.materialUnderTest, p.measuredMaterial, decision.measured_material, obj(decision.measured_material)),
        showingId: str(p.showingId),
        receiptRef: str(p.receiptRef),
        ledgerEntry: str(p.ledgerEntry),
        observationDigest: str(p.observationDigest) ?? str(p.candidateFingerprint),
        timedOut: p.timedOut === true,
        exitCode: typeof p.exitCode === "number" ? p.exitCode : undefined,
        runId: str(p.runId) ?? ctx.runId,
      });
      if (operationId) addOperationFact(fact);
      if (taskId && criterionId) {
        addTaskFact(fact);
        if (fact.attemptId) addAttemptFact(fact);
      } else if (fact.attemptId) {
        // Legacy workspace-proof settlement (Q4): operation scope only (plus its attempt
        // context via the agreeing run binding); never a criterion closure.
        addAttemptFact(fact);
      }
      break;
    }
    case "world.settled": {
      const operationId = str(p.worldHash) ?? str(p.caseId);
      if (!operationId) break;
      addOperationFact(makeFact({
        operationId,
        caseId: str(p.caseId),
        worldHash: str(p.worldHash),
        settlementScope: str(p.settlementScope) ?? "local",
        status: "settled",
      }));
      break;
    }
    default:
      break;
  }

  for (const taskId of dirtyTasks) {
    const acc = taskAccs.get(taskId)!;
    const derived = deriveTask(acc.facts);
    const settledFlip = derived.criteria.find((c) => acc.prevSettled.get(c.criterionId) === true && !c.settled)?.criterionId;
    const approvalChanged = derived.approvedCriterion?.criterionRevision !== undefined && acc.prevApprovedRevision !== undefined && derived.approvedCriterion.criterionRevision !== acc.prevApprovedRevision;
    const rungChanged = derived.rung !== acc.prevRung;
    const exitChanged = derived.exit?.kind !== acc.prevExit;
    const trigger = acc.facts[acc.facts.length - 1];
    if ((rungChanged || exitChanged || settledFlip || approvalChanged) && trigger) {
      const entry: OutcomeHistoryEntry = {
        eventId: trigger.eventId,
        eventType: trigger.eventType,
        reason: historyReason(trigger.eventType, trigger, settledFlip),
        ...(trigger.recordedAt ? { at: trigger.recordedAt } : {}),
        ...(acc.prevRung ? { fromRung: acc.prevRung } : {}),
        ...(derived.rung ? { toRung: derived.rung } : {}),
        ...(acc.prevExit ? { fromExit: acc.prevExit } : {}),
        ...(derived.exit ? { toExit: derived.exit.kind } : {}),
      };
      acc.history = [...acc.history, entry].slice(-100);
    }
    const row: TaskOutcomeRow = {
      scope: "task",
      taskId,
      ...(derived.rung ? { rung: derived.rung } : {}),
      ...(derived.evidenceRung ? { evidenceRung: derived.evidenceRung } : {}),
      ...(derived.exit ? { exit: derived.exit } : {}),
      criteria: derived.criteria,
      requiredCriteria: derived.requiredCriteria,
      ...(derived.approvedCriterion ? { approvedCriterion: derived.approvedCriterion } : {}),
      ...(derived.disposition ? { disposition: derived.disposition } : {}),
      dispositions: derived.dispositions,
      acceptedNotSettled: derived.acceptedNotSettled,
      ...(derived.acceptedNotSettled ? { overrideLabel: ACCEPTED_NOT_SETTLED_LABEL } : {}),
      assertions: derived.assertions,
      historical: derived.historical,
      localSettlements: derived.localSettlements,
      history: acc.history,
      unjoined: derived.unjoined,
      facts: retainedFacts(acc.facts),
    };
    setWrite(`outcome/task/${taskId}`, j(row));
  }

  for (const attemptId of dirtyAttempts) {
    const acc = attemptAccs.get(attemptId)!;
    const derived = deriveAttempt(acc.facts);
    const trigger = acc.facts[acc.facts.length - 1];
    if ((derived.rung !== acc.prevRung || derived.exit?.kind !== acc.prevExit) && trigger) {
      acc.history = [...acc.history, {
        eventId: trigger.eventId,
        eventType: trigger.eventType,
        reason: historyReason(trigger.eventType, trigger, undefined),
        ...(trigger.recordedAt ? { at: trigger.recordedAt } : {}),
        ...(acc.prevRung ? { fromRung: acc.prevRung } : {}),
        ...(derived.rung ? { toRung: derived.rung } : {}),
        ...(acc.prevExit ? { fromExit: acc.prevExit } : {}),
        ...(derived.exit ? { toExit: derived.exit.kind } : {}),
      }].slice(-100);
    }
    const facts = acc.facts;
    const firstWith = (key: "taskId" | "criterionId" | "invocationId" | "runId"): string | undefined =>
      facts.find((f) => f[key])?.[key] as string | undefined;
    const row: AttemptOutcomeRow = {
      scope: "attempt",
      attemptId,
      ...(firstWith("taskId") ? { taskId: firstWith("taskId") } : {}),
      ...(firstWith("criterionId") ? { criterionId: firstWith("criterionId") } : {}),
      ...(firstWith("invocationId") ? { invocationId: firstWith("invocationId") } : {}),
      ...(firstWith("runId") ? { runId: firstWith("runId") } : {}),
      ...(derived.rung ? { rung: derived.rung } : {}),
      ...(derived.exit ? { exit: derived.exit } : {}),
      historical: derived.historical,
      history: acc.history,
      facts: retainedFacts(acc.facts),
    };
    setWrite(`outcome/attempt/${attemptId}`, j(row));
  }

  for (const operationId of dirtyOperations) {
    const acc = operationAccs.get(operationId)!;
    const derived = deriveOperation(acc.facts);
    const trigger = acc.facts[acc.facts.length - 1];
    if ((derived.rung !== acc.prevRung || derived.exit?.kind !== acc.prevExit) && trigger) {
      acc.history = [...acc.history, {
        eventId: trigger.eventId,
        eventType: trigger.eventType,
        reason: historyReason(trigger.eventType, trigger, undefined),
        ...(trigger.recordedAt ? { at: trigger.recordedAt } : {}),
        ...(acc.prevRung ? { fromRung: acc.prevRung } : {}),
        ...(derived.rung ? { toRung: derived.rung } : {}),
        ...(acc.prevExit ? { fromExit: acc.prevExit } : {}),
        ...(derived.exit ? { toExit: derived.exit.kind } : {}),
      }].slice(-100);
    }
    const facts = acc.facts;
    const firstWith = (key: "taskId" | "criterionId" | "attemptId" | "runId"): string | undefined =>
      facts.find((f) => f[key])?.[key] as string | undefined;
    const row: OperationOutcomeRow = {
      scope: "operation",
      operationId,
      ...(firstWith("taskId") ? { taskId: firstWith("taskId") } : {}),
      ...(firstWith("criterionId") ? { criterionId: firstWith("criterionId") } : {}),
      ...(firstWith("attemptId") ? { attemptId: firstWith("attemptId") } : {}),
      ...(firstWith("runId") ? { runId: firstWith("runId") } : {}),
      ...(derived.rung ? { rung: derived.rung } : {}),
      ...(derived.exit ? { exit: derived.exit } : {}),
      ...(derived.localLabel ? { localLabel: derived.localLabel } : {}),
      ...(derived.pendingApproval !== undefined ? { pendingApproval: derived.pendingApproval } : {}),
      ...(derived.settled !== undefined ? { settled: derived.settled } : {}),
      ...(governedStanding(facts) ? { receiptStanding: governedStanding(facts) } : {}),
      historical: facts.filter((f) => f.cls === "legacy").map((f) => ({ label: `historical (${f.eventType}) — legacy standing, labelled only`, eventType: f.eventType, eventId: f.eventId })),
      history: acc.history,
      facts: retainedFacts(acc.facts),
    };
    setWrite(`outcome/operation/${operationId}`, j(row));
  }

  return [...writes.values()];
}

/** The enforcing runner's claim path: same fold, every fact demoted to an assertion (recordOnly). */
export function recordOutcome(
  eventType: string,
  payload: unknown,
  metadata: unknown,
  standing: string | undefined,
  ctx: OutcomeFoldContext,
  get: Get,
): Write[] {
  return reduceOutcome(eventType, payload, metadata, standing, ctx, get, { recordOnly: true });
}
