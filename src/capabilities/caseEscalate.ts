// `case.escalate` (SEA-Forge#145, rulings R1-R8): the operator escalates a case to a governed
// gauntlet run under a per-case token ceiling. The WB billing CAS ledger is the reservation (no
// second escrow, no new counter): a `case-gauntlet` reservation states the clamped ceiling before
// anything spawns, concurrent `rlm.invoke` children fold the same ledger into their remaining
// computation, and the gauntlet checkpoint readback settles the reservation at actual tokens —
// or the full clamp books as reconciled-unknown when the run crashes or its checkpoint cannot
// be read (fail closed, never released). Accepting is asynchronous: the unary call validates,
// reserves, spawns through the gauntlet runner seam and returns at once; a background tracker
// (and a restart sweep) reconciles from the checkpoint. The clamp lands in a generated per-run
// gauntlet config override. The gauntlet outcome is recorded as evidence only and never decides
// anything in this host.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Json } from "@godspeedai/cognate-events";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { AssignmentService, Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_COGNITIVE } from "../agents/agentCognitive.ts";
import { assignmentControls } from "../assignments/assignmentBinding.ts";
import { CASE_EVENTS } from "../cognitive/case.ts";
import { criterionIntact, type FrozenCriterion } from "../cognitive/criterion.ts";
import {
  caseGauntletTokensForCase, gauntletBookedForAssignment, markReconciledUnknown, readBillingState,
  readSpendingCeilings, releaseModelCall, reserveModelCall, settleModelCall,
  type BillingPrices,
} from "../experts/billing.ts";
import { ModelBudgetError, priorModelConsumption, type ExpertModelBudget } from "../experts/economics.ts";
import type { ExpertsService } from "../experts/service.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";
import { runInContainedLease } from "./containedRunContext.ts";
import type { ContainedStdioSpawnPort, ExitRecord } from "./containedStdioPort.ts";

export const CASE_ESCALATE_CAPABILITY = "case.escalate";
export const CASE_ESCALATION_ACCEPTED = "case.escalation.accepted";
export const CASE_ESCALATION_RECORDED = "case.escalation.recorded";

const DEFAULT_POLL_MS = 5_000;
const DEFAULT_TRACK_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const asRecord = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The seam a gauntlet run crosses. Production default is the contained-port runner below;
 * tests inject a fake that writes checkpoint JSON exactly where a real run's readback lands. */
export interface GauntletSpawnRequest {
  readonly reservationId: string;
  readonly caseId: string;
  readonly workspacePath: string;
  readonly configPath: string;
  readonly intent: string;
  readonly clampTokens: number;
  readonly leaseRunId: string;
}
export interface GauntletReadRequest {
  readonly reservationId: string;
  readonly caseId: string;
  readonly workspacePath: string;
  readonly configPath: string;
  readonly spawnId?: string;
  readonly gauntletRunId?: string;
}
export type GauntletSpend =
  | { readonly state: "running"; readonly gauntletRunId?: string }
  | { readonly state: "terminal"; readonly outcome: "ok" | "failed"; readonly tokens?: number; readonly costUsd?: number | null; readonly gauntletRunId?: string; readonly reason?: string }
  | { readonly state: "unreadable"; readonly reason?: string };

export interface GauntletRunner {
  /** Optional synchronous dry-run preflight (the read-only exception to async completion). */
  preflight?(request: { readonly caseId: string; readonly workspacePath: string }): Promise<unknown>;
  spawn(request: GauntletSpawnRequest): Promise<{ readonly spawnId?: string; readonly gauntletRunId?: string }>;
  readSpend(request: GauntletReadRequest): Promise<GauntletSpend>;
}

/** Gauntlet reference digest normalization, reproduced from gauntlet-app
 * `reference/normalize.rs`: invalid UTF-8 is an error upstream (callers read text), CRLF and
 * lone CR fold to LF, trailing blank lines collapse to exactly one trailing LF (empty stays
 * empty), nothing else folds. The digest is SHA-256 hex over the normalized bytes. */
export function gauntletReferenceDigest(textValue: string): string {
  const folded = textValue.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = folded.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const normalized = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  return createHash("sha256").update(normalized).digest("hex");
}

export interface GauntletReferenceFacts {
  readonly answerKeyDigest: string;
  readonly manifestDigest?: string;
  readonly unitCount: number;
  readonly lockDigest: string;
}

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const AK_FIELD = /^(claim|verify_by|blast_radius|authority|evidence_required):/;

/** Local read-only preflight over the Gauntlet-native frozen reference in the case workspace
 * (R3): the lock JSON's digests must match the normalized digests of the artifacts on disk and
 * the answer key must carry typed AK-NNN units. WB's own criterion is binding evidence only;
 * no WB->gauntlet projection is invented. Any mismatch refuses before reservation or spawn. */
export async function verifyGauntletReference(workspacePath: string): Promise<GauntletReferenceFacts> {
  const lockPath = join(workspacePath, ".gauntlet", "reference.lock");
  let lockText: string;
  try {
    lockText = await readFile(lockPath, "utf8");
  } catch {
    throw new Error(`case.escalate refused: gauntlet reference lock is missing or unreadable at ${lockPath}; freeze the case reference with gauntlet first`);
  }
  let lock: Record<string, unknown>;
  try {
    lock = JSON.parse(lockText) as Record<string, unknown>;
  } catch {
    throw new Error("case.escalate refused: gauntlet reference lock is not valid JSON");
  }
  const answerKeyPath = lock.answer_key_path;
  const answerKeyDigest = lock.answer_key_digest;
  if (!text(answerKeyPath) || typeof answerKeyDigest !== "string" || !SHA256_DIGEST.test(answerKeyDigest)) {
    throw new Error("case.escalate refused: gauntlet reference lock lacks a valid sha256 answer_key_digest");
  }
  const hasManifestPath = lock.manifest_path !== undefined;
  const hasManifestDigest = lock.manifest_digest !== undefined;
  if (hasManifestPath !== hasManifestDigest || (hasManifestPath && (!text(lock.manifest_path) || typeof lock.manifest_digest !== "string" || !SHA256_DIGEST.test(lock.manifest_digest)))) {
    throw new Error("case.escalate refused: gauntlet reference lock carries a malformed manifest digest pair");
  }
  let answerKey: string;
  try {
    answerKey = await readFile(join(workspacePath, answerKeyPath), "utf8");
  } catch {
    throw new Error(`case.escalate refused: frozen gauntlet answer key is missing at ${join(workspacePath, answerKeyPath)}`);
  }
  const currentAnswerKey = `sha256:${gauntletReferenceDigest(answerKey)}`;
  if (currentAnswerKey !== answerKeyDigest) {
    throw new Error(`case.escalate refused: gauntlet reference answer key MUTATED against its lock (frozen ${answerKeyDigest}, current ${currentAnswerKey})`);
  }
  const units = answerKey.split(/^## AK-\d{3,}\s*$/m).slice(1);
  if (units.length === 0) throw new Error("case.escalate refused: gauntlet answer key carries no typed AK-NNN units");
  for (const [index, unit] of units.entries()) {
    const missing = ["claim", "verify_by", "blast_radius", "authority", "evidence_required"].filter(
      (field) => !unit.split("\n").some((line) => line.startsWith(`${field}:`) && AK_FIELD.test(line)),
    );
    if (missing.length > 0) throw new Error(`case.escalate refused: gauntlet answer key unit AK-${String(index + 1).padStart(3, "0")} lacks typed fields: ${missing.join(", ")}`);
  }
  let manifestDigest: string | undefined;
  if (hasManifestPath) {
    let manifest: string;
    try {
      manifest = await readFile(join(workspacePath, lock.manifest_path as string), "utf8");
    } catch {
      throw new Error(`case.escalate refused: frozen gauntlet reference manifest is missing at ${join(workspacePath, lock.manifest_path as string)}`);
    }
    manifestDigest = lock.manifest_digest as string;
    const currentManifest = `sha256:${gauntletReferenceDigest(manifest)}`;
    if (currentManifest !== manifestDigest) {
      throw new Error(`case.escalate refused: gauntlet reference manifest MUTATED against its lock (frozen ${manifestDigest}, current ${currentManifest})`);
    }
  }
  return {
    answerKeyDigest,
    ...(manifestDigest ? { manifestDigest } : {}),
    unitCount: units.length,
    lockDigest: `sha256:${createHash("sha256").update(lockText).digest("hex")}`,
  };
}

/** Render the per-run gauntlet config (R7): the workspace GAUNTLET.md frontmatter with the
 * budget clamped. There is no gauntlet CLI budget flag, so the generated config override is
 * the clamp seam. Line-based on purpose: the budget block is flat scalars at one indent. */
export function renderClampedGauntletConfig(source: string, clamp: { readonly maxTokens: number; readonly maxCostUsd?: number }): string {
  const lines = source.split("\n");
  if (lines[0]?.trim() !== "---") throw new Error("case.escalate refused: workspace GAUNTLET.md carries no YAML frontmatter to clamp");
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (close < 0) throw new Error("case.escalate refused: workspace GAUNTLET.md frontmatter is unterminated");
  let inBudget = false;
  let sawTokens = false;
  let sawCost = clamp.maxCostUsd === undefined;
  let budgetLine = -1;
  const out = [...lines];
  for (let i = 1; i < close; i += 1) {
    const line = out[i]!;
    if (!/^\s/.test(line)) {
      inBudget = /^budget:\s*$/.test(line);
      if (inBudget) budgetLine = i;
      continue;
    }
    if (!inBudget) continue;
    const indent = line.match(/^\s*/)?.[0] ?? "  ";
    if (/^\s+max_tokens:/.test(line)) { out[i] = `${indent}max_tokens: ${clamp.maxTokens}`; sawTokens = true; }
    if (clamp.maxCostUsd !== undefined && /^\s+max_cost_usd:/.test(line)) { out[i] = `${indent}max_cost_usd: ${clamp.maxCostUsd}`; sawCost = true; }
  }
  if (budgetLine < 0) throw new Error("case.escalate refused: workspace GAUNTLET.md frontmatter carries no budget block to clamp");
  const inserted: string[] = [];
  if (!sawTokens) inserted.push(`  max_tokens: ${clamp.maxTokens}`);
  if (!sawCost && clamp.maxCostUsd !== undefined) inserted.push(`  max_cost_usd: ${clamp.maxCostUsd}`);
  if (inserted.length > 0) out.splice(budgetLine + 1, 0, ...inserted);
  return out.join("\n");
}

export function generatedGauntletConfigPath(workspacePath: string, reservationId: string): string {
  return join(workspacePath, ".gauntlet-wb", reservationId, "GAUNTLET.md");
}

function findBudgetSpent(value: unknown, depth = 0): { tokens?: unknown; costUsd?: unknown } | undefined {
  if (depth > 6 || !value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) { const found = findBudgetSpent(item, depth + 1); if (found) return found; }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const spent = record.budget_spent ?? record.budgetSpent;
  if (spent && typeof spent === "object") {
    const s = spent as Record<string, unknown>;
    return { tokens: s.tokens ?? s.totalTokens ?? s.total_tokens, costUsd: s.cost_usd ?? s.costUsd ?? s.cost };
  }
  for (const item of Object.values(record)) { const found = findBudgetSpent(item, depth + 1); if (found) return found; }
  return undefined;
}

/** Production runner: spawn `gauntlet run` through the host contained port. The billing
 * reservation is the admission for this spawn (the caller holds it before spawn is reached);
 * the port's own authority decision still gates the launch. Fail-closed by construction: an
 * unpinned binary, no authority decision, or a sandbox that refuses the plan all refuse before
 * any gauntlet process starts, and the caller releases the reservation as provably no-dispatch.
 * Spend readback parses the run's printed JSON report for `budget_spent`. */
export function containedGauntletRunner(options: { readonly port: ContainedStdioSpawnPort; readonly binaryPath: string }): GauntletRunner {
  const live = new Map<string, { readonly lines: string[]; exit?: ExitRecord }>();
  return {
    async spawn(request) {
      const spec = {
        argv: [options.binaryPath, "run", "--config", request.configPath, request.intent],
        cwd: request.workspacePath,
        env: {},
        restrictions: { filesystem: [request.workspacePath], subprocess: true },
      };
      const { id } = await runInContainedLease({ runId: request.leaseRunId, reach: "none" }, () =>
        options.port.spawn(spec, { intentId: `case-escalate:${request.reservationId}`, runId: request.leaseRunId }));
      const entry: { lines: string[]; exit?: ExitRecord } = { lines: [] };
      live.set(id, entry);
      void options.port.exited(id).then((exit) => { entry.exit = exit; }, () => { entry.exit = undefined; });
      void options.port.readLines(id, (line) => entry.lines.push(line)).catch(() => undefined);
      return { spawnId: id };
    },
    async readSpend(request) {
      const entry = request.spawnId ? live.get(request.spawnId) : undefined;
      if (!entry) return { state: "unreadable", reason: "contained gauntlet spawn is unknown to this process; its checkpoint cannot be read" };
      if (!entry.exit) return { state: "running", gauntletRunId: request.gauntletRunId };
      if (entry.exit.reason !== "exited" || entry.exit.exitCode !== 0) {
        return { state: "terminal", outcome: "failed", gauntletRunId: request.gauntletRunId, reason: `gauntlet exited ${entry.exit.reason} (code ${String(entry.exit.exitCode)}): ${entry.exit.stderr.slice(0, 300)}` };
      }
      for (const line of entry.lines) {
        try {
          const found = findBudgetSpent(JSON.parse(line) as unknown);
          if (!found) continue;
          const tokens = found.tokens;
          if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) continue;
          const cost = found.costUsd;
          return { state: "terminal", outcome: "ok", tokens, costUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : null, gauntletRunId: request.gauntletRunId };
        } catch { /* not a JSON line; keep scanning */ }
      }
      return { state: "unreadable", reason: "gauntlet exited without a parseable budget_spent report" };
    },
  };
}

export interface CaseEscalateOptions {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  /** The one local operator; assignment spend is recorded as the operator (its only authorized caller). */
  readonly operatorCaller: Caller;
  readonly getAssignments?: () => AssignmentService;
  /** Parent Expert Assignment derivation (R6). Absent: only the explicit-ceiling path exists. */
  readonly getExperts?: () => ExpertsService;
  /** The gauntlet runner seam. Absent: escalate refuses `spawn-port-unavailable` before reserving. */
  readonly runner?: GauntletRunner;
  readonly pollMs?: number;
  readonly trackTimeoutMs?: number;
  /** Restart sweep on activate. Defaults true; host tests that capture handlers pass false. */
  readonly sweepOnActivate?: boolean;
  readonly semanticRef?: SemanticRef;
}

interface ParentFacts {
  readonly assignmentId: string;
  readonly runId: string | null;
  readonly attempt: number | null;
  readonly budget?: ExpertModelBudget;
  readonly priorTokens: number;
  readonly priorCostUsd: number | null;
}

interface EscalationMeta {
  readonly reservationId: string;
  readonly caseId: string;
  readonly workspacePath: string;
  readonly configPath: string;
  readonly spawnId?: string;
  readonly gauntletRunId?: string;
  readonly assignmentId: string | null;
  readonly runId: string | null;
  readonly clampTokens: number;
  readonly criterionHash: string;
  readonly referenceLockDigest: string;
}

interface ScannedEvent { readonly eventType: string; readonly payload: Record<string, unknown> }

export function caseEscalateComponent(options: CaseEscalateOptions): Component {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const trackTimeoutMs = options.trackTimeoutMs ?? DEFAULT_TRACK_TIMEOUT_MS;
  const tracking = new Set<string>();

  async function waitDone(service: RuntimeService, runId: string): Promise<void> {
    for (let i = 0; i < 400; i += 1) {
      const run = await service.getRun(options.systemCaller, { runId });
      if (run.status === "completed") return;
      if (run.status === "failed" || run.status === "cancelled") throw new Error(`case.escalate record failed: run ${runId} ${run.status}`);
      await sleep(15);
    }
    throw new Error(`case.escalate record timed out: ${runId}`);
  }

  async function record(eventType: string, payload: Record<string, unknown>): Promise<void> {
    const service = options.getService();
    const { runId } = await service.startRun(options.systemCaller, {
      agent: AGENT_COGNITIVE,
      input: { eventType, payload } as unknown as Json,
      idempotencyKey: `case-escalate-record:${eventType}:${String(payload.reservationId)}:${String(payload.outcome ?? "accepted")}`,
    });
    await waitDone(service, runId);
  }

  async function scanEvents(service: RuntimeService): Promise<ScannedEvent[]> {
    const out: ScannedEvent[] = [];
    for await (const event of service.events(options.systemCaller, {})) {
      out.push({ eventType: event.eventType, payload: (event.payload ?? {}) as Record<string, unknown> });
    }
    return out;
  }

  async function deriveParent(input: { readonly assignmentId?: string; readonly runId?: string }, tenant: string): Promise<ParentFacts | undefined> {
    if (!input.assignmentId && !input.runId) return undefined;
    const experts = options.getExperts?.();
    if (!experts) throw new Error("case.escalate refused: a parent assignment was named but this host cannot resolve Expert Assignment budgets; the ceiling is unverifiable");
    let assignment;
    try {
      const state = await experts.state(tenant);
      assignment = input.assignmentId
        ? state.assignments[input.assignmentId]
        : Object.values(state.assignments).find((candidate) => candidate.runId === input.runId);
    } catch (error) {
      throw new Error(`case.escalate refused: the parent Expert Assignment budget cannot be verified (${error instanceof Error ? error.message : String(error)})`);
    }
    if (!assignment) {
      throw new Error(`case.escalate refused: parent assignment ${input.assignmentId ?? input.runId} is not a registered Expert Assignment; its budget cannot be verified`);
    }
    const runId = assignment.runId ?? input.runId ?? null;
    const budget = assignment.execution.budget;
    let priorTokens = 0;
    let priorCostUsd: number | null = budget?.prices ? 0 : null;
    if (budget && runId) {
      const events = [];
      for await (const event of experts.service.events(experts.caller(tenant), { runId })) events.push(event);
      try {
        const prior = priorModelConsumption(events, budget);
        priorTokens = prior.tokens;
        priorCostUsd = prior.costUsd;
      } catch (error) {
        if (error instanceof ModelBudgetError) throw new Error(`case.escalate refused: ${error.message}`);
        throw error;
      }
    }
    return { assignmentId: assignment.id, runId, attempt: assignment.attempt, ...(budget ? { budget } : {}), priorTokens, priorCostUsd };
  }

  async function recordAssignmentSpend(meta: EscalationMeta, amount: number | "unknown"): Promise<string> {
    if (!meta.runId || !options.getAssignments) return "skipped";
    try {
      await assignmentControls(options.getAssignments(), options.operatorCaller)
        .spend(meta.runId, "money", amount, `case-gauntlet:${meta.reservationId}`);
      return "recorded";
    } catch (error) {
      return `failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async function finishSettled(meta: EscalationMeta, spend: Extract<GauntletSpend, { state: "terminal" }>): Promise<void> {
    const service = options.getService();
    const tokens = spend.tokens!;
    await settleModelCall(service, options.systemCaller, meta.reservationId, { inputTokens: 0, outputTokens: tokens, source: "provider" },
      `gauntlet checkpoint budget_spent readback (${tokens} tokens)`);
    const costUsd = spend.costUsd ?? null;
    const assignmentSpend = await recordAssignmentSpend(meta, costUsd ?? "unknown");
    await record(CASE_ESCALATION_RECORDED, {
      caseId: meta.caseId, reservationId: meta.reservationId, outcome: "settled",
      tokensSpent: tokens, costUsd, clampTokens: meta.clampTokens,
      gauntletRunId: spend.gauntletRunId ?? meta.gauntletRunId ?? null,
      criterionHash: meta.criterionHash, referenceLockDigest: meta.referenceLockDigest,
      assignmentId: meta.assignmentId, runId: meta.runId, assignmentSpend,
    });
  }

  async function finishUnknown(meta: EscalationMeta, cause: string): Promise<void> {
    const service = options.getService();
    await markReconciledUnknown(service, options.systemCaller, meta.reservationId, cause);
    const assignmentSpend = await recordAssignmentSpend(meta, "unknown");
    await record(CASE_ESCALATION_RECORDED, {
      caseId: meta.caseId, reservationId: meta.reservationId, outcome: "reconciled-unknown",
      tokensSpent: meta.clampTokens, costUsd: null, clampTokens: meta.clampTokens,
      gauntletRunId: meta.gauntletRunId ?? null, cause,
      criterionHash: meta.criterionHash, referenceLockDigest: meta.referenceLockDigest,
      assignmentId: meta.assignmentId, runId: meta.runId, assignmentSpend,
    });
  }

  /** Reconcile one spawned escalation from checkpoint readbacks until terminal. Any unreadable
   * or failed terminal state books the full clamp unknown; a still-running gauntlet is polled
   * (bounded by the track timeout, after which it books unknown rather than waiting forever). */
  async function track(meta: EscalationMeta): Promise<void> {
    if (tracking.has(meta.reservationId)) return;
    tracking.add(meta.reservationId);
    try {
      const runner = options.runner;
      if (!runner) return;
      let current: EscalationMeta = meta;
      const deadline = Date.now() + trackTimeoutMs;
      for (;;) {
        let spend: GauntletSpend;
        try {
          spend = await runner.readSpend({
            reservationId: current.reservationId, caseId: current.caseId,
            workspacePath: current.workspacePath, configPath: current.configPath,
            spawnId: current.spawnId, gauntletRunId: current.gauntletRunId,
          });
        } catch (error) {
          spend = { state: "unreadable", reason: error instanceof Error ? error.message : String(error) };
        }
        if (spend.state === "running") {
          if (spend.gauntletRunId && spend.gauntletRunId !== current.gauntletRunId) current = { ...current, gauntletRunId: spend.gauntletRunId };
          if (Date.now() >= deadline) {
            await finishUnknown(current, `gauntlet tracking timed out after ${trackTimeoutMs}ms with no terminal checkpoint; booked at the full clamp`);
            return;
          }
          await sleep(pollMs);
          continue;
        }
        if (spend.state === "terminal" && spend.outcome === "ok" && typeof spend.tokens === "number" && Number.isSafeInteger(spend.tokens) && spend.tokens >= 0) {
          await finishSettled(current, spend);
          return;
        }
        const cause = spend.state === "terminal"
          ? `gauntlet run failed before a usable checkpoint (${spend.reason ?? "no reason reported"}); booked at the full clamp`
          : `gauntlet checkpoint unreadable (${spend.reason ?? "no reason reported"}); booked at the full clamp`;
        await finishUnknown(current, cause);
        return;
      }
    } catch {
      // The reservation stays reserved and fail-closed in the ledger; the restart sweep (or a
      // later boot) re-enters here. Tracking must never throw into the accepting invoke.
    } finally {
      tracking.delete(meta.reservationId);
    }
  }

  /** Restart sweep: every still-reserved gauntlet reservation re-enters reconciliation from its
   * accepted record (the sweep index) — running gauntlets resume tracking, terminal checkpoints
   * settle, anything unreadable books unknown. Boot-time billing reconciliation deliberately
   * leaves this kind in flight (see runInvocationInspector). */
  async function sweep(): Promise<void> {
    if (!options.runner) return;
    let service: RuntimeService;
    try { service = options.getService(); } catch { return; }
    const { state } = await readBillingState(service, options.systemCaller);
    const reserved = Object.values(state.reservations).filter((r) => r.kind === "case-gauntlet" && r.status === "reserved");
    if (reserved.length === 0) return;
    const events = await scanEvents(service);
    for (const reservation of reserved) {
      if (tracking.has(reservation.id)) continue;
      const accepted = [...events].reverse().find((e) => e.eventType === CASE_ESCALATION_ACCEPTED && e.payload.reservationId === reservation.id)?.payload;
      const caseId = accepted && text(accepted.caseId) ? accepted.caseId : (reservation.id.split(":")[1] ?? "unknown");
      const meta: EscalationMeta = {
        reservationId: reservation.id,
        caseId,
        workspacePath: accepted && text(accepted.workspacePath) ? accepted.workspacePath : "",
        configPath: accepted && text(accepted.configPath) ? accepted.configPath : "",
        assignmentId: reservation.assignmentId,
        runId: reservation.runId,
        clampTokens: reservation.reservedOutputTokens,
        criterionHash: accepted && text(accepted.criterionHash) ? accepted.criterionHash : "",
        referenceLockDigest: accepted && text(accepted.referenceLockDigest) ? accepted.referenceLockDigest : "",
      };
      if (!accepted) {
        await finishUnknown(meta, "no accepted escalation record after restart; the gauntlet checkpoint cannot be located, booked at the full clamp").catch(() => undefined);
        continue;
      }
      void track(meta);
    }
  }

  const handler: (raw: unknown, ctx: HandlerContext) => Promise<Json> = async (raw, ctx) => {
    // R4: a local-operator act only. Agent principals are refused even inside a parent run, and
    // an operator identity inside a run is still a run step, not the operator's direct act.
    await operatorOnly(ctx, CASE_ESCALATE_CAPABILITY, "case.escalate is a human decision: only the direct operator may escalate a case");
    const input = asRecord(raw);
    if (!text(input.caseId) || input.caseId.length > 300) throw new Error("case.escalate: caseId is required");
    const caseId = input.caseId;
    if (!text(input.requestId) || input.requestId.length > 300) throw new Error("case.escalate: requestId is required");
    const requestId = input.requestId;
    if (!text(input.workspacePath)) throw new Error("case.escalate: workspacePath is required (the case workspace carrying the frozen gauntlet reference)");
    const workspacePath = input.workspacePath;
    const positiveInt = (value: unknown, name: string): number | undefined => {
      if (value === undefined) return undefined;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`case.escalate: ${name} must be a positive integer token count`);
      return value;
    };
    const ceilingInput = positiveInt(input.ceilingTokens, "ceilingTokens");
    const requestedInput = positiveInt(input.requestedTokens, "requestedTokens");
    const intent = text(input.intent) ? input.intent : `Investigate case ${caseId} against its frozen reference`;
    const boundRunId = text(input.runId) ? input.runId : undefined;
    const boundAssignmentId = text(input.assignmentId) ? input.assignmentId : undefined;

    const service = options.getService();
    const tenant = ctx.tenant;

    // Pre-spawn gates (all refuse before reservation and spawn).
    const events = await scanEvents(service);
    const criterion = [...events].reverse().find((e) => e.eventType === CASE_EVENTS.criterion && e.payload.caseId === caseId)?.payload.criterion as FrozenCriterion | undefined;
    if (!criterion) throw new Error(`case.escalate refused: no frozen criterion for case ${caseId}`);
    if (!criterionIntact(criterion)) throw new Error(`case.escalate refused: the frozen criterion for case ${caseId} no longer hashes to its recorded hash`);
    const reference = await verifyGauntletReference(workspacePath);
    if (options.runner?.preflight) {
      try {
        await options.runner.preflight({ caseId, workspacePath });
      } catch (error) {
        throw new Error(`case.escalate refused: gauntlet dry-run preflight failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let gauntletConfigSource: string;
    try {
      gauntletConfigSource = await readFile(join(workspacePath, "GAUNTLET.md"), "utf8");
    } catch {
      throw new Error(`case.escalate refused: no GAUNTLET.md config in case workspace ${workspacePath} to clamp`);
    }

    const parent = await deriveParent({ assignmentId: boundAssignmentId, runId: boundRunId }, tenant);
    const intendedAssignmentId = parent?.assignmentId ?? boundAssignmentId ?? null;
    const intendedRunId = parent?.runId ?? boundRunId ?? null;
    const baseReservationId = `case-escalate:${caseId}:${requestId}`;

    const { state: ledger } = await readBillingState(service, options.systemCaller);
    const existing = ledger.reservations[baseReservationId];
    if (existing && existing.kind === "case-gauntlet" && existing.status !== "released") {
      if (existing.assignmentId !== intendedAssignmentId || existing.runId !== intendedRunId) {
        throw new Error("case.escalate refused: this requestId was already used for a different parent binding; use a new requestId");
      }
      const acceptedEvent = [...events].reverse().find((e) => e.eventType === CASE_ESCALATION_ACCEPTED && e.payload.reservationId === existing.id)?.payload;
      const terminalEvent = [...events].reverse().find((e) => e.eventType === CASE_ESCALATION_RECORDED && e.payload.reservationId === existing.id)?.payload;
      const numberField = (value: unknown, fallback: number): number => typeof value === "number" && Number.isSafeInteger(value) ? value : fallback;
      return {
        status: existing.status === "reserved" ? "accepted" : existing.status,
        reservationId: existing.id,
        caseId,
        requestedTokens: numberField(acceptedEvent?.requestedTokens, existing.reservedOutputTokens),
        ceilingTokens: numberField(acceptedEvent?.ceilingTokens, existing.reservedOutputTokens),
        remainingTokens: numberField(acceptedEvent?.remainingTokens, existing.reservedOutputTokens),
        clampTokens: existing.reservedOutputTokens,
        ...(text(terminalEvent?.gauntletRunId) ? { gauntletRunId: terminalEvent.gauntletRunId } : {}),
        evidence: [`case-escalation:${existing.id}`],
      } as unknown as Json;
    }

    // R6: ceiling from the parent budget when bound, else the explicit ceilingTokens.
    let tokenCeiling: number;
    if (parent?.budget?.totalTokens !== undefined) {
      tokenCeiling = ceilingInput !== undefined ? Math.min(parent.budget.totalTokens, ceilingInput) : parent.budget.totalTokens;
    } else if (ceilingInput !== undefined) {
      tokenCeiling = ceilingInput;
    } else if (boundAssignmentId || boundRunId) {
      throw new Error("case.escalate refused: the parent Expert Assignment carries no token ceiling and no explicit ceilingTokens was supplied; the ceiling is unverifiable");
    } else {
      throw new Error("case.escalate: ceilingTokens is required when no parent Expert Assignment budget bounds the case");
    }
    const prices: BillingPrices | null = parent?.budget?.prices ?? null;
    const booked = parent && intendedAssignmentId
      ? gauntletBookedForAssignment(ledger, intendedAssignmentId, intendedRunId, baseReservationId)
      : null;
    if (booked?.unknown) {
      throw new Error("case.escalate refused: an earlier gauntlet reservation against this parent is unpriced, so the remaining ceiling cannot be verified");
    }
    const bookedTokens = booked ? booked.tokens : caseGauntletTokensForCase(ledger, caseId, baseReservationId);
    let remaining = tokenCeiling - (parent?.priorTokens ?? 0) - bookedTokens;
    const budget = parent?.budget;
    if (budget?.maxCostUsd !== undefined && prices && prices.outputUsdPerMillion > 0) {
      const remainingUsd = budget.maxCostUsd - (parent?.priorCostUsd ?? 0) - (booked?.knownUsd ?? 0);
      const byUsd = Math.floor((remainingUsd * 1_000_000) / prices.outputUsdPerMillion);
      remaining = Math.min(remaining, byUsd);
    }
    const requestedTokens = requestedInput ?? tokenCeiling;
    const clampTokens = Math.min(requestedTokens, remaining);
    if (!Number.isSafeInteger(clampTokens) || clampTokens <= 0) {
      throw new Error(`case.escalate refused: no remaining token ceiling for case ${caseId} (remaining ${remaining} tokens is unverifiable or exhausted)`);
    }

    if (!options.runner) {
      throw new Error("case.escalate refused: spawn-port-unavailable: no governed gauntlet runner is registered on this host");
    }
    const runner = options.runner;

    const ceilings = await readSpendingCeilings(service, { actor: ctx.actor, tenant });
    const reservation = await reserveModelCall(service, options.systemCaller, {
      id: baseReservationId, kind: "case-gauntlet",
      runId: intendedRunId, assignmentId: intendedAssignmentId, attempt: parent?.attempt ?? null,
      sessionId: null, model: "gauntlet",
      inputTokens: 0, reservedOutputTokens: clampTokens, prices,
    }, ceilings);
    const reservationId = reservation.id;
    const configPath = generatedGauntletConfigPath(workspacePath, reservationId);

    const releaseAndRefuse = async (cause: string): Promise<never> => {
      await releaseModelCall(service, options.systemCaller, reservationId, cause).catch(() => undefined);
      await record(CASE_ESCALATION_RECORDED, {
        caseId, reservationId, outcome: "spawn-refused", tokensSpent: 0, costUsd: null,
        clampTokens, criterionHash: criterion.criterionHash, referenceLockDigest: reference.answerKeyDigest,
        assignmentId: intendedAssignmentId, runId: intendedRunId, cause,
      }).catch(() => undefined);
      throw new Error(`case.escalate refused: ${cause}`);
    };

    try {
      const rendered = renderClampedGauntletConfig(gauntletConfigSource, {
        maxTokens: clampTokens,
        ...(budget?.maxCostUsd !== undefined && prices ? { maxCostUsd: budget.maxCostUsd } : {}),
      });
      await mkdir(join(workspacePath, ".gauntlet-wb", reservationId), { recursive: true });
      await writeFile(configPath, rendered);
    } catch (error) {
      return releaseAndRefuse(`generated gauntlet config could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }

    await record(CASE_ESCALATION_ACCEPTED, {
      caseId, reservationId, requestedTokens, ceilingTokens: tokenCeiling, remainingTokens: remaining,
      clampTokens, criterionHash: criterion.criterionHash, referenceLockDigest: reference.answerKeyDigest,
      lockDigest: reference.lockDigest, unitCount: reference.unitCount,
      workspacePath, configPath, assignmentId: intendedAssignmentId, runId: intendedRunId, intent,
      prices,
    });

    let spawned: { readonly spawnId?: string; readonly gauntletRunId?: string };
    try {
      spawned = await runner.spawn({
        reservationId, caseId, workspacePath, configPath, intent, clampTokens,
        leaseRunId: reservationId,
      });
    } catch (error) {
      return releaseAndRefuse(`gauntlet spawn refused before launch: ${error instanceof Error ? error.message : String(error)}`);
    }

    const meta: EscalationMeta = {
      reservationId, caseId, workspacePath, configPath,
      spawnId: spawned.spawnId, gauntletRunId: spawned.gauntletRunId,
      assignmentId: intendedAssignmentId, runId: intendedRunId,
      clampTokens, criterionHash: criterion.criterionHash, referenceLockDigest: reference.answerKeyDigest,
    };
    void track(meta);
    return {
      status: "accepted", reservationId, caseId,
      requestedTokens, ceilingTokens: tokenCeiling, remainingTokens: remaining, clampTokens,
      ...(spawned.gauntletRunId ? { gauntletRunId: spawned.gauntletRunId } : {}),
      evidence: [`case-escalation:${reservationId}`],
    } as unknown as Json;
  };

  return {
    id: "workbench:case-escalate",
    provides: [{ id: CASE_ESCALATE_CAPABILITY, version: "1.0.0", semanticRef: options.semanticRef }],
    activate(fiber) {
      fiber.provide({ id: CASE_ESCALATE_CAPABILITY, version: "1.0.0", semanticRef: options.semanticRef }, handler);
      if (options.sweepOnActivate !== false) void sweep().catch(() => undefined);
    },
  };
}
