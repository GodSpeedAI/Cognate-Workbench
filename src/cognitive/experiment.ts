// Bounded candidate search as a Case affordance (not a mode). Rounds are immutable facts keyed by
// parent world, candidate world, criterion and method; the search never mutates the settled world
// and never settles. A round's result is decided against the frozen criterion's score, so changing
// the criterion starts a different comparison.
//
// #229: an experiment Task's rounds are scheduled from its frozen declaration. A round is NOT an
// attempt: a round holds one or more contained attempts (`attempts[]`), retries stay in the round,
// and the round's authoritative qualification is SEA-Forge's per-attempt criterion outcome — never
// the local label. `judgeRound` survives only as that label: a non-authoritative assertion carried
// for replay/legacy readers, explicitly marked `local-label-only` (the provenance pattern in
// `settlement/provenance.ts`). Legacy round records (no attempts, no qualification) replay with
// the label `legacy-local-label`; they never acquire SEA standing by omission.
import type { CaseProjection } from "./case.ts";
import { CGE_DIGEST_ALGORITHM, JCS_NFC_ENCODING, jcsNfcSha256 } from "./canonical.ts";
import type {
  ClaimedDigest,
  ComparisonEvidenceChain,
  ComparisonExclusion,
  ComparisonInputs,
  ExperimentDeclaration,
  RecordRef,
  SettlementReceipt,
} from "@godspeedai/cognate-runtime-bun";

export type { ComparisonEvidenceChain, ExperimentDeclaration } from "@godspeedai/cognate-runtime-bun";

export type RoundResult = "improved" | "neutral" | "regressed" | "invalid";
export type RoundDecision = "retain" | "discard" | "escalate";

/** The demotion marker every local judging output carries (#229 AC6): an assertion, never a verdict. */
export const LOCAL_LABEL_AUTHORITY = "local-label-only" as const;

/** One contained attempt inside a round. Retries append attempts; earlier attempts are immutable. */
export interface ExperimentAttempt {
  readonly attemptId: string;
  readonly runId?: string;
  readonly operationId?: string;
  readonly worldRef?: string;
  /** SEA-Forge's committed criterion decision for this attempt, when one was recorded. */
  readonly decisionId?: string;
  /** Authoritative per-attempt outcome; absent when the attempt never reached a decision. */
  readonly qualification?: "accepted" | "contradicted" | "failed" | "inconclusive";
  /** Why the attempt ended without a decision (refused/incomplete), bounded at record time. */
  readonly reason?: string;
  readonly score?: number;
  readonly baselinePassed?: boolean;
}

/** The authoritative standing of a round: SEA-Forge-derived when decided, else its recorded fate. */
export type RoundQualification =
  | "accepted" | "contradicted" | "failed" | "inconclusive"
  | "refused" | "incomplete" | "budget-exhausted"
  /** Pre-#229 records: only a local label exists, and replay must not upgrade it. */
  | "legacy-local-label";

export type RoundStatus = "completed" | "refused" | "incomplete" | "budget-exhausted";

export interface ExperimentRound {
  readonly roundId: string;
  readonly caseId: string;
  readonly parentWorldHash: string;
  readonly candidateWorldHash?: string;
  readonly criterionHash: string;
  readonly methodHash: string;
  readonly sandboxId?: string;
  readonly hypothesis: string;
  readonly operation: string;
  /** Legacy local label (see `judgeRound`); non-authoritative, retained for legacy readers/folds. */
  readonly result: RoundResult;
  readonly decision: RoundDecision;
  /** The demotion label travelling with `result`/`decision` on #229 records. */
  readonly localLabel?: { readonly result: RoundResult; readonly decision: RoundDecision; readonly authority: typeof LOCAL_LABEL_AUTHORITY };
  /** Contained attempts in execution order; absent only on legacy (#229-pre) records. */
  readonly attempts?: readonly ExperimentAttempt[];
  /** Authoritative qualification (SEA-derived when decided); absent only on legacy records. */
  readonly qualification?: RoundQualification;
  readonly status?: RoundStatus;
  /** Typed non-settlement reason (mirrors SEA `ExclusionReason` wire terms where applicable). */
  readonly exclusionReason?: "refused" | "failed" | "incomplete" | "inconclusive" | "missing_pair" | "budget_exhausted" | "ineligible";
  readonly roundIndex?: number;
  readonly declarationDigest?: string;
  readonly score?: number;
  readonly residual?: string;
  readonly startedPosition: number;
  readonly completedPosition: number;
}

/** What one contained attempt must do, addressed deterministically for restart replay (#229 R4). */
export interface ExperimentAttemptRequest {
  readonly caseId: string;
  readonly taskId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly roundId: string;
  readonly attemptIndex: number;
  /** The intervention prompt (declaration `intervention` unless overridden per invocation). */
  readonly prompt: string;
  readonly idempotencyKey: string;
}

/**
 * The outcome of one contained attempt, as the executor seam reports it. Ordinary refusals and
 * interruptions are VALUES (`refused`/`incomplete` with a reason); a throw from the executor is a
 * crash-equivalent that aborts the invocation so a restart replays the same round deterministically.
 */
export interface ExperimentAttemptOutcome {
  readonly status: "decided" | "refused" | "incomplete";
  readonly qualification?: "accepted" | "contradicted" | "failed" | "inconclusive";
  readonly attemptId?: string;
  readonly runId?: string;
  readonly operationId?: string;
  readonly worldRef?: string;
  readonly decisionId?: string;
  readonly score?: number;
  readonly baselinePassed?: boolean;
  readonly candidateWorldHash?: string;
  readonly residual?: string;
  readonly reason?: string;
}

export type ExperimentAttemptExecutor = (request: ExperimentAttemptRequest) => Promise<ExperimentAttemptOutcome>;

/** The settle seam the scheduler presents comparison evidence through (structural subset of the SDK). */
export interface ExperimentSeaForge {
  settle(operationId: string, worldRef: string, criterionEvidence?: undefined, comparisonEvidence?: ComparisonEvidenceChain): Promise<SettlementReceipt>;
}

export interface SearchEligibility { readonly available: boolean; readonly why: readonly string[]; readonly blockedBy: readonly string[] }
export function searchEligibility(
  c: Pick<CaseProjection, "criterionHash" | "baseWorldHash">,
  env: { readonly candidateExecutionAvailable: boolean; readonly observerDiscriminates: boolean; readonly failuresDisposable: boolean; readonly roundsAffordable: number; readonly boundedScope: boolean },
): SearchEligibility {
  const blockedBy: string[] = [];
  if (!c.criterionHash) blockedBy.push("no frozen criterion");
  if (!c.baseWorldHash) blockedBy.push("no settled baseline");
  if (!env.candidateExecutionAvailable) blockedBy.push("no isolated candidate execution");
  if (!env.observerDiscriminates) blockedBy.push("no protected observer capable of discriminating improvement");
  if (!env.failuresDisposable) blockedBy.push("failed candidates are not disposable");
  if (env.roundsAffordable < 1) blockedBy.push("budget supports no rounds");
  if (!env.boundedScope) blockedBy.push("search scope is unbounded");
  return blockedBy.length === 0
    ? { available: true, blockedBy, why: ["criterion frozen", "candidate worlds isolated", "observer available", `budget supports ${env.roundsAffordable} rounds`, "failures disposable"] }
    : { available: false, why: [], blockedBy };
}

/**
 * Result of one round against the best score so far (higher is better). `valid` is false on observer/execution failure or invariant violation.
 *
 * DEMOTED (#229 AC6): this decides nothing. It produces the local label a round carries for
 * replay and legacy folds; settlement standing comes from SEA-Forge's criterion/comparison
 * records only.
 */
export function judgeRound(valid: boolean, score: number | undefined, best: number | undefined, epsilon = 0): { result: RoundResult; decision: RoundDecision } {
  if (!valid || score === undefined) return { result: "invalid", decision: "escalate" };
  if (best === undefined || score > best + epsilon) return { result: "improved", decision: "retain" };
  if (score < best - epsilon) return { result: "regressed", decision: "discard" };
  return { result: "neutral", decision: "discard" };
}

export interface SearchState { readonly bestRound?: ExperimentRound; readonly rounds: readonly ExperimentRound[]; readonly discarded: readonly string[] }
export function foldSearch(rounds: readonly ExperimentRound[]): SearchState {
  const ordered = [...rounds].sort((a, b) => a.completedPosition - b.completedPosition);
  let best: ExperimentRound | undefined;
  for (const r of ordered) if (r.decision === "retain" && (best === undefined || (r.score ?? -Infinity) > (best.score ?? -Infinity))) best = r;
  return { ...(best ? { bestRound: best } : {}), rounds: ordered, discarded: ordered.filter((r) => r.decision === "discard" && r.candidateWorldHash).map((r) => r.candidateWorldHash!) };
}

// ---- #229 declaration scheduling (event-fold derived; no stored cursor) ---------------------------

/** SEA-Forge's frozen declaration record version (`EXPERIMENT_DECLARATION_VERSION`). */
export const EXPERIMENT_DECLARATION_VERSION = "cge.experiment-declaration.v1";

/** Deterministic round identity (R4): restart and retry replay the same round, never a duplicate. */
export function roundIdFor(comparisonIdentity: string, index: number): string {
  return `${comparisonIdentity}#${index}`;
}

const requireRef = (name: string, ref: RecordRef | undefined): void => {
  if (!ref || !ref.owner.trim() || !ref.kind.trim() || !ref.identity.trim() || !ref.revision.trim()) {
    throw new Error(`experiment declaration invalid: ${name} must be a complete record reference`);
  }
};
const requireText = (name: string, value: string | undefined): void => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`experiment declaration invalid: ${name} must not be empty`);
};

/**
 * Validate a declaration exactly as SEA-Forge's freeze does (bounded repeats/budget, non-empty
 * allocation — freeze-only per R5, no interleaving semantics in this slice — and a rule from the
 * closed six-rule set with in-scope parameters). A defect refuses; nothing is defaulted.
 */
export function validateExperimentDeclaration(d: ExperimentDeclaration): void {
  if (d.version !== EXPERIMENT_DECLARATION_VERSION) throw new Error(`experiment declaration invalid: unsupported version ${d.version}, expected ${EXPERIMENT_DECLARATION_VERSION}`);
  requireRef("comparison", d.comparison);
  requireRef("task", d.task);
  requireRef("contract", d.contract);
  requireText("baseline", d.baseline);
  requireText("intervention", d.intervention);
  requireText("scoring_command", d.scoring_command);
  requireText("allocation", d.allocation);
  requireText("eligibility", d.eligibility);
  requireText("observable_property", d.observable_property);
  requireText("independent_unit", d.independent_unit);
  if (!Array.isArray(d.comparison_conditions) || d.comparison_conditions.length === 0 || d.comparison_conditions.some((c) => !c.trim())) {
    throw new Error("experiment declaration invalid: comparison_conditions must not be empty");
  }
  if (!Number.isInteger(d.repeats) || d.repeats < 1 || d.repeats > 100) throw new Error(`experiment declaration invalid: repeats must be 1..=100, got ${d.repeats}`);
  if (!Number.isInteger(d.budget) || d.budget < 1 || d.budget > 1_000_000) throw new Error(`experiment declaration invalid: budget must be 1..=1000000, got ${d.budget}`);
  const rule = d.rule;
  const finiteIn = (name: string, v: number, lo: number, hi: number, loInc: boolean, hiInc: boolean) => {
    const okBelow = hiInc ? v <= hi : v < hi;
    const okAbove = loInc ? v >= lo : v > lo;
    if (!Number.isFinite(v) || !okAbove || !okBelow) throw new Error(`experiment declaration invalid: rule ${name} out of scope`);
  };
  switch (rule.rule) {
    case "paired_noninferiority":
      finiteIn("margin", rule.margin, 0, 1, false, true);
      finiteIn("level", rule.level, 0.5, 1, false, false);
      if (!Number.isInteger(rule.resamples) || rule.resamples < 1 || rule.resamples > 1_000_000) throw new Error("experiment declaration invalid: rule resamples out of scope");
      if (!Number.isInteger(rule.min_tasks) || rule.min_tasks < 1 || rule.min_tasks > 1_000_000) throw new Error("experiment declaration invalid: rule min_tasks out of scope");
      break;
    case "static_ratio":
      finiteIn("max", rule.max, 0, 1, false, true);
      break;
    case "regression_majority":
      if (!Number.isInteger(rule.repeats) || rule.repeats < 1 || rule.repeats > 100) throw new Error("experiment declaration invalid: rule repeats out of scope");
      if (!Number.isInteger(rule.min_passes) || rule.min_passes < 1 || rule.min_passes > rule.repeats) throw new Error("experiment declaration invalid: rule min_passes out of scope");
      break;
    case "reference_match":
      if (!/^[0-9a-f]{64}$/.test(rule.source_sha256)) throw new Error("experiment declaration invalid: rule source_sha256 must be 64 lowercase hex digits");
      break;
    case "fields_present":
      if (!Array.isArray(rule.required) || rule.required.length === 0 || rule.required.some((f) => !f.trim())) throw new Error("experiment declaration invalid: rule required fields must not be empty");
      break;
    case "human_judgment":
      if (!rule.reviewer.trim()) throw new Error("experiment declaration invalid: rule reviewer must not be empty");
      break;
    default:
      throw new Error(`experiment declaration invalid: unknown rule ${(rule as { rule: string }).rule}`);
  }
}

/** The pinned digest of exactly these declaration bytes (SEA `ExperimentDeclaration::digest`). */
export function declarationClaimedDigest(d: ExperimentDeclaration): ClaimedDigest {
  return {
    algorithm: CGE_DIGEST_ALGORITHM,
    encoding: JCS_NFC_ENCODING,
    sha256: jcsNfcSha256(d),
    source: { owner: "sea-forge", kind: "experiment_declaration", identity: d.comparison.identity, revision: d.comparison.revision },
  };
}

/** A round's authoritative qualification; legacy records report their label standing, never SEA's. */
export function roundQualificationOf(round: ExperimentRound): RoundQualification {
  if (round.qualification) return round.qualification;
  if (!round.attempts) return "legacy-local-label";
  const decided = [...round.attempts].reverse().find((a) => a.qualification)?.qualification;
  if (decided) return decided;
  return round.status === "budget-exhausted" ? "budget-exhausted" : round.status === "refused" ? "refused" : "incomplete";
}

export function attemptsUsedOf(rounds: readonly ExperimentRound[]): number {
  return rounds.reduce((n, r) => n + (r.attempts?.length ?? 0), 0);
}

/** Linkage to committed criterion decisions; rounds without one cannot link (SEA resolves first). */
export function comparisonLineage(rounds: readonly ExperimentRound[]): RecordRef[] {
  const refs: RecordRef[] = [];
  for (const round of rounds) {
    for (const attempt of round.attempts ?? []) {
      if (attempt.decisionId) refs.push({ owner: "sea-forge", kind: "criterion_decision", identity: attempt.decisionId, revision: attempt.attemptId });
    }
  }
  return refs;
}

const EXCLUSION_FOR: Readonly<Partial<Record<RoundQualification, ComparisonExclusion["reason"]>>> = {
  refused: "refused",
  failed: "failed",
  incomplete: "incomplete",
  inconclusive: "inconclusive",
  "budget-exhausted": "budget_exhausted",
  "legacy-local-label": "inconclusive",
};

/** Every non-accepted round is an exclusion with its reason — recorded, never silently dropped. */
export function comparisonExclusions(d: ExperimentDeclaration, rounds: readonly ExperimentRound[]): ComparisonExclusion[] {
  const out: ComparisonExclusion[] = [];
  for (const round of rounds) {
    const q = roundQualificationOf(round);
    const reason = EXCLUSION_FOR[q];
    if (!reason) continue;
    const detail = round.attempts?.at(-1)?.reason ?? (q === "legacy-local-label" ? "legacy local-label round has no SEA standing" : q);
    out.push({ opportunity: round.roundId, unit: d.independent_unit, reason, detail: detail.slice(0, 600) });
  }
  return out;
}

/**
 * Derive the rule inputs from recorded rounds. SEA-Forge's frozen rule is the only judge; this
 * mapping is mechanical: accepted rounds pass, decided-against rounds fail, undecided rounds are
 * missing (`null`), and exclusions above carry why. Shapes the governed attempt channel cannot
 * supply (reference/fields/human documents) present as missing and SEA resolves them unresolved.
 */
export function buildComparisonInputs(d: ExperimentDeclaration, rounds: readonly ExperimentRound[], opts: { readonly baselineScore?: number } = {}): ComparisonInputs {
  const passed = (r: ExperimentRound): boolean | null => {
    const q = roundQualificationOf(r);
    return q === "accepted" ? true : q === "contradicted" || q === "failed" ? false : null;
  };
  switch (d.rule.rule) {
    case "paired_noninferiority":
      return { kind: "paired", pairs: rounds.map((r) => ({ task_id: r.roundId, baseline_passed: r.attempts?.at(-1)?.baselinePassed ?? null, candidate_passed: passed(r) })) };
    case "static_ratio":
      return { kind: "static", baseline: opts.baselineScore ?? null, candidate: rounds.at(-1)?.score ?? null };
    case "regression_majority":
      return { kind: "regression", tasks: rounds.length === 0 ? [] : [{ task_id: d.task.identity, passes: rounds.filter((r) => roundQualificationOf(r) === "accepted").length, repeats: rounds.length }] };
    case "reference_match":
      return { kind: "reference", quote: null, document_utf8: null };
    case "fields_present":
      return { kind: "fields", document: null };
    case "human_judgment":
      return { kind: "human", judgment: null };
  }
}

export interface ComparisonProjection {
  readonly kind: "settlement" | "refused";
  readonly settlementId?: string;
  readonly outcome?: string;
  readonly decision?: unknown;
  readonly eligible?: boolean;
  readonly counts?: { readonly lineage: number; readonly exclusionsByReason: Readonly<Record<string, number>>; readonly unresolved: readonly string[] };
  /** Report metrics ride SEA's settlement record/ledger, not the wire receipt projection this
   *  slice records (R1/R3): honestly unavailable here, never fabricated from local data. */
  readonly uncertainty: null;
  readonly reason?: string;
}

/** Fold a recorded comparison payload into the status projection (counts from the SEA response only). */
export function comparisonProjection(recorded: Record<string, unknown> | undefined): ComparisonProjection | undefined {
  if (!recorded) return undefined;
  if (recorded.kind === "refused") return { kind: "refused", uncertainty: null, reason: String(recorded.reason ?? "comparison settlement refused") };
  const s = (recorded.settlement ?? {}) as Record<string, unknown>;
  const exclusions = Array.isArray(s.exclusions) ? (s.exclusions as { reason?: string }[]) : [];
  const exclusionsByReason: Record<string, number> = {};
  for (const e of exclusions) if (typeof e.reason === "string") exclusionsByReason[e.reason] = (exclusionsByReason[e.reason] ?? 0) + 1;
  return {
    kind: "settlement",
    settlementId: typeof s.settlement_id === "string" ? s.settlement_id : undefined,
    outcome: typeof s.outcome === "string" ? s.outcome : undefined,
    decision: s.decision,
    eligible: typeof s.eligible === "boolean" ? s.eligible : undefined,
    uncertainty: null,
    counts: {
      lineage: Array.isArray(s.lineage) ? s.lineage.length : 0,
      exclusionsByReason,
      unresolved: Array.isArray(s.unresolved) ? s.unresolved.filter((u): u is string => typeof u === "string") : [],
    },
  } as ComparisonProjection;
}
