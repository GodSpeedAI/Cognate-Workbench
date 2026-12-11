// Harness-side #221 manifest writing (AC5): live legs call this once their settlement is
// recorded, with the exact identities SEA/RealityTrace produced. Binary facts are measured
// from the env-named binaries; the builder validates structurally (AC6) before anything is
// written, so a stand-in-shaped journey fails the test instead of emitting evidence.
//
// The observation facts and criterion basis are passed through AS RECORDED on the settlement
// evidence row / operation record — never supplied as the expected status. The writer first
// matches the evidence row to the operation's attempt/invocation/observation and refuses on
// mismatch; qualification/signature/anchor/basis defects then refuse in the builder's AC6
// validation exactly as a hand-built stand-in would.
import { join } from "node:path";
import {
  buildCge221Manifest,
  CGE221_FIXTURE_SHA256,
  hostRecord,
  measureCge221Binaries,
  readCge221Manifest,
  validateCge221Manifest,
  writeCge221Manifest,
  type Cge221FixtureId,
  type Cge221JourneyKind,
  type Cge221Leg,
  type Cge221Manifest,
} from "../../scripts/cge221-manifest.ts";

/** The settlement evidence row's recorded measurement facts, as read back from the record. */
export interface JourneyEvidenceFacts {
  readonly attemptId: string;
  readonly invocationId: string;
  readonly observationId: string;
  readonly qualified: boolean;
  readonly signatureStatus: string | null;
  readonly anchorStatus: string | null;
}

export interface JourneyManifestInput {
  readonly journey: Cge221JourneyKind;
  readonly leg: Cge221Leg;
  readonly fixtureId: Cge221FixtureId;
  readonly materialIdentity: string;
  readonly materialRevision: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly invocationId: string;
  readonly operationIds: readonly string[];
  readonly observationId: string;
  readonly showingId: string;
  readonly decisionId: string;
  readonly receiptRef: string | null;
  readonly outcome: "accepted" | "inconclusive";
  readonly reasons: readonly string[];
  /** The operation record's criterionBasis as recorded (must be the literal sea-decision). */
  readonly criterionBasis: string;
  /** The matched settlement evidence row's recorded facts. */
  readonly evidence: JourneyEvidenceFacts;
  readonly repoId: string;
  readonly showingEligible: boolean;
  readonly screenshots?: readonly string[];
}

let cachedFacts: ReturnType<typeof measureCge221Binaries> | undefined;

/** Measure (once per process), build, validate, write, and read back one journey manifest. */
export function writeJourneyManifest(input: JourneyManifestInput): { readonly path: string; readonly manifest: Cge221Manifest } {
  // Row-match guard: the evidence facts must belong to this operation's attempt/invocation/
  // observation before any of them is recorded.
  const ev = input.evidence;
  if (ev.attemptId !== input.attemptId || ev.invocationId !== input.invocationId || ev.observationId !== input.observationId) {
    throw new Error(
      `cge-221 manifest refused: evidence row does not match the operation `
      + `(row attempt=${ev.attemptId} invocation=${ev.invocationId} observation=${ev.observationId}; `
      + `operation attempt=${input.attemptId} invocation=${input.invocationId} observation=${input.observationId})`,
    );
  }
  cachedFacts ??= measureCge221Binaries();
  const host = hostRecord();
  const fixtureShas = CGE221_FIXTURE_SHA256[input.fixtureId];
  const manifest = buildCge221Manifest({
    sea: cachedFacts.sea,
    realitytrace: cachedFacts.realitytrace,
    bubblewrap: cachedFacts.bubblewrap,
    host: { hostname: host.hostname, platform: host.platform, arch: host.arch, kernel: host.kernel },
    platform: { os: host.os, arch: host.arch, kernel: host.kernel, backend: "linux-bubblewrap", qualificationStatement: "" },
    journey: {
      journey: input.journey,
      leg: input.leg,
      evidenceKind: "runtime",
      fixture: {
        id: input.fixtureId,
        startSha256: fixtureShas.start,
        endSha256: fixtureShas.end,
        materialIdentity: input.materialIdentity,
        materialRevision: input.materialRevision,
      },
      identities: {
        runId: input.runId,
        attemptId: input.attemptId,
        invocationId: input.invocationId,
        operationIds: input.operationIds,
        observationId: input.observationId,
        showingId: input.showingId,
        decisionId: input.decisionId,
        receiptRef: input.receiptRef,
      },
      outcome: input.outcome,
      reasons: input.reasons,
      // Actual recorded values pass through; the builder's AC6 validation refuses anything
      // other than the literal sea-decision basis / qualified+verified+anchored observation.
      criterionBasis: input.criterionBasis as Cge221Manifest["journey"]["criterionBasis"],
      observation: {
        qualified: ev.qualified as true,
        signatureStatus: (ev.signatureStatus ?? "") as "verified",
        repoId: input.repoId,
        anchorStatus: (ev.anchorStatus ?? "") as "anchored",
      },
      showing: { id: input.showingId, eligible: input.showingEligible },
      screenshots: input.screenshots ?? [],
    },
  });
  const outDir = join(import.meta.dir, "../..", ".tmp/cge221-manifests");
  const path = writeCge221Manifest(manifest, outDir);
  const readBack = readCge221Manifest(path);
  const verdict = validateCge221Manifest(readBack);
  if (!verdict.ok) throw new Error(`written cge-221 manifest does not re-validate: ${verdict.reasons.join("; ")}`);
  return { path, manifest: readBack };
}
