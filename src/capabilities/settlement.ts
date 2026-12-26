// Operator surface of governed settlement (readiness P03, WB-1):
// - `workspace.proof.declare` fixes the proof a workspace's agent runs are judged by. Only a direct human
//   operator, outside any run, may declare it, so an agent can never choose how its own work is judged.
//   A declaration applies to runs that start after it.
// - `workspace.proof.declare_contract` (readiness P05) takes that proof from a SWE_SEED eval spec in the
//   workspace, pinned by the operator's sha256: SWE_SEED checks the digest and exports the command_check as it
//   would run it. The declaration records the contract (spec id, check id, digest) as the proof's source.
//   With COGNATE_PROOF_SOURCE=swe_seed it is the only way to declare a proof.
// - `workspace.proof.current` reports the proof a workspace's runs are judged by now: the latest declaration, the
//   proof source the operator configured, and whether settlement runs at all. Read-only, operator only.
// - `settlement.status` reports, per run, what RealityTrace observed and what SEA-Forge settled.
// - `evidence.why` (#220): the governed, recorded, operator-only read-only provenance lookup behind
//   a pinned evidence reference. It resolves server-side from settlement evidence/recorded payloads
//   and the task-outcomes fold (client provenance beyond ids + lookupId is never trusted), returns
//   a summaries/identifiers-only allowlist result, records it as `workbench.evidence.lookup.recorded`
//   beside the original, and dedupes retries by the client-minted lookupId. It carries no narration:
//   a later model interpretation must arrive as a communication-class record of its own (AC7).
import { readable } from "../workbench/readable.ts";
import { randomUUID } from "node:crypto";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { isDirectOperator, operatorOnly, requireOperator } from "../workbench/operatorGuard.ts";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { AGENT_CONFIG } from "../agents/agentConfig.ts";
import { PROOF_DECLARED, SETTLEMENT_EVIDENCE, SETTLEMENT_RECORDED, workspaceRoot } from "../settlement/orchestrator.ts";
import { ENV_PROOF_SOURCE, exportSweSeedProof, normaliseSha256, type SweSeedSettings } from "../settlement/sweSeed.ts";
import { normCriterionId, normTaskId, standingClassOf, type TaskOutcomeRow } from "../workbench/outcomeProjection.ts";
import { EVIDENCE_LOOKUP_EVENT_TYPE, criterionPinnedRef, materialPinnedRef, observationPinnedRef } from "../workbench/conversationProjection.ts";

export const PROOF_DECLARE = "workspace.proof.declare";
export const PROOF_DECLARE_CONTRACT = "workspace.proof.declare_contract";
export const PROOF_CURRENT = "workspace.proof.current";
export const SETTLEMENT_STATUS = "settlement.status";
export const EVIDENCE_WHY = "evidence.why";

/** Durably record workbench.* events through the replay-safe configuration agent, and wait until committed. */
export async function recordWorkbenchEvents(service: RuntimeService, caller: Caller, events: readonly { readonly type: string; readonly payload: Json }[], correlationId?: string): Promise<void> {
  const { runId } = await service.startRun(caller, {
    agent: AGENT_CONFIG,
    input: { kind: "workbench.recorded", events: JSON.parse(JSON.stringify(events)) as Json },
    idempotencyKey: randomUUID(),
    ...(correlationId ? { correlationId } : {}),
  });
  for (let i = 0; i < 2000; i++) {
    const run = await service.getRun(caller, { runId });
    if (run.status === "completed") return readable(service, caller, runId, ["workbench", "task-outcomes"]);
    if (run.status === "failed" || run.status === "cancelled") throw new Error(`settlement: recording failed (${run.status})`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("settlement: recording timed out");
}

const SAFE_ARG = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4096 && !v.includes("\0");

export function validateProof(raw: unknown): { workspaceId: string; argv: string[]; cwd: string; timeoutS: number } {
  const v = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const unknown = Object.keys(v).filter((k) => !["workspaceId", "argv", "cwd", "timeoutS"].includes(k));
  if (unknown.length) throw new Error(`${PROOF_DECLARE}: unknown field(s) ${unknown.join(", ")}`);
  if (typeof v.workspaceId !== "string" || !v.workspaceId) throw new Error(`${PROOF_DECLARE}: workspaceId is required`);
  if (!Array.isArray(v.argv) || v.argv.length === 0 || v.argv.length > 64 || !v.argv.every(SAFE_ARG)) throw new Error(`${PROOF_DECLARE}: argv must be 1-64 non-empty strings`);
  const cwd = v.cwd === undefined ? "." : v.cwd;
  if (typeof cwd !== "string" || cwd.startsWith("/") || cwd.split("/").some((part) => part === "..") || cwd.includes("\0")) throw new Error(`${PROOF_DECLARE}: cwd must be a relative path inside the workspace`);
  const timeoutS = v.timeoutS === undefined ? 900 : v.timeoutS;
  if (typeof timeoutS !== "number" || !Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > 3600) throw new Error(`${PROOF_DECLARE}: timeoutS must be an integer from 1 to 3600`);
  return { workspaceId: v.workspaceId, argv: v.argv as string[], cwd, timeoutS };
}

const RELATIVE_PATH = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4096 && !v.startsWith("/") && !v.includes("\0") && !v.split("/").some((part) => part === "..");

export function validateProofContract(raw: unknown): { workspaceId: string; specPath: string; specSha256: string; checkId: string; timeoutS: number } {
  const v = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const unknown = Object.keys(v).filter((k) => !["workspaceId", "specPath", "specSha256", "checkId", "timeoutS"].includes(k));
  if (unknown.length) throw new Error(`${PROOF_DECLARE_CONTRACT}: unknown field(s) ${unknown.join(", ")}`);
  if (typeof v.workspaceId !== "string" || !v.workspaceId) throw new Error(`${PROOF_DECLARE_CONTRACT}: workspaceId is required`);
  if (!RELATIVE_PATH(v.specPath)) throw new Error(`${PROOF_DECLARE_CONTRACT}: specPath must be a relative path inside the workspace`);
  if (typeof v.checkId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v.checkId)) throw new Error(`${PROOF_DECLARE_CONTRACT}: checkId must be a check id`);
  let specSha256: string;
  try { specSha256 = normaliseSha256(v.specSha256); }
  catch (error) { throw new Error(`${PROOF_DECLARE_CONTRACT}: ${(error as Error).message}`); }
  const timeoutS = v.timeoutS === undefined ? 900 : v.timeoutS;
  if (typeof timeoutS !== "number" || !Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > 3600) throw new Error(`${PROOF_DECLARE_CONTRACT}: timeoutS must be an integer from 1 to 3600`);
  return { workspaceId: v.workspaceId, specPath: v.specPath, specSha256, checkId: v.checkId, timeoutS };
}

// ---- evidence.why (#220) -----------------------------------------------------------------------

const whyObj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const whyStr = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const whyFirst = (...values: unknown[]): string | undefined => { for (const v of values) { const s = whyStr(v); if (s) return s; } return undefined; };

export interface WhyIds {
  readonly attemptId?: string;
  readonly invocationId?: string;
  readonly observationId?: string;
  readonly operationId?: string;
}

/** True when a record/fact agrees with every provided basis id (fields it does not carry do not veto). */
function whyMatchesAll(rec: Record<string, unknown>, ids: WhyIds): boolean {
  const supplied: readonly (readonly [string | undefined, unknown])[] = [
    [ids.attemptId, rec.attemptId],
    [ids.invocationId, rec.invocationId],
    [ids.observationId, rec.observationId],
    [ids.operationId, rec.operationId],
  ];
  return supplied.every(([want, have]) => want === undefined || have === want);
}

export function settlementComponent(options: {
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  readonly getKnownWorkspaceIds: () => ReadonlySet<string>;
  /** Whether a settlement orchestrator runs (SEA-Forge governance and RealityTrace configured). */
  readonly active: boolean;
  readonly semanticRefs?: Readonly<Record<string, SemanticRef | undefined>>;
  /** Where declared proofs may come from (readiness P05); default: any, without SWE_SEED. */
  readonly sweSeed?: SweSeedSettings;
}): Component {
  const contract = (id: string) => ({ id, version: "1.0.0", ...(options.semanticRefs?.[id] ? { semanticRef: options.semanticRefs[id] } : {}) });
  const declare = contract(PROOF_DECLARE);
  const declareContract = contract(PROOF_DECLARE_CONTRACT);
  const mode = options.sweSeed?.mode ?? "any";
  const status = contract(SETTLEMENT_STATUS);
  const current = contract(PROOF_CURRENT);
  const operatorOnly = (ctx: HandlerContext, id: string) => {
    if (ctx.actor.kind !== "user" || ctx.runId) throw new Error(`${id}: only a direct human operator may do this`);
  };
  const why = contract(EVIDENCE_WHY);
  // #220 R-220-5: one in-process lock serialises why lookups (the review.decide precedent) —
  // with the mine-before-record scan inside it, a concurrent duplicate lookupId observes the
  // first result and returns it instead of recording a second one.
  let whyChain: Promise<void> = Promise.resolve();
  const withWhyLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const run = whyChain.then(fn);
    whyChain = run.then(() => undefined, () => undefined);
    return run;
  };
  return {
    id: "settlement:governed",
    provides: [declare, declareContract, current, status, why],
    activate(fiber) {
      fiber.provide(declare, async (raw, ctx) => {
        await operatorOnly(ctx, PROOF_DECLARE);
        if (mode === "swe_seed") throw new Error(`${PROOF_DECLARE}: refused under ${ENV_PROOF_SOURCE}=swe_seed; declare the proof from a SWE_SEED contract with ${PROOF_DECLARE_CONTRACT}`);
        const proof = validateProof(raw);
        if (!options.getKnownWorkspaceIds().has(proof.workspaceId)) throw new Error(`${PROOF_DECLARE}: unknown workspace ${proof.workspaceId}`);
        await recordWorkbenchEvents(options.getService(), options.systemCaller, [{ type: PROOF_DECLARED, payload: { ...proof, declaredBy: ctx.actor.id } }], `proof:${proof.workspaceId}`);
        return { ...proof, appliesTo: "runs that start after this declaration" };
      });
      fiber.provide(declareContract, async (raw, ctx) => {
        await operatorOnly(ctx, PROOF_DECLARE_CONTRACT);
        const input = validateProofContract(raw);
        if (!options.getKnownWorkspaceIds().has(input.workspaceId)) throw new Error(`${PROOF_DECLARE_CONTRACT}: unknown workspace ${input.workspaceId}`);
        const bin = options.sweSeed?.bin;
        if (!bin) throw new Error(`${PROOF_DECLARE_CONTRACT}: SWE_SEED is not configured (COGNATE_SWE_SEED_BIN)`);
        const root = await workspaceRoot(options.getService(), options.systemCaller, input.workspaceId);
        if (root === undefined) throw new Error(`${PROOF_DECLARE_CONTRACT}: workspace ${input.workspaceId} has no recorded root`);
        const exported = await exportSweSeedProof({ bin, root, specPath: input.specPath, specSha256: input.specSha256, checkId: input.checkId });
        // The same bounds as a typed proof: SWE_SEED's answer is not trusted further than the operator's.
        const proof = validateProof({ workspaceId: input.workspaceId, argv: exported.argv, cwd: exported.cwd, timeoutS: input.timeoutS });
        await recordWorkbenchEvents(options.getService(), options.systemCaller, [{ type: PROOF_DECLARED, payload: { ...proof, source: { ...exported.source }, declaredBy: ctx.actor.id } as unknown as Json }], `proof:${proof.workspaceId}`);
        return { ...proof, source: { ...exported.source }, appliesTo: "runs that start after this declaration" } as unknown as Json;
      });
      fiber.provide(current, async (raw, ctx) => {
        await operatorOnly(ctx, PROOF_CURRENT);
        const v = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
        // Without a workspace the answer is the settlement configuration alone (declared: null).
        if (v.workspaceId !== undefined && (typeof v.workspaceId !== "string" || !v.workspaceId)) throw new Error(`${PROOF_CURRENT}: workspaceId must be a non-empty string`);
        const workspaceId = v.workspaceId as string | undefined;
        if (workspaceId !== undefined && !options.getKnownWorkspaceIds().has(workspaceId)) throw new Error(`${PROOF_CURRENT}: unknown workspace ${workspaceId}`);
        // The latest declaration for the workspace is the proof that judges the runs that start from now on.
        let declared: Json | null = null;
        if (workspaceId !== undefined) {
          for await (const e of options.getService().events(options.systemCaller, {})) {
            if (e.eventType === PROOF_DECLARED && (e.payload as Record<string, unknown>).workspaceId === workspaceId) declared = e.payload;
          }
        }
        return {
          settlementActive: options.active,
          proofSource: mode,
          sweSeedConfigured: Boolean(options.sweSeed?.bin),
          declared,
        } as unknown as Json;
      });
      fiber.provide(status, async (raw, ctx) => {
        await operatorOnly(ctx, SETTLEMENT_STATUS);
        const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const runId = typeof v.runId === "string" ? v.runId : undefined;
        const sessionId = typeof v.sessionId === "string" ? v.sessionId : undefined;
        const wanted = (p: Record<string, unknown>) => (runId ? p.runId === runId : true) && (sessionId ? p.sessionId === sessionId : true);
        const events: StoredEvent[] = [];
        for await (const e of options.getService().events(options.systemCaller, {})) {
          if ((e.eventType === SETTLEMENT_RECORDED || e.eventType === SETTLEMENT_EVIDENCE) && wanted(e.payload as Record<string, unknown>)) events.push(e);
        }
        // The latest record per operation is its current standing.
        const latest = new Map<string, Record<string, unknown>>();
        for (const e of events.filter((x) => x.eventType === SETTLEMENT_RECORDED)) latest.set(String((e.payload as Record<string, unknown>).operationId), e.payload as Record<string, unknown>);
        return {
          active: options.active,
          // Preserve missing legacy fields rather than assigning a standing the record did not assert.
          operations: [...latest.values()] as Json,
          evidence: events.filter((x) => x.eventType === SETTLEMENT_EVIDENCE).map((x) => x.payload) as Json,
        };
      });
      fiber.provide(why, async (raw, ctx) => {
        const v = whyObj(raw);
        const lookupId = whyStr(v.lookupId)?.trim();
        if (!lookupId) throw new Error(`${EVIDENCE_WHY}: a lookupId minted per intent is required`);
        const taskId = normTaskId(v.taskId ?? v.task);
        const criterionId = normCriterionId(v.criterionId ?? v.criterion);
        const operationInput = whyStr(v.operationId ?? v.operation);
        const ids: WhyIds = {
          ...(whyFirst(v.attemptId, v.attempt) ? { attemptId: whyFirst(v.attemptId, v.attempt) } : {}),
          ...(whyFirst(v.invocationId, v.invocation) ? { invocationId: whyFirst(v.invocationId, v.invocation) } : {}),
          ...(whyFirst(v.observationId, v.observation) ? { observationId: whyFirst(v.observationId, v.observation) } : {}),
          ...(operationInput ? { operationId: operationInput.split(",")[0]!.trim() } : {}),
        };
        const sessionId = whyStr(v.sessionId);
        const service = options.getService();
        const systemCaller = options.systemCaller;
        return withWhyLock(async (): Promise<Json> => {
          const scan = async (): Promise<StoredEvent[]> => {
            const out: StoredEvent[] = [];
            for await (const e of service.events(systemCaller, {})) out.push(e);
            return out;
          };
          let events = await scan();
          const payloadOf = (e: StoredEvent): Record<string, unknown> => whyObj(e.payload);

          // Denied path (R-220-8/R-220-9): structured return, never throw-only, plus the durable
          // authority.decision.recorded requireOperator writes (augmented with lookupId +
          // sessionId/taskId so chronology never drops the denial). The handler guard runs for
          // every caller that reaches it (system included); agent principals are additionally
          // withheld by OPERATOR_ONLY_POLICY_IDS at the policy layer (R-220-4).
          if (!isDirectOperator(ctx)) {
            const priorDenied = events.find((e) => e.eventType === "authority.decision.recorded"
              && payloadOf(e).lookupId === lookupId && payloadOf(e).capability === EVIDENCE_WHY && payloadOf(e).actorId === ctx.actor.id);
            if (priorDenied) {
              const p = payloadOf(priorDenied);
              return { denied: true, duplicate: true, decisionId: whyStr(p.decisionId), reason: whyStr(p.reason), lookupId, ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}) } as unknown as Json;
            }
            let decisionId: string | undefined;
            let reason: string | undefined;
            try {
              await requireOperator(ctx, EVIDENCE_WHY, async (event) => {
                const p: Record<string, unknown> = { ...(event.payload as Record<string, unknown>), lookupId, ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}) };
                decisionId = whyStr(p.decisionId);
                await recordWorkbenchEvents(service, systemCaller, [{ type: event.type, payload: p as Json }], sessionId ? `session:${sessionId}` : undefined);
              });
            } catch (error) {
              reason = error instanceof Error ? error.message : String(error);
            }
            return { denied: true, decisionId: decisionId ?? `refusal:${EVIDENCE_WHY}:${lookupId}`, reason, lookupId, ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}) } as unknown as Json;
          }

          // Idempotency (R-220-5): mine prior results by lookupId before recording anything.
          const prior = events.find((e) => e.eventType === EVIDENCE_LOOKUP_EVENT_TYPE && payloadOf(e).lookupId === lookupId);
          if (prior) return { ...(payloadOf(prior) as Json as Record<string, Json>), duplicate: true } as Json;

          // Server-side resolution: settlement payloads + the task-outcomes fold. Client ids are
          // verified against the records; on any disagreement we fail closed with a reason and
          // record nothing (never trust client provenance beyond ids + lookupId).
          const row = taskId
            ? ((await service.readProjection(systemCaller, { name: "task-outcomes" })).rows.find((r) => r.key === `outcome/task/${taskId}`)?.value as unknown as TaskOutcomeRow | undefined)
            : undefined;
          // Fold lag (decide-gate precedent): the outcome row folds asynchronously behind the
          // recording commit, so a why click landing moments after settlement can read a stale
          // or absent row and mismatch spuriously. When specific basis ids were requested and
          // no fact matches yet, poll the row briefly (and re-scan events, whose recording runs
          // lag the same way); a genuinely absent measurement then mismatches as before.
          let resolvedRow = row;
          if (taskId && (ids.attemptId || ids.invocationId || ids.observationId)) {
            const factMatches = (f: unknown): boolean => {
              const p = f as Record<string, unknown>;
              return Boolean((ids.attemptId && p.attemptId === ids.attemptId) || (ids.invocationId && p.invocationId === ids.invocationId) || (ids.observationId && p.observationId === ids.observationId));
            };
            const deadline = Date.now() + 3_000;
            while ((!resolvedRow || !(resolvedRow.facts ?? []).some(factMatches)) && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 15));
              resolvedRow = ((await service.readProjection(systemCaller, { name: "task-outcomes" })).rows.find((r) => r.key === `outcome/task/${taskId}`)?.value as unknown as TaskOutcomeRow | undefined) ?? resolvedRow;
              if (!resolvedRow || !(resolvedRow.facts ?? []).some(factMatches)) events = await scan();
            }
          }
          const facts = resolvedRow?.facts ?? [];
          // PR69: retain each event's standing (the fold's own classification) alongside its
          // payload — a legacy/assertion record must never be laundered into authoritative
          // settlement evidence by this lookup (the outcome fold demotes the same records).
          const standingOf = (e: StoredEvent) => standingClassOf(whyStr(whyObj(e.metadata).standing), e.metadata, false);
          const evidenceItems = events.filter((e) => e.eventType === SETTLEMENT_EVIDENCE).map((e) => ({ p: payloadOf(e), cls: standingOf(e) }));
          const recordedItems = events.filter((e) => e.eventType === SETTLEMENT_RECORDED).map((e) => ({ p: payloadOf(e), cls: standingOf(e) }));
          const agreesTask = (p: Record<string, unknown>): boolean => taskId === undefined || normTaskId(p.taskId) === taskId;
          const agreesCrit = (p: Record<string, unknown>): boolean => criterionId === undefined || normCriterionId(p.criterionId) === criterionId || normCriterionId(whyObj(p.criterionDecision).criterionId) === criterionId;
          const evFor = evidenceItems.filter((it) => agreesTask(it.p) && agreesCrit(it.p));
          const recFor = recordedItems.filter((it) => agreesTask(it.p) && agreesCrit(it.p));
          const factFor = facts.filter((f) => criterionId === undefined || normCriterionId(f.criterionId) === criterionId);

          const mismatch = (reason: string): Json => ({ matched: false, lookupId, reason, ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}) } as unknown as Json);

          // every provided basis id must exist on some record/fact, and — when several are
          // provided — one record must agree with all of them together
          const provided: readonly (readonly [string, string | undefined])[] = [
            ["attempt", ids.attemptId], ["invocation", ids.invocationId], ["observation", ids.observationId], ["operation", ids.operationId],
          ];
          for (const [label, want] of provided) {
            if (!want) continue;
            const found = [...evFor, ...recFor].some((it) => whyMatchesAll(it.p, { [label === "attempt" ? "attemptId" : label === "invocation" ? "invocationId" : label === "observation" ? "observationId" : "operationId"]: want } as WhyIds))
              || factFor.some((f) => whyMatchesAll(f as unknown as Record<string, unknown>, { [label === "attempt" ? "attemptId" : label === "invocation" ? "invocationId" : label === "observation" ? "observationId" : "operationId"]: want } as WhyIds));
            if (!found) return mismatch(`${EVIDENCE_WHY}: ${label} ${want} does not agree with any recorded evidence (no recorded match)`);
          }
          const specific = [ids.attemptId, ids.invocationId, ids.observationId].some(Boolean);
          if (specific) {
            const joint = [...evFor, ...recFor].some((it) => whyMatchesAll(it.p, ids)) || factFor.some((f) => whyMatchesAll(f as unknown as Record<string, unknown>, ids));
            if (!joint) return mismatch(`${EVIDENCE_WHY}: the provided attempt/invocation/observation ids do not agree with any single recorded measurement`);
          }
          if (criterionId && resolvedRow && !resolvedRow.criteria.some((c) => (normCriterionId(c.criterionId) ?? c.criterionId) === criterionId) && factFor.length === 0 && evFor.length === 0 && recFor.length === 0) {
            return mismatch(`${EVIDENCE_WHY}: criterion ${criterionId} does not agree with any recorded evidence (no recorded match)`);
          }

          const approvedAll = resolvedRow?.approvedCriterion;
          const approved = approvedAll && (criterionId === undefined || (normCriterionId(approvedAll.criterionId) ?? approvedAll.criterionId) === criterionId) ? approvedAll : undefined;
          // client pinned ref (if any) is cross-checked, never trusted
          const clientRef = whyObj(v.ref);
          if (whyStr(clientRef.id) && whyStr(clientRef.id)!.startsWith("criterion:")) {
            const refCrit = normCriterionId(whyStr(clientRef.id)!.split(":").at(-1));
            if (refCrit && criterionId && refCrit !== criterionId) return mismatch(`${EVIDENCE_WHY}: the pinned ref criterion ${refCrit} does not agree with the requested criterion ${criterionId}`);
          }
          const refSelector = whyObj(clientRef.selector);
          if (approved && whyStr(refSelector.revision) && whyStr(refSelector.revision) !== approved.criterionRevision) {
            return mismatch(`${EVIDENCE_WHY}: the pinned ref revision ${whyStr(refSelector.revision)} does not agree with the approved revision ${approved.criterionRevision}`);
          }

          // PR69: when specific basis ids are supplied, select ONLY records agreeing with them —
          // never substitute the latest record of another attempt (its settlement, receipt and
          // outcome must not be borrowed). The latest-record fallback applies only to a
          // basis-less (current-criterion) lookup.
          // Evidence payloads never carry operationId (the operation link lives on the recorded
          // record), so evidence selection matches on attempt/invocation/observation only.
          const evIds: WhyIds = { ...(ids.attemptId ? { attemptId: ids.attemptId } : {}), ...(ids.invocationId ? { invocationId: ids.invocationId } : {}), ...(ids.observationId ? { observationId: ids.observationId } : {}) };
          const evItem = [...evFor].reverse().find((it) => whyMatchesAll(it.p, evIds)) ?? (specific ? undefined : evFor.at(-1));
          const recItem = [...recFor].reverse().find((it) => whyMatchesAll(it.p, ids)) ?? (specific ? undefined : recFor.at(-1));
          const ev = evItem?.p;
          const rec = recItem?.p;
          const factEv = [...factFor].reverse().find((f) => f.eventType === SETTLEMENT_EVIDENCE && whyMatchesAll(f as unknown as Record<string, unknown>, evIds)) ?? (specific ? undefined : [...factFor].reverse().find((f) => f.eventType === SETTLEMENT_EVIDENCE));
          const factRec = [...factFor].reverse().find((f) => f.eventType === SETTLEMENT_RECORDED && whyMatchesAll(f as unknown as Record<string, unknown>, ids)) ?? (specific ? undefined : [...factFor].reverse().find((f) => f.eventType === SETTLEMENT_RECORDED));

          const derivedCriterionId = criterionId
            ?? normCriterionId([...factFor].reverse().find((f) => whyMatchesAll(f as unknown as Record<string, unknown>, ids))?.criterionId)
            ?? normCriterionId(ev?.criterionId)
            ?? normCriterionId(rec?.criterionId)
            ?? (!specific ? (normCriterionId(factFor.find((f) => f.criterionId)?.criterionId) ?? normCriterionId(evFor.at(-1)?.p.criterionId) ?? normCriterionId(recFor.at(-1)?.p.criterionId)) : undefined)
            ?? (approved ? normCriterionId(approved.criterionId) : undefined);
          const criterionOutcome = derivedCriterionId ? resolvedRow?.criteria.find((c) => (normCriterionId(c.criterionId) ?? c.criterionId) === derivedCriterionId) : undefined;
          // PR69: settlement state comes from the SELECTED measurement. The current criterion
          // outcome (latest attempt's basis) applies only when this lookup targets that basis —
          // no specific ids, or its basis ids agree with the selected records.
          const selectedAttemptId = whyFirst(ids.attemptId, rec?.attemptId, ev?.attemptId, factRec?.attemptId, factEv?.attemptId);
          const selectedInvocationId = whyFirst(ids.invocationId, rec?.invocationId, ev?.invocationId, factRec?.invocationId, factEv?.invocationId);
          const selectedObservationId = whyFirst(ids.observationId, rec?.observationId, ev?.observationId, factRec?.observationId, factEv?.observationId);
          const basis = criterionOutcome?.basis;
          const targetsCurrentBasis = criterionOutcome !== undefined && (!specific && !ids.operationId
            ? true
            : (!basis?.attemptId || !selectedAttemptId || basis.attemptId === selectedAttemptId)
              && (!basis?.invocationId || !selectedInvocationId || basis.invocationId === selectedInvocationId)
              && (!basis?.observationId || !selectedObservationId || basis.observationId === selectedObservationId));
          const historicalStanding = recItem && recItem.cls !== "authoritative" ? recItem.cls
            : evItem && evItem.cls !== "authoritative" ? evItem.cls
            : factRec && factRec.cls !== "authoritative" ? factRec.cls
            : factEv && factEv.cls !== "authoritative" ? factEv.cls
            : undefined;
          if (!ev && !rec && !criterionOutcome && !approved) {
            return mismatch(`${EVIDENCE_WHY}: no recorded evidence does not agree — nothing recorded for the requested ids (no recorded match)`);
          }

          const decision = whyObj(rec?.criterionDecision);
          const refused = whyObj(rec?.criterionDecisionRefused);
          const reasons = [
            ...(Array.isArray(decision.reasons) ? decision.reasons.filter((r): r is string => typeof r === "string") : []),
            ...(Array.isArray(refused.reasons) ? refused.reasons.filter((r): r is string => typeof r === "string") : []),
          ];
          const materialRaw = whyObj(rec?.materialUnderTest).identity ? whyObj(rec?.materialUnderTest) : whyObj(ev?.materialUnderTest).identity ? whyObj(ev?.materialUnderTest) : whyObj(rec?.measuredMaterial);
          const criterionRevision = whyFirst(approved?.criterionRevision, rec?.criterionRevision, ev?.criterionRevision, factRec?.criterionRevision, targetsCurrentBasis ? criterionOutcome?.basis.criterionRevision : undefined);
          const criterionDigest = whyFirst(approved?.digest, rec?.criterionDigest, factRec?.criterionDigest, targetsCurrentBasis ? criterionOutcome?.basis.criterionDigest : undefined);
          // PR69: criterion refs carry their digest in source.digest (not selector.digest) —
          // validate THAT against the resolved criterion digest; a reapproval can reuse rev-1
          // with a new digest, and silently re-pinning would mislink the provenance.
          const pinnedDigest = whyFirst(whyObj(clientRef.source).digest, refSelector.digest);
          if (pinnedDigest && criterionDigest && pinnedDigest !== criterionDigest) {
            return mismatch(`${EVIDENCE_WHY}: the pinned ref digest does not agree with the recorded criterion digest`);
          }
          if (whyStr(refSelector.revision) && criterionRevision && whyStr(refSelector.revision) !== criterionRevision) {
            return mismatch(`${EVIDENCE_WHY}: the pinned ref revision ${whyStr(refSelector.revision)} does not agree with the recorded criterion revision ${criterionRevision}`);
          }
          const material = whyStr(materialRaw.identity) && whyStr(materialRaw.revision)
            ? { identity: whyStr(materialRaw.identity)!, revision: whyStr(materialRaw.revision)! }
            : ((targetsCurrentBasis ? criterionOutcome?.basis.material : undefined) ?? (approved?.materialUnderTest.identity && criterionRevision === approved.criterionRevision ? approved.materialUnderTest : undefined));
          const observationId = whyFirst(ids.observationId, rec?.observationId, ev?.observationId, factRec?.observationId, factEv?.observationId, targetsCurrentBasis ? criterionOutcome?.basis.observationId : undefined);
          const observationDigest = whyFirst(ev?.observationDigest, ev?.candidateFingerprint, whyObj(ev?.sxr).observationDigest, factEv?.observationDigest, factRec?.observationDigest);
          const repoId = whyFirst(whyObj(ev?.sxr).repoId, ev?.repoId, factEv?.repoId);
          const showing = whyObj(ev?.showing);
          const evidenceEligibleRaw = ev?.showingEligible ?? showing.evidenceEligible ?? factEv?.showingEligible;
          const reasonText = whyFirst(rec?.reason, refused.reason, refused.message, factRec?.reason, targetsCurrentBasis ? criterionOutcome?.exit?.reason : undefined);
          const recSettled = recItem?.cls === "authoritative" && whyStr(rec?.status) === "settled" && whyStr(decision.outcome) === "accepted" && whyStr(rec?.criterionBasis) === "sea-decision";
          const settled = targetsCurrentBasis ? criterionOutcome?.settled === true : recSettled;

          // Allowlist (R-220-6): OutcomeFact-shaped identifiers/summaries + showing/receipt
          // fields only. Deliberately excluded: argv, candidate line/references bytes,
          // stdout/stderr, the full showing object, tool args/results, model context.
          const result: Record<string, Json> = {};
          const put = (key: string, value: unknown): void => { if (value !== undefined && value !== null && value !== "") result[key] = value as Json; };
          put("taskId", taskId);
          put("criterionId", derivedCriterionId);
          put("criterionRevision", criterionRevision);
          put("criterionDigest", criterionDigest);
          put("approvalRef", whyFirst(approved?.approvalRef, rec?.approvalRef, factRec?.approvalRef));
          put("attemptId", whyFirst(ids.attemptId, rec?.attemptId, ev?.attemptId, factRec?.attemptId, factEv?.attemptId, targetsCurrentBasis ? criterionOutcome?.basis.attemptId : undefined));
          put("invocationId", whyFirst(ids.invocationId, rec?.invocationId, ev?.invocationId, factRec?.invocationId, factEv?.invocationId, targetsCurrentBasis ? criterionOutcome?.basis.invocationId : undefined));
          put("observationId", observationId);
          put("operationId", whyFirst(ids.operationId, rec?.operationId, factRec?.operationId));
          const operationIds = (Array.isArray(decision.operation_receipts) ? decision.operation_receipts.filter((r): r is string => typeof r === "string") : undefined) ?? (targetsCurrentBasis ? criterionOutcome?.basis.operationIds : undefined) ?? factRec?.operationIds;
          if (operationIds && operationIds.length > 0) result.operationIds = [...operationIds] as Json;
          put("status", whyFirst(rec?.status, factRec?.status, settled ? "settled" : undefined));
          put("outcome", whyFirst(decision.outcome, factRec?.outcome));
          if (typeof rec?.final === "boolean") result.final = rec.final;
          put("settlementScope", whyFirst(rec?.settlementScope, factRec?.settlementScope));
          put("criterionBasis", whyFirst(rec?.criterionBasis, factRec?.criterionBasis));
          if (reasons.length > 0) result.reasons = reasons as Json;
          put("reason", reasonText);
          if (material) result.material = { identity: material.identity, revision: material.revision } as Json;
          put("showingId", whyFirst(ev?.showingId, showing.id, rec?.showingId, factEv?.showingId, factRec?.showingId));
          if (evidenceEligibleRaw !== undefined) { result.evidenceEligible = evidenceEligibleRaw === true; result.showingEligible = evidenceEligibleRaw === true; }
          const sxrStatusValue = ev ? whyStr(whyObj(ev.sxr).status) : undefined;
          if (sxrStatusValue) result.sxrStatus = sxrStatusValue;
          else put("sxrStatus", factEv?.sxrStatus);
          const qualifiedRaw = whyObj(ev?.sxr).qualified ?? factEv?.qualified;
          if (qualifiedRaw !== undefined) result.qualified = qualifiedRaw === true;
          put("receiptRef", whyFirst(rec?.receiptRef, rec?.ledgerEntry, factRec?.receiptRef, factRec?.ledgerEntry));
          put("ledgerEntry", whyFirst(rec?.ledgerEntry, rec?.receiptRef, factRec?.ledgerEntry, factRec?.receiptRef));
          put("observationDigest", observationDigest);
          put("repoId", repoId);
          put("capability", whyFirst(rec?.capability, factRec?.capability));
          put("timedOut", typeof (ev?.timedOut ?? rec?.timedOut) === "boolean" ? (ev?.timedOut ?? rec?.timedOut) : factEv?.timedOut);
          const exitCode = typeof ev?.exitCode === "number" ? ev.exitCode : typeof rec?.exitCode === "number" ? rec.exitCode : factEv?.exitCode ?? factRec?.exitCode;
          if (typeof exitCode === "number") result.exitCode = exitCode;
          result.settled = settled === true;
          if (historicalStanding) { result.historical = true; result.standingClass = historicalStanding; }
          if (targetsCurrentBasis && criterionOutcome?.verified !== undefined) result.verified = criterionOutcome.verified;
          if (targetsCurrentBasis && criterionOutcome?.rung) result.rung = criterionOutcome.rung;
          if (targetsCurrentBasis && criterionOutcome?.exit) result.exit = { kind: criterionOutcome.exit.kind, ...(criterionOutcome.exit.reason ? { reason: criterionOutcome.exit.reason } : {}) } as Json;
          if (!settled) {
            const unsettledReason = reasonText ?? (targetsCurrentBasis ? criterionOutcome?.exit?.reason : undefined) ?? (specific ? "no recorded settlement for this measurement" : "no recorded settlement for this criterion revision");
            result.unsettledReason = unsettledReason;
          }
          if (observationId && !observationDigest) result.notes = ["observation digest unavailable"] as Json;

          // Server-minted pinned refs (R-220-1) — the client's ref is never the source.
          const refs = [
            derivedCriterionId && taskId ? criterionPinnedRef({ taskId, criterionId: derivedCriterionId, criterionRevision: criterionRevision ?? "", digest: criterionDigest ?? "" }) : undefined,
            materialPinnedRef(material),
            observationId ? observationPinnedRef({ observationId, repoId: repoId ?? "", digest: observationDigest ?? "" }) : undefined,
          ].filter((r): r is SemanticRef => r !== undefined);
          const ref = refs[0];
          const revision = (ref?.selector?.mode === "pinned" && "revision" in ref.selector ? ref.selector.revision : undefined)
            ?? criterionRevision ?? material?.revision ?? observationDigest ?? "";
          if (revision) result.revision = revision;

          const payload: Record<string, Json> = {
            lookupId,
            ...(ref ? { ref: ref as unknown as Json } : {}),
            refs: refs as unknown as Json,
            result: result as Json,
            revision,
            actorId: ctx.actor.id,
            capability: EVIDENCE_WHY,
            ...(derivedCriterionId ? { criterionId: derivedCriterionId } : {}),
            ...(whyStr(result.attemptId) ? { attemptId: result.attemptId } : {}),
            ...(whyStr(result.invocationId) ? { invocationId: result.invocationId } : {}),
            ...(whyStr(result.observationId) ? { observationId: result.observationId } : {}),
            ...(whyStr(result.operationId) ? { operationId: result.operationId } : {}),
            ...(whyStr(result.status) ? { status: result.status } : {}),
            ...(whyStr(result.outcome) ? { outcome: result.outcome } : {}),
            ...(whyStr(result.showingId) ? { showingId: result.showingId } : {}),
            ...(whyStr(result.receiptRef) ? { receiptRef: result.receiptRef } : {}),
            ...(whyStr(result.sxrStatus) ? { sxrStatus: result.sxrStatus } : {}),
            ...(taskId ? { taskId } : {}),
            ...(sessionId ? { sessionId } : {}),
          };
          await recordWorkbenchEvents(service, systemCaller, [{ type: EVIDENCE_LOOKUP_EVENT_TYPE, payload: payload as Json }], sessionId ? `session:${sessionId}` : undefined);
          return payload as Json;
        });
      });
    },
  };
}
