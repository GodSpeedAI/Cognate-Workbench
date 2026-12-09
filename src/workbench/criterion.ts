// Approve a Task criterion and pin its instrument (#211).
//
// A Task's intent and proposed criteria stay editable drafts. The operator adopts the first
// effective criterion and pins its scoring instrument — executable identity plus the independently
// controlled inputs that give the test its meaning, with the material under test declared
// separately. The approved declaration states its kind, expected property, units or result shape,
// required status, measurement inputs, effective invocation, containment scope and `unobserved`
// limits. Adopting records an immutable approved criterion snapshot (approver, approval reference,
// Task and contract revision, criterion identity and digest, requirement source).
//
// The snapshot's digest is computed from the authenticated record source with the evidence-chain
// contract's shared encoding (`jcs-nfc-v1`), so a run pins exactly the revision it was judged under
// and a later criterion or instrument edit cannot stand in for an earlier acceptance. A later
// revision is unusable for settlement until it is approved again; the earlier approval stays
// readable on the runs that used it. An agent may draft a criterion or instrument but cannot adopt
// one, and an agent-written pass is an assertion, never a closure.
import {
  canonicalizeJcsNfc,
  jcsNfcSha256,
  CGE_DIGEST_ALGORITHM,
  JCS_NFC_ENCODING,
  type ClaimedDigest,
  type RecordRef,
} from "../cognitive/canonical.ts";
import type { AcceptanceKind } from "./types.ts";

export type { ClaimedDigest, RecordRef } from "../cognitive/canonical.ts";

/** Version of the approved-criterion-snapshot record shape. */
export const APPROVED_CRITERION_VERSION = "cge.approved-criterion-snapshot.v1" as const;
/** Owner namespace of the Workbench-owned approved criterion snapshot. */
export const CRITERION_OWNER = "cognate-workbench";
/** The digest source kind SEA-Forge's admission binding requires for `criterion_digest`. */
export const SNAPSHOT_SOURCE_KIND = "approved_criterion_snapshot";
export const INSTRUMENT_SOURCE_KIND = "instrument";

export type RequiredStatus = "required" | "optional";

/** The product material under test, declared separately from the test instrument and its config. */
export interface InstrumentMaterialRef {
  readonly identity: string;
  readonly revision: string;
}

/**
 * The pinned scoring instrument: the executable identity that scores the test and the independently
 * controlled inputs that give it meaning. `materialUnderTest` is declared separately so a change to
 * the material never silently travels as a change to the instrument.
 */
export interface CriterionInstrument {
  readonly identity: string;
  readonly revision: string;
  readonly executable: string;
  readonly controlledInputs: readonly string[];
  readonly materialUnderTest: InstrumentMaterialRef;
}

/** The approved declaration: what the criterion states, before any run. */
export interface CriterionDeclaration {
  readonly kind: AcceptanceKind;
  readonly expectedProperty: string;
  readonly units: string;
  readonly requiredStatus: RequiredStatus;
  readonly measurementInputs: readonly string[];
  readonly effectiveInvocation: string;
  readonly containmentScope: string;
  readonly unobservedLimits: readonly string[];
}

/** The immutable operator-approved criterion snapshot the admission binding references by digest. */
export interface ApprovedCriterionSnapshot {
  readonly version: typeof APPROVED_CRITERION_VERSION;
  readonly task: RecordRef;
  readonly contractRevision: string;
  readonly criterion: RecordRef;
  readonly declaration: CriterionDeclaration;
  readonly instrument: CriterionInstrument;
  readonly approvalRef: string;
  readonly approvingPrincipal: string;
  readonly requirementSource: string;
}

export interface ApprovedCriterion {
  readonly snapshot: ApprovedCriterionSnapshot;
  readonly digest: ClaimedDigest;
}

/** The authenticated principal that acts. A direct operator is a `user` outside any run. */
export interface CriterionAuthority {
  readonly id: string;
  readonly kind: string;
  readonly runId?: string;
}

export interface AdoptCriterionInput {
  readonly task: RecordRef;
  readonly contractRevision: string;
  readonly criterion: RecordRef;
  readonly declaration: CriterionDeclaration;
  readonly instrument: CriterionInstrument;
  readonly approvalRef: string;
  readonly requirementSource: string;
}

/** An agent's drafted criterion/instrument: a proposal that never becomes effective by itself. */
export interface CriterionProposal {
  readonly status: "proposed";
  readonly proposedBy: string;
  readonly criterion: RecordRef;
  readonly declaration: CriterionDeclaration;
  readonly instrument: CriterionInstrument;
}

/** A measurement that claims to have exercised one criterion revision under one instrument. */
export interface CriterionMeasurement {
  readonly criterionId: string;
  readonly criterionRevision: string;
  readonly criterionDigest: string;
  readonly instrumentDigest: string;
}

/** What a surface shows: the approved criterion, its digest and its approver. */
export interface ApprovedCriterionView {
  readonly criterionId: string;
  readonly criterionRevision: string;
  readonly instrumentId: string;
  readonly instrumentRevision: string;
  readonly algorithm: string;
  readonly encoding: string;
  readonly digest: string;
  readonly approver: string;
  readonly approvalRef: string;
  readonly requirementSource: string;
  readonly requirementKind: AcceptanceKind;
  readonly requiredStatus: RequiredStatus;
}

const isDirectOperator = (a: CriterionAuthority): boolean => a.kind === "user" && !a.runId;

/**
 * The snapshot's canonical digest, computed from the authenticated record source. The source names
 * the exact snapshot the bytes came from; a snapshot whose criterion identity or revision is empty
 * has no source and is refused, because a claimed digest without one proves nothing.
 */
export function approvedCriterionDigest(snapshot: ApprovedCriterionSnapshot): ClaimedDigest {
  const { owner, identity, revision } = snapshot.criterion;
  if (!owner || !identity || !revision) throw new Error("approvedCriterionDigest: the criterion has no authenticated record source");
  return {
    algorithm: CGE_DIGEST_ALGORITHM,
    encoding: JCS_NFC_ENCODING,
    sha256: jcsNfcSha256(snapshot),
    source: { owner: CRITERION_OWNER, kind: SNAPSHOT_SOURCE_KIND, identity, revision },
  };
}

/** The canonical bytes of a snapshot under the contract encoding, for cross-language checks. */
export function canonicalSnapshotBytes(snapshot: ApprovedCriterionSnapshot): string {
  return canonicalizeJcsNfc(snapshot);
}

/** Adopt (approve and pin) a criterion. Operator-only: a direct `user` outside any run. */
export function adoptCriterion(input: AdoptCriterionInput, authority: CriterionAuthority): ApprovedCriterion {
  if (!isDirectOperator(authority)) {
    throw new Error(`criterion adoption requires a direct operator, not ${authority.kind} "${authority.id}"${authority.runId ? ` inside run ${authority.runId}` : ""}`);
  }
  const snapshot: ApprovedCriterionSnapshot = {
    version: APPROVED_CRITERION_VERSION,
    task: input.task,
    contractRevision: input.contractRevision,
    criterion: input.criterion,
    declaration: input.declaration,
    instrument: input.instrument,
    approvalRef: input.approvalRef,
    approvingPrincipal: authority.id,
    requirementSource: input.requirementSource,
  };
  return { snapshot, digest: approvedCriterionDigest(snapshot) };
}

/** Draft a criterion and instrument. Any actor may draft; only an operator may adopt. */
export function proposeCriterion(input: AdoptCriterionInput, author: CriterionAuthority): CriterionProposal {
  return { status: "proposed", proposedBy: author.id, criterion: input.criterion, declaration: input.declaration, instrument: input.instrument };
}

/**
 * The approval that authorizes this measurement, or `undefined`. A measurement is usable only when
 * the criterion revision and digest and the instrument digest all match an approved snapshot; a
 * later revision is not usable until it is approved again.
 */
export function approvingCriterionFor(approvals: readonly ApprovedCriterion[], measurement: CriterionMeasurement): ApprovedCriterion | undefined {
  return approvals.find(
    (a) =>
      a.snapshot.criterion.identity === measurement.criterionId &&
      a.snapshot.criterion.revision === measurement.criterionRevision &&
      Boolean(a.digest.source) &&
      a.digest.sha256 === measurement.criterionDigest &&
      jcsNfcSha256(a.snapshot.instrument) === measurement.instrumentDigest,
  );
}

/** The digest a measurement would carry for a given instrument (the pinned instrument digest). */
export function instrumentDigestOf(instrument: CriterionInstrument): ClaimedDigest {
  return {
    algorithm: CGE_DIGEST_ALGORITHM,
    encoding: JCS_NFC_ENCODING,
    sha256: jcsNfcSha256(instrument),
    source: { owner: CRITERION_OWNER, kind: INSTRUMENT_SOURCE_KIND, identity: instrument.identity, revision: instrument.revision },
  };
}

/** Project an approval into the row a Task/review surface reads. */
export function toApprovedCriterionView(approved: ApprovedCriterion): ApprovedCriterionView {
  const { snapshot, digest } = approved;
  return {
    criterionId: snapshot.criterion.identity,
    criterionRevision: snapshot.criterion.revision,
    instrumentId: snapshot.instrument.identity,
    instrumentRevision: snapshot.instrument.revision,
    algorithm: digest.algorithm,
    encoding: digest.encoding,
    digest: digest.sha256,
    approver: snapshot.approvingPrincipal,
    approvalRef: snapshot.approvalRef,
    requirementSource: snapshot.requirementSource,
    requirementKind: snapshot.declaration.kind,
    requiredStatus: snapshot.declaration.requiredStatus,
  };
}

/**
 * Rebuild a surfaced view from a recorded row, tolerating the pre-convergence shape: a row that
 * lacks the approved-criterion fields (or a digest) reads as "no approved criterion" rather than
 * throwing, so legacy task rows stay readable with their historical attribution.
 */
export function readApprovedCriterionView(raw: unknown): ApprovedCriterionView | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const v = raw as Record<string, unknown>;
  const digest = v.digest;
  if (typeof v.criterionId !== "string" || !v.criterionId || typeof digest !== "string" || digest.length !== 64) return undefined;
  return {
    criterionId: v.criterionId,
    criterionRevision: String(v.criterionRevision ?? ""),
    instrumentId: String(v.instrumentId ?? ""),
    instrumentRevision: String(v.instrumentRevision ?? ""),
    algorithm: String(v.algorithm ?? CGE_DIGEST_ALGORITHM),
    encoding: String(v.encoding ?? JCS_NFC_ENCODING),
    digest,
    approver: String(v.approver ?? ""),
    approvalRef: String(v.approvalRef ?? ""),
    requirementSource: String(v.requirementSource ?? ""),
    requirementKind: (v.requirementKind ?? "test") as AcceptanceKind,
    requiredStatus: (v.requiredStatus === "optional" ? "optional" : "required") as RequiredStatus,
  };
}
