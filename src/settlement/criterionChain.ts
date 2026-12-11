// The approved-criterion settlement path (#215): resolve the run's frozen admission binding to
// the approved criterion it was admitted under, and build the `CriterionEvidenceChain` SEA-Forge
// judges. Selection is by Task + criterion revision (the binding stamped on `run.started`),
// never by workspace: a run whose binding resolves to an approved criterion is judged by the
// pinned instrument, ignoring any workspace-wide proof; a run with no resolvable approved
// criterion keeps the legacy workspace-proof path byte-identical.
import { createHash } from "node:crypto";
import type { ContainmentShowing } from "@godspeedai/cognate-execution";
import {
  validateAdmissionBinding,
  type AdmissionBinding,
  type CriterionCheckResult,
  type CriterionEvidenceChain,
} from "@godspeedai/cognate-runtime-bun";
import type { StoredEvent } from "@godspeedai/cognate-events";
import { jcsNfcSha256 } from "../cognitive/canonical.ts";
import { CRITERION_OWNER, readApprovedCriterionView, type ApprovedCriterionView } from "../workbench/criterion.ts";

export type { AdmissionBinding } from "@godspeedai/cognate-runtime-bun";

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** The admission binding frozen on `run.started` metadata, structurally validated, or undefined. */
export function bindingFromStarted(started: StoredEvent): AdmissionBinding | undefined {
  const raw = obj(started.metadata).admissionBinding;
  if (!raw || typeof raw !== "object") return undefined;
  // The runtime's own frozen-contract validation (principal optional upstream of the wire).
  if (validateAdmissionBinding(raw) !== null) return undefined;
  return raw as unknown as AdmissionBinding;
}

export interface CriterionSelection {
  readonly binding: AdmissionBinding;
  readonly taskId: string;
  readonly view: ApprovedCriterionView;
}

/**
 * Resolve a binding to the approved criterion recorded for its Task before the run started.
 * The approval event history is the record (restart-safe, and a superseded later approval
 * cannot rewrite what this run was admitted under); the binding's digests must match the
 * recorded view exactly — criterion identity/revision/digest, instrument identity/revision
 * (via its digest source) and approval reference.
 */
export function resolveApprovedCriterion(events: readonly StoredEvent[], startedPosition: number, binding: AdmissionBinding): CriterionSelection | undefined {
  const taskIdentity = binding.task.identity;
  const taskId = taskIdentity.startsWith("task:") ? taskIdentity.slice("task:".length) : taskIdentity;
  if (!taskId) return undefined;
  let match: ApprovedCriterionView | undefined;
  for (const e of events) {
    if (e.eventType !== "workbench.task.criterion.approved" || e.position >= startedPosition) continue;
    const payload = obj(e.payload);
    if (payload.taskId !== taskId) continue;
    const view = readApprovedCriterionView(payload);
    if (!view) continue;
    if (view.criterionId !== binding.criterion.identity) continue;
    if (view.criterionRevision !== binding.criterion.revision) continue;
    if (view.digest !== binding.criterion_digest.sha256) continue;
    // #221 bridge: when SEA-Forge governance presents the bound start, the authority substitutes
    // a SEA-backed `apr-` approval for the Workbench-local ref at presentation (see
    // criterionAdmission.ts), so the frozen binding carries `apr-…` while the approved record
    // carries `approval:…`. The digest above is computed over the snapshot that includes the
    // local approvalRef, so digest equality already binds the two spellings of the one approval;
    // an `apr-` presentation therefore joins here, any other mismatch still refuses.
    if (view.approvalRef !== binding.approval_ref && !binding.approval_ref.startsWith("apr-")) continue;
    const instrumentSource = binding.instrument_digest.source;
    if (instrumentSource && (view.instrumentId !== instrumentSource.identity || view.instrumentRevision !== instrumentSource.revision)) continue;
    match = view;
  }
  return match ? { binding, taskId, view: match } : undefined;
}

/**
 * The provider's numeric attempt for a string attempt id. SEA-Forge and SXR correlate on the
 * string `attempt_id` verbatim; the execution provider's showing binds a numeric attempt, so
 * the mapping is derived deterministically (first 4 bytes of sha256(attempt_id), mod 2^31)
 * and recorded on the evidence record alongside the string id.
 */
export function numericAttemptFor(attemptId: string): number {
  return createHash("sha256").update(attemptId, "utf8").digest().readUInt32BE(0) % 2_147_483_648;
}

/** How the qualified check completed: a timed-out verifier is a failed check, never inconclusive. */
export function criterionCheckFor(exitCode: number, timedOut: boolean): { readonly check: CriterionCheckResult; readonly agrees?: boolean } {
  if (timedOut) return { check: "failed", agrees: false };
  return exitCode === 0 ? { check: "completed", agrees: true } : { check: "completed", agrees: false };
}

export const HOST_PRODUCER_PRINCIPAL = "cognate-workbench-verifier-host" as const;

export interface ChainInput {
  readonly binding: AdmissionBinding;
  readonly view: ApprovedCriterionView;
  readonly runId: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly showing?: ContainmentShowing;
  readonly observationId: string;
  /** SXR's recorded qualification for this observation (false when unsigned/unanchored/unknown). */
  readonly observationQualified: boolean;
  readonly operationReceipts: readonly string[];
}

/**
 * Build the evidence chain for one attempt. Eligibility gating is SEA-Forge's: a missing or
 * evidence-ineligible showing is presented WITHOUT a containment showing (SEA returns
 * inconclusive `missing_containment_showing`), an unqualified observation is presented marked
 * unqualified, and the timeout/check mapping above preserves its reason. The digests are the
 * binding's own — the chain presents the admitted criterion/instrument, never a recomputation.
 */
export function buildCriterionEvidenceChain(input: ChainInput): CriterionEvidenceChain {
  const { binding, view } = input;
  const { check, agrees } = criterionCheckFor(input.exitCode, input.timedOut);
  const showing = input.showing && input.showing.evidenceEligible ? input.showing : undefined;
  return {
    contract: { owner: binding.task.owner, kind: "contract", identity: binding.task.identity, revision: binding.task.revision },
    criterion_digest: binding.criterion_digest,
    instrument_digest: binding.instrument_digest,
    attempt_id: binding.attempt_id,
    invocation_id: binding.invocation_id,
    observation: {
      owner: "realitytrace", kind: "observation", identity: input.observationId, revision: "rev-1",
      qualification: input.observationQualified ? "qualified" : "unqualified",
    },
    measured_material: {
      identity: view.materialUnderTest.identity,
      revision: view.materialUnderTest.revision,
      digest: {
        algorithm: "sha256", encoding: "jcs-nfc-v1",
        // Digest of the pinned material record {identity, revision} under the contract
        // encoding (the #214 instrument-digest convention), source-kind `measured_material`
        // as SEA-Forge's decision validation requires. It pins the revision identity; it is
        // not a digest of material file bytes.
        sha256: jcsNfcSha256(view.materialUnderTest),
        source: { owner: CRITERION_OWNER, kind: "measured_material", identity: view.materialUnderTest.identity, revision: view.materialUnderTest.revision },
      },
    },
    producer: { principal: HOST_PRODUCER_PRINCIPAL, qualified: input.observationQualified },
    ...(showing ? {
      containment_showing: {
        owner: "cognate-runtime", kind: "containment_showing", identity: showing.id,
        revision: showing.profile?.id || "rev-1", qualification: "qualified" as const,
      },
    } : {}),
    verifier: { owner: CRITERION_OWNER, kind: "verifier", identity: view.instrumentId, revision: view.instrumentRevision, qualification: "qualified" },
    operation_receipts: [...input.operationReceipts],
    check,
    ...(agrees !== undefined ? { agrees } : {}),
  };
}

/**
 * The host `onShowing` sink threaded through both bubblewrap provider constructions (a host
 * option, never config JSON). The ExecResult also carries its showing; the sink is the
 * belt-and-braces capture for providers/results that surface it only here. Keyed by the
 * showing's bound invocation + numeric attempt; `take` consumes the entry.
 */
export function createShowingSink(): {
  readonly onShowing: (showing: ContainmentShowing) => void;
  take(invocationId: string, attempt: number): ContainmentShowing | undefined;
} {
  const held = new Map<string, ContainmentShowing>();
  const key = (invocation: string | undefined, attempt: number | undefined) => `${invocation ?? ""}:${attempt ?? ""}`;
  return {
    onShowing: (showing) => {
      if (held.size > 256) held.clear();
      held.set(key(showing.execution?.invocation, showing.execution?.attempt), showing);
    },
    take: (invocationId, attempt) => {
      const k = key(invocationId, attempt);
      const showing = held.get(k);
      if (showing) held.delete(k);
      return showing;
    },
  };
}

export type ShowingSink = ReturnType<typeof createShowingSink>;
