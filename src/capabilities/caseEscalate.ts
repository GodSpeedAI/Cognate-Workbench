// `case.escalate` (SEA-Forge#145, rulings R1-R8, PR#78 review fixes): the operator escalates a
// case to a governed gauntlet run under a per-case token ceiling. The WB billing CAS ledger is
// the reservation (no second escrow, no new counter): an atomic `case-gauntlet` claim states the
// clamped ceiling — recomputed from the ledger snapshot of every CAS attempt — before anything
// spawns, and grants exactly one caller the spawn right for a request id. Concurrent
// `rlm.invoke` children fold the same ledger and share one admission fence with this path, so
// neither side commits against a stale read of the other. Accepting is asynchronous: validate,
// claim, record the durable dispatch intent, spawn through the gauntlet runner seam and return
// at once; a background tracker (and the boot/restart sweep) reconciles from the persisted
// checkpoint — settling at actual tokens and checkpoint USD, or booking the full clamp as
// reconciled-unknown when the run crashes or its checkpoint cannot be read (fail closed, never
// released after launch). Billing settlement, assignment spend writeback and outcome publication
// are tracked separately: whichever step a crash interrupts, the sweep retries exactly that step
// with stable identities. The gauntlet outcome is evidence only and never decides anything here.
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { Json } from "@godspeedai/cognate-events";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { AssignmentService, Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_COGNITIVE } from "../agents/agentCognitive.ts";
import { assignmentControls } from "../assignments/assignmentBinding.ts";
import { CASE_EVENTS } from "../cognitive/case.ts";
import { criterionIntact, type FrozenCriterion } from "../cognitive/criterion.ts";
import {
  bookedCostUsd, caseGauntletReservationId, markReconciledUnknown, parseCaseGauntletReservationId,
  readBillingState, readSpendingCeilings, releaseModelCall, reserveGauntletCall, settleGauntletCall,
  type BillingPrices, type BillingReservation, type GauntletClaimResult,
} from "../experts/billing.ts";
import { ModelBudgetError, priorModelConsumption, type ExpertModelBudget } from "../experts/economics.ts";
import type { ExpertsService } from "../experts/service.ts";
import { operatorOnly } from "../workbench/operatorGuard.ts";
import { parentAdmissionKey, withAdmissionFence } from "./admissionFence.ts";
import { runInContainedLease } from "./containedRunContext.ts";
import type { ContainedStdioSpawnPort, ExitRecord } from "./containedStdioPort.ts";

export const CASE_ESCALATE_CAPABILITY = "case.escalate";
export const CASE_ESCALATION_ACCEPTED = "case.escalation.accepted";
export const CASE_ESCALATION_LAUNCHED = "case.escalation.launched";
export const CASE_ESCALATION_RECORDED = "case.escalation.recorded";

const DEFAULT_POLL_MS = 5_000;
const DEFAULT_TRACK_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const WRITEBACK_ATTEMPTS = 3;

const asRecord = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The seam a gauntlet run crosses. Production default is the contained-port runner below;
 * tests inject a fake that writes checkpoint JSON exactly where a real run's readback lands. */
export interface GauntletSpawnRequest {
  readonly reservationId: string;
  readonly caseId: string;
  readonly workspacePath: string;
  readonly configPath: string;
  /** Durable checkpoint locator, persisted in the accepted record before spawn (thread 10). */
  readonly checkpointPath: string;
  readonly intent: string;
  readonly clampTokens: number;
  readonly leaseRunId: string;
}
export interface GauntletReadRequest {
  readonly reservationId: string;
  readonly caseId: string;
  readonly workspacePath: string;
  readonly configPath: string;
  readonly checkpointPath: string;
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
    // Thread 21: blank lines do not end the budget mapping — skipping them keeps the scan
    // inside the same YAML block instead of inserting a duplicate key below the blank line.
    if (line.trim() === "") continue;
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

/** Per-reservation working directory under the case workspace. Keyed by a hash of the
 * (possibly punctuation-bearing) reservation id so case/request ids can never escape or
 * collide on disk (thread 11). */
export function gauntletReservationDir(workspacePath: string, reservationId: string): string {
  return join(workspacePath, ".gauntlet-wb", createHash("sha256").update(reservationId).digest("hex"));
}

export function generatedGauntletConfigPath(workspacePath: string, reservationId: string): string {
  return join(gauntletReservationDir(workspacePath, reservationId), "GAUNTLET.md");
}

export function gauntletCheckpointPath(workspacePath: string, reservationId: string): string {
  return join(gauntletReservationDir(workspacePath, reservationId), "checkpoint.json");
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

function findRunId(value: unknown, depth = 0): string | undefined {
  if (depth > 6 || !value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) { const found = findRunId(item, depth + 1); if (found) return found; }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["run_id", "runId"]) {
    if (typeof record[key] === "string" && record[key]) return record[key];
  }
  for (const item of Object.values(record)) { const found = findRunId(item, depth + 1); if (found) return found; }
  return undefined;
}

function spendFromLines(lines: readonly string[]): { tokens: number; costUsd: number | null } | undefined {
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      const found = findBudgetSpent(parsed);
      if (!found) continue;
      const tokens = found.tokens;
      if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) continue;
      const cost = found.costUsd;
      return { tokens, costUsd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null };
    } catch { /* not a JSON line; keep scanning */ }
  }
  return undefined;
}

/** Production runner: spawn `gauntlet run` through the host contained port. The billing
 * reservation is the admission for this spawn (the caller holds it before spawn is reached);
 * the port's own authority decision still gates the launch. Fail-closed by construction: an
 * unpinned binary, no authority decision, or a sandbox that refuses the plan all refuse before
 * any gauntlet process starts, and the caller releases the reservation as provably no-dispatch.
 * The child receives the generated config by its sandbox-relative path (thread 1) under the
 * `workspace:ro` restriction the planner accepts (thread 2). Captured output and the exit
 * record are mirrored to durable files beside the checkpoint locator (thread 3), so spend
 * readback survives a host restart without the in-memory process map (thread 10). Once a run
 * ends, its captured lines are compacted into a terminal result and the live entry is dropped
 * (thread 22) — the durable mirror is the long-lived readback source. */
export function containedGauntletRunner(options: { readonly port: ContainedStdioSpawnPort; readonly binaryPath: string }): GauntletRunner {
  const live = new Map<string, { lines: string[]; gauntletRunId?: string; exit?: ExitRecord; terminal?: GauntletSpend }>();
  const durableFor = (checkpointPath: string) => {
    const dir = dirname(checkpointPath);
    return { dir, outputPath: join(dir, "runner-output.jsonl"), exitPath: join(dir, "runner-exit.json") };
  };
  return {
    async spawn(request) {
      const { dir, outputPath, exitPath } = durableFor(request.checkpointPath);
      await mkdir(dir, { recursive: true });
      const sandboxConfig = relative(request.workspacePath, request.configPath).split(sep).join("/");
      const spec = {
        argv: [options.binaryPath, "run", "--config", sandboxConfig, request.intent],
        cwd: request.workspacePath,
        env: {},
        restrictions: { filesystem: ["workspace:ro"], subprocess: true },
      };
      const { id } = await runInContainedLease({ runId: request.leaseRunId, reach: "none" }, () =>
        options.port.spawn(spec, { intentId: `case-escalate:${request.reservationId}`, runId: request.leaseRunId }));
      const entry: { lines: string[]; gauntletRunId?: string; exit?: ExitRecord; terminal?: GauntletSpend } = { lines: [] };
      live.set(id, entry);
      const finishEntry = (): void => {
        // Compact to the terminal result and release the captured-output buffer + live entry
        // (thread 22); readback after this point serves from the compact result or the mirror.
        if (!entry.exit) return;
        if (entry.exit.reason !== "exited" || entry.exit.exitCode !== 0) {
          entry.terminal = { state: "terminal", outcome: "failed", gauntletRunId: entry.gauntletRunId, reason: `gauntlet exited ${entry.exit.reason} (code ${String(entry.exit.exitCode)}): ${entry.exit.stderr.slice(0, 300)}` };
        } else {
          const spent = spendFromLines(entry.lines);
          entry.terminal = spent
            ? { state: "terminal", outcome: "ok", tokens: spent.tokens, costUsd: spent.costUsd, gauntletRunId: entry.gauntletRunId }
            : { state: "unreadable", reason: "gauntlet exited without a parseable budget_spent report" };
        }
        entry.lines.length = 0;
        entry.exit = undefined;
        live.delete(id);
      };
      let chain: Promise<void> = Promise.resolve();
      const appendLine = (line: string): void => {
        entry.lines.push(line);
        if (!entry.gauntletRunId) {
          try { entry.gauntletRunId = findRunId(JSON.parse(line) as unknown); } catch { /* not JSON */ }
        }
        chain = chain.then(() => appendFile(outputPath, `${line}\n`)).catch(() => undefined);
      };
      void options.port.exited(id).then(async (exit) => {
        entry.exit = exit;
        await chain;
        await writeFile(exitPath, JSON.stringify({ reason: exit.reason, exitCode: exit.exitCode, signalCode: exit.signalCode, stderr: exit.stderr.slice(0, 2000) })).catch(() => undefined);
        finishEntry();
      }, () => undefined);
      void options.port.readLines(id, appendLine).catch(() => undefined);
      return { spawnId: id, ...(entry.gauntletRunId ? { gauntletRunId: entry.gauntletRunId } : {}) };
    },
    async readSpend(request) {
      const entry = request.spawnId ? live.get(request.spawnId) : undefined;
      if (entry) {
        if (entry.terminal) return entry.terminal;
        if (!entry.exit) return { state: "running", gauntletRunId: entry.gauntletRunId ?? request.gauntletRunId };
        // Exit observed but finishEntry has not compacted yet (mirror write still in flight):
        // serve from the buffer this once; finishEntry drops the entry right behind us.
        if (entry.exit.reason !== "exited" || entry.exit.exitCode !== 0) {
          return { state: "terminal", outcome: "failed", gauntletRunId: entry.gauntletRunId ?? request.gauntletRunId, reason: `gauntlet exited ${entry.exit.reason} (code ${String(entry.exit.exitCode)}): ${entry.exit.stderr.slice(0, 300)}` };
        }
        const spent = spendFromLines(entry.lines);
        if (!spent) return { state: "unreadable", reason: "gauntlet exited without a parseable budget_spent report" };
        return { state: "terminal", outcome: "ok", tokens: spent.tokens, costUsd: spent.costUsd, gauntletRunId: entry.gauntletRunId ?? request.gauntletRunId };
      }
      // Restart recovery (threads 3/10): the durable mirror beside the checkpoint locator is
      // the readback source when this process never spawned the run.
      const { outputPath, exitPath } = durableFor(request.checkpointPath);
      let exitRecord: { reason?: unknown; exitCode?: unknown; stderr?: unknown };
      try {
        exitRecord = JSON.parse(await readFile(exitPath, "utf8")) as typeof exitRecord;
      } catch {
        return { state: "unreadable", reason: "no durable gauntlet runner record beside the checkpoint locator; spend cannot be established after restart" };
      }
      if (exitRecord.reason !== "exited" || exitRecord.exitCode !== 0) {
        return { state: "terminal", outcome: "failed", gauntletRunId: request.gauntletRunId, reason: `gauntlet exited ${String(exitRecord.reason)} (code ${String(exitRecord.exitCode)}): ${String(exitRecord.stderr ?? "").slice(0, 300)}` };
      }
      let lines: string[] = [];
      try {
        lines = (await readFile(outputPath, "utf8")).split("\n").filter((line) => line.length > 0);
      } catch {
        return { state: "unreadable", reason: "gauntlet runner output mirror is missing beside the checkpoint locator" };
      }
      const spent = spendFromLines(lines);
      if (!spent) return { state: "unreadable", reason: "gauntlet exited without a parseable budget_spent report" };
      const gauntletRunId = lines.map((line) => { try { return findRunId(JSON.parse(line) as unknown); } catch { return undefined; } }).find((value) => value !== undefined);
      return { state: "terminal", outcome: "ok", tokens: spent.tokens, costUsd: spent.costUsd, gauntletRunId: gauntletRunId ?? request.gauntletRunId };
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
  /** Restart sweep on activate. Defaults true; host tests that capture handlers pass false. The
   * server also calls the exposed `sweep()` after the service is published (thread 20). */
  readonly sweepOnActivate?: boolean;
  readonly semanticRef?: SemanticRef;
}

interface ResolvedParent {
  readonly assignmentId: string;
  readonly runId: string | null;
  readonly attempt: number | null;
  readonly budget?: ExpertModelBudget;
}

interface ParentBudgetFacts {
  readonly priorTokens: number;
  readonly priorCostUsd: number | null;
  readonly childReservedUsd: number;
}

interface EscalationMeta {
  readonly reservationId: string;
  readonly caseId: string;
  readonly workspacePath: string;
  readonly configPath: string;
  readonly checkpointPath: string;
  readonly tenant: string;
  readonly spawnId?: string;
  readonly gauntletRunId?: string;
  readonly assignmentId: string | null;
  readonly runId: string | null;
  readonly clampTokens: number;
  readonly criterionHash: string;
  readonly referenceLockDigest: string;
}

interface ScannedEvent { readonly eventType: string; readonly payload: Record<string, unknown> }

export function caseEscalateComponent(options: CaseEscalateOptions): Component & { sweep: () => Promise<void>; whenIdle: () => Promise<void> } {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const trackTimeoutMs = options.trackTimeoutMs ?? DEFAULT_TRACK_TIMEOUT_MS;
  const tracking = new Set<string>();
  const retrySleep = async (attempt: number): Promise<void> => sleep(Math.min(pollMs, 250) * (attempt + 1));

  /** Next recorder attempt index per logical event (thread 23). The runtime's start
   * idempotency returns the ORIGINAL run for a reused key — including a terminally failed one
   * that emitted nothing — so retries must advance to a fresh attempt key, while an ambiguous
   * (still-running) result must reuse the same attempt. The counter is monotonic per logical
   * event within this process; after a restart it replays earlier keys (fast-failing) and
   * advances past them within the per-call allocation budget below. */
  const recordAttempts = new Map<string, number>();

  async function waitDoneOutcome(service: RuntimeService, runId: string): Promise<"completed" | "failed" | "ambiguous"> {
    for (let i = 0; i < 400; i += 1) {
      const run = await service.getRun(options.systemCaller, { runId });
      if (run.status === "completed") return "completed";
      if (run.status === "failed" || run.status === "cancelled") return "failed";
      await sleep(15);
    }
    return "ambiguous";
  }

  async function eventPresent(service: RuntimeService, eventType: string, payload: Record<string, unknown>): Promise<boolean> {
    try {
      const events = await scanEvents(service);
      return events.some((e) => e.eventType === eventType
        && e.payload.reservationId === payload.reservationId
        && (payload.outcome === undefined || e.payload.outcome === payload.outcome)
        && (payload.writeback === undefined || e.payload.writeback === payload.writeback));
    } catch {
      return false;
    }
  }

  async function record(eventType: string, payload: Record<string, unknown>): Promise<void> {
    const service = options.getService();
    const logicalKey = `case-escalate-record:${eventType}:${String(payload.reservationId)}:${String(payload.outcome ?? "accepted")}${payload.writeback ? `:${String(payload.writeback)}` : ""}`;
    let allocations = 0;
    let tries = 0;
    let lastError: unknown = new Error(`case.escalate record for ${eventType} exhausted recorder attempts`);
    while (allocations < 4 && tries < 8) {
      tries += 1;
      const attempt = recordAttempts.get(logicalKey) ?? 0;
      recordAttempts.set(logicalKey, attempt + 1);
      let runId: string;
      try {
        ({ runId } = await service.startRun(options.systemCaller, {
          agent: AGENT_COGNITIVE,
          input: { eventType, payload } as unknown as Json,
          idempotencyKey: `${logicalKey}:a${attempt}`,
        }));
        allocations += 1;
      } catch (error) {
        // Rejected start (no run allocated, key unrecorded): the next attempt key is fresh.
        lastError = error;
        continue;
      }
      let outcome: "completed" | "failed" | "ambiguous";
      try {
        outcome = await waitDoneOutcome(service, runId);
      } catch (error) {
        // Status unobservable: ambiguous — reuse this attempt (same key returns the same run).
        lastError = error;
        recordAttempts.set(logicalKey, attempt);
        allocations -= 1;
        continue;
      }
      if (outcome === "completed") return;
      if (outcome === "ambiguous") {
        recordAttempts.set(logicalKey, attempt);
        allocations -= 1;
        lastError = new Error(`case.escalate record for ${eventType} is ambiguous (run ${runId} still active)`);
        continue;
      }
      // Terminal failure: only a confirmed-absent event may advance to a new attempt.
      if (await eventPresent(service, eventType, payload)) return;
      lastError = new Error(`case.escalate record failed: run ${runId} failed before emitting ${eventType}`);
    }
    throw lastError;
  }

  /** Outcome publication (thread 9): retries live inside `record` — a confirmed-failed recorder
   * advances to a new attempt under the same logical identity, an ambiguous one is reused, so
   * retrying can neither duplicate the event nor resurrect a dead recorder run. */
  async function recordWithRetries(eventType: string, payload: Record<string, unknown>): Promise<void> {
    await record(eventType, payload);
  }

  async function scanEvents(service: RuntimeService): Promise<ScannedEvent[]> {
    const out: ScannedEvent[] = [];
    for await (const event of service.events(options.systemCaller, {})) {
      out.push({ eventType: event.eventType, payload: (event.payload ?? {}) as Record<string, unknown> });
    }
    return out;
  }

  async function resolveParent(input: { readonly assignmentId?: string; readonly runId?: string }, tenant: string): Promise<ResolvedParent | undefined> {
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
      throw new Error(`case.escalate refused: the parent Expert Assignment budget cannot be verified (${errorText(error)})`);
    }
    if (!assignment) {
      throw new Error(`case.escalate refused: parent assignment ${input.assignmentId ?? input.runId} is not a registered Expert Assignment; its budget cannot be verified`);
    }
    // Thread 4: a supplied runId must belong to the named Assignment when the Assignment is
    // already bound to a run; assignment-only and run-only lookups stay available.
    if (assignment.runId && input.runId && assignment.runId !== input.runId) {
      throw new Error(`case.escalate refused: runId ${input.runId} does not belong to assignment ${assignment.id} (bound to run ${assignment.runId})`);
    }
    const runId = assignment.runId ?? input.runId ?? null;
    const budget = assignment.execution.budget;
    return { assignmentId: assignment.id, runId, attempt: assignment.attempt, ...(budget ? { budget } : {}) };
  }

  /** Prior model consumption plus admitted RLM child reservations for the parent run — the same
   * per-attempt child accounting `rlmGoverned` folds on its side (thread 12), read inside the
   * shared admission fence so no child can be admitted between this read and the CAS commit. */
  async function parentBudgetFacts(parent: ResolvedParent, tenant: string): Promise<ParentBudgetFacts> {
    const experts = options.getExperts?.();
    let priorTokens = 0;
    let priorCostUsd: number | null = parent.budget?.prices ? 0 : null;
    let childReservedUsd = 0;
    if (!experts || !parent.runId) return { priorTokens, priorCostUsd, childReservedUsd };
    const runId = parent.runId;
    const events = [];
    for await (const event of experts.service.events(experts.caller(tenant), { runId })) events.push(event);
    if (parent.budget) {
      try {
        const prior = priorModelConsumption(events, parent.budget);
        priorTokens = prior.tokens;
        priorCostUsd = prior.costUsd;
      } catch (error) {
        if (error instanceof ModelBudgetError) throw new Error(`case.escalate refused: ${error.message}`);
        throw error;
      }
    }
    const service = experts.service;
    const system = experts.caller(tenant);
    const seenInvocations = new Set<string>();
    for (const event of events) {
      if (event.eventType !== "rlm.child.started") continue;
      const payload = asRecord(event.payload);
      const invocationId = payload.invocationId;
      if (typeof invocationId !== "string" || invocationId.length === 0) continue;
      if (seenInvocations.has(invocationId)) continue;
      seenInvocations.add(invocationId);
      const childRunId = payload.childRunId;
      if (typeof childRunId !== "string" || childRunId.length === 0) {
        throw new Error(`case.escalate refused: rlm child ${invocationId} has no recorded child run; the remaining ceiling is unverifiable`);
      }
      const child = await service.getRun(system, { runId: childRunId });
      const limit = asRecord(asRecord(child.input).budget).limit;
      if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) {
        throw new Error(`case.escalate refused: rlm child ${invocationId} has no recorded numeric reservation; the remaining ceiling is unverifiable`);
      }
      childReservedUsd += limit;
    }
    return { priorTokens, priorCostUsd, childReservedUsd };
  }

  /** Assignment spend writeback (threads 5/6), retried on stable identities independent of the
   * billing settlement. Native runtime Assignments take `assignment.spend` (idempotent by key);
   * bridge-started Expert runs have no native Assignment, so their supported destination is the
   * Expert Assignment's own gauntlet spend ledger (idempotent by reservation id). */
  async function writeAssignmentSpend(meta: EscalationMeta, amountUsd: number | null, tokens: number): Promise<string> {
    const hasNative = Boolean(meta.runId && options.getAssignments);
    const hasExpert = Boolean(meta.assignmentId && options.getExperts);
    if (!hasNative && !hasExpert) return "skipped";
    let lastError = "no spend destination available";
    for (let attempt = 0; attempt < WRITEBACK_ATTEMPTS; attempt += 1) {
      if (hasNative) {
        try {
          await assignmentControls(options.getAssignments!(), options.operatorCaller)
            .spend(meta.runId!, "money", amountUsd ?? "unknown", `case-gauntlet:${meta.reservationId}`);
          return "recorded";
        } catch (error) {
          lastError = errorText(error);
        }
      }
      if (hasExpert) {
        try {
          await options.getExperts!().recordGauntletSpend(meta.tenant, meta.assignmentId!, {
            reservationId: meta.reservationId, tokens, costUsd: amountUsd, at: new Date().toISOString(),
          });
          return "recorded-expert-ledger";
        } catch (error) {
          lastError = errorText(error);
        }
      }
      if (attempt < WRITEBACK_ATTEMPTS - 1) await retrySleep(attempt);
    }
    return `failed: ${lastError}`;
  }

  async function finishSettled(meta: EscalationMeta, spend: Extract<GauntletSpend, { state: "terminal" }>): Promise<void> {
    const service = options.getService();
    const tokens = spend.tokens!;
    // Thread 24: a configured runner's invalid USD (negative/nonfinite) normalizes to unknown
    // at this boundary — valid tokens still settle, billing never sees an invalid amount.
    const costUsd = spend.costUsd !== null && spend.costUsd !== undefined && Number.isFinite(spend.costUsd) && spend.costUsd >= 0 ? spend.costUsd : null;
    await settleGauntletCall(service, options.systemCaller, meta.reservationId, { inputTokens: 0, outputTokens: tokens, source: "provider" }, costUsd,
      `gauntlet checkpoint budget_spent readback (${tokens} tokens)`);
    const assignmentSpend = await writeAssignmentSpend(meta, costUsd, tokens);
    await recordWithRetries(CASE_ESCALATION_RECORDED, {
      caseId: meta.caseId, reservationId: meta.reservationId, outcome: "settled",
      tokensSpent: tokens, costUsd, clampTokens: meta.clampTokens,
      gauntletRunId: spend.gauntletRunId ?? meta.gauntletRunId ?? null,
      criterionHash: meta.criterionHash, referenceLockDigest: meta.referenceLockDigest,
      assignmentId: meta.assignmentId, runId: meta.runId, assignmentSpend,
    });
  }

  async function finishUnknown(meta: EscalationMeta, cause: string): Promise<void> {
    const service = options.getService();
    const { state } = await readBillingState(service, options.systemCaller).catch(() => ({ state: undefined }) as { state: undefined });
    const row = state?.reservations[meta.reservationId];
    if (!row || row.status === "reserved") {
      await markReconciledUnknown(service, options.systemCaller, meta.reservationId, cause);
    }
    const assignmentSpend = await writeAssignmentSpend(meta, null, meta.clampTokens);
    await recordWithRetries(CASE_ESCALATION_RECORDED, {
      caseId: meta.caseId, reservationId: meta.reservationId, outcome: "reconciled-unknown",
      tokensSpent: meta.clampTokens, costUsd: null, clampTokens: meta.clampTokens,
      gauntletRunId: meta.gauntletRunId ?? null, cause,
      criterionHash: meta.criterionHash, referenceLockDigest: meta.referenceLockDigest,
      assignmentId: meta.assignmentId, runId: meta.runId, assignmentSpend,
    });
  }

  type ReadOutcome =
    | { readonly kind: "spend"; readonly spend: GauntletSpend }
    | { readonly kind: "timeout" };

  /** Reconcile one spawned escalation from checkpoint readbacks until terminal. The tracking
   * deadline bounds every individual read (thread 8): a read that never settles loses the race,
   * books unknown, and its late result is discarded. Terminal writeback failures propagate to
   * the sweep, which retries exactly the missing publication step (thread 9). */
  async function track(meta: EscalationMeta): Promise<void> {
    if (tracking.has(meta.reservationId)) return;
    tracking.add(meta.reservationId);
    try {
      const runner = options.runner;
      if (!runner) return;
      let current: EscalationMeta = meta;
      const deadline = Date.now() + trackTimeoutMs;
      const readWithDeadline = async (): Promise<ReadOutcome> => {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return { kind: "timeout" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<ReadOutcome>((resolve) => { timer = setTimeout(() => resolve({ kind: "timeout" }), remainingMs); });
        const read: Promise<ReadOutcome> = runner.readSpend({
          reservationId: current.reservationId, caseId: current.caseId,
          workspacePath: current.workspacePath, configPath: current.configPath, checkpointPath: current.checkpointPath,
          spawnId: current.spawnId, gauntletRunId: current.gauntletRunId,
        }).then((spend): ReadOutcome => ({ kind: "spend", spend }), (error): ReadOutcome => ({ kind: "spend", spend: { state: "unreadable", reason: errorText(error) } }));
        try {
          return await Promise.race([read, timeout]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      for (;;) {
        const outcome = await readWithDeadline();
        if (outcome.kind === "timeout") {
          await finishUnknown(current, `gauntlet tracking timed out after ${trackTimeoutMs}ms with no terminal checkpoint; booked at the full clamp`);
          return;
        }
        const spend = outcome.spend;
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
      // Billing may already be terminal while outcome publication or spend writeback failed;
      // the sweep retries exactly those steps from the terminal row (threads 6/9). A still-
      // reserved row stays fail-closed in the ledger until a later sweep re-enters tracking.
    } finally {
      tracking.delete(meta.reservationId);
    }
  }

  function metaFromRow(row: BillingReservation, accepted: Record<string, unknown> | undefined, launched: Record<string, unknown> | undefined): EscalationMeta {
    const workspacePath = accepted && text(accepted.workspacePath) ? accepted.workspacePath : "";
    return {
      reservationId: row.id,
      caseId: accepted && text(accepted.caseId) ? accepted.caseId : (parseCaseGauntletReservationId(row.id)?.caseId ?? "unknown"),
      workspacePath,
      configPath: accepted && text(accepted.configPath) ? accepted.configPath : "",
      checkpointPath: accepted && text(accepted.checkpointPath) ? accepted.checkpointPath : (workspacePath ? gauntletCheckpointPath(workspacePath, row.id) : ""),
      tenant: options.systemCaller.tenant,
      spawnId: launched && text(launched.spawnId) ? launched.spawnId : undefined,
      gauntletRunId: launched && text(launched.gauntletRunId) ? launched.gauntletRunId : undefined,
      assignmentId: row.assignmentId,
      runId: row.runId,
      clampTokens: row.reservedOutputTokens,
      criterionHash: accepted && text(accepted.criterionHash) ? accepted.criterionHash : "",
      referenceLockDigest: accepted && text(accepted.referenceLockDigest) ? accepted.referenceLockDigest : "",
    };
  }

  let sweepInFlight: Promise<void> | undefined;

  /** Single-flight sweep entry (thread 36): concurrent callers (boot, interval, operator)
   * share one run instead of overlapping reconciliations. */
  function sweep(): Promise<void> {
    sweepInFlight ??= sweepOnce().finally(() => { sweepInFlight = undefined; });
    return sweepInFlight;
  }

  /** Drain helper for server shutdown: resolves when no sweep is in flight. */
  async function whenIdle(): Promise<void> {
    const current = sweepInFlight;
    if (current) await current.catch(() => undefined);
  }

  /** Restart/boot sweep (threads 3/6/9/10/20/25/26): reserved rows resume tracking from their
   * durable accepted+launched records and checkpoint locators; terminal rows get exactly the
   * missing step retried — outcome publication when no VALID recorded outcome matches the
   * current dispatch (a stale spawn-refused never satisfies it), or a distinct spend-repair
   * recovery event when only the spend writeback failed. Never a re-spawn, never a second
   * spend (both writeback identities are idempotent). */
  async function sweepOnce(): Promise<void> {
    if (!options.runner) return;
    let service: RuntimeService;
    try { service = options.getService(); } catch { return; }
    const { state } = await readBillingState(service, options.systemCaller);
    const rows = Object.values(state.reservations).filter((r) => r.kind === "case-gauntlet" && r.status !== "released");
    if (rows.length === 0) return;
    const events = await scanEvents(service);
    const latestPayload = (eventType: string, reservationId: string): Record<string, unknown> | undefined =>
      [...events].reverse().find((e) => e.eventType === eventType && e.payload.reservationId === reservationId)?.payload;
    for (const row of rows) {
      if (tracking.has(row.id)) continue;
      const accepted = latestPayload(CASE_ESCALATION_ACCEPTED, row.id);
      const launched = latestPayload(CASE_ESCALATION_LAUNCHED, row.id);
      const meta = metaFromRow(row, accepted, launched);
      if (row.status === "reserved") {
        if (!accepted) {
          await finishUnknown(meta, "no accepted escalation record after restart; the gauntlet checkpoint cannot be located, booked at the full clamp").catch(() => undefined);
          continue;
        }
        void track(meta);
        continue;
      }
      const recordedEvents = events.filter((e) => e.eventType === CASE_ESCALATION_RECORDED && e.payload.reservationId === row.id);
      const expectedOutcome = row.status === "settled" ? "settled" : "reconciled-unknown";
      // Thread 26: a published spend-repair recovery is terminal for this row — later sweeps
      // recognize it and neither re-spend nor re-publish.
      const spendRepaired = recordedEvents.some((e) => e.payload.writeback === "spend-repaired"
        && !(typeof e.payload.assignmentSpend === "string" && e.payload.assignmentSpend.startsWith("failed")));
      if (spendRepaired) continue;
      // Thread 25: only an outcome matching the current dispatch satisfies reconciliation;
      // a stale spawn-refused from a previous dispatch of the same id never does.
      const latestRecorded = recordedEvents.at(-1)?.payload;
      const validRecorded = latestRecorded && latestRecorded.outcome === expectedOutcome
        && (latestRecorded.outcome === "settled" || latestRecorded.outcome === "reconciled-unknown")
        ? latestRecorded : undefined;
      const spendFailed = validRecorded !== undefined && typeof validRecorded.assignmentSpend === "string" && validRecorded.assignmentSpend.startsWith("failed");
      if (validRecorded && !spendFailed) continue;
      const tokensSpent = row.usage ? row.usage.inputTokens + row.usage.outputTokens : row.reservedOutputTokens;
      const costUsd = expectedOutcome === "settled" ? (row.actualCostUsd !== undefined ? row.actualCostUsd : bookedCostUsd(row)) : null;
      const assignmentSpend = await writeAssignmentSpend(meta, costUsd, tokensSpent).catch((error: unknown) => `failed: ${errorText(error)}`);
      if (validRecorded) {
        // Spend-only repair: publish a DISTINCT recovery status under its own recorder
        // identity (thread 26) — never resubmit a changed payload under the original key.
        if (assignmentSpend.startsWith("failed")) continue;
        await record(CASE_ESCALATION_RECORDED, {
          caseId: meta.caseId, reservationId: row.id, outcome: expectedOutcome,
          tokensSpent, costUsd, clampTokens: row.reservedOutputTokens,
          gauntletRunId: meta.gauntletRunId ?? null,
          criterionHash: meta.criterionHash, referenceLockDigest: meta.referenceLockDigest,
          assignmentId: meta.assignmentId, runId: meta.runId, assignmentSpend, writeback: "spend-repaired",
        }).catch(() => undefined);
        continue;
      }
      await record(CASE_ESCALATION_RECORDED, {
        caseId: meta.caseId, reservationId: row.id, outcome: expectedOutcome,
        tokensSpent, costUsd, clampTokens: row.reservedOutputTokens,
        gauntletRunId: meta.gauntletRunId ?? null,
        ...(row.cause ? { cause: row.cause } : {}),
        criterionHash: meta.criterionHash, referenceLockDigest: meta.referenceLockDigest,
        assignmentId: meta.assignmentId, runId: meta.runId, assignmentSpend,
      }).catch(() => undefined);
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
        throw new Error(`case.escalate refused: gauntlet dry-run preflight failed: ${errorText(error)}`);
      }
    }
    let gauntletConfigSource: string;
    try {
      gauntletConfigSource = await readFile(join(workspacePath, "GAUNTLET.md"), "utf8");
    } catch {
      throw new Error(`case.escalate refused: no GAUNTLET.md config in case workspace ${workspacePath} to clamp`);
    }
    if (!options.runner) {
      throw new Error("case.escalate refused: spawn-port-unavailable: no governed gauntlet runner is registered on this host");
    }
    const runner = options.runner;

    // Pre-fence resolve identifies the parent ONLY for fence keys (thread 27). The binding is
    // re-read inside the parent fence below, so a run bound (and children admitted) between
    // this snapshot and fence entry reduce the grant instead of being invisible to it.
    const preParent = await resolveParent({ assignmentId: boundAssignmentId, runId: boundRunId }, tenant);
    const preAssignmentId = preParent?.assignmentId ?? boundAssignmentId ?? null;
    const reservationId = caseGauntletReservationId(caseId, requestId);

    // Dispatch serialization (case + reservation keys) is held across config I/O, the accepted
    // record and spawn, so a repeat can neither double-spawn nor report acceptance early
    // (thread 28). The shared PARENT fence is scoped inside it to the budget read + claim CAS
    // and releases at commit: child/model admissions for this parent wait only for the booking,
    // not for recorder polling or an unresolved spawn. The billing CAS recomputes the clamp
    // from its own snapshot on every attempt regardless (thread 14).
    return await withAdmissionFence([`case:${caseId}`, `reservation:${reservationId}`], async () => {
      let freshParent = preParent;
      let facts = { priorTokens: 0, priorCostUsd: null as number | null, childReservedUsd: 0 };
      let tokenCeiling = 0;
      let prices: BillingPrices | null = null;
      let claim: GauntletClaimResult | undefined;
      await withAdmissionFence(preAssignmentId ? [parentAdmissionKey(preAssignmentId)] : [], async () => {
        freshParent = (await resolveParent({ assignmentId: boundAssignmentId, runId: boundRunId }, tenant)) ?? preParent;
        facts = freshParent ? await parentBudgetFacts(freshParent, tenant) : facts;
        const budget = freshParent?.budget;
      // R6: ceiling from the parent budget when bound, else the explicit ceilingTokens.
      if (budget?.totalTokens !== undefined) {
        tokenCeiling = ceilingInput !== undefined ? Math.min(budget.totalTokens, ceilingInput) : budget.totalTokens;
      } else if (ceilingInput !== undefined) {
        tokenCeiling = ceilingInput;
      } else if (boundAssignmentId || boundRunId) {
        throw new Error("case.escalate refused: the parent Expert Assignment carries no token ceiling and no explicit ceilingTokens was supplied; the ceiling is unverifiable");
      } else {
        throw new Error("case.escalate: ceilingTokens is required when no parent Expert Assignment budget bounds the case");
      }
      prices = budget?.prices ?? null;
      const ceilings = await readSpendingCeilings(service, { actor: ctx.actor, tenant });
      try {
        claim = await reserveGauntletCall(service, options.systemCaller, {
          id: reservationId, caseId,
          runId: freshParent?.runId ?? boundRunId ?? null, assignmentId: freshParent?.assignmentId ?? boundAssignmentId ?? null, attempt: freshParent?.attempt ?? null,
          requestedTokens: requestedInput ?? tokenCeiling,
          tokenCeilingTokens: tokenCeiling,
          priorTokens: facts.priorTokens, priorCostUsd: facts.priorCostUsd,
          childReservedUsd: facts.childReservedUsd,
          ...(budget?.maxCostUsd !== undefined ? { maxCostUsd: budget.maxCostUsd } : {}),
          prices, ceilings,
        });
      } catch (error) {
        throw new Error(errorText(error));
      }
      });
      // Parent fence released at the claim commit (thread 28); dispatch continues above under
      // the case+reservation fences only.
      const parent = freshParent;
      const intendedAssignmentId = parent?.assignmentId ?? boundAssignmentId ?? null;
      const intendedRunId = parent?.runId ?? boundRunId ?? null;
      const budget = parent?.budget;
      if (!claim) throw new Error("case.escalate: internal claim missing");
      const clampTokens = claim.clampTokens;
      const configPath = generatedGauntletConfigPath(workspacePath, reservationId);
      const checkpointPath = gauntletCheckpointPath(workspacePath, reservationId);

      if (!claim.claimed) {
        // Repeat of the same request tuple: reuse the original dispatch. Acceptance is reported
        // only from durable dispatch state (threads 13/16) — a reserved row whose accepted
        // record never landed (its claimer died or its recorder failed without releasing) is a
        // retryable refusal, never a false acceptance and never a second spawn.
        const freshEvents = await scanEvents(service);
        const acceptedEvent = [...freshEvents].reverse().find((e) => e.eventType === CASE_ESCALATION_ACCEPTED && e.payload.reservationId === reservationId)?.payload;
        const terminalEvent = [...freshEvents].reverse().find((e) => e.eventType === CASE_ESCALATION_RECORDED && e.payload.reservationId === reservationId)?.payload;
        if (!acceptedEvent && claim.reservation.status === "reserved") {
          throw new Error(`case.escalate: reservation ${reservationId} is claimed by another caller without a dispatch record; retry shortly (no launch has been reported)`);
        }
        const numberField = (value: unknown, fallback: number): number => typeof value === "number" && Number.isSafeInteger(value) ? value : fallback;
        return {
          status: claim.reservation.status === "reserved" ? "accepted" : claim.reservation.status,
          reservationId,
          caseId,
          requestedTokens: numberField(acceptedEvent?.requestedTokens, clampTokens),
          ceilingTokens: numberField(acceptedEvent?.ceilingTokens, clampTokens),
          remainingTokens: numberField(acceptedEvent?.remainingTokens, clampTokens),
          clampTokens,
          ...(text(terminalEvent?.gauntletRunId) ? { gauntletRunId: terminalEvent.gauntletRunId } : {}),
          evidence: [`case-escalation:${reservationId}`],
        } as unknown as Json;
      }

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
          // Threads 15/33: the generated USD limit is the one per-run limit booked on the
          // reservation at claim time — remaining USD, priced down to the request when the
          // token price bounds it — never the parent's full ceiling.
          ...(claim.usdLimitUsd !== undefined ? { maxCostUsd: claim.usdLimitUsd } : {}),
        });
        await mkdir(gauntletReservationDir(workspacePath, reservationId), { recursive: true });
        await writeFile(configPath, rendered);
      } catch (error) {
        return releaseAndRefuse(`generated gauntlet config could not be written: ${errorText(error)}`);
      }

      try {
        await record(CASE_ESCALATION_ACCEPTED, {
          caseId, reservationId, requestedTokens: requestedInput ?? tokenCeiling, ceilingTokens: tokenCeiling, remainingTokens: claim.remainingTokens,
          clampTokens, criterionHash: criterion.criterionHash, referenceLockDigest: reference.answerKeyDigest,
          lockDigest: reference.lockDigest, unitCount: reference.unitCount,
          workspacePath, configPath, checkpointPath, assignmentId: intendedAssignmentId, runId: intendedRunId, intent,
          prices,
        });
      } catch (error) {
        // Thread 16: the pre-spawn recorder failed before any launch — proven no-dispatch, so
        // the reservation releases and the request stays retryable; nothing reports acceptance.
        return releaseAndRefuse(`dispatch record failed before launch: ${errorText(error)}`);
      }

      let spawned: { readonly spawnId?: string; readonly gauntletRunId?: string };
      try {
        spawned = await runner.spawn({
          reservationId, caseId, workspacePath, configPath, checkpointPath, intent, clampTokens,
          leaseRunId: reservationId,
        });
      } catch (error) {
        return releaseAndRefuse(`gauntlet spawn refused before launch: ${errorText(error)}`);
      }

      let dispatchRecorded = true;
      try {
        await record(CASE_ESCALATION_LAUNCHED, {
          caseId, reservationId, spawnId: spawned.spawnId ?? null, gauntletRunId: spawned.gauntletRunId ?? null,
          checkpointPath, configPath, workspacePath, clampTokens,
        });
      } catch {
        // The launch already happened and its checkpoint locator is durable in the accepted
        // record, so reconciliation still works; only the launched annotation is missing.
        dispatchRecorded = false;
      }

      const meta: EscalationMeta = {
        reservationId, caseId, workspacePath, configPath, checkpointPath, tenant,
        spawnId: spawned.spawnId, gauntletRunId: spawned.gauntletRunId,
        assignmentId: intendedAssignmentId, runId: intendedRunId,
        clampTokens, criterionHash: criterion.criterionHash, referenceLockDigest: reference.answerKeyDigest,
      };
      void track(meta);
      return {
        status: "accepted", reservationId, caseId,
        requestedTokens: requestedInput ?? tokenCeiling, ceilingTokens: tokenCeiling, remainingTokens: claim.remainingTokens, clampTokens,
        ...(spawned.gauntletRunId ? { gauntletRunId: spawned.gauntletRunId } : {}),
        ...(dispatchRecorded ? {} : { dispatchRecorded: false }),
        evidence: [`case-escalation:${reservationId}`],
      } as unknown as Json;
    });
  };

  return {
    id: "workbench:case-escalate",
    provides: [{ id: CASE_ESCALATE_CAPABILITY, version: "1.0.0", semanticRef: options.semanticRef }],
    activate(fiber) {
      fiber.provide({ id: CASE_ESCALATE_CAPABILITY, version: "1.0.0", semanticRef: options.semanticRef }, handler);
      if (options.sweepOnActivate !== false) void sweep().catch(() => undefined);
    },
    sweep,
    whenIdle,
  };
}
