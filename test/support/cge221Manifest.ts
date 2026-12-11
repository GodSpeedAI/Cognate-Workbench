// Harness-side #221 manifest writing (AC5): live legs call this once their settlement is
// recorded, with the exact identities SEA/RealityTrace produced. Binary facts are measured
// from the env-named binaries; the builder validates structurally (AC6) before anything is
// written, so a stand-in-shaped journey fails the test instead of emitting evidence.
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
  readonly repoId: string;
  readonly showingEligible: boolean;
  readonly screenshots?: readonly string[];
}

let cachedFacts: ReturnType<typeof measureCge221Binaries> | undefined;

/** Measure (once per process), build, validate, write, and read back one journey manifest. */
export function writeJourneyManifest(input: JourneyManifestInput): { readonly path: string; readonly manifest: Cge221Manifest } {
  cachedFacts ??= measureCge221Binaries();
  const host = hostRecord();
  const fixtureShas = CGE221_FIXTURE_SHA256[input.fixtureId];
  const manifest = buildCge221Manifest({
    sea: { rev: cachedFacts.seaRev, serverBinarySha256: cachedFacts.seaServerBinarySha256 },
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
      criterionBasis: "sea-decision",
      observation: { qualified: true, signatureStatus: "verified", repoId: input.repoId, anchorStatus: "anchored" },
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
