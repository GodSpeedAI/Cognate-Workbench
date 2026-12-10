// Conversation chronology (#219): one pure classifier + fold over attributed records, and the
// pure builders that turn folded rows into shared-contract envelopes (`cognate.surface/2` from
// `@godspeedai/cognate-ui-astryx`, whose shipped `semantic-surface.ts` is the API truth).
//
// - `classifyRecord` sorts a record into communication / operation / observation / verification /
//   decision by producer standing and record meaning, reusing the outcome fold's standing and
//   settlement-exit semantics (imported, never copied). The same pure rule runs at emit (the
//   server `conversation` projection fold) and at render (the items builder below).
// - `reduceConversation` / `recordConversation` fold attributed records into one bounded,
//   position-ordered row per session (R2/R9). Envelope facts carry `position`.
// - `criterionSurface` builds the /2 envelope for one criterion outcome; `operationSurface` does
//   the same for an operation-scoped settlement; `legacySurfaceToEnvelope` adapts the retired
//   seven-kind local grammar lossily (R1) so in-flight material still renders through the
//   versioned reader. Legacy provenance becomes a render-time `SurfaceProjection` label only —
//   it is never written into envelope content.
// - Pinned references (#220 R-220-1/R-220-2): criterion surfaces now mint honest pinned
//   `SemanticRef`s (criterion from the approved view's digest+revision, material from the
//   jcs-nfc digest of its {identity,revision} record, observation from the record-time
//   candidate fingerprint the orchestrator persists). Any doubt omits that ref — an invalid
//   invented ref would malform the whole envelope under strict `readSurface` validation.
//   Attempt/invocation carry no SemanticRef v1 (identifiers in keyValues only). On-demand
//   detail still resolves by id through existing reads (the host wrapper).
import type { Json } from "@godspeedai/cognate-events";
import type { SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { SurfaceBlock, SurfaceEnvelope, SurfaceOperation, SurfaceProjection, SurfaceTone } from "@godspeedai/cognate-ui-astryx";
import { jcsNfcSha256 } from "../cognitive/canonical.ts";
import type { ApprovedCriterionView } from "./criterion.ts";
import {
  TASK_OUTCOMES_PROJECTION_VERSION,
  normCriterionId,
  normTaskId,
  settlementExit,
  standingClassOf,
  type CriterionOutcome,
  type OutcomeExit,
  type OutcomeFact,
  type TaskOutcomeRow,
} from "./outcomeProjection.ts";

export const CONVERSATION_SCHEMA_VERSION = "cognate.surface/2" as const;
/** R9 retention: soft cap on stored records per conversation row; verdict/settlement/approval
 *  anchors are retained beyond the recent window (mirrors the outcome fold's retainedFacts). */
export const CONVERSATION_RETENTION_RECENT = 150;
export const CONVERSATION_RETENTION_SOFT_CAP = 300;
/** Bounded summary text per record (the trace fold's 2000-char bound, shared here). */
export const CONVERSATION_MAX_SUMMARY_LENGTH = 2000;
const MAX_TEXT_LENGTH = 8192;

/** Event types the conversation fold consumes (display + verdict families). */
export const CONVERSATION_EVENT_TYPES = [
  "session.turn.started",
  "message.completed",
  "turn.failed",
  "run.started",
  "run.invocation",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "tool.call.started",
  "tool.call.completed",
  "tool.call.failed",
  "tool.approval.requested",
  "tool.approval.decided",
  "authority.decision.recorded",
  "workbench.protection.blocked",
  "workbench.evidence.recorded",
  "workbench.evidence.lookup.recorded",
  "workbench.worker.returned",
  "workbench.settlement.evidence",
  "workbench.settlement.recorded",
  "verification.observed",
  "sentinel.finding",
  "workbench.review.requested",
  "workbench.review.decided",
  "workbench.task.criterion.approved",
  "world.settled",
  "session.task.bound",
] as const;

export type ConversationClass = "communication" | "operation" | "observation" | "verification" | "decision";
export type ConversationSalience = "refused" | "failed" | "inconclusive" | "pending-approval" | "unsettled-required" | "override";
export type ConversationStandingClass = "authoritative" | "legacy" | "assertion";

export interface ClassifiedRecordInput {
  readonly eventType: string;
  readonly payload?: unknown;
  readonly metadata?: unknown;
  readonly standing?: string;
  readonly recordOnly?: boolean;
  readonly eventId?: string;
  readonly position?: number;
  readonly recordedAt?: string;
  readonly runId?: string;
  readonly correlationId?: string;
}

export interface ClassifiedRecord {
  readonly cls: ConversationClass;
  readonly salience: readonly ConversationSalience[];
  readonly standingClass: ConversationStandingClass;
  readonly historical: boolean;
  readonly exit?: OutcomeExit;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const exitSalience = (exit: OutcomeExit | undefined): ConversationSalience[] => {
  if (!exit) return [];
  switch (exit.kind) {
    case "Refused": return ["refused"];
    case "Failed": return ["failed"];
    case "Contradicted": return ["failed"];
    case "Inconclusive": return ["inconclusive"];
  }
};

/** Classify one attributed record. Pure; the same rule at fold time and render time. */
export function classifyRecord(input: ClassifiedRecordInput): ClassifiedRecord {
  const p = obj(input.payload);
  const md = obj(input.metadata);
  const standingClass = standingClassOf(input.standing, input.metadata, input.recordOnly === true);
  const authoritative = standingClass === "authoritative";
  let cls: ConversationClass = "communication";
  let salience: ConversationSalience[] = [];
  let exit: OutcomeExit | undefined;

  switch (input.eventType) {
    case "session.turn.started":
    case "message.completed":
    case "workbench.worker.returned":
      cls = "communication";
      break;
    case "turn.failed":
      cls = "communication";
      salience = ["failed"];
      break;
    case "run.invocation": {
      // The runtime's gate envelope (`metadata.decision.authority.operationId`, the shape the
      // outcome fold consumes) is an operation attempt; a bare model invocation carrying result
      // text is communication (assertion/narration, never advances a rung).
      const authority = obj(obj(md.decision).authority);
      cls = str(authority.operationId) ? "operation" : "communication";
      break;
    }
    case "run.started":
    case "run.completed":
      cls = "operation";
      break;
    case "run.failed":
    case "run.cancelled":
      cls = "operation";
      salience = ["failed"];
      break;
    case "tool.call.started":
    case "tool.call.completed":
      cls = "operation";
      break;
    case "tool.call.failed":
      cls = "operation";
      salience = ["failed"];
      break;
    case "authority.decision.recorded":
      cls = "operation";
      if (str(p.outcome) === "refused" || str(p.outcome) === "denied") salience = ["refused"];
      break;
    case "tool.approval.requested":
      cls = "operation";
      salience = ["pending-approval"];
      break;
    case "tool.approval.decided":
      cls = "operation";
      if (p.approved !== true) salience = ["refused"];
      break;
    case "workbench.protection.blocked":
      cls = "operation";
      salience = ["refused"];
      break;
    case "workbench.evidence.lookup.recorded": {
      // #220 R-220-6: a governed read-only provenance lookup — an operation (invocation), never
      // communication/narration. A later model interpretation would arrive as its own
      // communication-class record beside it (AC7 boundary; this record carries none).
      cls = "operation";
      if (str(obj(p.result).status) === "refused") salience = ["refused"];
      break;
    }
    case "workbench.evidence.recorded": {
      const entry = obj(p.entry);
      const status = str(entry.status);
      const humanSourced = str(entry.source)?.startsWith("user:") === true;
      // Same evidence-class derivation as the outcome fold: only a decision-standing user:*
      // pass/fail is human evidence (observation); every other entry is an assertion.
      const human = authoritative && entry.assertion !== true && humanSourced && (status === "pass" || status === "fail" || status === "failed");
      cls = human ? "observation" : "communication";
      if (human && status !== "pass") salience = ["failed"];
      break;
    }
    case "workbench.settlement.evidence": {
      cls = "observation";
      const sxr = obj(p.sxr);
      if (str(sxr.status) === "pending" || sxr.qualified === false) salience = ["inconclusive"];
      break;
    }
    case "verification.observed": {
      const failed = p.passed === false;
      cls = authoritative ? "verification" : "observation";
      if (failed) salience = ["failed"];
      break;
    }
    case "sentinel.finding":
      cls = "observation";
      break;
    case "workbench.settlement.recorded": {
      const decision = obj(p.criterionDecision);
      const refused = obj(p.criterionDecisionRefused);
      const reasons = [
        ...(Array.isArray(decision.reasons) ? decision.reasons.filter((r): r is string => typeof r === "string") : []),
        ...(Array.isArray(refused.reasons) ? refused.reasons.filter((r): r is string => typeof r === "string") : []),
      ];
      const fact = {
        criterionBasis: str(p.criterionBasis),
        outcome: str(decision.outcome),
        status: str(p.status),
        final: p.final === true,
        reasons: reasons.length > 0 ? reasons : undefined,
        reason: str(p.reason) ?? str(refused.reason) ?? str(refused.message),
      } as OutcomeFact;
      exit = settlementExit(fact);
      // R4 single-row split: a SEA criterion decision is verification; every other settlement
      // record (governed final without a criterion decision, sea-none / sea-refused /
      // local-refusal) is a decision row, inconclusive-salient where the exit says so.
      cls = str(p.criterionBasis) === "sea-decision" ? "verification" : "decision";
      salience = exitSalience(exit);
      if (p.required === true && str(p.status) !== "settled" && str(p.criterionId)) salience = [...salience, "unsettled-required"];
      break;
    }
    case "workbench.review.decided":
      cls = "decision";
      if (str(obj(p.override).reason)) salience = ["override"];
      break;
    case "workbench.review.requested":
    case "workbench.task.criterion.approved":
    case "session.task.bound":
      cls = "decision";
      break;
    case "world.settled":
      cls = "decision";
      break;
    default:
      cls = "communication";
      break;
  }

  let historical = standingClass === "legacy" || (standingClass === "assertion" && (cls === "verification" || cls === "decision"));
  if (standingClass === "legacy" && cls === "verification") { cls = "decision"; historical = true; }
  // Claim-standing verdicts arrive only via record(): they are evidence rows, never verdicts.
  if (standingClass === "assertion" && input.recordOnly === true && (cls === "verification" || cls === "decision")) cls = "observation";
  return { cls, salience, standingClass, historical, ...(exit ? { exit } : {}) };
}

// ------------------------------------------------------------------ envelopes

const truncate = (text: string): string => (text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH - 1)}…` : text);
const kv = (entries: { key: string; value: string | undefined }[]): readonly { key: string; value: string }[] =>
  entries.filter((e): e is { key: string; value: string } => e.value !== undefined && e.value !== "");

const toneForCriterion = (criterion: CriterionOutcome): SurfaceTone => {
  if (criterion.settled) return "success";
  if (criterion.exit?.kind === "Contradicted" || criterion.exit?.kind === "Failed" || criterion.exit?.kind === "Refused") return "danger";
  if (criterion.exit?.kind === "Inconclusive" || criterion.required) return "warning";
  return "info";
};

// ------------------------------------------------------------------ pinned references (#220)
//
// The ruled ref scheme (R-220-1): namespace `cognate-workbench`; projectionVersion is the
// task-outcomes registration version. Mint conservatively — any missing/ungrounded input
// omits that ref (Q41: `/2` readers validate strictly, so one invented ref malforms the
// whole envelope). Attempt/invocation: no SemanticRef v1 (identifiers in keyValues only).

export const PINNED_REF_NAMESPACE = "cognate-workbench" as const;
/** The governed why-lookup result record (#220 R-220-6). */
export const EVIDENCE_LOOKUP_EVENT_TYPE = "workbench.evidence.lookup.recorded" as const;

const HEX64 = /^[0-9a-f]{64}$/i;

export function criterionPinnedRef(input: {
  readonly taskId: string;
  readonly criterionId: string;
  readonly criterionRevision: string;
  readonly digest: string;
  readonly projectionVersion?: string;
}): SemanticRef | undefined {
  const taskId = normTaskId(input.taskId);
  const criterionId = normCriterionId(input.criterionId);
  if (!taskId || !criterionId || !input.criterionRevision || !HEX64.test(input.digest)) return undefined;
  return {
    namespace: PINNED_REF_NAMESPACE,
    id: `criterion:${taskId}:${criterionId}`,
    source: { uri: `workbench://task/${taskId}/criterion-approved`, digest: input.digest },
    projectionVersion: input.projectionVersion ?? TASK_OUTCOMES_PROJECTION_VERSION,
    materialKind: "criterion",
    materialId: criterionId,
    selector: { mode: "pinned", revision: input.criterionRevision },
  };
}

/** Material digest scheme (declared here, R-220-1): jcs-nfc sha256 of the {identity,revision}
 *  record — the same digest the evidence chain presents as `measured_material`. */
export function materialDigestOf(material: { readonly identity: string; readonly revision: string }): string {
  return jcsNfcSha256({ identity: material.identity, revision: material.revision });
}

export function materialPinnedRef(
  material: { readonly identity: string; readonly revision: string } | undefined,
  projectionVersion: string = TASK_OUTCOMES_PROJECTION_VERSION,
): SemanticRef | undefined {
  if (!material?.identity || !material?.revision) return undefined;
  // Render-time minting must never throw (PR69): any doubt — including an environment without
  // the digest primitives — omits the ref rather than crashing the view (R-220-1 conservatism).
  let digest: string;
  try {
    digest = materialDigestOf(material);
  } catch {
    return undefined;
  }
  return {
    namespace: PINNED_REF_NAMESPACE,
    id: `material:${material.identity}`,
    source: { uri: `workbench://material/${material.identity}`, digest },
    projectionVersion,
    materialKind: "material",
    materialId: material.identity,
    selector: { mode: "pinned", revision: material.revision },
  };
}

export function observationPinnedRef(input: {
  readonly observationId: string;
  readonly repoId: string;
  readonly digest: string;
  readonly projectionVersion?: string;
}): SemanticRef | undefined {
  if (!input.observationId || !input.repoId || !HEX64.test(input.digest)) return undefined;
  return {
    namespace: PINNED_REF_NAMESPACE,
    id: `observation:${input.observationId}`,
    source: { uri: `sxr://${input.repoId}/observation/${input.observationId}`, digest: input.digest },
    projectionVersion: input.projectionVersion ?? TASK_OUTCOMES_PROJECTION_VERSION,
    materialKind: "observation",
    materialId: input.observationId,
    selector: { mode: "pinned", digest: input.digest },
  };
}

/** All honest pinned refs for one criterion outcome, in criterion/material/observation order.
 *  The approved view wins for the criterion ref (only when it is this criterion); the folded
 *  basis carries the same revision/digest when no view is supplied. */
export function pinnedRefsForCriterion(input: {
  readonly taskId: string;
  readonly criterion: CriterionOutcome;
  readonly approvedCriterion?: ApprovedCriterionView;
  readonly projectionVersion?: string;
}): readonly SemanticRef[] {
  const { criterion } = input;
  const critId = normCriterionId(criterion.criterionId) ?? criterion.criterionId;
  const approved = input.approvedCriterion && (normCriterionId(input.approvedCriterion.criterionId) ?? input.approvedCriterion.criterionId) === critId
    ? input.approvedCriterion
    : undefined;
  const refs: SemanticRef[] = [];
  const cRef = criterionPinnedRef({
    taskId: input.taskId,
    criterionId: critId,
    criterionRevision: approved?.criterionRevision ?? criterion.basis.criterionRevision ?? "",
    digest: approved?.digest ?? criterion.basis.criterionDigest ?? "",
    ...(input.projectionVersion ? { projectionVersion: input.projectionVersion } : {}),
  });
  if (cRef) refs.push(cRef);
  const mRef = materialPinnedRef(criterion.basis.material, input.projectionVersion ?? TASK_OUTCOMES_PROJECTION_VERSION);
  if (mRef) refs.push(mRef);
  if (criterion.basis.observationId) {
    const oRef = observationPinnedRef({
      observationId: criterion.basis.observationId,
      repoId: criterion.basis.repoId ?? "",
      digest: criterion.basis.observationDigest ?? "",
      ...(input.projectionVersion ? { projectionVersion: input.projectionVersion } : {}),
    });
    if (oRef) refs.push(oRef);
  }
  return refs;
}

/**
 * The /2 envelope for one criterion outcome (AC1). `surfaceId` is stable per (task, criterion)
 * (R8): content changes update in place at the deciding fact's position; `surfaceRevision` is the
 * display fingerprint only. Pinned references are minted honestly (#220, see builders above);
 * basis ids also travel as keyValues + reference-block labels.
 */
export function criterionSurface(input: {
  readonly taskId: string;
  readonly criterion: CriterionOutcome;
  readonly owner?: string;
  readonly approvedCriterion?: ApprovedCriterionView;
  readonly projectionVersion?: string;
}): SurfaceEnvelope {
  const { criterion } = input;
  const taskId = normTaskId(input.taskId) ?? input.taskId;
  const critId = normCriterionId(criterion.criterionId) ?? criterion.criterionId;
  const state = criterion.settled
    ? "settled"
    : criterion.exit
      ? `${criterion.exit.kind.toLowerCase()}${criterion.exit.reason ? ` — ${criterion.exit.reason}` : ""}`
      : criterion.humanClosed
        ? "human-closed, not settled"
        : "unsettled";
  const blocks: SurfaceBlock[] = [
    { kind: "callout", tone: toneForCriterion(criterion), text: truncate(`Criterion ${critId} ${state}`) },
    { kind: "text", text: truncate(`criterion ${critId}${criterion.kind ? ` (${criterion.kind})` : ""}`) },
    {
      kind: "keyValues",
      entries: kv([
        { key: "criterion", value: critId },
        { key: "kind", value: criterion.kind },
        { key: "required", value: String(criterion.required) },
        { key: "settled", value: String(criterion.settled) },
        { key: "verified", value: String(criterion.verified) },
        { key: "humanClosed", value: criterion.humanClosed === undefined ? undefined : String(criterion.humanClosed) },
        { key: "superseded", value: criterion.superseded === undefined ? undefined : String(criterion.superseded) },
        { key: "rung", value: criterion.rung },
        { key: "exit", value: criterion.exit ? `${criterion.exit.kind}${criterion.exit.reason ? `: ${criterion.exit.reason}` : ""}` : undefined },
        { key: "attempt", value: criterion.basis.attemptId },
        { key: "invocation", value: criterion.basis.invocationId },
        { key: "observation", value: criterion.basis.observationId },
        { key: "operations", value: criterion.basis.operationIds?.join(", ") || undefined },
        { key: "material", value: criterion.basis.material ? `${criterion.basis.material.identity}@${criterion.basis.material.revision}` : undefined },
        { key: "task", value: taskId },
      ]),
    },
  ];
  const ref = (id: string | undefined, label: string): SurfaceBlock | undefined => (id ? { kind: "reference", refId: id, label: `${label} ${id}` } : undefined);
  for (const b of [
    ref(criterion.basis.attemptId, "attempt"),
    ref(criterion.basis.invocationId, "invocation"),
    ref(criterion.basis.observationId, "observation"),
    ...(criterion.basis.operationIds ?? []).map((id) => ref(id, "operation")),
  ]) if (b) blocks.push(b);
  return {
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    surfaceId: `workbench:criterion:${taskId}:${critId}`,
    owner: input.owner ?? "workbench",
    references: pinnedRefsForCriterion({
      taskId,
      criterion,
      ...(input.approvedCriterion ? { approvedCriterion: input.approvedCriterion } : {}),
      ...(input.projectionVersion ? { projectionVersion: input.projectionVersion } : {}),
    }),
    blocks,
    operations: [
      { id: "inspect-evidence", label: "Inspect evidence", referentKind: "evidence" },
      { id: "why", label: "Why?", referentKind: "criterion" },
    ],
  };
}

/** Governed badge for a criterion surface, derived from the folded row only (never block text). */
export function criterionSurfaceProjection(row: TaskOutcomeRow | undefined, criterion: CriterionOutcome): SurfaceProjection {
  const badge = criterion.settled
    ? "settled"
    : criterion.exit
      ? criterion.exit.kind.toLowerCase()
      : criterion.humanClosed
        ? "human-closed"
        : row?.acceptedNotSettled
          ? "accepted, not settled"
          : "unsettled";
  return { surface: { label: row ? `task ${row.taskId} criterion` : "workbench criterion", badge } };
}

/** The /2 envelope for an operation-scoped settlement (unbound sessions, legacy proof rows).
 *  A criterion exit outranks the operation status (a settled operation can still carry a
 *  contradicted criterion); assertion/historical standings never render as governed success. */
export function operationSurface(input: {
  readonly operationId: string;
  readonly status?: string;
  readonly capability?: string;
  readonly final?: boolean;
  readonly attemptId?: string;
  readonly observationId?: string;
  readonly reason?: string;
  readonly exitKind?: string;
  readonly exitReason?: string;
  readonly standingClass?: ConversationStandingClass;
  readonly historical?: boolean;
  readonly exitCode?: number;
  readonly targetDigest?: string;
  readonly owner?: string;
}): SurfaceEnvelope {
  const exitTone: SurfaceTone | undefined = input.exitKind === "Contradicted" || input.exitKind === "Failed" || input.exitKind === "Refused" ? "danger" : input.exitKind === "Inconclusive" ? "warning" : undefined;
  const statusTone: SurfaceTone = input.status === "settled" ? "success" : input.status === "rejected" || input.status === "refused" ? "danger" : input.status === "unsettled" || input.status === "not-attempted" ? "warning" : "info";
  const tone: SurfaceTone = exitTone ?? (input.standingClass === "assertion" || input.historical === true ? "info" : statusTone);
  const exitText = input.exitKind ? `${input.exitKind.toLowerCase()}${input.exitReason ? `: ${input.exitReason}` : ""}` : undefined;
  const standingText = input.standingClass === "assertion" ? "asserted, not governed" : input.historical === true ? "historical" : undefined;
  const line = `Operation ${input.operationId} ${input.status ?? "recorded"}${exitText ? ` — ${exitText}` : ""}${standingText ? ` (${standingText})` : ""}${input.reason && !exitText ? ` — ${input.reason}` : ""}`;
  return {
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    surfaceId: `workbench:operation:${input.operationId}`,
    owner: input.owner ?? "workbench",
    references: [],
    blocks: [
      { kind: "callout", tone, text: truncate(line) },
      {
        kind: "keyValues",
        entries: kv([
          { key: "operation", value: input.operationId },
          { key: "status", value: input.status },
          { key: "capability", value: input.capability },
          { key: "final", value: input.final === undefined ? undefined : String(input.final) },
          { key: "attempt", value: input.attemptId },
          { key: "observation", value: input.observationId },
          { key: "exit", value: exitText },
          { key: "standing", value: standingText },
          { key: "proof exited", value: input.exitCode === undefined ? undefined : String(input.exitCode) },
          { key: "target digest", value: input.targetDigest },
          { key: "reason", value: input.reason },
        ]),
      },
    ],
    operations: [{ id: "inspect-evidence", label: "Inspect evidence", referentKind: "evidence" }],
  };
}

// ------------------------------------------------------------------ legacy adapter (R1)

interface LegacyKV { readonly key: string; readonly value: string }
type LegacyBlock =
  | { readonly type: "callout"; readonly tone: string; readonly title: string; readonly text?: string }
  | { readonly type: "entity"; readonly label: string; readonly fields: readonly LegacyKV[] }
  | { readonly type: "table"; readonly columns: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly type: "compare"; readonly left: { readonly label: string; readonly hash?: string; readonly items: readonly LegacyKV[] }; readonly right: { readonly label: string; readonly hash?: string; readonly items: readonly LegacyKV[] } }
  | { readonly type: "timeline"; readonly entries: readonly { readonly position: number; readonly kind: string; readonly label: string; readonly detail?: string; readonly hash?: string }[] }
  | { readonly type: "preflight"; readonly title: string; readonly target: string; readonly command?: string; readonly impact: readonly LegacyKV[]; readonly recovery?: string; readonly authority: string; readonly actions: readonly { readonly id: string; readonly label: string }[] }
  | { readonly type: "ask"; readonly question: string; readonly options: readonly { readonly id: string; readonly label: string }[] };

const LEGACY_TONE: Readonly<Record<string, SurfaceTone>> = { info: "info", warn: "warning", fail: "danger", ok: "success" };

/**
 * Lossy legacy adapter (R1): the retired seven-kind grammar flattens into the four contract
 * kinds. Callout titles fold into the text prefix; entity becomes keyValues (label first);
 * table/compare become joined text/keyValues rows; timeline becomes text lines; preflight and
 * ask become callout + keyValues with their actions/options declared as (non-interactive in the
 * shared renderer) operations — the host keeps its own decision buttons. Title/purpose become a
 * leading text block. Provenance never enters the envelope (see `legacySurfaceProjection`).
 */
const isLegacyKV = (v: unknown): boolean => { const o = obj(v); return typeof o.key === "string" && typeof o.value === "string"; };
const isLegacyKVArray = (v: unknown): v is readonly LegacyKV[] => Array.isArray(v) && v.every(isLegacyKV);
const isLegacyOption = (v: unknown): boolean => { const o = obj(v); return typeof o.id === "string" && typeof o.label === "string"; };

function isWellFormedLegacyBlock(block: unknown): boolean {
  const b = obj(block);
  switch (b.type) {
    case "callout": return typeof b.tone === "string" && typeof b.title === "string" && (b.text === undefined || typeof b.text === "string");
    case "entity": return typeof b.label === "string" && isLegacyKVArray(b.fields);
    case "table": return Array.isArray(b.columns) && b.columns.every((c) => typeof c === "string") && Array.isArray(b.rows) && b.rows.every((r) => Array.isArray(r) && r.every((c) => typeof c === "string"));
    case "compare": {
      const side = (s: unknown): boolean => { const o = obj(s); return typeof o.label === "string" && isLegacyKVArray(o.items) && (o.hash === undefined || typeof o.hash === "string"); };
      return side(b.left) && side(b.right);
    }
    case "timeline": return Array.isArray(b.entries) && b.entries.every((e) => { const o = obj(e); return typeof o.position === "number" && typeof o.kind === "string" && typeof o.label === "string"; });
    case "preflight": return typeof b.title === "string" && typeof b.target === "string" && typeof b.authority === "string" && isLegacyKVArray(b.impact) && Array.isArray(b.actions) && b.actions.every(isLegacyOption);
    case "ask": return typeof b.question === "string" && Array.isArray(b.options) && b.options.every(isLegacyOption);
    default: return false;
  }
}

/** Structural gate for legacy material: the adapter converts only well-formed blocks; anything
 *  else routes to the shared reader's unavailable view with its original payload (never throws). */
export function isWellFormedLegacySurface(value: unknown): boolean {
  const root = obj(value);
  return Array.isArray(root.blocks) && root.blocks.every(isWellFormedLegacyBlock);
}

export function legacySurfaceToEnvelope(legacy: unknown, options: { readonly owner?: string } = {}): SurfaceEnvelope {
  const root = obj(legacy);
  const blocks: SurfaceBlock[] = [];
  const operations: SurfaceOperation[] = [];
  const title = str(root.title);
  const purpose = str(root.purpose);
  if (title || purpose) blocks.push({ kind: "text", text: truncate([title, purpose].filter(Boolean).join(" — ")) });
  const legacyBlocks = Array.isArray(root.blocks) ? (root.blocks as LegacyBlock[]) : [];
  for (const rawBlock of legacyBlocks) {
    const block = rawBlock as LegacyBlock;
    if (!block || typeof block !== "object" || !isWellFormedLegacyBlock(block)) continue; // malformed blocks never throw; the host routes them to unavailable material
    switch (block?.type) {
      case "callout": {
        const text = [block.title, block.text].filter(Boolean).join(": ");
        blocks.push({ kind: "callout", tone: LEGACY_TONE[block.tone] ?? "info", text: truncate(text) });
        break;
      }
      case "entity":
        blocks.push({ kind: "keyValues", entries: kv([{ key: "entity", value: block.label }, ...block.fields.map((f) => ({ key: f.key, value: f.value }))]) });
        break;
      case "table":
        blocks.push({ kind: "text", text: truncate([block.columns.join(" | "), ...block.rows.map((r) => r.join(" | "))].join("\n")) });
        break;
      case "compare": {
        const entries: { key: string; value: string | undefined }[] = [];
        for (const [tag, side] of [["A", block.left], ["B", block.right]] as const) {
          entries.push({ key: `${tag} label`, value: side.label }, { key: `${tag} hash`, value: side.hash });
          for (const item of side.items) entries.push({ key: `${tag} ${item.key}`, value: item.value });
        }
        blocks.push({ kind: "keyValues", entries: kv(entries) });
        break;
      }
      case "timeline":
        blocks.push({ kind: "text", text: truncate(block.entries.map((e) => `#${e.position} ${e.label}${e.hash ? ` ${e.hash}` : ""}${e.detail ? ` — ${e.detail}` : ""}`).join("\n")) });
        break;
      case "preflight": {
        blocks.push({ kind: "callout", tone: "warning", text: truncate(block.title) });
        blocks.push({
          kind: "keyValues",
          entries: kv([
            { key: "target", value: block.target },
            { key: "command", value: block.command },
            ...block.impact.map((f) => ({ key: `impact ${f.key}`, value: f.value })),
            { key: "recovery", value: block.recovery },
            { key: "authority", value: block.authority === "human-approval-required" ? "human approval required" : block.authority },
          ]),
        });
        for (const a of block.actions) operations.push({ id: a.id, label: a.label, referentKind: "preflight-action" });
        break;
      }
      case "ask":
        blocks.push({ kind: "callout", tone: "info", text: truncate(block.question) });
        for (const o of block.options) operations.push({ id: o.id, label: o.label, referentKind: "ask-option" });
        break;
      default:
        break;
    }
  }
  if (blocks.length === 0) blocks.push({ kind: "text", text: "Legacy surface with no readable blocks." });
  return {
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    surfaceId: str(root.id) ?? "workbench:legacy-surface",
    owner: options.owner ?? "workbench",
    references: [],
    blocks,
    operations,
  };
}

/** Render-time label for legacy material: provenance source, supplied by the host, never envelope content. */
export function legacySurfaceProjection(legacy: unknown): SurfaceProjection {
  const source = str(obj(obj(legacy).provenance).source);
  return { surface: { label: source ?? "legacy surface" } };
}

/** True when the value carries the retired local grammar shape (no schemaVersion, typed blocks). */
export function isLegacySurface(value: unknown): boolean {
  const root = obj(value);
  return typeof root.schemaVersion !== "string" && Array.isArray(root.blocks) && (root.blocks as unknown[]).some((b) => typeof obj(b).type === "string");
}

// ------------------------------------------------------------------ the fold

export interface ConversationRecord {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly cls: ConversationClass;
  readonly salience: readonly ConversationSalience[];
  readonly standingClass: ConversationStandingClass;
  readonly historical?: boolean;
  readonly position?: number;
  readonly recordedAt?: string;
  readonly sessionId?: string;
  readonly taskId?: string;
  readonly criterionId?: string;
  readonly operationId?: string;
  readonly attemptId?: string;
  readonly invocationId?: string;
  readonly observationId?: string;
  readonly toolCallId?: string;
  readonly runId?: string;
  readonly capability?: string;
  readonly status?: string;
  readonly outcome?: string;
  readonly criterionBasis?: string;
  readonly final?: boolean;
  readonly reason?: string;
  readonly exitCode?: number;
  readonly targetDigest?: string;
  /** #220: why-lookup attribution + allowlisted result subset (inspector reopen by lookupId). */
  readonly lookupId?: string;
  readonly actorId?: string;
  readonly showingId?: string;
  readonly evidenceEligible?: boolean;
  readonly sxrStatus?: string;
  readonly qualified?: boolean;
  readonly receiptRef?: string;
  readonly ledgerEntry?: string;
  readonly revision?: string;
  /** PR69: recorded why-lookup explanation fields, preserved from the allowlisted result so the
   *  inspector renders the lookup snapshot itself (not an unrelated reason-less fact). */
  readonly reasons?: readonly string[];
  readonly unsettledReason?: string;
  readonly approved?: boolean;
  readonly exitKind?: string;
  readonly exitReason?: string;
  readonly summary: string;
  readonly bodyDropped?: boolean;
}

export interface ConversationRow {
  readonly scope: "conversation";
  readonly sessionId?: string;
  readonly taskId?: string;
  readonly records: readonly ConversationRecord[];
  readonly droppedBodies?: number;
  readonly updatedAt?: string;
}

export interface ConversationFoldContext {
  readonly eventId: string;
  readonly recordedAt?: string;
  readonly position?: number;
  readonly runId?: string;
  readonly correlationId?: string;
}

type Get = (key: string) => unknown;
export interface ConversationWrite { readonly key: string; readonly value: Json }

const ANCHOR_EVENT_TYPES = new Set(["workbench.settlement.recorded", "workbench.review.decided", "workbench.task.criterion.approved", "tool.approval.requested", "tool.approval.decided", "authority.decision.recorded", EVIDENCE_LOOKUP_EVENT_TYPE]);
const isAnchor = (r: ConversationRecord): boolean => r.cls === "verification" || r.cls === "decision" || r.salience.length > 0 || ANCHOR_EVENT_TYPES.has(r.eventType);

/**
 * R9 retention: past the soft cap, oldest communication bodies drop first (the record stays as a
 * stub, its summary emptied), then the oldest non-anchor records go; anchors and the recent
 * window survive. UI fold/unfold over the retained window is lossless.
 */
export function retainConversationRecords(records: readonly ConversationRecord[]): readonly ConversationRecord[] {
  if (records.length <= CONVERSATION_RETENTION_SOFT_CAP) return records;
  const out = records.map((r) => ({ ...r }));
  const recentFrom = Math.max(0, out.length - CONVERSATION_RETENTION_RECENT);
  for (let i = 0; i < recentFrom && out.length > CONVERSATION_RETENTION_SOFT_CAP; i++) {
    const r = out[i]!;
    if (r.cls === "communication" && r.summary !== "") out[i] = { ...r, summary: "", bodyDropped: true };
  }
  const keep = new Set<number>();
  out.forEach((r, i) => { if (isAnchor(r) || i >= recentFrom) keep.add(i); });
  let kept = out.filter((_, i) => keep.has(i));
  // Anchors may legitimately exceed the cap (mirrors retainedFacts): only older non-anchor,
  // non-recent records shed — the recent window is never removed to satisfy the soft cap.
  if (kept.length > CONVERSATION_RETENTION_SOFT_CAP) {
    let excess = kept.length - CONVERSATION_RETENTION_SOFT_CAP;
    const keptIdx = out.map((_, i) => i).filter((i) => keep.has(i));
    const shed = new Set<number>();
    for (let k = 0; k < keptIdx.length && excess > 0; k++) {
      const i = keptIdx[k]!;
      if (i >= recentFrom || isAnchor(out[i]!)) continue;
      shed.add(i);
      excess -= 1;
    }
    kept = out.filter((_, i) => keep.has(i) && !shed.has(i));
  }
  return kept;
}

const boundedSummary = (text: string): string => (text.length > CONVERSATION_MAX_SUMMARY_LENGTH ? `${text.slice(0, CONVERSATION_MAX_SUMMARY_LENGTH - 1)}…` : text);

function summaryOf(eventType: string, p: Record<string, unknown>, md: Record<string, unknown>): string {
  switch (eventType) {
    case "session.turn.started": return boundedSummary(str(p.message) ?? "");
    case "message.completed": return boundedSummary(str(p.text) ?? str(obj(p.output).text) ?? "");
    case "turn.failed": return boundedSummary(str(p.message) ?? "turn failed");
    case "run.invocation": {
      const result = obj(obj(p.result).message);
      return boundedSummary(str(result.content) ?? (str(obj(obj(md.decision).authority).operationId) ? "invocation" : ""));
    }
    case "tool.call.started": return boundedSummary(`${str(p.tool) ?? "tool"} ${JSON.stringify(p.args ?? {}).slice(0, 200)}`.trim());
    case "tool.call.completed": return boundedSummary(`${str(p.tool) ?? str(p.toolCallId) ?? "tool"} completed`);
    case "tool.call.failed": return boundedSummary(`${str(p.tool) ?? str(p.toolCallId) ?? "tool"} failed: ${str(p.error) ?? "unknown error"}`);
    case "authority.decision.recorded": return boundedSummary([str(p.outcome), str(p.capability), str(p.reason)].filter(Boolean).join(" · "));
    case "tool.approval.requested": return boundedSummary(`approval requested ${str(p.toolCallId) ?? ""}`.trim());
    case "tool.approval.decided": return boundedSummary(`approval ${p.approved === true ? "approved" : "refused"} ${str(p.toolCallId) ?? ""}`.trim());
    case "workbench.protection.blocked": return boundedSummary(str(p.reason) ?? str(p.tool) ?? "blocked");
    case "workbench.evidence.recorded": { const e = obj(p.entry); return boundedSummary(str(e.summary) ?? str(e.id) ?? ""); }
    case "workbench.evidence.lookup.recorded": {
      const r = obj(p.result);
      return boundedSummary(`why ${str(p.criterionId) ?? str(r.criterionId) ?? ""} ${str(r.status) ?? str(r.outcome) ?? ""} by ${str(p.actorId) ?? ""}`.replace(/\s+/g, " ").trim());
    }
    case "workbench.worker.returned": return boundedSummary(str(p.summary) ?? "worker returned");
    case "workbench.settlement.evidence": { const sxr = obj(p.sxr); return boundedSummary(`observation ${str(p.observationId) ?? ""} ${str(sxr.status) ?? ""} qualified=${sxr.qualified === true}`.trim()); }
    case "workbench.settlement.recorded": {
      const d = obj(p.criterionDecision);
      return boundedSummary([str(p.status), str(d.outcome), str(p.reason)].filter(Boolean).join(" · ") || "settlement recorded");
    }
    case "verification.observed": return boundedSummary(`${str(p.checkId) ?? "check"} ${p.passed === true ? "passed" : "failed"}`);
    case "sentinel.finding": return boundedSummary(str(p.invariant) ?? "finding");
    case "workbench.review.requested": return "review requested";
    case "workbench.review.decided": return boundedSummary(`${str(p.decision) ?? "decision"}${str(p.note) ? ` — ${str(p.note)}` : ""}`);
    case "workbench.task.criterion.approved": return boundedSummary(`criterion approved ${str(p.criterionRevision) ?? ""}`.trim());
    case "world.settled": return boundedSummary(`world settled ${str(p.worldHash) ?? ""}`.trim());
    case "run.started": return "run started";
    case "run.completed": return "run completed";
    case "run.failed": return boundedSummary(str(obj(p.error).message) ?? str(p.error) ?? "run failed");
    case "run.cancelled": return "run cancelled";
    default: return "";
  }
}

function sessionIdOf(payload: Record<string, unknown>, ctx: ConversationFoldContext): string | undefined {
  const direct = str(payload.sessionId);
  if (direct) return direct;
  return ctx.correlationId?.startsWith("session:") ? ctx.correlationId.slice("session:".length) : undefined;
}

export function reduceConversation(
  eventType: string,
  payload: unknown,
  metadata: unknown,
  standing: string | undefined,
  ctx: ConversationFoldContext,
  get: Get,
  options: { readonly recordOnly?: boolean } = {},
): ConversationWrite[] {
  if (!(CONVERSATION_EVENT_TYPES as readonly string[]).includes(eventType)) return [];
  const p = obj(payload);
  const classified = classifyRecord({ eventType, payload, metadata, standing, recordOnly: options.recordOnly === true, eventId: ctx.eventId, position: ctx.position, recordedAt: ctx.recordedAt, runId: ctx.runId, correlationId: ctx.correlationId });

  // The durable binding is attribution infrastructure: only an authoritative bind attaches a
  // Task to the conversation row (mirrors the outcome fold's session index rule).
  if (eventType === "session.task.bound") {
    const sessionId = str(p.sessionId);
    if (!sessionId || classified.standingClass !== "authoritative") return [];
    const key = `conversation/session/${sessionId}`;
    const prev = (get(key) as ConversationRow | undefined) ?? { scope: "conversation", sessionId, records: [] };
    const taskId = normTaskId(p.taskId);
    const row: ConversationRow = {
      ...prev,
      scope: "conversation",
      sessionId,
      ...(taskId ? { taskId } : {}),
      ...(taskId ? {} : { taskId: undefined }),
      ...(ctx.recordedAt ? { updatedAt: ctx.recordedAt } : {}),
    };
    const { taskId: _drop, ...rest } = row as ConversationRow & { taskId?: string };
    const finalRow: ConversationRow = taskId ? row : (rest as ConversationRow);
    return [{ key, value: finalRow as unknown as Json }];
  }

  const sessionId = sessionIdOf(p, ctx);
  const taskId = normTaskId(p.taskId) ?? normTaskId(obj(p.entry).taskId);
  const key = sessionId ? `conversation/session/${sessionId}` : taskId ? `conversation/task/${taskId}` : undefined;
  if (!key) return [];
  const prev = (get(key) as ConversationRow | undefined) ?? { scope: "conversation" as const, ...(sessionId ? { sessionId } : {}), records: [] as readonly ConversationRecord[] };
  if (prev.records.some((r) => r.eventId === ctx.eventId)) return [];

  const entry = obj(p.entry);
  const decision = obj(p.criterionDecision);
  const record: ConversationRecord = {
    id: ctx.eventId,
    eventId: ctx.eventId,
    eventType,
    cls: classified.cls,
    salience: classified.salience,
    standingClass: classified.standingClass,
    ...(classified.historical ? { historical: true } : {}),
    ...(ctx.position !== undefined ? { position: ctx.position } : {}),
    ...(ctx.recordedAt ? { recordedAt: ctx.recordedAt } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(normCriterionId(p.criterionId) ?? normCriterionId(entry.criterionId) ? { criterionId: normCriterionId(p.criterionId) ?? normCriterionId(entry.criterionId) } : {}),
    ...(str(p.operationId) ?? str(p.decisionId) ? { operationId: str(p.operationId) ?? str(p.decisionId) } : {}),
    ...(str(p.attemptId) ? { attemptId: str(p.attemptId) } : {}),
    ...(str(p.invocationId) ? { invocationId: str(p.invocationId) } : {}),
    ...(str(p.observationId) ?? str(obj(p.sxr).observationId) ? { observationId: str(p.observationId) ?? str(obj(p.sxr).observationId) } : {}),
    ...(str(p.toolCallId) ? { toolCallId: str(p.toolCallId) } : {}),
    ...(ctx.runId ?? str(p.runId) ? { runId: ctx.runId ?? str(p.runId) } : {}),
    ...(str(obj(metadata as Record<string, unknown>).capability) ?? str(p.capability) ? { capability: str(obj(metadata as Record<string, unknown>).capability) ?? str(p.capability) } : {}),
    ...(str(p.status) ?? str(obj(p.sxr).status) ? { status: str(p.status) ?? str(obj(p.sxr).status) } : {}),
    ...(str(decision.outcome) ?? str(p.outcome) ? { outcome: str(decision.outcome) ?? str(p.outcome) } : {}),
    ...(str(p.criterionBasis) ? { criterionBasis: str(p.criterionBasis) } : {}),
    ...(p.final === true ? { final: true } : {}),
    ...(str(p.reason) ?? str(obj(p.result).reason) ?? str(obj(p.result).unsettledReason) ? { reason: (str(p.reason) ?? str(obj(p.result).reason) ?? str(obj(p.result).unsettledReason))! } : {}),
    ...(Array.isArray(obj(p.result).reasons) && (obj(p.result).reasons as unknown[]).length > 0 ? { reasons: (obj(p.result).reasons as unknown[]).filter((r): r is string => typeof r === "string") } : {}),
    ...(str(obj(p.result).unsettledReason) ? { unsettledReason: str(obj(p.result).unsettledReason) } : {}),
    ...(typeof p.exitCode === "number" ? { exitCode: p.exitCode } : {}),
    ...(str(p.targetDigest) ? { targetDigest: str(p.targetDigest) } : {}),
    // #220 lookup attribution + allowlisted result subset (payload.result only — never raw bytes)
    ...(str(p.lookupId) ? { lookupId: str(p.lookupId) } : {}),
    ...(str(p.actorId) ? { actorId: str(p.actorId) } : {}),
    ...(str(p.showingId) ?? str(obj(p.result).showingId) ? { showingId: (str(p.showingId) ?? str(obj(p.result).showingId))! } : {}),
    ...((p.evidenceEligible ?? obj(p.result).evidenceEligible) === true ? { evidenceEligible: true } : {}),
    ...(str(obj(p.result).sxrStatus) ?? str(p.sxrStatus) ? { sxrStatus: (str(obj(p.result).sxrStatus) ?? str(p.sxrStatus))! } : {}),
    ...((p.qualified ?? obj(p.result).qualified) === true ? { qualified: true } : {}),
    ...(str(obj(p.result).receiptRef) ?? str(p.receiptRef) ? { receiptRef: (str(obj(p.result).receiptRef) ?? str(p.receiptRef))! } : {}),
    ...(str(obj(p.result).ledgerEntry) ?? str(p.ledgerEntry) ? { ledgerEntry: (str(obj(p.result).ledgerEntry) ?? str(p.ledgerEntry))! } : {}),
    ...(str(obj(p.result).revision) ?? str(obj(obj(p.ref).selector).revision) ? { revision: (str(obj(p.result).revision) ?? str(obj(obj(p.ref).selector).revision))! } : {}),
    ...(eventType === "tool.approval.decided" && typeof p.approved === "boolean" ? { approved: p.approved } : {}),
    ...(classified.exit ? { exitKind: classified.exit.kind, ...(classified.exit.reason ? { exitReason: classified.exit.reason } : {}) } : {}),
    summary: summaryOf(eventType, p, obj(metadata)),
  };
  const inserted = [...prev.records, record].sort((a, b) => {
    const pa = a.position ?? Number.POSITIVE_INFINITY;
    const pb = b.position ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) return pa - pb;
    return (a.recordedAt ?? "").localeCompare(b.recordedAt ?? "");
  });
  const records = retainConversationRecords(inserted);
  const row: ConversationRow = {
    scope: "conversation",
    ...(prev.sessionId ?? sessionId ? { sessionId: prev.sessionId ?? sessionId } : {}),
    ...((prev.taskId ?? (classified.standingClass === "authoritative" && taskId ? taskId : undefined)) ? { taskId: prev.taskId ?? (taskId as string) } : {}),
    records,
    droppedBodies: records.filter((r) => r.bodyDropped === true).length,
    ...(ctx.recordedAt ? { updatedAt: ctx.recordedAt } : prev.updatedAt ? { updatedAt: prev.updatedAt } : {}),
  };
  return [{ key, value: row as unknown as Json }];
}

/** The enforcing runner's claim path: same fold, every fact demoted to an assertion (recordOnly). */
export function recordConversation(
  eventType: string,
  payload: unknown,
  metadata: unknown,
  standing: string | undefined,
  ctx: ConversationFoldContext,
  get: Get,
): ConversationWrite[] {
  return reduceConversation(eventType, payload, metadata, standing, ctx, get, { recordOnly: true });
}

// ------------------------------------------------------------------ items for render

/** Merge task-row chronology into the bound session's records (read-time, R6): task-only
 *  events (review overrides, criterion approvals, human evidence) carry no session, so they
 *  fold under the task row; when the session is durably bound to that Task they belong in the
 *  conversation. Session records win on event-id duplicates; other Tasks never leak in. */
export function mergeConversationRecords(
  sessionRecords: readonly ConversationRecord[],
  taskRecords: readonly ConversationRecord[],
  boundTaskId: string | undefined,
): readonly ConversationRecord[] {
  const bound = normTaskId(boundTaskId);
  if (!bound) return sessionRecords;
  const seen = new Set(sessionRecords.map((r) => r.eventId));
  const extra = taskRecords.filter((r) => normTaskId(r.taskId) === bound && !seen.has(r.eventId));
  if (extra.length === 0) return sessionRecords;
  return [...sessionRecords, ...extra].sort((a, b) => (a.position ?? Number.POSITIVE_INFINITY) - (b.position ?? Number.POSITIVE_INFINITY));
}

export interface BasisIds {
  readonly attempt?: string;
  readonly invocation?: string;
  readonly observation?: string;
  readonly operation?: string;
  readonly criterion?: string;
  readonly eventId?: string;
}

/** Pick the fact/record matching the *displayed* basis: specific ids (observation, invocation,
 *  attempt) outrank operation, which outranks a criterion-only match — a criterion approval
 *  must not shadow the settlement fact the surface actually shows. */
export function pickBasisDetail<T extends { readonly attemptId?: string; readonly invocationId?: string; readonly observationId?: string; readonly operationId?: string; readonly criterionId?: string; readonly eventId?: string }>(items: readonly T[], ids: BasisIds): T | undefined {
  const staged: readonly (readonly [string | undefined, keyof T])[] = [
    [ids.observation, "observationId"],
    [ids.invocation, "invocationId"],
    [ids.attempt, "attemptId"],
    [ids.operation, "operationId"],
    [ids.criterion, "criterionId"],
    [ids.eventId, "eventId"],
  ];
  for (const [want, key] of staged) {
    if (!want) continue;
    const hit = items.find((it) => it[key] === want);
    if (hit) return hit;
  }
  return undefined;
}

export type ConversationItem =
  | { readonly kind: "record"; readonly record: ConversationRecord; readonly position?: number }
  | { readonly kind: "criterion-surface"; readonly record?: ConversationRecord; readonly envelope: SurfaceEnvelope; readonly projection: SurfaceProjection; readonly position?: number }
  | { readonly kind: "operation-surface"; readonly record: ConversationRecord; readonly envelope: SurfaceEnvelope; readonly projection: SurfaceProjection; readonly position?: number };

const itemPosition = (item: ConversationItem): number => item.position ?? item.record?.position ?? Number.POSITIVE_INFINITY;

/**
 * Merge folded records into render items (R6/R8): for a bound Task (session-task binding
 * agreeing with the record's task), each criterion's latest settlement record becomes its
 * criterion surface at that deciding fact's position — earlier settlements stay as records, so a
 * late contradicting settlement reclassifies the surface while retaining history. Unbound or
 * disagreeing sessions get operation-scope surfaces only. Criteria with no settlement record yet
 * append their (unsettled) surface at the end.
 */
export function conversationSurfaceItems(
  records: readonly ConversationRecord[],
  options: { readonly taskRow?: TaskOutcomeRow; readonly boundTaskId?: string } = {},
): readonly ConversationItem[] {
  const boundTaskId = normTaskId(options.boundTaskId);
  const sorted = [...records].sort((a, b) => (a.position ?? Number.POSITIVE_INFINITY) - (b.position ?? Number.POSITIVE_INFINITY));
  const deciding = new Map<string, ConversationRecord>();
  for (const r of sorted) {
    if (r.eventType === "workbench.settlement.recorded" && r.criterionId && boundTaskId && normTaskId(r.taskId) === boundTaskId && r.standingClass === "authoritative" && r.historical !== true) deciding.set(r.criterionId, r);
  }
  const covered = new Set<string>();
  const items: ConversationItem[] = [];
  for (const record of sorted) {
    const criterionId = record.criterionId ? normCriterionId(record.criterionId) : undefined;
    const isDeciding = criterionId !== undefined && deciding.get(criterionId) === record;
    const criterion = options.taskRow?.criteria.find((c) => (normCriterionId(c.criterionId) ?? c.criterionId) === criterionId);
    if (isDeciding && criterion && boundTaskId) {
      covered.add(criterionId!);
      items.push({
        kind: "criterion-surface",
        record,
        envelope: criterionSurface({ taskId: boundTaskId, criterion, ...(options.taskRow?.approvedCriterion ? { approvedCriterion: options.taskRow.approvedCriterion } : {}) }),
        projection: criterionSurfaceProjection(options.taskRow, criterion),
        position: record.position,
      });
    } else if (record.eventType === "workbench.settlement.recorded" && (record.historical === true || record.standingClass !== "authoritative" || !(criterionId && deciding.has(criterionId)))) {
      const operationId = record.operationId ?? record.eventId;
      const exitKind = record.exitKind ?? (record.outcome === "contradicted" ? "Contradicted" : record.outcome === "failed" ? "Failed" : record.outcome === "inconclusive" ? "Inconclusive" : undefined);
      const badge = record.standingClass === "assertion" ? "assertion" : record.historical === true ? "historical" : exitKind ? exitKind.toLowerCase() : record.status;
      items.push({
        kind: "operation-surface",
        record,
        envelope: operationSurface({ operationId, status: record.status, capability: record.capability, final: record.final, attemptId: record.attemptId, observationId: record.observationId, reason: record.reason, exitKind, exitReason: record.exitReason ?? record.reason, standingClass: record.standingClass, historical: record.historical, exitCode: record.exitCode, targetDigest: record.targetDigest }),
        projection: { surface: { label: "settlement", ...(badge ? { badge } : {}) } },
        position: record.position,
      });
    } else {
      items.push({ kind: "record", record, position: record.position });
    }
  }
  if (options.taskRow && boundTaskId) {
    for (const criterion of options.taskRow.criteria) {
      const critId = normCriterionId(criterion.criterionId) ?? criterion.criterionId;
      if (covered.has(critId)) continue;
      items.push({
        kind: "criterion-surface",
        envelope: criterionSurface({ taskId: boundTaskId, criterion, ...(options.taskRow.approvedCriterion ? { approvedCriterion: options.taskRow.approvedCriterion } : {}) }),
        projection: criterionSurfaceProjection(options.taskRow, criterion),
      });
    }
  }
  return items.sort((a, b) => itemPosition(a) - itemPosition(b));
}
