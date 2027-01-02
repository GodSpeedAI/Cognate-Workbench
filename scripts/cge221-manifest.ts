#!/usr/bin/env bun
// #221 run-evidence manifest (AC5) with structural stand-in refusal (AC6) and the AC7
// platform statement. Sibling schema to `cognate-run-manifest/1` (scripts/run-manifest.ts):
// it reuses that builder's bubblewrap/host record shapes and attestation reading, and records
// exactly the identities a qualified or missing-showing live journey produced — never a
// provider result, a contract-test pass, or an old per-operation receipt.
//
// AC6 is structural, not advisory: `buildCge221Manifest`/`validateCge221Manifest` REFUSE any
// manifest whose journey evidence is not runtime SEA-Forge evidence. Missing or wrong
// criterionBasis (must be the literal `sea-decision` SEA recorded), an unqualified or
// unverified observation, a missing showing record, or a missing decision id each refuse by
// name; synthetic/fixture-labelled evidence can never be emitted as runtime. The harness
// writes manifests only through the builder, so an invalid journey cannot write a manifest
// at all. Unit proof: test/cge221-manifest.test.ts feeds hand-built stand-ins per refusal.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, hostname, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { bubblewrapRecord, defaultRun, sha256File, type BubblewrapRecord, type HostRecord } from "./run-manifest.ts";

export const CGE221_MANIFEST_SCHEMA = "cge-221-run-evidence/1" as const;
/** Mirrors SEA_FORGE_VERSION and SEA_FORGE_REV in scripts/setup-sea-stack.sh (unit-tested for equality with the script). */
export const CGE221_SEA_VERSION = "0.15.0" as const;
export const CGE221_SEA_REV = "a497f00902c8c92fe75bac88583755cb1f5017e9" as const;
export const CGE221_REALITYTRACE_VERSION = "realitytrace 0.7.0" as const;
export const CGE221_BWRAP_SOURCE_COMMIT = "2a76602a8c71f36c1527cf9fc3417d9149822e0c" as const;

export type Cge221JourneyKind = "qualified" | "missing-showing";
export type Cge221Leg = "service" | "browser";
export type Cge221FixtureId = "config-migrate" | "marker";

/** Expected fixture byte digests per fixture id (the #203 measured-material vectors for
 *  config-migrate; the marker fixture is unchanged by its run, start == end). */
export const CGE221_FIXTURE_SHA256: Readonly<Record<Cge221FixtureId, { readonly start: string; readonly end: string }>> = {
  "config-migrate": {
    start: "68fcb1b937f93b023c3eed2dd42a39f2488b9b5040780c01a770084fb4f8e972",
    end: "15a230cb36af531a3599ca34a125cd98ad1107add9a2d9ac109f627add317254",
  },
  marker: {
    start: createHash("sha256").update("Hello\n", "utf8").digest("hex"),
    end: createHash("sha256").update("Hello\n", "utf8").digest("hex"),
  },
};

export interface Cge221JourneyEvidence {
  readonly journey: Cge221JourneyKind;
  readonly leg: Cge221Leg;
  readonly evidenceKind: "runtime";
  readonly fixture: {
    readonly id: Cge221FixtureId;
    readonly startSha256: string;
    readonly endSha256: string;
    readonly materialIdentity: string;
    readonly materialRevision: string;
  };
  readonly identities: {
    readonly runId: string;
    readonly attemptId: string;
    readonly invocationId: string;
    readonly operationIds: readonly string[];
    readonly observationId: string;
    readonly showingId: string;
    readonly decisionId: string;
    readonly receiptRef: string | null;
  };
  readonly outcome: "accepted" | "inconclusive";
  readonly reasons: readonly string[];
  readonly criterionBasis: "sea-decision";
  readonly observation: {
    readonly qualified: true;
    readonly signatureStatus: "verified";
    readonly repoId: string;
    readonly anchorStatus: "anchored";
  };
  readonly showing: { readonly id: string; readonly eligible: boolean };
  readonly screenshots: readonly string[];
}

export interface Cge221Manifest {
  readonly schema: typeof CGE221_MANIFEST_SCHEMA;
  readonly createdAt: string;
  readonly spec: "GodSpeedAI/SEA-Forge#221";
  readonly sea: {
    /** Pinned-build manifests name the build revision; local-override manifests name
     *  `override:<serverBinarySha256>` — provenance tied to the measured digest, never the
     *  expected pinned rev asserted for an arbitrary executable. */
    readonly rev: string;
    readonly provenance: "pinned-build" | "local-override";
    readonly serverBinarySha256: string;
  };
  readonly realitytrace: { readonly version: string; readonly sha256: string };
  readonly bubblewrap: BubblewrapRecord;
  readonly host: HostRecord;
  readonly platform: {
    readonly os: string;
    readonly arch: string;
    readonly kernel: string;
    readonly backend: "linux-bubblewrap";
    readonly qualificationStatement: string;
  };
  readonly journey: Cge221JourneyEvidence;
}

/** The AC7 statement: qualification is limited to the named backend/binary on the recorded host. */
export function cge221QualificationStatement(platformRecord: { readonly os: string; readonly arch: string; readonly kernel: string }, bubblewrapSha256: string): string {
  return `Qualified backend only: linux-bubblewrap bubblewrap 0.12.0 sha256:${bubblewrapSha256} on ${platformRecord.os}/${platformRecord.arch} kernel ${platformRecord.kernel}. No claim beyond the named backend/binary and recorded host.`;
}

const HEX64 = /^[0-9a-f]{64}$/;
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Structural AC6 validation: every refusal is named; a stand-in cannot validate. */
export function validateCge221Manifest(manifest: unknown): { readonly ok: true } | { readonly ok: false; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  const refuse = (reason: string) => reasons.push(reason);
  if (!manifest || typeof manifest !== "object") return { ok: false, reasons: ["manifest is not an object"] };
  const m = manifest as Record<string, any>;
  if (m.schema !== CGE221_MANIFEST_SCHEMA) refuse(`schema ${JSON.stringify(m.schema)} is not ${CGE221_MANIFEST_SCHEMA} (stand-in refusal: wrong manifest contract)`);
  if (m.spec !== "GodSpeedAI/SEA-Forge#221") refuse(`spec ${JSON.stringify(m.spec)} is not GodSpeedAI/SEA-Forge#221`);

  const sea = m.sea ?? {};
  if (!HEX64.test(String(sea.serverBinarySha256 ?? ""))) refuse("sea.serverBinarySha256 is not a sha256 hex digest (stand-in refusal: unmeasured SEA binary)");
  if (sea.provenance === "pinned-build") {
    if (sea.rev !== CGE221_SEA_REV) refuse(`sea.rev ${JSON.stringify(sea.rev)} is not the pinned SEA rev ${CGE221_SEA_REV} (stand-in refusal: unpinned SEA binary labeled as the pinned build)`);
  } else if (sea.provenance === "local-override") {
    if (sea.rev !== `override:${sea.serverBinarySha256}`) refuse(`sea.rev ${JSON.stringify(sea.rev)} is not tied to the measured server binary digest (stand-in refusal: local override labeled with an unmeasured revision)`);
  } else {
    refuse(`sea.provenance ${JSON.stringify(sea.provenance)} is neither pinned-build nor local-override (stand-in refusal: unknown SEA build provenance)`);
  }

  const rt = m.realitytrace ?? {};
  if (rt.version !== CGE221_REALITYTRACE_VERSION) refuse(`realitytrace.version ${JSON.stringify(rt.version)} is not ${JSON.stringify(CGE221_REALITYTRACE_VERSION)}`);
  if (!HEX64.test(String(rt.sha256 ?? ""))) refuse("realitytrace.sha256 is not a sha256 hex digest (stand-in refusal: unmeasured RealityTrace binary)");

  const bwrap = m.bubblewrap ?? {};
  if (!HEX64.test(String(bwrap.sha256 ?? ""))) refuse("bubblewrap.sha256 is not a sha256 hex digest (stand-in refusal: unmeasured bubblewrap binary)");
  if (!String(bwrap.version ?? "").includes("0.12.0")) refuse(`bubblewrap.version ${JSON.stringify(bwrap.version)} does not name 0.12.0`);
  if (!String(bwrap.provenance ?? "").includes(CGE221_BWRAP_SOURCE_COMMIT)) refuse("bubblewrap.provenance does not record the pinned v0.12.0 source commit 2a76602a… (stand-in refusal: unpinned bubblewrap source)");

  const platformRecord = m.platform ?? {};
  if (platformRecord.backend !== "linux-bubblewrap") refuse(`platform.backend ${JSON.stringify(platformRecord.backend)} is not linux-bubblewrap`);
  for (const field of ["os", "arch", "kernel"] as const) {
    if (!nonEmpty(platformRecord[field])) refuse(`platform.${field} is missing (stand-in refusal: unrecorded host platform)`);
  }
  const expectedStatement = cge221QualificationStatement(
    { os: String(platformRecord.os ?? ""), arch: String(platformRecord.arch ?? ""), kernel: String(platformRecord.kernel ?? "") },
    String(bwrap.sha256 ?? ""),
  );
  if (platformRecord.qualificationStatement !== expectedStatement) {
    refuse("platform.qualificationStatement does not equal the AC7 statement for the recorded backend/host (stand-in refusal: widened or mismatched qualification claim)");
  }

  const j = m.journey ?? {};
  if (j.evidenceKind !== "runtime") refuse(`journey.evidenceKind ${JSON.stringify(j.evidenceKind)} is not "runtime" (stand-in refusal: synthetic/fixture-labelled evidence cannot be emitted as runtime)`);
  if (j.journey !== "qualified" && j.journey !== "missing-showing") refuse(`journey.kind ${JSON.stringify(j.journey)} is neither qualified nor missing-showing`);
  if (j.leg !== "service" && j.leg !== "browser") refuse(`journey.leg ${JSON.stringify(j.leg)} is neither service nor browser`);
  if (j.leg === "browser" && (!Array.isArray(j.screenshots) || j.screenshots.length === 0)) {
    refuse("journey.screenshots is empty for a browser leg (stand-in refusal: no UI evidence recorded)");
  }
  if (j.criterionBasis !== "sea-decision") {
    refuse(`journey.criterionBasis ${JSON.stringify(j.criterionBasis)} is not "sea-decision" (stand-in refusal: no SEA criterion decision basis — provider results, contract passes and per-operation receipts cannot satisfy this)`);
  }
  const expectedOutcome = j.journey === "qualified" ? "accepted" : "inconclusive";
  if (j.outcome !== expectedOutcome) {
    refuse(`journey.outcome ${JSON.stringify(j.outcome)} does not match journey kind ${JSON.stringify(j.journey)} (expected ${expectedOutcome})`);
  }
  if (j.journey === "missing-showing" && !(Array.isArray(j.reasons) && j.reasons.includes("missing_containment_showing"))) {
    refuse("journey.reasons does not include missing_containment_showing for the missing-showing journey (stand-in refusal: generic refusal cannot stand in for the showing reason)");
  }
  if (j.journey === "qualified" && Array.isArray(j.reasons) && j.reasons.includes("missing_containment_showing")) {
    refuse("qualified journey carries missing_containment_showing (inconsistent: an accepted decision cannot lack its showing)");
  }

  const obs = j.observation ?? {};
  if (obs.qualified !== true) refuse(`journey.observation.qualified ${JSON.stringify(obs.qualified)} is not true (stand-in refusal: unqualified observation)`);
  if (obs.signatureStatus !== "verified") refuse(`journey.observation.signatureStatus ${JSON.stringify(obs.signatureStatus)} is not "verified" (stand-in refusal: unauthenticated producer)`);
  if (!nonEmpty(obs.repoId)) refuse("journey.observation.repoId is missing (stand-in refusal: no RealityTrace repository identity)");
  if (obs.anchorStatus !== "anchored") refuse(`journey.observation.anchorStatus ${JSON.stringify(obs.anchorStatus)} is not "anchored" (stand-in refusal: unanchored measurement)`);

  const showing = j.showing ?? {};
  if (!nonEmpty(showing.id)) refuse("journey.showing.id is missing (stand-in refusal: no containment showing record)");
  if (typeof showing.eligible !== "boolean") refuse("journey.showing.eligible is not a boolean (stand-in refusal: showing eligibility unrecorded)");
  if (j.journey === "qualified" && showing.eligible !== true) refuse("qualified journey showing.eligible is not true (stand-in refusal: accepted decision requires an eligible showing)");
  if (j.journey === "missing-showing" && showing.eligible !== false) refuse("missing-showing journey showing.eligible is not false (inconsistent producer)");

  const ids = j.identities ?? {};
  for (const field of ["runId", "attemptId", "invocationId", "observationId", "showingId", "decisionId"] as const) {
    if (!nonEmpty(ids[field])) refuse(`journey.identities.${field} is missing (stand-in refusal: required identity absent)`);
  }
  if (!Array.isArray(ids.operationIds) || ids.operationIds.length === 0 || !ids.operationIds.every(nonEmpty)) {
    refuse("journey.identities.operationIds is empty (stand-in refusal: decision not bound to any operation receipt)");
  }
  if (nonEmpty(ids.showingId) && nonEmpty(showing.id) && ids.showingId !== showing.id) {
    refuse("journey.identities.showingId does not match journey.showing.id (stand-in refusal: mismatched showing identities)");
  }

  const fixture = j.fixture ?? {};
  const fixtureId = fixture.id;
  const expectedShas = typeof fixtureId === "string" && Object.prototype.hasOwnProperty.call(CGE221_FIXTURE_SHA256, fixtureId)
    ? CGE221_FIXTURE_SHA256[fixtureId as Cge221FixtureId]
    : undefined;
  if (!expectedShas) {
    refuse(`journey.fixture.id ${JSON.stringify(fixture.id)} is not a known #221 fixture`);
  } else {
    if (fixture.startSha256 !== expectedShas.start) refuse(`journey.fixture.startSha256 does not equal the ${fixture.id} start vector ${expectedShas.start} (stand-in refusal: wrong fixture bytes)`);
    if (fixture.endSha256 !== expectedShas.end) refuse(`journey.fixture.endSha256 does not equal the ${fixture.id} end vector ${expectedShas.end} (stand-in refusal: wrong fixture bytes)`);
  }
  if (!nonEmpty(fixture.materialIdentity) || !nonEmpty(fixture.materialRevision)) refuse("journey.fixture material identity/revision is missing");

  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

export class Cge221ManifestRefusedError extends Error {
  constructor(readonly refusals: readonly string[]) {
    super(`cge-221 manifest refused: ${refusals.join("; ")}`);
    this.name = "Cge221ManifestRefusedError";
  }
}

/** Build + validate; throws Cge221ManifestRefusedError naming every stand-in defect. */
export function buildCge221Manifest(input: Omit<Cge221Manifest, "schema" | "createdAt" | "spec"> & { readonly createdAt?: string }): Cge221Manifest {
  const platformRecord = {
    os: input.platform.os,
    arch: input.platform.arch,
    kernel: input.platform.kernel,
    backend: input.platform.backend,
    qualificationStatement: cge221QualificationStatement(input.platform, input.bubblewrap.sha256),
  };
  const manifest: Cge221Manifest = {
    schema: CGE221_MANIFEST_SCHEMA,
    createdAt: input.createdAt ?? new Date().toISOString(),
    spec: "GodSpeedAI/SEA-Forge#221",
    sea: input.sea,
    realitytrace: input.realitytrace,
    bubblewrap: input.bubblewrap,
    host: input.host,
    platform: platformRecord,
    journey: input.journey,
  };
  const verdict = validateCge221Manifest(manifest);
  if (!verdict.ok) throw new Cge221ManifestRefusedError(verdict.reasons);
  return manifest;
}

/** Validate + write one journey manifest under the deterministic artifact directory. */
export function writeCge221Manifest(manifest: Cge221Manifest, outDir: string): string {
  const verdict = validateCge221Manifest(manifest);
  if (!verdict.ok) throw new Cge221ManifestRefusedError(verdict.reasons);
  mkdirSync(outDir, { recursive: true });
  const name = `${manifest.journey.leg}-${manifest.journey.journey}-${manifest.journey.identities.runId.slice(0, 8)}.json`;
  const path = join(resolve(outDir), name);
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return path;
}

export interface Cge221BinaryFacts {
  readonly sea: { readonly rev: string; readonly provenance: "pinned-build" | "local-override"; readonly serverBinarySha256: string };
  readonly realitytrace: { readonly version: string; readonly sha256: string };
  readonly bubblewrap: BubblewrapRecord;
}

/** Measure the actual binaries a live run used: SEA server + RealityTrace file digests and
 *  versions, bubblewrap via the shared attestation-preferring record (rehashed here so the
 *  recorded sha is the measured one, matching the attestation's own provenance sha).
 *  SEA provenance is derived from the executable path, never asserted: only the setup
 *  script's pinned-build layout (`sea-forge-<rev>/target/release/sea-forge-server`) or
 *  SHA-256-verified release asset layout (`sea-forge-<ver>-<arch>/sea-forge-<ver>-<arch>/sea-forge-server`)
 *  earns the `pinned-build` label with that rev (validation refuses it unless rev == pinned);
 *  any other executable is recorded honestly as `local-override` tied to its measured digest. */
export function measureCge221Binaries(env: Record<string, string | undefined> = process.env): Cge221BinaryFacts {
  const seaBin = env.SEA_FORGE_SERVER_BIN;
  if (!seaBin || !existsSync(seaBin)) throw new Error(`SEA_FORGE_SERVER_BIN ${seaBin ?? "<unset>"} does not exist; refusing to record an unmeasured SEA binary`);
  const rtBin = env.REALITYTRACE_BIN;
  if (!rtBin || !existsSync(rtBin)) throw new Error(`REALITYTRACE_BIN ${rtBin ?? "<unset>"} does not exist; refusing to record an unmeasured RealityTrace binary`);
  const rtVersionResult = defaultRun([rtBin, "--version"]);
  const record = bubblewrapRecord({ run: defaultRun, env });
  const measuredBwrapSha = sha256File(record.path);
  const seaSha = sha256File(seaBin);
  const pinnedBuild = /sea-forge-([0-9a-f]{40})\/target\/release\/sea-forge-server$/.exec(seaBin);
  const escapedSeaVer = CGE221_SEA_VERSION.replace(/\./g, "\\.");
  const pinnedRelease = new RegExp(`sea-forge-${escapedSeaVer}-[^/]+/sea-forge-${escapedSeaVer}-[^/]+/sea-forge-server$`).test(seaBin);
  return {
    sea: pinnedBuild
      ? { rev: pinnedBuild[1]!, provenance: "pinned-build" as const, serverBinarySha256: seaSha }
      : pinnedRelease
        ? { rev: CGE221_SEA_REV, provenance: "pinned-build" as const, serverBinarySha256: seaSha }
        : { rev: `override:${seaSha}`, provenance: "local-override" as const, serverBinarySha256: seaSha },
    realitytrace: { version: rtVersionResult.stdout.trim(), sha256: sha256File(rtBin) },
    bubblewrap: { ...record, sha256: measuredBwrapSha },
  };
}

/** The host/platform record for this process (AC7 host binding). */
export function hostRecord(): HostRecord & { readonly os: string; readonly kernel: string } {
  return { hostname: hostname(), platform: platform(), arch: arch(), kernel: release(), os: platform() };
}

export function defaultCge221ManifestDir(repoRoot: string): string {
  return join(repoRoot, ".tmp", "cge221-manifests");
}

export function readCge221Manifest(path: string): Cge221Manifest {
  return JSON.parse(readFileSync(path, "utf8")) as Cge221Manifest;
}

export function manifestDirExists(path: string): boolean {
  return existsSync(dirname(path));
}
