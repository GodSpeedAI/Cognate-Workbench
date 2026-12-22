// Cognitive-navigation capabilities (local harness proof; candidates for core promotion are listed
// in docs/known-gaps.md). They sit on `@godspeedai/cognate-execution` (files/processes in a named world) and the
// durable event log (`agent.cognitive` records facts). Nothing here keeps its own store: the Case,
// Reality and lineage are folds of events, so a restart reconstructs them.
//
//   case.open / criterion.freeze      declare the desired difference and freeze its observer
//   world.freeze                      baseline | candidate manifest -> worldHash (SHA-256) + lineage
//   world.fork / world.discard        a disposable execution world forked from a settled world
//   verification.run                  run the frozen criterion's checks; the *process result* is the fact
//   case.derive                       CaseProjection + Reality, folded from events
//   affordance.field                  the Case's current/blocked moves, from the one resolver
//   world.settle                      human-only promotion of a candidate to the settled world
//   risk.assess                       mediation (Sentinel + RiskPreflight [+ extra mods]) for one operation
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecInput, ExecResult, ExecutionWorldRegistry, ListInput, ListResult, ReadInput, ReadResult } from "@godspeedai/cognate-execution";
import type { Json } from "@godspeedai/cognate-events";
import type { CapabilityLease, Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { AGENT_COGNITIVE } from "../agents/agentCognitive.ts";
import { hashOf } from "../cognitive/canonical.ts";
import { checkPromotion, foldLineage, worldHash, worldManifest, WORLD_EVENTS, type WorldManifest } from "../cognitive/world.ts";
import { freezeCriterion, reviseCriterion, type CriterionSpec, type FrozenCriterion } from "../cognitive/criterion.ts";
import { deriveGroundedCase, type BudgetRemaining, type PreviewOptions } from "../cognitive/affordanceFacts.ts";
import { mayStartNow } from "../processGate.ts";
import { CASE_EVENTS, deriveCase, reality, type CaseEvent, type CaseProjection } from "../cognitive/case.ts";
import type { PossibleOperation } from "../cognitive/affordance.ts";
import { createMediationHost, type MediatorSpec, type Outcome } from "../cognitive/mediation.ts";
import { sentinel, type Finding } from "../cognitive/sentinel.ts";
import { classifyDestructive, riskPreflight, type Impact } from "../cognitive/preflight.ts";
import type { SurfaceEnvelope } from "@godspeedai/cognate-ui-astryx";
import {
  LOCAL_LABEL_AUTHORITY, attemptsUsedOf, buildComparisonInputs, comparisonExclusions, comparisonLineage,
  comparisonProjection, declarationClaimedDigest, judgeRound, roundIdFor, roundQualificationOf, searchEligibility,
  validateExperimentDeclaration, foldSearch,
  type ExperimentAttempt, type ExperimentAttemptExecutor, type ExperimentAttemptOutcome, type ExperimentAttemptRequest,
  type ExperimentDeclaration, type ExperimentRound, type ExperimentSeaForge, type RoundStatus,
} from "../cognitive/experiment.ts";
import { CRITERION_OWNER, SNAPSHOT_SOURCE_KIND, latestApprovedCriterionPayload, readApprovedCriterionView } from "../workbench/criterion.ts";
import { acceptMethod, recommendFromRounds } from "../cognitive/method.ts";
import { contextOf, createFocusStore, parseRef, envelopeFor, authenticatedFocusActor, type FocusContext, type FocusActor, type FocusProposal, type SemanticOp } from "../cognitive/focus.ts";
import { HUMAN_SETTLE_ACT, LOCAL_LABEL_ONLY, LOCAL_SETTLEMENT, governedSettlement } from "../settlement/provenance.ts";
import { writerStateAsOf } from "../settlement/writer.ts";
import { isDirectOperator, requireOperator } from "../workbench/operatorGuard.ts";
import { containedLocalWorld } from "../localContainment.ts";

const IGNORED = new Set([".git", "node_modules"]);

/** The operations a coding Case may offer. Pure data; the resolver decides which are reachable. */
export const CASE_OPERATIONS: readonly PossibleOperation[] = [
  { id: "propose-change", governed: true, label: "Propose change in a candidate world", purpose: "produce a candidate", advances: "the desired outcome", capability: "tool.edit", produces: ["candidate.exists"], requires: ["baseline.frozen"], priority: 3 },
  { id: "run-verification", governed: true, label: "Run frozen checks", purpose: "behavioral evidence", advances: "verification", capability: "tool.bash", requires: ["candidate.exists", "criterion.frozen"], produces: ["verification.ran"], priority: 5 },
  { id: "inspect-failure", governed: true, label: "Inspect first failing check", purpose: "locate the material deviation", advances: "repair", capability: "tool.read", requires: ["verification.failed"], priority: 6 },
  { id: "settle", governed: true, label: "Settle candidate", purpose: "promote candidate to the settled world", advances: "settlement", requires: ["verification.passed", "settlement.reachable", "candidate.current", "writer.legacy", "evidence.recorded"], authority: "human" },
];

/**
 * A move is *evaluated* when its eligibility can hold only under an intact Frozen Criterion: it
 * requires the criterion itself, or a fact only a criterion-bound observation can establish
 * (`verification.ran|passed|failed`). The set is a property of the bounded `CASE_OPERATIONS`
 * catalogue, never of a caller-supplied list.
 */
function isEvaluatedMove(op: PossibleOperation): boolean {
  return (op.requires ?? []).some((key) => key === "criterion.frozen" || key.startsWith("verification."));
}

export interface CognitiveOptions {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly registry: ExecutionWorldRegistry;
  /** Where disposable fork directories live. */
  readonly forkRoot?: string;
  /** Extra lower-trust mediators (e.g. a user toy mod in tests). Registered under the host's user tier only. */
  readonly extraMediators?: readonly MediatorSpec[];
  /** Per-capability IDM bindings; preferred over the legacy component-wide anchor. */
  readonly semanticRefs?: Readonly<Record<string, SemanticRef>>;
  /** Legacy single-anchor option retained for external and test callers. */
  readonly semanticRef?: SemanticRef;
  /** #229 contained-attempt seam: executes one round attempt. Absent ⇒ the governed-run executor below. */
  readonly experimentAttempt?: ExperimentAttemptExecutor;
  /** #229 comparison presentation seam (the SEA-Forge authority client in production). */
  readonly experimentSeaForge?: ExperimentSeaForge;
  /** #111: read-only authority preview port for the affordance field. Advisory; invocation still calls `decide`. */
  readonly authorityPreview?: PreviewOptions;
  /** #111: remaining assignment budget for a Case (null/absent = unknown, so payment-unverified). */
  readonly assignmentBudget?: (caseId: string) => BudgetRemaining | null | Promise<BudgetRemaining | null>;
  /** Deadline for one governed attempt (run + settlement), ms. Default 600_000. */
  readonly experimentAttemptTimeoutMs?: number;
}

type Lease = CapabilityLease;
async function call<I, O>(lease: Lease, input: I, ctx: HandlerContext): Promise<O> {
  const result = await lease.invoke(input, ctx);
  if (result.ok) return result.value as O;
  const failure = result.failure;
  if (failure.kind === "failed") throw failure.error;
  throw new Error(`capability ${lease.contract.id} failed: ${failure.kind}`);
}

async function waitDone(service: RuntimeService, caller: Caller, runId: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const run = await service.getRun(caller, { runId });
    if (run.status === "completed") return;
    if (run.status === "failed" || run.status === "cancelled") throw new Error(`cognitive record failed: run ${runId} ${run.status}`);
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`cognitive record timed out: ${runId}`);
}

export function cognitiveComponent(options: CognitiveOptions): Component {
  const ids = ["case.open", "criterion.freeze", "world.freeze", "world.fork", "world.attach", "world.discard", "verification.run", "case.derive", "affordance.field", "world.settle", "risk.assess", "case.observe", "ui.focus.publish", "ui.context", "ui.request", "ui.pending", "experiment.round", "experiment.status", "method.review", "method.accept", "method.active"];
  const contract = (id: string) => ({
    id,
    version: "1.0.0",
    semanticRef: options.semanticRefs?.[id] ?? options.semanticRef,
  });
  const forkBase = options.forkRoot ?? tmpdir();
  // Ephemeral attention bridge: the page publishes the human's FocusContext; an agent may ask the
  // page to render a Surface. In-memory by design — never an event, lost on restart, never truth.
  const focusStore = createFocusStore();
  // PR74: per-case scheduler serialization. experiment.round reads the fold, executes attempts
  // (awaits), then records — without a lock two overlapping direct calls could both read zero
  // rounds, derive index 0, and record duplicate round 0 under fresh idempotency keys. The lock
  // is held from the handler's first read through its last record; the next call then re-reads
  // the fold inside the lock and advances at the true next index. (Single-process host, the
  // documented posture; cross-process stores keep their existing fencing duties.)
  const experimentLocks = new Map<string, Promise<void>>();
  const withExperimentLock = async <T>(caseId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = experimentLocks.get(caseId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const tail = prev.then(() => mine);
    experimentLocks.set(caseId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (experimentLocks.get(caseId) === tail) experimentLocks.delete(caseId);
    }
  };
  let pendingRequests: { readonly id: string; readonly surface: SurfaceEnvelope }[] = [];

  async function record(eventType: string, payload: Record<string, unknown>): Promise<void> {
    const service = options.getService();
    const { runId } = await service.startRun(options.systemCaller, { agent: AGENT_COGNITIVE, input: { eventType, payload } as unknown as Json, idempotencyKey: randomUUID() });
    await waitDone(service, options.systemCaller, runId);
  }
  async function events(caller: Caller): Promise<CaseEvent[]> {
    const out: CaseEvent[] = [];
    for await (const e of options.getService().events(caller, {})) out.push({ position: e.position, eventType: e.eventType, metadata: e.metadata, payload: (e.payload ?? {}) as Record<string, unknown> });
    return out;
  }
  const callerOf = (ctx: HandlerContext): Caller => ({ actor: ctx.actor, tenant: ctx.tenant });
  // Provider resolution alone cannot establish policy, lease or payment eligibility.
  // Neither read capability accepts authority facts from its caller.
  const caseContext = (ctx: HandlerContext) => ({
    operations: CASE_OPERATIONS,
    facts: { availableCapabilities: null, directOperator: isDirectOperator(ctx), recoveryAvailable: true, observerAvailable: true },
  });

  const grounding = (caseId: string) => ({
    ...(options.authorityPreview ? { preview: options.authorityPreview } : {}),
    ...(options.assignmentBudget ? { budget: () => options.assignmentBudget!(caseId) } : {}),
  });

  return {
    id: "cognitive:capabilities",
    provides: ids.map(contract),
    requires: {
      resolve: { capability: "filesystem.resolve" },
      read: { capability: "filesystem.readText" },
      list: { capability: "filesystem.list" },
      exec: { capability: "process.exec" },
    },
    activate(fiber) {
      const dep = fiber.dependencies;

      async function manifestOf(worldId: string, root: string, extra: { criterionHash?: string; methodHash?: string }, ctx0: HandlerContext): Promise<WorldManifest> {
        const files: Record<string, string> = {};
        const walk = async (rel: string, ctx: HandlerContext): Promise<void> => {
          const { path } = await call<{ worldId: string; root: string; path: string }, { path: string }>(dep.resolve!, { worldId, root, path: rel || "." }, ctx);
          const { entries } = await call<ListInput, ListResult>(dep.list!, { worldId, path }, ctx);
          for (const entry of entries) {
            if (IGNORED.has(entry.name)) continue;
            const childRel = rel ? `${rel}/${entry.name}` : entry.name;
            if (entry.kind === "directory") await walk(childRel, ctx);
            else if (entry.kind === "file") {
              const abs = (await call<{ worldId: string; root: string; path: string }, { path: string }>(dep.resolve!, { worldId, root, path: childRel }, ctx)).path;
              const { content } = await call<ReadInput, ReadResult>(dep.read!, { worldId, path: abs }, ctx);
              files[childRel] = createHash("sha256").update(content).digest("hex");
            }
          }
        };
        await walk("", ctx0);
        const repo = await call<ExecInput, ExecResult>(dep.exec!, { worldId, argv: ["git", "rev-parse", "HEAD"], cwd: root }, ctx0).catch(() => undefined);
        return worldManifest({
          files,
          ...(repo?.exitCode === 0 ? { repoSha: repo.stdout.trim() } : {}),
          semanticModelHash: hashOf("deepseek-harness-model"),
          policyHash: hashOf("deepseek-harness-app-policy"),
          environmentHash: hashOf({ worldKind: options.registry.get(worldId).kind }),
          ...extra,
        });
      }
      const withCtx = <I, O>(fn: (input: I, ctx: HandlerContext) => Promise<O>) => async (raw: unknown, ctx: HandlerContext): Promise<O> => {
        return fn(raw as I, ctx);
      };

      fiber.provide(contract("case.open"), withCtx(async (i: { caseId: string; desiredOutcome: string; unknowns?: string[]; checks?: { id: string; argv: string[] }[]; workspaceId?: string }) => {
        // `checks` map criterion check ids to the commands that observe them (declared up front, before any executor acts).
        // #222: an optional workspace binding lets `world.settle` resolve the case's settlement
        // writer; cases opened without one keep the pre-cutover behaviour (unattributable).
        await record("case.opened", { caseId: i.caseId, desiredOutcome: i.desiredOutcome, unknowns: i.unknowns ?? [], ...(i.checks ? { checks: i.checks as unknown as Json } : {}), ...(i.workspaceId ? { workspaceId: i.workspaceId } : {}) });
        return { caseId: i.caseId };
      }));

      fiber.provide(contract("criterion.freeze"), withCtx(async (i: { caseId: string; spec: CriterionSpec }, ctx) => {
        // The first criterion of a case is frozen as submitted. Replacing one is a revision and needs
        // human authority: the same rule `reviseCriterion` encodes. The refusal records nothing, so the
        // earlier criterion stays the case's effective one.
        const prior = [...(await events(options.systemCaller))].reverse().find((e) => e.eventType === CASE_EVENTS.criterion && e.payload.caseId === i.caseId)?.payload.criterion as FrozenCriterion | undefined;
        const { version: _submitted, ...next } = i.spec;
        const criterion = prior ? reviseCriterion(prior, next, ctx.actor) : freezeCriterion(i.spec);
        await record("criterion.frozen", { caseId: i.caseId, criterion: criterion as unknown as Json });
        return { criterionHash: criterion.criterionHash };
      }));

      fiber.provide(contract("world.freeze"), withCtx(async (i: { caseId: string; kind: "baseline" | "candidate"; worldId: string; root: string; parentWorldHash?: string; sandboxId?: string; criterionHash?: string; methodHash?: string; runId?: string }, ctx) => {
        const manifest = await manifestOf(i.worldId, i.root, { ...(i.criterionHash ? { criterionHash: i.criterionHash } : {}), ...(i.methodHash ? { methodHash: i.methodHash } : {}) }, ctx);
        const hash = worldHash(manifest);
        if (i.kind === "baseline") await record(WORLD_EVENTS.baseline, { worldHash: hash, manifest: manifest as unknown as Json, caseId: i.caseId, ...(i.runId ? { runId: i.runId } : {}) });
        else await record(WORLD_EVENTS.candidate, { candidateHash: hash, parentWorldHash: i.parentWorldHash ?? null, manifest: manifest as unknown as Json, caseId: i.caseId, ...(i.sandboxId ? { sandboxId: i.sandboxId } : {}), ...(i.runId ? { runId: i.runId } : {}) });
        return { worldHash: hash };
      }));

      fiber.provide(contract("world.fork"), withCtx(async (i: { sourceRoot: string; sandboxId?: string }) => {
        // Local-directory fork provider. It is NOT CubeSandbox: isolation is a copied directory
        // under its own execution world id. The lineage events, not this directory, are the truth.
        const sandboxId = i.sandboxId ?? `sbx-${randomUUID().slice(0, 8)}`;
        const dir = await mkdtemp(join(forkBase, `${sandboxId}-`));
        await cp(i.sourceRoot, dir, { recursive: true });
        options.registry.register(containedLocalWorld({ worldId: sandboxId, metadata: { isolation: "directory-copy", provider: "local-fork", cubeSandbox: "absent", root: dir } }));
        return { sandboxId, root: dir };
      }));

      fiber.provide(contract("world.attach"), withCtx(async (i: { sandboxId: string; root: string }) => {
        // After a restart the in-memory fork provider is gone (fail closed). Re-attaching is an
        // explicit act over a directory that still exists; lineage never depended on it.
        if (!options.registry.has(i.sandboxId)) options.registry.register(containedLocalWorld({ worldId: i.sandboxId, metadata: { isolation: "directory-copy", provider: "local-fork", cubeSandbox: "absent", root: i.root } }));
        return { attached: i.sandboxId };
      }));

      fiber.provide(contract("world.discard"), withCtx(async (i: { sandboxId: string; root: string }) => {
        await options.registry.unregister(i.sandboxId);
        await rm(i.root, { recursive: true, force: true });
        return { discarded: i.sandboxId };
      }));

      fiber.provide(contract("verification.run"), withCtx(async (i: { caseId: string; worldId: string; root: string; candidateHash: string; checks: { id: string; argv: string[] }[] }, ctx) => {
        const evs = await events(callerOf(ctx));
        const criterion = [...evs].reverse().find((e) => e.eventType === CASE_EVENTS.criterion && e.payload.caseId === i.caseId)?.payload.criterion as FrozenCriterion | undefined;
        if (!criterion) throw new Error("verification.run: no frozen criterion for this case");
        const results: { checkId: string; passed: boolean }[] = [];
        for (const check of i.checks) {
          if (!criterion.requiredChecks.includes(check.id)) throw new Error(`verification.run: ${check.id} is not in the frozen criterion`);
          const r = await call<ExecInput, ExecResult>(dep.exec!, { worldId: i.worldId, argv: check.argv, cwd: i.root, timeoutMs: 60_000 }, ctx);
          const passed = r.exitCode === 0 && !r.timedOut;
          await record(CASE_EVENTS.verification, { caseId: i.caseId, checkId: check.id, passed, criterionHash: criterion.criterionHash, candidateHash: i.candidateHash, exitCode: r.exitCode, tail: (r.stdout + r.stderr).slice(-400) });
          results.push({ checkId: check.id, passed });
        }
        return { results };
      }));

      // LiveVerify core: after a consequential change, freeze the candidate world and run the Case's
      // declared checks. Quiet when nothing changed; the *process results* are the recorded facts.
      fiber.provide(contract("case.observe"), withCtx(async (i: { caseId: string; worldId: string; root: string }, ctx) => {
        const evs = await events(callerOf(ctx));
        const opened = evs.find((e) => e.eventType === CASE_EVENTS.opened && e.payload.caseId === i.caseId);
        const checks = (opened?.payload.checks as { id: string; argv: string[] }[] | undefined) ?? [];
        const crit = [...evs].reverse().find((e) => e.eventType === CASE_EVENTS.criterion && e.payload.caseId === i.caseId)?.payload.criterion as FrozenCriterion | undefined;
        const lineage = foldLineage(evs);
        if (checks.length === 0 || !crit || !lineage.settledHead) return { observed: false };
        const manifest = await manifestOf(i.worldId, i.root, { criterionHash: crit.criterionHash }, ctx);
        const hash = worldHash(manifest);
        const baseline = lineage.worlds.get(lineage.settledHead)?.manifest;
        if (baseline && worldHash({ ...baseline, criterionHash: crit.criterionHash }) === hash) return { observed: false, reason: "unchanged from settled world" };
        // Facts are returned, not recorded here: this runs inside an agent run, which emits them itself
        // (`ctx.emit`) so the agent stays deterministic and never waits on a child run.
        const facts: { eventType: string; payload: Record<string, unknown> }[] = [];
        if (!lineage.worlds.has(hash)) facts.push({ eventType: WORLD_EVENTS.candidate, payload: { candidateHash: hash, parentWorldHash: lineage.settledHead, manifest: manifest as unknown as Json, caseId: i.caseId } });
        let healthy = true;
        for (const check of checks) {
          let r: ExecResult;
          try {
            r = await call<ExecInput, ExecResult>(dep.exec!, { worldId: i.worldId, argv: check.argv, cwd: i.root, timeoutMs: 60_000 }, ctx);
          } catch (error) {
            // Read Only was chosen since the last check started: this one and the rest are not run.
            if (await mayStartNow()) throw error;
            healthy = false;
            break;
          }
          const passed = r.exitCode === 0 && !r.timedOut;
          healthy = healthy && passed;
          facts.push({ eventType: CASE_EVENTS.verification, payload: { caseId: i.caseId, checkId: check.id, passed, criterionHash: crit.criterionHash, candidateHash: hash, exitCode: r.exitCode, tail: (r.stdout + r.stderr).slice(-400) } });
        }
        return { observed: true, candidateHash: hash, healthy, facts: facts as unknown as Json };
      }));

      fiber.provide(contract("affordance.field"), withCtx(async (i: { caseId: string; operation?: string }, ctx) => {
        // Read-only: the Case's current/blocked moves, resolved by the one existing resolver
        // (`resolveAffordances` via `deriveCase`) over the bounded `CASE_OPERATIONS` catalogue. The
        // optional single `operation` names one catalogue move the caller wants evaluated; an
        // evaluated move with no applicable Frozen Criterion is refused, never silently reported as
        // reachable. There is no caller-supplied operation list and no second catalogue.
        const evs = await events(callerOf(ctx));
        if (!evs.some((e) => e.eventType === CASE_EVENTS.opened && e.payload.caseId === i.caseId)) throw new Error(`affordance.field: unknown case ${i.caseId}`);
        const projection = await deriveGroundedCase(i.caseId, evs, caseContext(ctx), grounding(i.caseId));
        if (i.operation !== undefined) {
          const op = CASE_OPERATIONS.find((o) => o.id === i.operation);
          if (!op) throw new Error(`affordance.field: unknown operation ${i.operation}`);
          const criterionApplies = projection.settlementConditions.find((c) => c.id === "criterion")?.satisfied === true;
          if (isEvaluatedMove(op) && !criterionApplies) throw new Error(`affordance.field refused: ${i.operation} is an evaluated move and no frozen criterion applies to case ${i.caseId}`);
        }
        return projection.field as unknown as Json;
      }));

      fiber.provide(contract("case.derive"), withCtx(async (i: { caseId: string }, ctx) => {
        const evs = await events(callerOf(ctx));
        const projection: CaseProjection = await deriveGroundedCase(i.caseId, evs, {
          ...caseContext(ctx),
          optional: [{ id: "fresh-context-critic", label: "Fresh-context critic", payment: "unknown" }],
        }, grounding(i.caseId));
        const recs = evs.filter((e) => e.eventType === "method.recommended").map((e) => e.payload);
        const accepted = new Set(evs.filter((e) => e.eventType === "method.accepted").map((e) => e.payload.recommendationId));
        const search = foldSearch(roundsOf(evs, i.caseId));
        const evidence = new Set(projection.evidencePositions);
        const lineage = foldLineage(evs);
        return {
          case: projection as unknown as Json,
          reality: reality(evs) as unknown as Json,
          evidence: evs.filter((e) => evidence.has(e.position)).map((e) => ({ position: e.position, checkId: String(e.payload.checkId), passed: e.payload.passed === true })) as unknown as Json,
          search: { rounds: search.rounds.map((r) => ({ roundId: r.roundId, candidateWorldHash: r.candidateWorldHash ?? null, result: r.result, decision: r.decision, qualification: roundQualificationOf(r), status: r.status ?? "completed", attempts: r.attempts?.length ?? 0, ...(r.score === undefined ? {} : { score: r.score }) })), best: (search.bestRound?.candidateWorldHash ?? null) as Json, criterionHash: (projection.criterionHash ?? null) as Json, comparison: (comparisonProjection(comparisonOf(evs, i.caseId)) ?? null) as Json } as unknown as Json,
          method: { activeMethodHash: activeMethod(evs), recommendations: recs.filter((r) => !accepted.has(r.id)) } as unknown as Json,
          settledHead: (lineage.settledHead ?? null) as Json,
        };
      }));

      fiber.provide(contract("world.settle"), withCtx(async (i: { caseId: string; candidateHash: string; workspaceId?: string }, ctx) => {
        // Settlement is a human act. A call from inside an agent run is never human authority,
        // however the run was started.
        if (ctx.runId) throw new Error("world.settle: settlement is a human act and cannot be invoked from a run");
        const evs = await events(callerOf(ctx));
        // #222 R1: local verdict authority is retired in cut-over workspaces. The workspace is
        // the call's `workspaceId` when supplied, else the one bound at `case.open`; a case
        // bound to a converged (or paused, epoch>=1) workspace can no longer locally settle.
        // Legacy workspaces — and cases with no resolvable workspace — are unchanged.
        const caseWorkspace = typeof evs.find((e) => e.eventType === CASE_EVENTS.opened && e.payload.caseId === i.caseId)?.payload.workspaceId === "string"
          ? (evs.find((e) => e.eventType === CASE_EVENTS.opened && e.payload.caseId === i.caseId)?.payload.workspaceId as string)
          : undefined;
        // #73 T2: the case's recorded binding wins. A supplied id must be a non-empty string
        // and must not conflict with the binding — otherwise a converged case could be settled
        // locally by naming some other (legacy) workspace, or skip the guard with "".
        if (i.workspaceId !== undefined && (typeof i.workspaceId !== "string" || !i.workspaceId)) {
          throw new Error("world.settle refused: workspaceId must be a non-empty string when supplied");
        }
        if (caseWorkspace && i.workspaceId && i.workspaceId !== caseWorkspace) {
          throw new Error(`world.settle refused: supplied workspaceId ${i.workspaceId} conflicts with the case's recorded workspace ${caseWorkspace}`);
        }
        const workspaceId = caseWorkspace ?? i.workspaceId;
        if (workspaceId) {
          const writer = writerStateAsOf(evs, workspaceId);
          if (writer.mode !== "legacy") {
            throw new Error(`world.settle refused: workspace ${workspaceId} is cut over to the converged settlement writer (epoch ${writer.epoch}, ${writer.mode}); local verdict authority is retired there (#222 R1)`);
          }
        }
        const projection = deriveCase(i.caseId, evs, { operations: CASE_OPERATIONS, facts: { availableCapabilities: new Set(), recoveryAvailable: true, observerAvailable: true } });
        const lineage = foldLineage(evs);
        const decision = checkPromotion(lineage, {
          candidateHash: i.candidateHash,
          authority: { actorId: ctx.actor.id, kind: ctx.actor.kind },
          evidenceRefs: projection.candidateWorldHash === i.candidateHash ? projection.evidencePositions.map(String) : [],
          settlementReachable: projection.candidateWorldHash === i.candidateHash && projection.settlementReachable,
        });
        if (!decision.ok) throw new Error(`world.settle refused: ${decision.reason}`);
        // #229 AC6 demotion (scoped): this explicit human act in a legacy workspace wears the
        // local label (`verdictAuthority:"local-label-only"` + `settlementScope:"local"`) — it is
        // not governed/SEA settlement — but as the legacy writer (#222) it carries explicit-act
        // provenance (`settlementAct:"human-world-settle"`) and still promotes settledHead here.
        // Judge-derived labels never carry the act stamp and never promote; converged
        // workspaces refused above (#222 R1).
        await record(WORLD_EVENTS.settled, { worldHash: i.candidateHash, parentWorldHash: lineage.worlds.get(i.candidateHash)?.parentWorldHash ?? null, caseId: i.caseId, evidenceRefs: projection.evidencePositions.map(String), authority: { actorId: ctx.actor.id, kind: ctx.actor.kind }, ...LOCAL_SETTLEMENT, ...LOCAL_LABEL_ONLY, ...HUMAN_SETTLE_ACT });
        return { settled: i.candidateHash };
      }));

      const focusEnv = async (ctx: HandlerContext) => ({ events: await events(callerOf(ctx)), caseContext: caseContext(ctx) });

      // Operator attention (Q10/Q31). Only the operator's own act moves focus; an agent or
      // page-mediated principal may propose one. The guard is the same identity boundary approvals
      // use, and its refusal names the runtime-authenticated origin, which survives the transport.
      const queueEnvelope = (surface: SurfaceEnvelope): void => {
        pendingRequests = [...pendingRequests.filter((r) => r.id !== surface.surfaceId), { id: surface.surfaceId, surface }];
      };
      const recordProposal = async (ctx: HandlerContext, proposal: FocusProposal): Promise<void> => {
        // Record the proposal durably, attributed to the cognitive recorder. On the client
        // (page-mediated) path the recording run is awaited; inside a run it is submitted
        // fire-and-forget, because the outer run already holds the single admission slot.
        if (ctx.runId) {
          void options.getService().startRun(options.systemCaller, { agent: AGENT_COGNITIVE, input: { eventType: "ui.focus.proposed", payload: proposal } as unknown as Json, idempotencyKey: randomUUID() }).catch(() => undefined);
          return;
        }
        await record("ui.focus.proposed", proposal as unknown as Record<string, unknown>);
      };

      fiber.provide(contract("ui.focus.publish"), withCtx(async (i: { focus: FocusContext | null }, ctx) => {
        // The operator's own act. Anything else that reaches the publish path is claiming the
        // operator's identity through the transport; the authenticated origin survives, so refuse
        // and name the real origin rather than moving focus.
        await requireOperator(ctx, "ui.focus.publish");
        focusStore.set(i.focus ?? undefined);
        return { actor: "operator" as const, focused: (focusStore.get()?.ref ?? null) as unknown as Json };
      }));

      fiber.provide(contract("ui.context"), withCtx(async (_i: Record<string, never>, ctx) => {
        // Smallest useful neighbourhood around the human's current attention; never the whole Case.
        const f = focusStore.get();
        return { focused: f !== undefined, neighborhood: (f ? contextOf(f, await focusEnv(ctx)) ?? null : null) as unknown as Json };
      }));

      fiber.provide(contract("ui.request"), withCtx(async (i: { op: "inspect" | "timeline" | "compare" | "focus"; ref?: string; left?: string; right?: string; origin?: FocusActor }, ctx) => {
        // Representation request only: builds a shared envelope from recorded facts and queues it for the
        // page. No mutation of case, lineage, criterion or evidence is possible through this path.
        const f = focusStore.get();
        const need = (r: string | undefined): any => (r && parseRef(r) ? r : f?.ref);
        const env = await focusEnv(ctx);
        if (i.op === "focus") {
          if (!i.ref || !parseRef(i.ref)) throw new Error("ui.request: focus needs a semantic ref");
          // A request that claims the operator's own identity is refused here: only the operator's
          // own act moves focus, and the refusal names the origin the runtime authenticated.
          if (i.origin === "operator") await requireOperator(ctx, "ui.request: focus");
          const proposal = focusStore.propose({ ref: i.ref as FocusProposal["ref"], ...(f?.caseId ? { caseId: f.caseId } : {}), actor: authenticatedFocusActor(ctx), proposedBy: ctx.actor.id, at: new Date().toISOString(), status: "proposed" });
          await recordProposal(ctx, proposal);
          // Salient, governed-event warning: recorded and visible, but focus never moves.
          queueEnvelope({
            schemaVersion: "cognate.surface/2",
            surfaceId: `ui:focus-proposal:${proposal.ref}`,
            owner: "workbench",
            references: [],
            blocks: [{ kind: "callout", tone: "warning", text: `Focus unchanged \u2014 ${proposal.actor} proposed ${proposal.ref}: Only your own selection moves focus. The proposal was recorded.` }],
            operations: [],
          });
          return { status: "proposed", ref: proposal.ref, actor: proposal.actor } as unknown as Json;
        }
        const op: SemanticOp = i.op === "compare" ? { op: "compare", left: need(i.left), right: need(i.right) } : { op: i.op, ref: need(i.ref) };
        const surface = envelopeFor(op, env, f?.caseId);
        queueEnvelope(surface);
        return { requested: surface.surfaceId };
      }));

      fiber.provide(contract("ui.pending"), withCtx(async () => {
        const taken = pendingRequests;
        pendingRequests = [];
        const f = focusStore.get();
        return { surfaces: taken.map((r) => r.surface) as unknown as Json, focus: (f ?? null) as unknown as Json, proposals: focusStore.proposals() as unknown as Json };
      }));

      const DEFAULT_METHOD = hashOf("method:v0");
      const activeMethod = (evs: CaseEvent[]): string => ([...evs].reverse().find((e) => e.eventType === "method.accepted")?.payload.methodHash as string | undefined) ?? DEFAULT_METHOD;
      const roundsOf = (evs: CaseEvent[], caseId: string): ExperimentRound[] => evs.filter((e) => (e.eventType === "experiment.round.completed" || e.eventType === "experiment.round.recorded") && e.payload.caseId === caseId).map((e) => e.payload as unknown as ExperimentRound);
      const comparisonOf = (evs: CaseEvent[], caseId: string): Record<string, unknown> | undefined => [...evs].reverse().find((e) => e.eventType === "experiment.comparison.recorded" && e.payload.caseId === caseId)?.payload as Record<string, unknown> | undefined;
      const declarationOf = (evs: CaseEvent[], caseId: string): { declaration: ExperimentDeclaration; digest: string } | undefined => {
        const found = [...evs].reverse().find((e) => e.eventType === "experiment.declared" && e.payload.caseId === caseId)?.payload;
        const declaration = found?.declaration as ExperimentDeclaration | undefined;
        const digest = typeof found?.declarationDigest === "string" ? found.declarationDigest : undefined;
        return declaration && digest ? { declaration, digest } : undefined;
      };

      fiber.provide(contract("method.active"), withCtx(async (_i: Record<string, never>, ctx) => ({ methodHash: activeMethod(await events(callerOf(ctx))) })));

      fiber.provide(contract("experiment.status"), withCtx(async (i: { caseId: string; maxRounds?: number }, ctx) => {
        const evs = await events(callerOf(ctx));
        const c = deriveCase(i.caseId, evs, { operations: CASE_OPERATIONS, facts: { availableCapabilities: new Set(), recoveryAvailable: true, observerAvailable: true } });
        const rounds = roundsOf(evs, i.caseId);
        const declared = declarationOf(evs, i.caseId);
        const attemptsUsed = attemptsUsedOf(rounds);
        // Budget affordability comes from the frozen declaration when one exists (#229);
        // `maxRounds` remains the legacy caller's bound only without a declaration.
        const affordable = declared ? Math.max(0, declared.declaration.budget - attemptsUsed) : Math.max(0, (i.maxRounds ?? 0) - rounds.length);
        const eligibility = searchEligibility(c, { candidateExecutionAvailable: options.registry.has("local"), observerDiscriminates: (c.observation?.total ?? 0) > 0 || !!c.criterionHash, failuresDisposable: true, roundsAffordable: affordable, boundedScope: declared ? declared.declaration.budget > 0 : (i.maxRounds ?? 0) > 0 });
        const st = foldSearch(rounds);
        return {
          eligibility: eligibility as unknown as Json,
          rounds: rounds.length,
          best: (st.bestRound?.candidateWorldHash ?? null) as Json,
          criterionHash: (c.criterionHash ?? null) as Json,
          methodHash: activeMethod(evs),
          declaration: (declared ? { comparison: declared.declaration.comparison.identity, revision: declared.declaration.comparison.revision, repeats: declared.declaration.repeats, budget: declared.declaration.budget, digest: declared.digest } : null) as unknown as Json,
          attemptsUsed,
          nextIndex: rounds.length,
          roundList: rounds.map((r) => ({ roundId: r.roundId, index: r.roundIndex ?? null, status: r.status ?? "completed", qualification: roundQualificationOf(r), attempts: r.attempts?.length ?? 0, decisionId: r.attempts?.at(-1)?.decisionId ?? null, exclusionReason: r.exclusionReason ?? null, localLabel: r.localLabel ?? null })) as unknown as Json,
          comparison: (comparisonProjection(comparisonOf(evs, i.caseId)) ?? null) as unknown as Json,
        };
      }));

      // #229 contained attempt (production executor): one governed `agent.coding` run under the
      // Task's approved criterion, settled by the orchestrator's criterion path (#221/#222) —
      // bubblewrap-contained, never uncontained local exec. Ordinary failure returns a value;
      // a throw propagates as a crash-equivalent so restart replay stays deterministic.
      const governedAttempt = async (req: ExperimentAttemptRequest, ctx: HandlerContext): Promise<ExperimentAttemptOutcome> => {
        const caller = callerOf(ctx);
        const service = options.getService();
        const timeoutMs = options.experimentAttemptTimeoutMs ?? 600_000;
        const deadline = Date.now() + timeoutMs;
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
        // PR74 (session binding): the runtime resolves the admitted criterion from the SESSION
        // binding named by the correlation id, never from req.taskId — so validate that binding
        // as one consistent fact (session → declared Task + workspace) BEFORE starting anything.
        // A mismatch is a setup refusal (throw), not an attempt outcome: no run starts under
        // another Task's criterion.
        const bindingRows = (await service.readProjection(caller, { name: "session-task-bindings" })).rows.map((r) => r.value as { sessionId?: string; taskId?: string | null; workspaceId?: string });
        const binding = bindingRows.find((r) => r.sessionId === req.sessionId);
        if (!binding || binding.taskId !== req.taskId) {
          throw new Error(`experiment attempt refused: session ${req.sessionId} is not bound to task ${req.taskId}; refusing to execute under another task's criterion`);
        }
        if (binding.workspaceId && binding.workspaceId !== req.workspaceId) {
          throw new Error(`experiment attempt refused: session ${req.sessionId} is bound in workspace ${binding.workspaceId}, not ${req.workspaceId} (workspace mismatch)`);
        }
        // PR74 (deadline): a timed-out run is cancelled and drained BEFORE the attempt may be
        // recorded incomplete and retried under a new key — an abandoned run must never keep
        // executing (or hold serial admission) behind its replacement. If it cannot be drained
        // within the grace window, abort the invocation (throw): restart replays the same
        // deterministic idempotency key and re-attaches to the same run.
        const cancelAndDrain = async (id: string): Promise<boolean> => {
          await service.cancelRun(caller, { runId: id, reason: "experiment attempt deadline", idempotencyKey: `experiment-cancel:${id}` }).catch(() => undefined);
          const drainDeadline = Date.now() + 60_000;
          while (Date.now() <= drainDeadline) {
            const r = await service.getRun(caller, { runId: id }).catch(() => undefined);
            if (r && (r.status === "completed" || r.status === "failed" || r.status === "cancelled")) return true;
            await sleep(250);
          }
          return false;
        };
        const { runId } = await service.startRun(caller, { agent: "agent.coding", input: { sessionId: req.sessionId, workspaceId: req.workspaceId, message: req.prompt } as unknown as Json, idempotencyKey: req.idempotencyKey, correlationId: `session:${req.sessionId}` });
        for (;;) {
          const run = await service.getRun(caller, { runId });
          if (run.status === "failed" || run.status === "cancelled") return { status: "incomplete", runId, attemptId: `attempt-${runId}`, reason: `contained attempt run ${run.status}`.slice(0, 600) };
          if (run.status === "completed") break;
          if (Date.now() > deadline) {
            if (await cancelAndDrain(runId)) return { status: "incomplete", runId, attemptId: `attempt-${runId}`, reason: "contained attempt timed out; run cancelled and drained" };
            throw new Error(`experiment attempt timed out and run ${runId} could not be drained; aborting so restart replays the same attempt instead of overlapping it`);
          }
          // PR74: parked governance continuations are NEVER auto-approved here. Escalated
          // capability invocations park for the operator's approval UI; the approved-criterion
          // admission bridge (#221) handles its own authorized approvals at presentation, before
          // the run starts. A parked run simply waits until deadline (then cancel+drain above).
          await sleep(250);
        }
        // The orchestrator settles asynchronously after the run ends; await its final record.
        const SETTLED = "workbench.settlement.recorded";
        let recorded: Record<string, unknown> | undefined;
        while (Date.now() <= deadline) {
          const evs = await events(caller);
          recorded = [...evs].reverse().map((e) => e.payload).find((p) => p.runId === runId && p.final === true) as Record<string, unknown> | undefined;
          if (recorded) break;
          await sleep(250);
        }
        if (!recorded) return { status: "incomplete", runId, attemptId: `attempt-${runId}`, reason: "contained attempt produced no final settlement record" };
        const operationId = typeof recorded.operationId === "string" ? recorded.operationId : undefined;
        // worldRef comes from the run's own invocation authority metadata (the recorded
        // settlement payload omits it); read the raw run events, not the payload fold.
        let worldRef: string | undefined;
        for await (const e of service.events(caller, { runId })) {
          const meta = (e.metadata ?? {}) as Record<string, unknown>;
          const auth = ((meta.decision ?? {}) as Record<string, unknown>).authority as Record<string, unknown> | undefined;
          if (typeof auth?.worldRef === "string" && (operationId === undefined || auth.operationId === operationId)) worldRef = auth.worldRef;
        }
        const attemptId = typeof recorded.attemptId === "string" ? recorded.attemptId : `attempt-${runId}`;
        const decision = (recorded.criterionDecision ?? {}) as Record<string, unknown>;
        const decisionId = typeof decision.decision_id === "string" ? decision.decision_id : undefined;
        const outcome = typeof decision.outcome === "string" ? decision.outcome : undefined;
        if (recorded.criterionBasis === "sea-decision" && decisionId && outcome && outcome !== "refused") {
          return { status: "decided", qualification: outcome as ExperimentAttemptOutcome["qualification"], attemptId, runId, operationId, worldRef, decisionId };
        }
        if (recorded.criterionBasis === "sea-refused") {
          const refusal = (recorded.criterionDecisionRefused ?? {}) as Record<string, unknown>;
          return { status: "refused", attemptId, runId, operationId, worldRef, reason: String(refusal.error ?? recorded.reason ?? "SEA-Forge refused the criterion decision").slice(0, 600) };
        }
        if (recorded.criterionBasis === "sea-none") {
          return { status: "decided", qualification: "inconclusive", attemptId, runId, operationId, worldRef, reason: String(recorded.reason ?? "SEA-Forge reported no criterion decision").slice(0, 600) };
        }
        if (recorded.criterionBasis === "local-refusal") {
          return { status: "refused", attemptId, runId, operationId, worldRef, reason: String(recorded.reason ?? "criterion settlement locally refused").slice(0, 600) };
        }
        return { status: "decided", qualification: "inconclusive", attemptId, runId, operationId, worldRef, reason: "settlement recorded without a criterion decision" };
      };

      fiber.provide(contract("experiment.round"), withCtx(async (i: { caseId: string; taskId: string; sessionId: string; workspaceId: string; declaration: ExperimentDeclaration; prompt?: string; hypothesis?: string; residual?: string; baselineHash?: string; baselineScore?: number }, ctx) => withExperimentLock(i.caseId, async () => {
        const d = i.declaration;
        validateExperimentDeclaration(d);
        // PR74: the declaration must name the invoked Task — otherwise the scheduler could
        // record rounds (and a criterion hash) for one Task under another's decisions.
        if (d.task.identity !== `task:${i.taskId}`) {
          throw new Error(`experiment.round refused: declaration task ${d.task.identity} does not name task ${i.taskId} (task mismatch)`);
        }
        const claimed = declarationClaimedDigest(d);
        let evs = await events(callerOf(ctx));
        // Freeze-once: a presented declaration differing from the recorded one at this revision
        // is a substitution and refuses; identical re-presentation is idempotent (restart-safe).
        const frozen = declarationOf(evs, i.caseId);
        if (frozen && frozen.digest !== claimed.sha256) {
          throw new Error(`experiment.round refused: declaration for comparison ${d.comparison.identity} differs from the frozen declaration (digest ${frozen.digest}); a substitution requires a new approved revision`);
        }
        if (!frozen) await record("experiment.declared", { caseId: i.caseId, taskId: i.taskId, declaration: d as unknown as Json, declarationDigest: claimed.sha256 });
        evs = await events(callerOf(ctx));
        const crit = [...evs].reverse().find((e) => e.eventType === CASE_EVENTS.criterion && e.payload.caseId === i.caseId)?.payload.criterion as FrozenCriterion | undefined;
        // PR74: select by approval EVENT TYPE — a later settlement payload (taskId+criterionId,
        // no digest) must not hide the approval this task was judged under.
        const approved = latestApprovedCriterionPayload(evs, i.taskId);
        const approvedView = approved ? readApprovedCriterionView(approved) : undefined;
        const criterionDigest = approvedView
          ? { algorithm: approvedView.algorithm, encoding: approvedView.encoding, sha256: approvedView.digest, source: { owner: CRITERION_OWNER, kind: SNAPSHOT_SOURCE_KIND, identity: approvedView.criterionId, revision: approvedView.criterionRevision } }
          : crit ? { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: crit.criterionHash, source: { owner: CRITERION_OWNER, kind: "criterion", identity: i.caseId, revision: "rev-1" } }
          : undefined;
        if (!criterionDigest) throw new Error("experiment.round: no approved criterion for this task and no frozen case criterion — rounds cannot be evaluated");
        const lineage = foldLineage(evs);
        const execute = options.experimentAttempt ?? ((req: ExperimentAttemptRequest) => governedAttempt(req, ctx));
        let rounds = roundsOf(evs, i.caseId).filter((r) => r.declarationDigest === claimed.sha256);
        let attemptsUsed = attemptsUsedOf(rounds);
        let position = evs.length ? evs[evs.length - 1]!.position : 0;
        const recordedThisRun: string[] = [];
        let stoppedReason: string | undefined;
        // Declaration-driven advance (R2): attempt-driven sequential loop over the frozen
        // repeats/budget; WB time-based schedules are deliberately not reused. The next round
        // is derived from the event fold each iteration — no stored cursor exists to diverge.
        for (;;) {
          if (rounds.length >= d.repeats) { stoppedReason = "repeats-complete"; break; }
          if (attemptsUsed >= d.budget) { stoppedReason = "budget-exhausted"; break; }
          const index = rounds.length;
          const roundId = roundIdFor(d.comparison.identity, index);
          const attempts: ExperimentAttempt[] = [];
          let status: RoundStatus = "incomplete";
          let qualification: ExperimentAttempt["qualification"] | "refused" | "incomplete" | "budget-exhausted" = "incomplete";
          let score: number | undefined;
          let candidateWorldHash: string | undefined;
          let residual: string | undefined;
          for (;;) {
            if (attemptsUsed >= d.budget) { status = "budget-exhausted"; qualification = "budget-exhausted"; break; }
            const outcome = await execute({ caseId: i.caseId, taskId: i.taskId, sessionId: i.sessionId, workspaceId: i.workspaceId, roundId, attemptIndex: attempts.length, prompt: i.prompt ?? d.intervention, idempotencyKey: `experiment:${d.comparison.identity}:${index}:${attempts.length}` });
            attemptsUsed += 1;
            if (outcome.score !== undefined && Number.isFinite(outcome.score)) score = outcome.score;
            if (outcome.candidateWorldHash) candidateWorldHash = outcome.candidateWorldHash;
            if (outcome.residual) residual = outcome.residual;
            attempts.push({
              attemptId: outcome.attemptId ?? `${roundId}:attempt-${attempts.length}`,
              ...(outcome.runId ? { runId: outcome.runId } : {}),
              ...(outcome.operationId ? { operationId: outcome.operationId } : {}),
              ...(outcome.worldRef ? { worldRef: outcome.worldRef } : {}),
              ...(outcome.decisionId ? { decisionId: outcome.decisionId } : {}),
              ...(outcome.qualification ? { qualification: outcome.qualification } : {}),
              ...(outcome.reason ? { reason: outcome.reason.slice(0, 600) } : {}),
              ...(outcome.score !== undefined && Number.isFinite(outcome.score) ? { score: outcome.score } : {}),
              ...(outcome.baselinePassed !== undefined ? { baselinePassed: outcome.baselinePassed } : {}),
            });
            if (outcome.status === "decided") { status = "completed"; qualification = outcome.qualification ?? "inconclusive"; break; }
            if (attemptsUsed >= d.budget) { status = "budget-exhausted"; qualification = "budget-exhausted"; }
            else { status = outcome.status === "refused" ? "refused" : "incomplete"; qualification = outcome.status; }
            // A refused/incomplete attempt retries INSIDE the round (same roundId, attempts
            // preserved) while budget remains; the round index advances only on its record.
            if (status === "budget-exhausted") break;
          }
          const best = foldSearch(rounds).bestRound?.score;
          const label = judgeRound(status === "completed" && score !== undefined, score, best);
          const round: ExperimentRound = {
            roundId, caseId: i.caseId, roundIndex: index, declarationDigest: claimed.sha256,
            parentWorldHash: i.baselineHash ?? lineage.settledHead ?? "",
            ...(candidateWorldHash ? { candidateWorldHash } : {}),
            criterionHash: criterionDigest.sha256, methodHash: activeMethod(evs),
            hypothesis: i.hypothesis ?? d.intervention, operation: d.scoring_command,
            result: label.result, decision: label.decision,
            localLabel: { result: label.result, decision: label.decision, authority: LOCAL_LABEL_AUTHORITY },
            attempts, qualification: qualification as ExperimentRound["qualification"], status,
            ...(status !== "completed" ? { exclusionReason: status === "budget-exhausted" ? "budget_exhausted" : status } : {}),
            ...(score !== undefined ? { score } : {}), ...(residual ?? i.residual ? { residual: residual ?? i.residual } : {}),
            startedPosition: position, completedPosition: position + 1,
          };
          position += 1;
          await record(status === "completed" ? "experiment.round.completed" : "experiment.round.recorded", round as unknown as Record<string, unknown>);
          rounds = [...rounds, round];
          recordedThisRun.push(roundId);
        }
        // Comparison settlement (R1): presented once on a settled round's operation; the inline
        // SEA response is the record (fold-visible). No SEA readback verb is consulted.
        let comparison = comparisonProjection(comparisonOf(evs, i.caseId));
        if (!comparison && (rounds.length >= d.repeats || attemptsUsed >= d.budget)) {
          const chain = {
            declaration: d, declaration_digest: claimed, criterion_digest: criterionDigest,
            inputs: buildComparisonInputs(d, rounds, { ...(i.baselineScore !== undefined ? { baselineScore: i.baselineScore } : {}) }),
            budget_exhausted: attemptsUsed >= d.budget && rounds.length < d.repeats,
            exclusions: comparisonExclusions(d, rounds), lineage: comparisonLineage(rounds), eligible: true,
          };
          const presented = [...rounds].reverse().flatMap((r) => [...(r.attempts ?? [])].reverse()).find((a) => a.operationId && a.worldRef);
          const refuseComparison = async (reason: string): Promise<void> => {
            await record("experiment.comparison.recorded", { caseId: i.caseId, kind: "refused", reason: reason.slice(0, 600), declarationDigest: claimed.sha256, ...governedSettlement(null) });
          };
          if (!presented) await refuseComparison("no settled round operation to present the comparison on");
          else if (!options.experimentSeaForge) await refuseComparison("no SEA-Forge authority is configured; the comparison was not presented");
          else {
            const res = await options.experimentSeaForge.settle(presented.operationId!, presented.worldRef!, undefined, chain);
            if (!res.ok) await refuseComparison(`${res.errorClass}: ${res.error}`);
            else if (res.comparisonSettlement?.kind === "settlement") {
              await record("experiment.comparison.recorded", { caseId: i.caseId, kind: "settlement", settlement: res.comparisonSettlement.settlement as unknown as Json, operationId: presented.operationId, declarationDigest: claimed.sha256, ...governedSettlement(res.ledgerEntry) });
            } else if (res.comparisonSettlement?.kind === "refused") {
              await refuseComparison(`${res.comparisonSettlement.refusal.error_class}: ${res.comparisonSettlement.refusal.error}`);
            } else await refuseComparison("SEA-Forge reported no comparison settlement on the receipt");
          }
          comparison = comparisonProjection(comparisonOf(await events(callerOf(ctx)), i.caseId));
        }
        return {
          rounds: recordedThisRun as unknown as Json,
          attemptsUsed,
          nextIndex: rounds.length,
          stoppedReason: (stoppedReason ?? null) as Json,
          comparisonStatus: (comparison?.kind ?? null) as Json,
          comparisonOutcome: (comparison?.outcome ?? null) as Json,
        };
      })));

      fiber.provide(contract("method.review"), withCtx(async (i: { caseId: string; scope: string }, ctx) => {
        // The outer observer's whole authority: read rounds, write a *candidate* recommendation.
        const evs = await events(callerOf(ctx));
        const recs = recommendFromRounds(roundsOf(evs, i.caseId), { scope: i.scope, candidateChangeFor: (residual) => ({ change: `before settlement, require evidence addressing: ${residual}`, effect: "reduce recurrence of this residual" }) });
        for (const r of recs) if (!evs.some((e) => e.eventType === "method.recommended" && e.payload.id === r.id)) await record("method.recommended", r as unknown as Record<string, unknown>);
        return { recommendations: recs as unknown as Json, activeMethodHash: activeMethod(evs) };
      }));

      fiber.provide(contract("method.accept"), withCtx(async (i: { recommendationId: string; method: Json }, ctx) => {
        if (ctx.runId) throw new Error("method.accept: promotion is a human act and cannot be invoked from a run");
        const evs = await events(callerOf(ctx));
        const rec = evs.find((e) => e.eventType === "method.recommended" && e.payload.id === i.recommendationId)?.payload as unknown as import("../cognitive/method.ts").MethodRecommendation | undefined;
        if (!rec) throw new Error("method.accept: unknown recommendation");
        const next = acceptMethod({ activeMethodHash: activeMethod(evs), history: [] }, rec, i.method, { actorId: ctx.actor.id, kind: ctx.actor.kind });
        await record("method.accepted", { recommendationId: rec.id, methodHash: next.activeMethodHash, previousMethodHash: activeMethod(evs), acceptedBy: ctx.actor.id });
        return { methodHash: next.activeMethodHash };
      }));

      fiber.provide(contract("risk.assess"), withCtx(async (i: { worldId: string; root: string; command: string; tool: string; toolCallId: string; caseId?: string; origin?: { id: string; kind: "agent" | "user" } }, ctx) => {
        const findings: Finding[] = [];
        const host = createMediationHost();
        host.register(sentinel({ emit: (f) => findings.push(f) }));
        host.register(riskPreflight(async (_command, targets): Promise<Impact> => {
          // A count that may not be taken any more is reported as none; the command itself is refused anyway.
          const run = (argv: string[]) => call<ExecInput, ExecResult>(dep.exec!, { worldId: i.worldId, argv, cwd: i.root }, ctx).catch(async (error) => {
            if (await mayStartNow()) throw error;
            return { exitCode: 1, stdout: "", stderr: "", timedOut: false } as ExecResult;
          });
          const count = await run(["bash", "-lc", `find ${targets.map((t) => JSON.stringify(t)).join(" ")} -type f 2>/dev/null | wc -l`]);
          const dirty = await run(["bash", "-lc", `git status --porcelain -- ${targets.map((t) => JSON.stringify(t)).join(" ")} 2>/dev/null | wc -l`]);
          return { files: Number(count.stdout.trim()) || 0, uncommitted: Number(dirty.stdout.trim()) || 0, recovery: "tracked files restore from git; untracked/uncommitted changes in the target are not recoverable" };
        }));
        for (const m of options.extraMediators ?? []) host.register(m);
        const { outcome, trace } = await host.run(
          { family: "capability.invoke", origin: i.origin ?? { id: "agent.coding", kind: "agent" }, input: { tool: i.tool, command: i.command, toolCallId: i.toolCallId, caseId: i.caseId } },
          // Shadow-safe core: a pure classification, no side effects.
          (event): Outcome => ({ ok: true, value: { approvalRequired: classifyDestructive(String((event.input as { command?: string }).command ?? "")) !== undefined } }),
        );
        const value = outcome.ok ? (outcome.value as { approvalRequired: boolean; surface?: SurfaceEnvelope }) : { approvalRequired: true };
        return { approvalRequired: value.approvalRequired, ...(value.surface ? { surface: value.surface as unknown as Json } : {}), findings: findings as unknown as Json, trace: trace as unknown as Json, denied: !outcome.ok };
      }));
    },
  };
}
