// Governed settlement of an agent run (readiness P03, WB-2).
//
// After a governed agent.coding run ends, its consequential operations (the edits, commands and code it ran
// under a SEA-Forge allow) are settled by SEA-Forge on evidence RealityTrace produced:
//   1. the proof the operator declared for the workspace BEFORE the run started is the expectation;
//   2. RealityTrace runs it, contained and read-only, and derives evidence from the exit code;
//   3. that evidence is packaged per operation and submitted to SEA-Forge, which corroborates it against
//      RealityTrace's ledger (when configured) and settles: settled, rejected or unsettled.
// Workbench never decides the outcome. Every step is recorded, and a restart resumes from the record:
// RealityTrace's evidence is reused, SEA-Forge dedupes the packet and replays a final settlement.
//
// Every record is governed by payload (#117): `settlementScope:"governed"` plus `receiptRef` (SEA-Forge's
// ledger entry when it returns one), so a reader distinguishes it from a local Candidate Promotion
// (`world.settle`, `settlementScope:"local"`) without consulting the event type alone.
//
// #222 writer gate: the per-workspace settlement writer (legacy/converged/paused at a monotonic
// epoch, `writer.ts`) is resolved AS OF `run.started` — a cutover mid-run never re-judges it.
// Converged + no resolvable criterion is a final local refusal, never the legacy fallback.
// Paused is a current-state admission pause re-checked per operation: while paused nothing is
// presented or issued and nothing new is recorded (prior records stay readable; a resume at
// epoch+1 lets the boot sweep re-offer the run converged). One durable CAS claim per
// workspace+epoch makes this process the epoch's only writer; a loser records nothing (R9).
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { evidencePacketEnvelope } from "@godspeedai/cognate-realitytrace";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { SeaForgeAuthority } from "@godspeedai/cognate-runtime-bun";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import type { ContainmentShowing, ExecResult, ExecSpec, ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import type { ContainmentConfig } from "../capabilities/containedWorkspace.ts";
import { containedWorldId } from "../capabilities/executionWorlds.ts";
import type { ExternalAuthority } from "../capabilities/governance.ts";
import { containedVerifierLauncher } from "./launcher.ts";
import { containedProvenance, qualifies } from "./producingWorld.ts";
import { RealityTraceCli, type DeclaredProof, type RealityTraceSettings } from "./realitytrace.ts";
import { governedSettlement } from "./provenance.ts";
import { admitSettlementWriter, CUTOVER_EVENT, writerStateAsOf, type SettlementWriterMode } from "./writer.ts";
import { admitReceiptSend, readReceiptIntent } from "./receiptAdmission.ts";
import { mintReceiptRequestId, ReceiptExchangeError, recoverReceipt, requestReceipt, validReceiptOperation, type ReceiptRelaySettings, type VerifiedReceipt } from "./receiptRelay.ts";
import type { ProofSourceMode } from "./sweSeed.ts";
import {
  bindingFromStarted,
  buildCriterionEvidenceChain,
  createShowingSink,
  numericAttemptFor,
  resolveApprovedCriterion,
  type ShowingSink,
} from "./criterionChain.ts";
import { validateInstrumentArgv } from "../workbench/criterion.ts";
import { buildCriterionObservationCandidate, candidateFromPersistedLine, measuredFileSha256, SxrIngestCli, type CriterionObservationCandidate, type FrozenCaseContext, type SxrAnchorOutcome, type SxrIngestOutcome, type SxrIngestSettings } from "./sxrIngest.ts";
import type { ObservationSigner } from "./sxrSigning.ts";

export { createShowingSink };

/** Agent capabilities whose effects settlement must account for. `rlm.invoke` (a governed recursive Child Run, SEA-Forge#118) settles
 *  under the same gates as the tool effects: only an invocation that SEA-Forge committed an allow for (it carries the committed
 *  decision's operation id) is settled, and only on RealityTrace evidence through the same corroborated, receipt-verified path. */
export const CONSEQUENTIAL_CAPABILITIES: ReadonlySet<string> = new Set(["tool.edit", "tool.bash", "tool.run_code", "rlm.invoke", "harness.patch.apply"]);
/** Which of those a settled agent's run accounts for. A coding run settles every one; an Expert run is the production caller of
 *  `rlm.invoke` (its `rlm_delegate` tool) and settles that alone, so no Expert tool effect newly becomes settlement-bearing. */
export const SETTLED_AGENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["agent.coding", CONSEQUENTIAL_CAPABILITIES],
  ["agent.expert", new Set(["rlm.invoke"])],
  // A sandboxed CLI's only effect on the workspace is the patch.
  ["agent.harness", new Set(["harness.patch.apply"])],
]);
export const PROOF_DECLARED = "workbench.proof.declared";
export const SETTLEMENT_EVIDENCE = "workbench.settlement.evidence";
export const SETTLEMENT_RECORDED = "workbench.settlement.recorded";
const TERMINAL = new Set(["run.completed", "run.failed", "run.cancelled"]);

export interface SettlementOptions {
  readonly authority: ExternalAuthority;
  readonly realitytrace: RealityTraceSettings;
  readonly containment: ContainmentConfig;
  readonly getService: () => RuntimeService;
  readonly systemCaller: Caller;
  /** Durably records workbench.* events and resolves once they are committed. */
  readonly record: (events: readonly { readonly type: string; readonly payload: Json }[], correlationId?: string) => Promise<void>;
  /** `swe_seed` (readiness P05): a run is judged only by a proof declared from a SWE_SEED contract. */
  readonly proofSource?: ProofSourceMode;
  readonly receiptRelay?: ReceiptRelaySettings;
  /** The contained-world registry the approved verifier launches through (#215). Absent ⇒ criterion runs cannot measure and record a local refusal. */
  readonly registry?: ExecutionWorldRegistry;
  /** How verifier measurements are recorded to SXR (#215); absent ⇒ the observation is predicted but never ingested (unqualified). */
  readonly sxr?: SxrIngestSettings;
  /** The host Ed25519 signer for observed-ingest candidates (#215); absent ⇒ unsigned ingest. */
  readonly signer?: ObservationSigner;
  /** Why a configured host signer was unavailable; recorded on the evidence, never hidden. */
  readonly signingError?: string;
  /** Host capture for provider showings (the sink threaded through provider construction). */
  readonly showingSink?: ShowingSink;
  /** #222 writer-claim holder identity (R9, #73 T13/T15). Defaults to one exclusive
   *  per-process identity (module-level, independent of the SEA socket path): two processes
   *  never share it, a restarted process takes over only via the stale-heartbeat lease. */
  readonly writerHolderId?: string;
}

interface Operation {
  readonly operationId: string;
  readonly decisionEnvelopeId: string;
  readonly worldRef: string;
  readonly capability: string;
}

export type SettlementStatus = "settled" | "rejected" | "unsettled" | "refused" | "not-attempted";

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** The case anchor + trace the candidate was actually judged under (real, or the labelled
 *  synthetic fallback), read back from the candidate so evidence and settlement records agree. */
const candidateFacts = (candidate: CriterionObservationCandidate): Record<string, Json> => {
  const context = obj(candidate.event.context);
  const correlation = obj(candidate.event.correlation);
  return {
    ...(typeof context.case_id === "string" ? { caseId: context.case_id } : {}),
    ...(typeof context.plan_item_id === "string" ? { planItemId: context.plan_item_id } : {}),
    ...(typeof context.episode_ref === "string" ? { episodeRef: context.episode_ref } : {}),
    ...(typeof context.assignment_id === "string" ? { assignmentId: context.assignment_id } : {}),
    ...(typeof correlation.trace_id === "string" ? { traceId: correlation.trace_id } : {}),
  };
};

async function collect(it: AsyncIterable<StoredEvent>): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

/** Where a recorded workspace lives on the host, or undefined. */
export async function workspaceRoot(service: RuntimeService, caller: Caller, workspaceId: string): Promise<string | undefined> {
  const rows = (await service.readProjection(caller, { name: "workspaces" })).rows;
  const root = obj(rows.find((r) => r.key === `record/${workspaceId}` || r.key.endsWith(`/record/${workspaceId}`))?.value).root;
  return typeof root === "string" ? root : undefined;
}

/** The execution world recorded for a workspace (the contained world it was selected into), or undefined. */
export async function workspaceWorldId(service: RuntimeService, caller: Caller, workspaceId: string): Promise<string | undefined> {
  const rows = (await service.readProjection(caller, { name: "workspaces" })).rows;
  const worldId = obj(rows.find((r) => r.key === `record/${workspaceId}` || r.key.endsWith(`/record/${workspaceId}`))?.value).executionWorldId;
  return typeof worldId === "string" && worldId ? worldId : undefined;
}

/** One exclusive writer-holder identity per process (#73 T13/T15): every orchestrator in this
 *  process shares it (serial chain = one writer), a second process derives its own and loses
 *  the lease CAS while this heartbeat is fresh. Independent of the SEA socket path, so moving
 *  the socket never strands a claim behind a dead identity. */
const PROCESS_WRITER_HOLDER = `process:${randomUUID()}`;

export function createSettlementOrchestrator(options: SettlementOptions) {
  const rt = new RealityTraceCli(options.realitytrace);
  const seaForge = new SeaForgeAuthority({ socketPath: options.authority.socketPath, actor: options.authority.service, ...(options.authority.timeoutMs ? { timeoutMs: options.authority.timeoutMs } : {}) });
  const service = () => options.getService();
  let chain: Promise<unknown> = Promise.resolve();
  let bootSweep: Promise<void> | undefined;
  // #222/#73: this process's exclusive writer-claim holder identity (see PROCESS_WRITER_HOLDER)
  // + in-flight snapshot for cutover preflight.
  const holderId = options.writerHolderId ?? PROCESS_WRITER_HOLDER;
  let activeRunId: string | undefined;
  let activeWorkspaceId: string | undefined;
  let activeCount = 0;

  async function settleRun(runId: string): Promise<void> {
    const runEvents = await collect(service().events(options.systemCaller, { runId }));
    const started = runEvents.find((e) => e.eventType === "run.started");
    if (!started || !runEvents.some((e) => TERMINAL.has(e.eventType))) return;
    const accounted = SETTLED_AGENTS.get(String(obj(started.metadata).agent));
    if (!accounted) return;
    const operations: Operation[] = [];
    for (const e of runEvents) {
      if (e.eventType !== "run.invocation") continue;
      const meta = obj(e.metadata);
      const authority = obj(obj(meta.decision).authority);
      if (meta.ok !== true || !accounted.has(String(meta.capability)) || typeof authority.operationId !== "string") continue;
      operations.push({ operationId: authority.operationId, decisionEnvelopeId: String(authority.decisionEnvelopeId), worldRef: String(authority.worldRef), capability: String(meta.capability) });
    }
    if (operations.length === 0) return;

    // What this run already recorded (settlement records live in later system runs, so scan from the start).
    const later = await collect(service().events(options.systemCaller, { afterPosition: started.position }));
    const mine = (type: string) => later.filter((e) => e.eventType === type && obj(e.payload).runId === runId).map((e) => obj(e.payload));
    const priorSettlements = mine(SETTLEMENT_RECORDED);
    const done = new Set(priorSettlements.filter((p) => p.final === true).map((p) => String(p.operationId)));
    const open = operations.filter((op) => !done.has(op.operationId));
    if (open.length === 0) return;

    const input = obj(obj(started.payload).input);
    const workspaceId = String(input.workspaceId ?? "");
    const sessionId = typeof input.sessionId === "string" ? input.sessionId : undefined;
    let base: Record<string, Json> = { runId, workspaceId, ...(sessionId ? { sessionId } : {}) };
    const recordAll = async (status: SettlementStatus, final: boolean, extra: Record<string, Json>) =>
      options.record(open.map((op) => ({ type: SETTLEMENT_RECORDED, payload: { ...base, operationId: op.operationId, capability: op.capability, status, final, ...governedSettlement(null), ...extra } as Json })), `settlement:${runId}`);

    // #215 selection: a run whose frozen admission binding resolves to the approved criterion
    // recorded for its Task before the run started is judged by that pinned instrument —
    // ignoring any workspace-wide proof — and reconciled with SEA-Forge's criterion decision.
    // Every other run keeps the legacy workspace-proof path below, unchanged.
    const allEvents = await collect(service().events(options.systemCaller, {}));
    const binding = bindingFromStarted(started);
    const selection = binding ? resolveApprovedCriterion(allEvents, started.position, binding) : undefined;
    // SEA-Forge#142 R5/R2: the run's frozen case anchor and trace-id ride on run.started. They are
    // recorded on the SXR candidate as facts (never re-derived): the real case/item/episode/assignment
    // when the run carried a CaseContext, and the trace-id part for correlation.
    const startedMeta = obj(started.metadata);
    const frozenCase = obj(startedMeta.caseContext);
    const frozenCaseContext: FrozenCaseContext | undefined =
      typeof frozenCase.caseId === "string" && typeof frozenCase.planItemId === "string"
        ? {
            caseId: frozenCase.caseId,
            planItemId: frozenCase.planItemId,
            ...(typeof frozenCase.episodeRef === "string" ? { episodeRef: frozenCase.episodeRef } : {}),
            ...(typeof frozenCase.assignmentId === "string" ? { assignmentId: frozenCase.assignmentId } : {}),
          }
        : undefined;
    const frozenTraceId = typeof startedMeta.traceId === "string" ? startedMeta.traceId : undefined;
    // #222 writer resolution (R5/R2): selection mode/epoch as of `run.started`; a run started
    // while paused proceeds only once resumed (current mode converged) and then settles as
    // converged at the resume epoch, while a still-paused writer records and issues nothing.
    activeWorkspaceId = workspaceId || activeWorkspaceId;
    const asOfWriter = writerStateAsOf(allEvents, workspaceId, started.position);
    const currentWriter = writerStateAsOf(allEvents, workspaceId);
    let writerMode: SettlementWriterMode;
    let writerEpoch = asOfWriter.epoch;
    if (asOfWriter.mode === "paused") {
      if (currentWriter.mode === "paused") return;
      writerMode = "converged";
      writerEpoch = currentWriter.epoch;
    } else {
      writerMode = asOfWriter.mode;
    }
    if (writerMode !== "legacy" || writerEpoch > 0) {
      base = { ...base, settlementWriter: writerMode, writerEpoch };
    }
    const claimWriter = () => admitSettlementWriter(service(), options.systemCaller, workspaceId, writerEpoch, holderId);
    const pausedNow = async (): Promise<boolean> =>
      writerStateAsOf(await collect(service().events(options.systemCaller, {})), workspaceId).mode === "paused";
    if (selection) {
      const { view } = selection;
      const selBinding = selection.binding;
      base = {
        ...base, path: "criterion", taskId: selection.taskId,
        criterionId: view.criterionId, criterionRevision: view.criterionRevision,
        instrumentId: view.instrumentId, instrumentRevision: view.instrumentRevision,
        approvalRef: view.approvalRef, invocationId: selBinding.invocation_id, attemptId: selBinding.attempt_id,
      };
      const localRefusal = (reason: string): Record<string, Json> => ({ criterionBasis: "local-refusal", reason: reason.slice(0, 600) });
      // #222 exactly-one-writer (R9): claim this workspace+epoch before measuring or presenting;
      // a CAS loser records nothing at all.
      if (!(await claimWriter())) return;
      let argv: string[];
      try {
        argv = validateInstrumentArgv(view);
      } catch (error) {
        await recordAll("unsettled", true, localRefusal(`the pinned instrument is unusable: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }
      // The measurement: reuse the recorded one on retry (no re-execution, no re-ingest);
      // otherwise launch the pinned instrument contained and read-only through the qualified
      // provider, then record the measurement in SXR before presenting anything to SEA-Forge.
      //
      // Crash-replay safety: the exec outcome and the candidate fingerprint are persisted
      // (sxr status "pending") BEFORE anchor/ingest, so a stop after SXR accepts but before
      // the final record lands can never diverge — the retry rebuilds the candidate from the
      // persisted facts (recordedAt included), verifies the fingerprint, and only then
      // replays anchor+ingest, which SXR resolves to the existing row. A fingerprint
      // mismatch fails closed instead of presenting a divergent measurement as the stored
      // observation (SXR replay does not compare payloads). The only remaining re-exec
      // window is exec itself, before any SXR side effect exists, where re-execution is safe.
      let evidence = mine(SETTLEMENT_EVIDENCE).filter((p) => p.path === "criterion").at(-1) as Record<string, Json> | undefined;
      const sxrBlock = (outcome: SxrIngestOutcome, anchor: SxrAnchorOutcome | undefined, candidate: CriterionObservationCandidate): Record<string, Json> => ({
        status: outcome.status, repoId: outcome.repoId ?? null, observationId: outcome.observationId, qualified: outcome.qualified,
        // #220 R-220-2: the record-time candidate fingerprint, named as the observation digest
        // the pinned observation ref resolves by. Computed here from the candidate line this
        // block was built for — identical to `candidateFingerprint` on the evidence payload.
        observationDigest: createHash("sha256").update(candidate.line).digest("hex"),
        limitations: [...outcome.limitations], signatureStatus: outcome.signatureStatus ?? null,
        reason: outcome.reason ?? null, position: (outcome.position ?? null) as Json,
        signed: candidate.signed, keyId: options.signer?.keyId ?? null,
        ...(anchor ? {
          anchor: {
            status: anchor.status, evidenceId: anchor.evidenceId, evidenceType: anchor.evidenceType,
            alreadyCommitted: anchor.alreadyCommitted ?? null, anchorSha256: anchor.anchorSha256 ?? null,
            ledgerPosition: (anchor.ledgerPosition ?? null) as Json,
            exitCode: anchor.exitCode ?? null, limitations: [...anchor.limitations],
            reason: anchor.reason ?? null,
          },
        } : {}),
        ...(options.signingError ? { signingError: options.signingError } : {}),
      } as Record<string, Json>);
      const runSxr = async (root: string, candidate: CriterionObservationCandidate): Promise<{ outcome: SxrIngestOutcome; anchor?: SxrAnchorOutcome }> => {
        if (!options.sxr) {
          return { outcome: { status: "failed", observationId: candidate.observationId, qualified: false, limitations: ["sxr_ingest_not_configured"], reason: "no SXR ingest is configured (COGNATE_SXR_BIN / RealityTrace settings)" } };
        }
        try {
          const cli = new SxrIngestCli(options.sxr);
          const repoId = await cli.resolveRepo(root);
          // Anchor the candidate's source.record_id before ingest (#215/#64): a conflicted
          // or failed anchor records the measurement unqualified and ingest never runs.
          const recordedOutcome = await cli.recordMeasurement(repoId, candidate);
          return { outcome: recordedOutcome, anchor: recordedOutcome.anchor };
        } catch (error) {
          return { outcome: { status: "failed", observationId: candidate.observationId, qualified: false, limitations: ["ingest_failed"], reason: `SXR ingest failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 600) } };
        }
      };
      const priorSxrStatus = evidence ? obj(evidence.sxr).status : undefined;
      if (evidence && priorSxrStatus === undefined) {
        await recordAll("unsettled", true, localRefusal("the recorded criterion measurement is incomplete (no SXR outcome) and cannot be safely replayed"));
        return;
      }
      if (evidence && priorSxrStatus === "pending") {
        const prior = evidence;
        const savedShowing = prior.showing && typeof prior.showing === "object" && !Array.isArray(prior.showing)
          ? prior.showing as unknown as ContainmentShowing
          : undefined;
        const rebuiltArgs = {
          worldRef: open[0]!.worldRef,
          decisionId: open[0]!.decisionEnvelopeId,
          runId, taskIdentity: selBinding.task.identity, binding: selBinding,
          instrumentIdentity: view.instrumentId,
          exitCode: Number(prior.exitCode ?? -1), timedOut: prior.timedOut === true, showing: savedShowing,
          recordedAt: typeof prior.recordedAt === "string" ? prior.recordedAt : "",
          // The persisted digest is the measurement of record; the file is never re-read.
          ...(typeof prior.measuredContentSha256 === "string" ? { measuredContentSha256: prior.measuredContentSha256 } : {}),
          ...(frozenCaseContext ? { caseContext: frozenCaseContext } : {}),
          ...(frozenTraceId !== undefined ? { traceId: frozenTraceId } : {}),
        };
        let rebuilt = buildCriterionObservationCandidate(rebuiltArgs, options.signer);
        const persistedFingerprint = typeof prior.candidateFingerprint === "string" ? prior.candidateFingerprint : "";
        const fingerprintOf = (line: string) => createHash("sha256").update(line).digest("hex");
        if (!persistedFingerprint || fingerprintOf(rebuilt.line) !== persistedFingerprint) {
          // Format changed since the pending measurement was persisted (#142 review): replay
          // the persisted bytes verbatim when present, else rebuild in the legacy format —
          // either way the persisted fingerprint must still verify before anything is sent.
          const persistedLine = typeof prior.candidateLine === "string" ? prior.candidateLine : undefined;
          const fromLine = persistedLine !== undefined ? candidateFromPersistedLine(persistedLine) : undefined;
          const legacy = buildCriterionObservationCandidate({ ...rebuiltArgs, caseContext: undefined, traceId: undefined, candidateFormat: "legacy-synthetic" }, options.signer);
          if (fromLine && fingerprintOf(fromLine.line) === persistedFingerprint) rebuilt = fromLine;
          else if (fingerprintOf(legacy.line) === persistedFingerprint) rebuilt = legacy;
          else {
            await recordAll("unsettled", true, localRefusal(`the rebuilt criterion measurement diverges from the persisted fingerprint (persisted ${persistedFingerprint || "<none>"}, rebuilt ${fingerprintOf(rebuilt.line)}); refusing to present a divergent measurement as the stored observation`));
            return;
          }
        }
        const root = await workspaceRoot(service(), options.systemCaller, workspaceId);
        if (root === undefined) {
          await recordAll("unsettled", true, localRefusal("the run's workspace is not recorded"));
          return;
        }
        const { outcome: sxrOutcome, anchor: anchorOutcome } = await runSxr(root, rebuilt);
        const measured = {
          ...base, ...candidateFacts(rebuilt), kind: "criterion-verifier", argv: (prior.argv ?? argv) as Json,
          worldId: (prior.worldId ?? null) as Json, attemptNumeric: numericAttemptFor(selBinding.attempt_id),
          attemptMapping: "sha256(attempt_id)[0..4]BE mod 2^31",
          exitCode: Number(prior.exitCode ?? -1), timedOut: prior.timedOut === true,
          outputSha256: (prior.outputSha256 ?? null) as Json,
          ...(typeof prior.measuredContentSha256 === "string" ? { measuredContentSha256: prior.measuredContentSha256 } : {}),
          showing: (savedShowing ? savedShowing : null) as unknown as Json,
          showingId: savedShowing?.id ?? null, showingEligible: savedShowing?.evidenceEligible ?? false,
          candidateFingerprint: persistedFingerprint, observationDigest: persistedFingerprint, candidateLine: rebuilt.line, recordedAt: prior.recordedAt as Json,
          references: rebuilt.references as unknown as Json,
        } as Record<string, Json>;
        evidence = { ...measured, observationId: sxrOutcome.observationId, sxr: sxrBlock(sxrOutcome, anchorOutcome, rebuilt) } as Record<string, Json>;
        await options.record([{ type: SETTLEMENT_EVIDENCE, payload: evidence as Json }], `settlement:${runId}`);
      }
      if (!evidence) {
        const root = await workspaceRoot(service(), options.systemCaller, workspaceId);
        if (root === undefined) {
          await recordAll("unsettled", true, localRefusal("the run's workspace is not recorded"));
          return;
        }
        const worldId = (await workspaceWorldId(service(), options.systemCaller, workspaceId).catch(() => undefined))
          ?? containedWorldId(options.containment, await realpath(root).catch(() => root));
        let provider: ReturnType<ExecutionWorldRegistry["get"]> | undefined;
        if (options.registry) {
          try { provider = options.registry.get(worldId); } catch { provider = undefined; }
        }
        // Fail closed on world kind: only linux-bubblewrap enforces readOnlyWorkspace. An
        // SSH/WSL provider would silently ignore the flag and run the instrument writable
        // in the workspace it judges, so any other kind (or no provider) refuses here.
        if (!provider || provider.kind !== "linux-bubblewrap") {
          await recordAll("unsettled", false, localRefusal(provider
            ? `the verifier world ${worldId} is kind "${provider.kind}", not linux-bubblewrap: only the bubblewrap provider enforces the read-only workspace`
            : `no contained execution world is available for the verifier (world ${worldId})`));
          return;
        }
        const attemptNumeric = numericAttemptFor(selBinding.attempt_id);
        const spec: ExecSpec = {
          argv, cwd: root, timeoutMs: options.containment.timeoutMs ?? 30_000,
          readOnlyWorkspace: true,
          invocation: { id: selBinding.invocation_id, attempt: attemptNumeric },
        };
        // Hashed on both sides of the run: a file that changed meanwhile was not provably measured.
        const digestBefore = await measuredFileSha256(root, view.materialUnderTest.identity);
        let result: ExecResult;
        try {
          result = await provider.process.exec(spec);
        } catch (error) {
          await recordAll("unsettled", false, localRefusal(`contained verifier execution failed: ${error instanceof Error ? error.message : String(error)}`));
          return;
        }
        const showing: ContainmentShowing | undefined = result.showing ?? options.showingSink?.take(selBinding.invocation_id, attemptNumeric);
        const candidateRecordedAt = new Date().toISOString();
        const measuredContentSha256 = digestBefore !== undefined && await measuredFileSha256(root, view.materialUnderTest.identity) === digestBefore
          ? digestBefore : undefined;
        const candidate = buildCriterionObservationCandidate({
          worldRef: open[0]!.worldRef,
          decisionId: open[0]!.decisionEnvelopeId,
          runId, taskIdentity: selBinding.task.identity, binding: selBinding,
          instrumentIdentity: view.instrumentId,
          exitCode: result.exitCode, timedOut: result.timedOut, showing,
          recordedAt: candidateRecordedAt,
          ...(measuredContentSha256 ? { measuredContentSha256 } : {}),
          ...(frozenCaseContext ? { caseContext: frozenCaseContext } : {}),
          ...(frozenTraceId !== undefined ? { traceId: frozenTraceId } : {}),
        }, options.signer);
        const candidateFingerprint = createHash("sha256").update(candidate.line).digest("hex");
        const measured = {
          ...base, ...candidateFacts(candidate), kind: "criterion-verifier", argv: argv as unknown as Json, worldId, attemptNumeric,
          attemptMapping: "sha256(attempt_id)[0..4]BE mod 2^31",
          exitCode: result.exitCode, timedOut: result.timedOut,
          outputSha256: createHash("sha256").update(result.stdout ?? "").digest("hex"),
          ...(measuredContentSha256 ? { measuredContentSha256 } : {}),
          showing: (showing ? showing : null) as unknown as Json,
          showingId: showing?.id ?? null, showingEligible: showing?.evidenceEligible ?? false,
          candidateFingerprint, observationDigest: candidateFingerprint, candidateLine: candidate.line, recordedAt: candidateRecordedAt,
          references: candidate.references as unknown as Json,
        } as Record<string, Json>;
        // Persist the pending measurement BEFORE anchor/ingest (see crash-replay note above):
        // if this record throws, nothing has reached SXR yet and a retry re-executes safely.
        await options.record([{ type: SETTLEMENT_EVIDENCE, payload: {
          ...measured, observationId: candidate.observationId,
          sxr: {
            status: "pending", repoId: null, observationId: candidate.observationId, qualified: false, observationDigest: candidateFingerprint,
            limitations: ["measurement_recording_pending"], signatureStatus: null, reason: null, position: null,
            signed: candidate.signed, keyId: options.signer?.keyId ?? null,
            ...(options.signingError ? { signingError: options.signingError } : {}),
          },
        } as Json }], `settlement:${runId}`);
        const { outcome: sxrOutcome, anchor: anchorOutcome } = await runSxr(root, candidate);
        evidence = { ...measured, observationId: sxrOutcome.observationId, sxr: sxrBlock(sxrOutcome, anchorOutcome, candidate) } as Record<string, Json>;
        await options.record([{ type: SETTLEMENT_EVIDENCE, payload: evidence as Json }], `settlement:${runId}`);
      }

      // Present the chain to SEA-Forge ONCE per attempt (on the first open operation, linking
      // every open operation receipt); the remaining operations are settled plainly and carry
      // the same criterion block. A retry that already presented never re-presents — SEA-Forge's
      // once-per-(operation,attempt) commit and our done-set both hold, and the recorded
      // measurement is reused above.
      const sxrRecord = obj(evidence.sxr);
      const showingSaved = evidence.showing && typeof evidence.showing === "object" && !Array.isArray(evidence.showing)
        ? evidence.showing as unknown as ContainmentShowing
        : undefined;
      const observationId = String(evidence.observationId ?? "");
      const chain = buildCriterionEvidenceChain({
        binding: selBinding, view, runId,
        exitCode: Number(evidence.exitCode ?? -1), timedOut: evidence.timedOut === true,
        showing: showingSaved, observationId,
        observationQualified: sxrRecord.qualified === true,
        operationReceipts: open.map((op) => op.operationId),
      });
      const evidenceFacts: Record<string, Json> = {
        ...(typeof evidence.caseId === "string" ? { caseId: evidence.caseId } : {}),
        ...(typeof evidence.planItemId === "string" ? { planItemId: evidence.planItemId } : {}),
        ...(typeof evidence.assignmentId === "string" ? { assignmentId: evidence.assignmentId } : {}),
        ...(typeof evidence.traceId === "string" ? { traceId: evidence.traceId } : {}),
      };
      const critFields: Record<string, Json> = {
        ...evidenceFacts,
        attemptId: selBinding.attempt_id, invocationId: selBinding.invocation_id, observationId,
        showingId: showingSaved?.id ?? null, timedOut: evidence.timedOut === true,
        exitCode: evidence.exitCode as Json,
        // #217 Q5: the measured-material identity/revision the chain presented (already
        // computed for `buildCriterionEvidenceChain`), persisted on the record so the
        // outcome fold can bind settlement (and, by task+position, disposition) to the
        // exact material revision judged (#43) without replaying the chain.
        materialUnderTest: { identity: view.materialUnderTest.identity, revision: view.materialUnderTest.revision },
        measuredMaterial: { identity: view.materialUnderTest.identity, revision: view.materialUnderTest.revision },
      };
      const priorCriterion = priorSettlements.find((p) => typeof p.criterionBasis === "string" && p.criterionBasis !== "local-refusal");
      const results: { type: string; payload: Json }[] = [];
      // Corroborated packet (#221): SEA-Forge settles an operation only from a corroborated
      // evidence packet, so the minimal settlement under the criterion presentation needs the
      // same packet the legacy path submits — RealityTrace runs the pinned instrument (contained,
      // read-only, via the verifier launcher) and derives an evidence row, which is packaged per
      // operation and submitted before any settle. The criterion decision itself is still judged
      // from the SXR observation chain above; the packet never substitutes for it. One RT verify
      // per settleRun invocation (the instrument is deterministic and read-only); packet
      // submission is per operation, and SEA-Forge dedupes by the packet's deterministic
      // envelope id on retry.
      let criterionVerified: Awaited<ReturnType<RealityTraceCli["verify"]>> | undefined;
      const corroborateCriterionOp = async (op: Operation): Promise<void> => {
        if (!criterionVerified) {
          const root = await workspaceRoot(service(), options.systemCaller, workspaceId);
          if (root === undefined) throw new Error("the run's workspace is not recorded");
          const launcher = await containedVerifierLauncher(options.containment, root);
          criterionVerified = await rt.verify({
            root,
            snapshot: `workbench:${runId}`,
            proof: { argv, cwd: ".", timeoutS: Math.max(1, Math.ceil((options.containment.timeoutMs ?? 30_000) / 1000)) },
            launcher,
          });
        }
        const packet = evidencePacketEnvelope({
          worldRef: op.worldRef,
          authority: { operationId: op.operationId, decisionEnvelopeId: op.decisionEnvelopeId },
          question: criterionVerified.question,
          rows: [criterionVerified.row],
        });
        const receipt = await seaForge.submitEvidence(packet);
        if (!receipt.ok) throw new Error(`${receipt.errorClass}: ${receipt.error}`);
      };
      if (options.receiptRelay && !priorCriterion) {
        // The dedicated receipt transport cannot carry criterion evidence; presenting through it
        // would silently drop the criterion decision, so refuse locally and preserve the reason.
        for (const op of open) {
          if (priorSettlements.some((p) => p.operationId === op.operationId)) continue;
          results.push({ type: SETTLEMENT_RECORDED, payload: { ...base, operationId: op.operationId, capability: op.capability, status: "refused", final: false, ...critFields, ...localRefusal("dedicated receipt mode cannot carry criterion evidence; criterion presentation requires the direct settle transport"), ...governedSettlement(null) } });
        }
        if (results.length) await options.record(results, `settlement:${runId}`);
        return;
      }
      let presentedBlock: Record<string, Json> | undefined;
      let presentedOperationId: string | undefined;
      if (priorCriterion) {
        presentedOperationId = typeof priorCriterion.presentedOperationId === "string" ? priorCriterion.presentedOperationId : undefined;
        presentedBlock = {
          criterionBasis: priorCriterion.criterionBasis as Json,
          ...(priorCriterion.criterionDecision ? { criterionDecision: priorCriterion.criterionDecision as Json } : {}),
          ...(priorCriterion.criterionDecisionRefused ? { criterionDecisionRefused: priorCriterion.criterionDecisionRefused as Json } : {}),
          ...(priorCriterion.criterionBasis === "sea-none" && typeof priorCriterion.reason === "string" ? { reason: priorCriterion.reason as Json } : {}),
        };
      } else {
        const presentedOp = open[0]!;
        const admitted = await admitReceiptSend(service(), options.systemCaller, presentedOp.operationId, "legacy");
        if (!admitted) return;
        // #222 paused per-op re-check (R2): a pause landing during measurement stops issuance
        // here — nothing is submitted or settled while paused.
        if (await pausedNow()) return;
        try {
          await corroborateCriterionOp(presentedOp);
        } catch (error) {
          results.push({ type: SETTLEMENT_RECORDED, payload: { ...base, operationId: presentedOp.operationId, capability: presentedOp.capability, status: "refused", final: false, ...critFields, criterionBasis: "local-refusal", presentedOperationId: presentedOp.operationId, reason: String(localRefusal(`criterion evidence packet could not be corroborated: ${error instanceof Error ? error.message : String(error)}`).reason ?? ""), ...governedSettlement(null) } });
          await options.record(results, `settlement:${runId}`);
          return;
        }
        const settled = await seaForge.settle(presentedOp.operationId, presentedOp.worldRef, chain);
        if (!settled.ok) {
          results.push({ type: SETTLEMENT_RECORDED, payload: { ...base, operationId: presentedOp.operationId, capability: presentedOp.capability, status: "refused", final: false, ...critFields, criterionBasis: "local-refusal", presentedOperationId: presentedOp.operationId, reason: `${settled.errorClass}: ${settled.error}`.slice(0, 600), ...governedSettlement(null) } });
          await options.record(results, `settlement:${runId}`);
          return;
        }
        presentedOperationId = presentedOp.operationId;
        presentedBlock = settled.criterionDecision?.kind === "decision"
          ? { criterionBasis: "sea-decision", criterionDecision: settled.criterionDecision.decision as unknown as Json }
          : settled.criterionDecision?.kind === "refused"
            ? { criterionBasis: "sea-refused", criterionDecisionRefused: settled.criterionDecision.refusal as unknown as Json }
            : { criterionBasis: "sea-none", reason: "SEA-Forge reported no criterion decision on the settlement receipt" };
        results.push({ type: SETTLEMENT_RECORDED, payload: { ...base, operationId: presentedOp.operationId, capability: presentedOp.capability, status: settled.status, final: settled.final, ...critFields, ...presentedBlock, presentedOperationId, ...governedSettlement(settled.ledgerEntry), ledgerEntry: settled.ledgerEntry } });
        // Persist the presented decision NOW, before any later settle/record can fail: a
        // crash after SEA-Forge committed the decision must not lose the local record that
        // makes the retry skip re-presentation (mirrors the immediate record on the
        // failure path above and the dedicated-receipt path's persist-immediately rule).
        await options.record(results, `settlement:${runId}`);
        results.length = 0;
      }
      for (const op of open) {
        if (!priorCriterion && op.operationId === presentedOperationId) continue;
        // Dedicated mode never falls back to a legacy send (the mode pin above already refused
        // the presentation); mirror the legacy path's silent skip for already-recorded ops.
        if (options.receiptRelay) continue;
        // #222 paused per-op re-check (R2): a pause landing mid-settlement stops issuance for
        // the remaining operations; already-recorded results (the presented decision) stand.
        if (await pausedNow()) {
          if (results.length) await options.record(results, `settlement:${runId}`);
          return;
        }
        const admitted = await admitReceiptSend(service(), options.systemCaller, op.operationId, "legacy");
        if (!admitted) continue;
        try {
          await corroborateCriterionOp(op);
        } catch (error) {
          results.push({
            type: SETTLEMENT_RECORDED,
            payload: { ...base, operationId: op.operationId, capability: op.capability, status: "refused", final: false, ...critFields, ...presentedBlock, presentedOperationId: presentedOperationId ?? null, ...governedSettlement(null), reason: String(localRefusal(`criterion evidence packet could not be corroborated: ${error instanceof Error ? error.message : String(error)}`).reason ?? "") },
          });
          continue;
        }
        const settled = await seaForge.settle(op.operationId, op.worldRef);
        results.push({
          type: SETTLEMENT_RECORDED,
          payload: settled.ok
            ? { ...base, operationId: op.operationId, capability: op.capability, status: settled.status, final: settled.final, ...critFields, ...presentedBlock, presentedOperationId: presentedOperationId ?? null, ...governedSettlement(settled.ledgerEntry), ledgerEntry: settled.ledgerEntry }
            : { ...base, operationId: op.operationId, capability: op.capability, status: "refused", final: false, ...critFields, ...presentedBlock, presentedOperationId: presentedOperationId ?? null, ...governedSettlement(null), reason: `${settled.errorClass}: ${settled.error}`.slice(0, 600) },
        });
      }
      if (results.length) await options.record(results, `settlement:${runId}`);
      return;
    }

    // #222 converged writer, no criterion selection (AC3): a final local refusal — the legacy
    // workspace-proof fallback is NEVER taken in a converged workspace, so no legacy verdict can
    // be promoted by the switch. (A pre-cutover-started run keeps `writerMode:"legacy"` above
    // and reaches the legacy path below exactly as before.)
    if (writerMode === "converged") {
      if (!(await claimWriter())) return;
      await recordAll("unsettled", true, {
        criterionBasis: "local-refusal",
        reason: `workspace ${workspaceId} is cut over to the converged settlement writer (epoch ${writerEpoch}) but this run has no resolvable approved criterion; the legacy workspace-proof fallback is refused`,
      });
      return;
    }
    // #222 exactly-one-writer for the legacy epoch too (R9): claim before verifying/presenting.
    if (!(await claimWriter())) return;

    // The expectation: the proof declared for this workspace before the run started. Declaring one later
    // cannot reach back.
    const before = allEvents;
    const proofEvent = before
      .filter((e) => e.eventType === PROOF_DECLARED && e.position < started.position && obj(e.payload).workspaceId === workspaceId)
      .at(-1);
    if (!proofEvent) {
      await recordAll("not-attempted", true, { reason: "no proof was declared for this workspace before the run started" });
      return;
    }
    const declared = obj(proofEvent.payload);
    // Every record names what judged the work: the SWE_SEED contract, or an operator-typed argv.
    const source = obj(declared.source);
    base = { ...base, proofSource: (source.kind === "swe_seed_eval_spec" ? source : { kind: "operator_argv" }) as Json };
    if (options.proofSource === "swe_seed" && source.kind !== "swe_seed_eval_spec") {
      await recordAll("not-attempted", true, { reason: "the proof declared before the run did not come from a SWE_SEED contract (COGNATE_PROOF_SOURCE=swe_seed)" });
      return;
    }
    const proof: DeclaredProof = { argv: declared.argv as string[], cwd: String(declared.cwd ?? "."), timeoutS: Number(declared.timeoutS ?? 900) };

    // The evidence: reuse what RealityTrace already recorded for this run, else have it verify now.
    let evidence = mine(SETTLEMENT_EVIDENCE).at(-1);
    if (!evidence) {
      const root = await workspaceRoot(service(), options.systemCaller, workspaceId);
      if (root === undefined) {
        await recordAll("not-attempted", true, { reason: "the run's workspace is not recorded" });
        return;
      }
      try {
        const launcher = await containedVerifierLauncher(options.containment, root);
        const verified = await rt.verify({ root, snapshot: `workbench:${runId}`, proof, launcher });
        evidence = {
          ...base, proofEventId: proofEvent.eventId, argv: proof.argv as unknown as Json, cwd: proof.cwd,
          repoId: verified.repoId, sxrRunId: verified.sxrRunId, observationId: verified.observationId,
          exitCode: verified.exitCode, targetDigest: verified.targetDigest, evidenceId: verified.evidenceId,
          row: verified.row as unknown as Json, question: verified.question as Json,
          // Condition 6: the world this evidence was produced in, recorded here and never recomputed.
          world: containedProvenance(options.containment, launcher, new Date().toISOString()) as unknown as Json,
        };
        await options.record([{ type: SETTLEMENT_EVIDENCE, payload: evidence as Json }], `settlement:${runId}`);
      } catch (error) {
        await recordAll("not-attempted", false, { reason: `RealityTrace could not verify the proof: ${error instanceof Error ? error.message : String(error)}`.slice(0, 600) });
        return;
      }
    }

    // Condition 6, stated rather than implied: a replay must never be able to make evidence look contained. The
    // stamp is read from the record exactly as it was written, and an unstamped or uncontained record
    // qualifies for nothing — including records written before stamps existed.
    const facts = { exitCode: evidence.exitCode as Json, targetDigest: String(evidence.targetDigest), evidenceId: String(evidence.evidenceId), evidenceQualified: qualifies(evidence.world as Json | undefined) };
    const results: { type: string; payload: Json }[] = [];
    const receiptPayload = (op: Operation, verified: VerifiedReceipt): Json => ({ ...base, operationId: op.operationId, worldRef: op.worldRef, decisionEnvelopeId: op.decisionEnvelopeId, capability: op.capability, status: verified.status, final: true, ...facts, ...governedSettlement(verified.ledgerEntry), ledgerEntry: verified.ledgerEntry, receiptProjection: verified.receipt as Json });
    const recoveredRecord = async (op: Operation, requestId: string): Promise<{ type: string; payload: Json } | undefined> => {
      try {
        return { type: SETTLEMENT_RECORDED, payload: receiptPayload(op, await recoverReceipt(options.receiptRelay!, requestId, op, options.authority.service, options.authority.timeoutMs)) };
      } catch {
        return undefined;
      }
    };
    for (const op of open) {
      // #222 paused per-op re-check (R2): while paused this writer issues nothing further.
      if (await pausedNow()) {
        if (results.length) await options.record(results, `settlement:${runId}`);
        return;
      }
      // A settlement whose delivery was lost after SEA-Forge committed it (the relay died, the answer failed verification)
      // is RETRIEVED by its request id, never settled again: the request id is on the record that left it open. Retrieval
      // executes nothing, and a final record already present for the operation makes it a no-op (idempotent per operation).
      if (options.receiptRelay) {
        const lost = priorSettlements.filter((p) => p.operationId === op.operationId && p.final !== true && typeof p.receiptRequestId === "string").at(-1);
        if (lost && validReceiptOperation(op)) {
          const recovered = await recoveredRecord(op, String(lost.receiptRequestId));
          if (recovered) await options.record([recovered], `settlement:${runId}`);
          continue;
        }
      }
      // A send intent persisted with the claim (before the send) survives a crash between the send and its record: recover by that
      // actor-bound id, never settle again. No intent (an older claim) falls through to the pin's fail-closed handling below.
      if (options.receiptRelay && validReceiptOperation(op)) {
        const intent = await readReceiptIntent(service(), options.systemCaller, op.operationId);
        if (intent && intent.actorId === options.authority.service.actor_id) {
          const recovered = await recoveredRecord(op, intent.requestId);
          if (recovered) await options.record([recovered], `settlement:${runId}`);
          continue;
        }
      }
      // Old nonfinal records have no mode pin and may represent an already-sent
      // request. Never promote them into the dedicated first-call path.
      if (options.receiptRelay && priorSettlements.some((p) => p.operationId === op.operationId)) continue;
      if (options.receiptRelay && !validReceiptOperation(op)) {
        results.push({ type: SETTLEMENT_RECORDED, payload: { ...base, operationId: op.operationId, capability: op.capability, status: "refused", final: false, ...facts, ...governedSettlement(null), reason: "SEA receipt operation binding is incomplete" } });
        continue;
      }
      const packet = evidencePacketEnvelope({
        worldRef: op.worldRef,
        authority: { operationId: op.operationId, decisionEnvelopeId: op.decisionEnvelopeId },
        question: obj(evidence.question),
        rows: [evidence.row as never],
      });
      const receipt = await seaForge.submitEvidence(packet);
      if (!receipt.ok) {
        results.push({ type: SETTLEMENT_RECORDED, payload: { ...base, operationId: op.operationId, capability: op.capability, status: "refused", final: false, ...facts, ...governedSettlement(null), reason: `${receipt.errorClass}: ${receipt.error}`.slice(0, 600) } });
        continue;
      }
      // Pin the transport before the first settlement send, across processes and modes.
      // Dedicated: the actor-bound request id is minted and made durable WITH the claim, before the send.
      const intentId = options.receiptRelay ? mintReceiptRequestId(op.operationId) : undefined;
      const admitted = await admitReceiptSend(service(), options.systemCaller, op.operationId, options.receiptRelay ? "dedicated" : "legacy", intentId ? { requestId: intentId, actorId: options.authority.service.actor_id } : undefined);
      if (!admitted) continue;
      if (options.receiptRelay) {
        let result: { type: string; payload: Json };
        try {
          const verified = await requestReceipt(options.receiptRelay, op, options.authority.service, options.authority.timeoutMs, intentId);
          result = { type: SETTLEMENT_RECORDED, payload: receiptPayload(op, verified) };
        } catch (error) {
          // Ambiguous: SEA-Forge may have committed. Never settle again; retrieve by request id (the same peer-verified,
          // proof-verified relay). Only if retrieval also fails does the record stay open, carrying the id for a later retrieval.
          const requestId = (error instanceof ReceiptExchangeError ? error.requestId : undefined) ?? intentId;
          const recovered = requestId ? await recoveredRecord(op, requestId) : undefined;
          result = recovered ?? { type: SETTLEMENT_RECORDED, payload: { ...base, operationId: op.operationId, capability: op.capability, status: "refused", final: false, ...facts, ...governedSettlement(null), ...(requestId ? { receiptRequestId: requestId } : {}), reason: "SEA receipt outcome is ambiguous; automatic retry is disabled" } };
        }
        // Persist immediately: failure leaves the durable claim closed, with no retry.
        await options.record([result], `settlement:${runId}`);
        continue;
      }
      const settled = await seaForge.settle(op.operationId, op.worldRef);
      results.push({
        type: SETTLEMENT_RECORDED,
        payload: settled.ok
          ? { ...base, operationId: op.operationId, capability: op.capability, status: settled.status, final: settled.final, ...facts, ...governedSettlement(settled.ledgerEntry), ledgerEntry: settled.ledgerEntry }
          : { ...base, operationId: op.operationId, capability: op.capability, status: "refused", final: false, ...facts, ...governedSettlement(null), reason: `${settled.errorClass}: ${settled.error}`.slice(0, 600) },
      });
    }
    if (results.length) await options.record(results, `settlement:${runId}`);
  }

  /** Every run of an agent whose operations settlement accounts for. */
  const listSettledRuns = async () => (await Promise.all([...SETTLED_AGENTS.keys()].map((agent) => service().listRuns(options.systemCaller, { agent })))).flat();

  /** Settle runs one at a time, in order. */
  const enqueue = (runId: string): Promise<void> => {
    const next = chain.then(async () => {
      // Storage answers without waiting, so a long queue would keep timers and sockets from their turn.
      await Bun.sleep(0);
      activeRunId = runId;
      activeCount++;
      try {
        await settleRun(runId);
      } catch (error) {
        console.warn(`[cognate-workbench] settlement of ${runId} failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        activeCount--;
        if (activeCount === 0) { activeRunId = undefined; activeWorkspaceId = undefined; }
      }
    });
    chain = next;
    return next as Promise<void>;
  };

  return {
    settleRun: enqueue,
    /** In-flight settlement snapshot for cutover preflight (#222): busy + the run/workspace
     *  currently presenting, so preflight can refuse a switch mid-presentation. */
    snapshot: () => ({ busy: activeCount > 0, currentRunId: activeRunId, workspaceId: activeWorkspaceId }),
    /** A committed batch may end runs: settle each one. A committed cutover boundary (#73 T14)
     *  requeues the workspace's ended runs through the same serialized queue, so work paused
     *  mid-settlement retries on resume without waiting for a restart; final-record checks in
     *  settleRun keep completed operations skipped (no double effect). */
    onCommitted(events: readonly StoredEvent[]): void {
      for (const e of events) {
        if (TERMINAL.has(e.eventType) && e.streamId.startsWith("run-")) void enqueue(e.streamId.slice("run-".length));
        if (e.eventType === CUTOVER_EVENT) {
          const workspaceId = obj(e.payload).workspaceId;
          if (typeof workspaceId !== "string" || !workspaceId || typeof service().listRuns !== "function") continue;
          void (async () => {
            try {
              const runs = await listSettledRuns();
              for (const run of runs) {
                if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") continue;
                if (obj(run.input).workspaceId !== workspaceId) continue;
                void enqueue(run.runId);
              }
            } catch {
              // Requeue is best-effort on the commit path; the boot sweep remains the backstop.
            }
          })();
        }
      }
    },
    /** At boot: every ended agent run is checked; ones already settled return at once. Memoized:
     *  the boot pass runs once, however often sweep()/sweepComplete are read. */
    sweep(): Promise<void> {
      bootSweep ??= (async () => {
        const runs = await listSettledRuns();
        for (const run of runs) if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") await enqueue(run.runId);
      })();
      return bootSweep;
    },
    /** Completion of the boot sweep pass (started at construction): awaiting it proves the sweep
     *  has listed and settled every ended run, which `idle()` alone cannot show (the sweep may
     *  still be awaiting listRuns before anything is queued). */
    get sweepComplete(): Promise<void> {
      return this.sweep();
    },
    idle: () => chain.then(() => undefined),
  };
}
