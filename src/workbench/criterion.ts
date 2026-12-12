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

/**
 * What a surface shows: the approved criterion, its digest and its approver — plus the pinned
 * instrument's executable, controlled inputs and material under test (#215). A verifier launch
 * reads the instrument from here (the view is what the Task row and the approval event carry);
 * a pre-#215 row lacks the fields and reads them empty, which the launch validation refuses
 * rather than inventing an instrument.
 */
export interface ApprovedCriterionView {
  readonly criterionId: string;
  readonly criterionRevision: string;
  readonly instrumentId: string;
  readonly instrumentRevision: string;
  readonly executable: string;
  readonly controlledInputs: readonly string[];
  readonly materialUnderTest: InstrumentMaterialRef;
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
    executable: snapshot.instrument.executable,
    controlledInputs: [...snapshot.instrument.controlledInputs],
    materialUnderTest: { ...snapshot.instrument.materialUnderTest },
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
 * The latest approved-criterion payload recorded for a Task (#229 PR74): selection is by EVENT
 * TYPE first — a later settlement payload carrying `taskId`+`criterionId` (orchestrator records)
 * must never hide the approval it was judged under.
 */
export function latestApprovedCriterionPayload(
  events: readonly { readonly eventType: string; readonly payload: Record<string, unknown> }[],
  taskId: string,
): Record<string, unknown> | undefined {
  return [...events].reverse().find((e) => e.eventType === "workbench.task.criterion.approved" && e.payload.taskId === taskId)?.payload;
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
  const material = v.materialUnderTest && typeof v.materialUnderTest === "object" && !Array.isArray(v.materialUnderTest)
    ? v.materialUnderTest as Record<string, unknown>
    : {};
  return {
    criterionId: v.criterionId,
    criterionRevision: String(v.criterionRevision ?? ""),
    instrumentId: String(v.instrumentId ?? ""),
    instrumentRevision: String(v.instrumentRevision ?? ""),
    // Pre-#215 rows carry no instrument launch fields: read them empty (unusable at launch)
    // rather than dropping the whole approval, so the binding still resolves historically.
    executable: typeof v.executable === "string" ? v.executable : "",
    controlledInputs: Array.isArray(v.controlledInputs) ? v.controlledInputs.filter((x): x is string => typeof x === "string") : [],
    materialUnderTest: {
      identity: typeof material.identity === "string" ? material.identity : "",
      revision: typeof material.revision === "string" ? material.revision : "",
    },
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

// ---- Pinned instrument argv semantics (#215) -------------------------------------------------
//
// `executable` is argv[0] — ONE program token, never a human invocation string ("bun test" is
// two tokens and cannot name a program). `controlledInputs` are the argv tail entries, one
// entry per argument (an entry may contain spaces; it still travels as a single argv element
// because the contained launch never goes through a shell). The launch is fail-closed on
// shapes that cannot be a contained program: whitespace/control/NUL in the executable, an
// absolute host path (the workspace is mounted at /workspace inside the boundary, so a host
// absolute path names nothing there), `..` escapes, empty tail entries, and a material under
// test with no identity/revision. A bare name resolves through the contained PATH
// (`/opt/cognate/bin:/usr/bin:/bin`); a relative path resolves inside the workspace cwd.

const BARE_PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const PATH_SEGMENT = /^[A-Za-z0-9._+-]+$/;
const CONTROL_OR_NUL = /[\x00-\x1f\x7f]/;

/** The argv a pinned instrument launches as, validated fail-closed. Throws with an `instrument` reason. */
export function validateInstrumentArgv(instrument: {
  readonly executable?: unknown;
  readonly controlledInputs?: unknown;
  readonly materialUnderTest?: unknown;
}): string[] {
  const fail = (reason: string): never => { throw new Error(`instrument argv: ${reason}`); };
  if (!instrument || typeof instrument !== "object") fail("the pinned instrument is missing");
  const { materialUnderTest } = instrument;
  const executableRaw: unknown = instrument.executable;
  if (typeof executableRaw !== "string") fail("executable must be a non-empty program token");
  const executable = executableRaw as string;
  if (executable.length === 0 || executable.length > 4096) fail("executable must be a non-empty program token");
  const controlledInputs: unknown = instrument.controlledInputs;
  if (executable !== executable.trim() || /\s/.test(executable) || CONTROL_OR_NUL.test(executable)) fail("executable is argv[0] and must be a single token without whitespace or control characters");
  if (executable.startsWith("/")) fail("executable must not be an absolute host path (the contained workspace is mounted at /workspace)");
  if (executable.includes("\\")) fail("executable must use forward slashes");
  if (!executable.includes("/")) {
    if (!BARE_PROGRAM.test(executable)) fail(`executable "${executable}" is not a bare program name`);
  } else {
    const rel = executable.startsWith("./") ? executable.slice(2) : executable;
    const segments = rel.split("/");
    if (segments.some((s) => s === "" || s === "." || s === "..")) fail("executable path must stay inside the workspace (no empty, '.' or '..' segments)");
    if (!segments.every((s) => PATH_SEGMENT.test(s))) fail(`executable path "${executable}" has a segment that is not a plain path segment`);
  }
  if (!Array.isArray(controlledInputs)) fail("controlledInputs must be an array of at most 64 argv entries");
  const inputs = controlledInputs as unknown[];
  if (inputs.length > 64) fail("controlledInputs must be an array of at most 64 argv entries");
  for (const entry of inputs) {
    if (typeof entry !== "string") fail("controlledInputs entries must be non-empty argv strings without control characters");
    const value = entry as string;
    if (value.length === 0 || value.length > 4096 || !value.trim() || CONTROL_OR_NUL.test(value)) {
      fail("controlledInputs entries must be non-empty argv strings without control characters");
    }
  }
  const material = materialUnderTest && typeof materialUnderTest === "object" && !Array.isArray(materialUnderTest)
    ? materialUnderTest as Record<string, unknown>
    : undefined;
  if (!material || typeof material.identity !== "string" || !material.identity.trim() || typeof material.revision !== "string" || !material.revision.trim()) {
    fail("materialUnderTest must pin an identity and revision");
  }
  return [executable, ...(controlledInputs as string[])];
}
