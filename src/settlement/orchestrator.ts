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
import { createHash } from "node:crypto";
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
import { admitReceiptSend } from "./receiptAdmission.ts";
import { requestReceipt, validReceiptOperation, type ReceiptRelaySettings } from "./receiptRelay.ts";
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
import { buildCriterionObservationCandidate, SxrIngestCli, type CriterionObservationCandidate, type SxrAnchorOutcome, type SxrIngestOutcome, type SxrIngestSettings } from "./sxrIngest.ts";
import type { ObservationSigner } from "./sxrSigning.ts";

export { createShowingSink };

/** Agent capabilities whose effects settlement must account for. */
export const CONSEQUENTIAL_CAPABILITIES: ReadonlySet<string> = new Set(["tool.edit", "tool.bash", "tool.run_code"]);
export const PROOF_DECLARED = "workbench.proof.declared";
export const SETTLEMENT_EVIDENCE = "workbench.settlement.evidence";
export const SETTLEMENT_RECORDED = "workbench.settlement.recorded";
const SETTLED_AGENT = "agent.coding";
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
}

interface Operation {
  readonly operationId: string;
  readonly decisionEnvelopeId: string;
  readonly worldRef: string;
  readonly capability: string;
}

export type SettlementStatus = "settled" | "rejected" | "unsettled" | "refused" | "not-attempted";

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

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

export function createSettlementOrchestrator(options: SettlementOptions) {
  const rt = new RealityTraceCli(options.realitytrace);
  const seaForge = new SeaForgeAuthority({ socketPath: options.authority.socketPath, actor: options.authority.service, ...(options.authority.timeoutMs ? { timeoutMs: options.authority.timeoutMs } : {}) });
  const service = () => options.getService();
  let chain: Promise<unknown> = Promise.resolve();
  let bootSweep: Promise<void> | undefined;

  async function settleRun(runId: string): Promise<void> {
    const runEvents = await collect(service().events(options.systemCaller, { runId }));
    const started = runEvents.find((e) => e.eventType === "run.started");
    if (!started || !runEvents.some((e) => TERMINAL.has(e.eventType))) return;
    if (obj(started.metadata).agent !== SETTLED_AGENT) return;
    const operations: Operation[] = [];
    for (const e of runEvents) {
      if (e.eventType !== "run.invocation") continue;
      const meta = obj(e.metadata);
      const authority = obj(obj(meta.decision).authority);
      if (meta.ok !== true || !CONSEQUENTIAL_CAPABILITIES.has(String(meta.capability)) || typeof authority.operationId !== "string") continue;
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
        const rebuilt = buildCriterionObservationCandidate({
          worldRef: open[0]!.worldRef,
          decisionId: open[0]!.decisionEnvelopeId,
          runId, taskIdentity: selBinding.task.identity, binding: selBinding,
          instrumentIdentity: view.instrumentId,
          exitCode: Number(prior.exitCode ?? -1), timedOut: prior.timedOut === true, showing: savedShowing,
          recordedAt: typeof prior.recordedAt === "string" ? prior.recordedAt : "",
        }, options.signer);
        const rebuiltFingerprint = createHash("sha256").update(rebuilt.line).digest("hex");
        const persistedFingerprint = typeof prior.candidateFingerprint === "string" ? prior.candidateFingerprint : "";
        if (!persistedFingerprint || rebuiltFingerprint !== persistedFingerprint) {
          await recordAll("unsettled", true, localRefusal(`the rebuilt criterion measurement diverges from the persisted fingerprint (persisted ${persistedFingerprint || "<none>"}, rebuilt ${rebuiltFingerprint}); refusing to present a divergent measurement as the stored observation`));
          return;
        }
        const root = await workspaceRoot(service(), options.systemCaller, workspaceId);
        if (root === undefined) {
          await recordAll("unsettled", true, localRefusal("the run's workspace is not recorded"));
          return;
        }
        const { outcome: sxrOutcome, anchor: anchorOutcome } = await runSxr(root, rebuilt);
        const measured = {
          ...base, kind: "criterion-verifier", argv: (prior.argv ?? argv) as Json,
          worldId: (prior.worldId ?? null) as Json, attemptNumeric: numericAttemptFor(selBinding.attempt_id),
          attemptMapping: "sha256(attempt_id)[0..4]BE mod 2^31",
          exitCode: Number(prior.exitCode ?? -1), timedOut: prior.timedOut === true,
          outputSha256: (prior.outputSha256 ?? null) as Json,
          showing: (savedShowing ? savedShowing : null) as unknown as Json,
          showingId: savedShowing?.id ?? null, showingEligible: savedShowing?.evidenceEligible ?? false,
          candidateFingerprint: persistedFingerprint, observationDigest: persistedFingerprint, recordedAt: prior.recordedAt as Json,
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
        let result: ExecResult;
        try {
          result = await provider.process.exec(spec);
        } catch (error) {
          await recordAll("unsettled", false, localRefusal(`contained verifier execution failed: ${error instanceof Error ? error.message : String(error)}`));
          return;
        }
        const showing: ContainmentShowing | undefined = result.showing ?? options.showingSink?.take(selBinding.invocation_id, attemptNumeric);
        const candidateRecordedAt = new Date().toISOString();
        const candidate = buildCriterionObservationCandidate({
          worldRef: open[0]!.worldRef,
          decisionId: open[0]!.decisionEnvelopeId,
          runId, taskIdentity: selBinding.task.identity, binding: selBinding,
          instrumentIdentity: view.instrumentId,
          exitCode: result.exitCode, timedOut: result.timedOut, showing,
          recordedAt: candidateRecordedAt,
        }, options.signer);
        const candidateFingerprint = createHash("sha256").update(candidate.line).digest("hex");
        const measured = {
          ...base, kind: "criterion-verifier", argv: argv as unknown as Json, worldId, attemptNumeric,
          attemptMapping: "sha256(attempt_id)[0..4]BE mod 2^31",
          exitCode: result.exitCode, timedOut: result.timedOut,
          outputSha256: createHash("sha256").update(result.stdout ?? "").digest("hex"),
          showing: (showing ? showing : null) as unknown as Json,
          showingId: showing?.id ?? null, showingEligible: showing?.evidenceEligible ?? false,
          candidateFingerprint, observationDigest: candidateFingerprint, recordedAt: candidateRecordedAt,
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
      const critFields: Record<string, Json> = {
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
    for (const op of open) {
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
      const admitted = await admitReceiptSend(service(), options.systemCaller, op.operationId, options.receiptRelay ? "dedicated" : "legacy");
      if (!admitted) continue;
      if (options.receiptRelay) {
        let result: { type: string; payload: Json };
        try {
          const verified = await requestReceipt(options.receiptRelay, op, options.authority.service, options.authority.timeoutMs);
          result = { type: SETTLEMENT_RECORDED, payload: { ...base, operationId: op.operationId, worldRef: op.worldRef, decisionEnvelopeId: op.decisionEnvelopeId, capability: op.capability, status: verified.status, final: true, ...facts, ...governedSettlement(verified.ledgerEntry), ledgerEntry: verified.ledgerEntry, receiptProjection: verified.receipt as Json } };
        } catch {
          result = { type: SETTLEMENT_RECORDED, payload: { ...base, operationId: op.operationId, capability: op.capability, status: "refused", final: false, ...facts, ...governedSettlement(null), reason: "SEA receipt outcome is ambiguous; automatic retry is disabled" } };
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

  /** Settle runs one at a time, in order. */
  const enqueue = (runId: string): Promise<void> => {
    const next = chain.then(() => settleRun(runId)).catch((error) => {
      console.warn(`[cognate-workbench] settlement of ${runId} failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    chain = next;
    return next as Promise<void>;
  };

  return {
    settleRun: enqueue,
    /** A committed batch may end runs: settle each one. */
    onCommitted(events: readonly StoredEvent[]): void {
      for (const e of events) if (TERMINAL.has(e.eventType) && e.streamId.startsWith("run-")) void enqueue(e.streamId.slice("run-".length));
    },
    /** At boot: every ended agent run is checked; ones already settled return at once. Memoized:
     *  the boot pass runs once, however often sweep()/sweepComplete are read. */
    sweep(): Promise<void> {
      bootSweep ??= (async () => {
        const runs = await service().listRuns(options.systemCaller, { agent: SETTLED_AGENT });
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
