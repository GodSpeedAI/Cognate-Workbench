// #221 Lane D: AC5 manifest builder + AC6 structural stand-in refusal + AC7 statement.
// Happy paths build+validate; every stand-in shape (fixture-labelled evidence, sea-none /
// local-refusal basis, unqualified/unverified observation, missing showing, missing decision
// id, wrong fixture shas, unpinned binaries, widened qualification claim) refuses BY NAME.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildCge221Manifest,
  CGE221_FIXTURE_SHA256,
  CGE221_SEA_REV,
  CGE221_SEA_VERSION,
  validateCge221Manifest,
  type Cge221Manifest,
} from "../scripts/cge221-manifest.ts";

const BWRAP_SHA = "44f8437bfc9a54233d765590038b497fb7a3726e797b611da29e2bc8f4d6cee1";
const HOST = { hostname: "test-host", platform: "linux", arch: "x64", kernel: "6.0.0-test" };

function baseManifest(): Cge221Manifest {
  return buildCge221Manifest({
    sea: { rev: CGE221_SEA_REV, provenance: "pinned-build", serverBinarySha256: "1".repeat(64) },
    realitytrace: { version: "realitytrace 0.7.0", sha256: "2".repeat(64) },
    bubblewrap: {
      path: "/opt/bwrap", version: "bubblewrap 0.12.0",
      sha256: BWRAP_SHA,
      provenance: "official v0.12.0 source commit 2a76602a8c71f36c1527cf9fc3417d9149822e0c (fixture input)",
    },
    host: HOST,
    platform: { os: "linux", arch: "x64", kernel: "6.0.0-test", backend: "linux-bubblewrap", qualificationStatement: "" },
    journey: {
      journey: "qualified",
      leg: "service",
      evidenceKind: "runtime",
      fixture: {
        id: "config-migrate",
        startSha256: CGE221_FIXTURE_SHA256["config-migrate"].start,
        endSha256: CGE221_FIXTURE_SHA256["config-migrate"].end,
        materialIdentity: "material:config.json",
        materialRevision: "rev-2-edited",
      },
      identities: {
        runId: "run-1", attemptId: "attempt-run-1", invocationId: "run-1",
        operationIds: ["op-1"], observationId: "interaction:abc", showingId: "showing-1",
        decisionId: "criterion-decision:crit:ac-1:attempt-run-1", receiptRef: "ledger-1",
      },
      outcome: "accepted",
      reasons: ["criterion satisfied on qualified evidence"],
      criterionBasis: "sea-decision",
      observation: { qualified: true, signatureStatus: "verified", repoId: "repo-1", anchorStatus: "anchored" },
      showing: { id: "showing-1", eligible: true },
      screenshots: [],
    },
  });
}

function missingShowingManifest(): Cge221Manifest {
  const base = baseManifest();
  return buildCge221Manifest({
    sea: base.sea, realitytrace: base.realitytrace, bubblewrap: base.bubblewrap, host: base.host,
    platform: { os: "linux", arch: "x64", kernel: "6.0.0-test", backend: "linux-bubblewrap", qualificationStatement: "" },
    journey: {
      ...base.journey,
      journey: "missing-showing",
      leg: "browser",
      fixture: {
        id: "marker",
        startSha256: CGE221_FIXTURE_SHA256.marker.start,
        endSha256: CGE221_FIXTURE_SHA256.marker.end,
        materialIdentity: "material:marker.txt",
        materialRevision: "rev-1",
      },
      outcome: "inconclusive",
      reasons: ["missing_containment_showing"],
      showing: { id: "showing-1", eligible: false },
      screenshots: ["screenshots/workbench/cge221-missing-showing-conversation.png"],
    },
  });
}

const clone = (m: Cge221Manifest): Record<string, any> => JSON.parse(JSON.stringify(m)) as Record<string, any>;

describe("#221 manifest builder + AC7 statement (happy paths)", () => {
  test("qualified service manifest builds, validates, and binds the AC7 statement to the recorded bwrap sha", () => {
    const m = baseManifest();
    expect(validateCge221Manifest(m).ok).toBe(true);
    expect(m.platform.qualificationStatement).toContain(BWRAP_SHA);
    expect(m.platform.qualificationStatement).toContain("Qualified backend only");
    expect(m.platform.qualificationStatement).toContain("No claim beyond the named backend/binary and recorded host");
    expect(m.schema).toBe("cge-221-run-evidence/1");
  });

  test("missing-showing browser manifest builds and validates (ineligible-but-recorded showing)", () => {
    const m = missingShowingManifest();
    expect(validateCge221Manifest(m).ok).toBe(true);
    expect(m.journey.outcome).toBe("inconclusive");
    expect(m.journey.screenshots).toHaveLength(1);
  });

  test("local-override provenance tied to the measured digest validates (never labeled pinned)", () => {
    const m = clone(baseManifest());
    m.sea.provenance = "local-override";
    m.sea.rev = `override:${"1".repeat(64)}`;
    expect(validateCge221Manifest(m).ok).toBe(true);
  });

  test("pinned SEA rev constant matches scripts/setup-sea-stack.sh", () => {
    const script = readFileSync(join(import.meta.dir, "../scripts/setup-sea-stack.sh"), "utf8");
    expect(script).toContain(`SEA_FORGE_REV=${CGE221_SEA_REV}`);
    expect(script).toContain(`SEA_FORGE_VERSION=${CGE221_SEA_VERSION}`);
  });
});

describe("#221 AC6 structural stand-in refusals (each named)", () => {
  const cases: { name: string; mutate: (m: Record<string, any>) => void; needle: string }[] = [
    {
      name: "fixture-labelled evidence cannot be emitted as runtime",
      mutate: (m) => { m.journey.evidenceKind = "fixture"; },
      needle: "cannot be emitted as runtime",
    },
    {
      name: "synthetic-labelled evidence refused",
      mutate: (m) => { m.journey.evidenceKind = "synthetic"; },
      needle: "cannot be emitted as runtime",
    },
    {
      name: "sea-none basis (old per-operation receipt stand-in) refused",
      mutate: (m) => { m.journey.criterionBasis = "sea-none"; },
      needle: "sea-decision",
    },
    {
      name: "local-refusal basis refused",
      mutate: (m) => { m.journey.criterionBasis = "local-refusal"; },
      needle: "sea-decision",
    },
    {
      name: "sea-refused basis refused",
      mutate: (m) => { m.journey.criterionBasis = "sea-refused"; },
      needle: "sea-decision",
    },
    {
      name: "unqualified observation refused",
      mutate: (m) => { m.journey.observation.qualified = false; },
      needle: "unqualified observation",
    },
    {
      name: "unverified producer refused",
      mutate: (m) => { m.journey.observation.signatureStatus = "unverified"; },
      needle: "unauthenticated producer",
    },
    {
      name: "unanchored measurement refused",
      mutate: (m) => { m.journey.observation.anchorStatus = "failed"; },
      needle: "unanchored measurement",
    },
    {
      name: "missing showing record refused",
      mutate: (m) => { m.journey.showing.id = ""; m.journey.identities.showingId = ""; },
      needle: "no containment showing record",
    },
    {
      name: "missing decision id refused",
      mutate: (m) => { m.journey.identities.decisionId = ""; },
      needle: "decisionId is missing",
    },
    {
      name: "missing attempt identity refused",
      mutate: (m) => { m.journey.identities.attemptId = ""; },
      needle: "attemptId is missing",
    },
    {
      name: "accepted outcome on missing-showing journey refused",
      mutate: (m) => { m.journey.journey = "missing-showing"; },
      needle: "does not match journey kind",
    },
    {
      name: "inconclusive outcome on qualified journey refused",
      mutate: (m) => { m.journey.outcome = "inconclusive"; m.journey.reasons = ["missing_containment_showing"]; },
      needle: "does not match journey kind",
    },
    {
      name: "generic refusal without missing_containment_showing refused",
      mutate: (m) => {
        m.journey.journey = "missing-showing"; m.journey.outcome = "inconclusive";
        m.journey.reasons = ["something failed"]; m.journey.showing.eligible = false;
        m.journey.fixture = { id: "marker", startSha256: CGE221_FIXTURE_SHA256.marker.start, endSha256: CGE221_FIXTURE_SHA256.marker.end, materialIdentity: "material:marker.txt", materialRevision: "rev-1" };
      },
      needle: "missing_containment_showing",
    },
    {
      name: "wrong fixture end sha refused (old receipt bytes stand-in)",
      mutate: (m) => { m.journey.fixture.endSha256 = "0".repeat(64); },
      needle: "endSha256 does not equal",
    },
    {
      name: "non-catalog fixture id refused (inherited constructor property)",
      mutate: (m) => { m.journey.fixture.id = "constructor"; delete m.journey.fixture.startSha256; delete m.journey.fixture.endSha256; },
      needle: "is not a known #221 fixture",
    },
    {
      name: "local-override rev not tied to measured digest refused",
      mutate: (m) => { m.sea.provenance = "local-override"; m.sea.rev = `override:${"9".repeat(64)}`; },
      needle: "not tied to the measured server binary digest",
    },
    {
      name: "unknown SEA provenance refused",
      mutate: (m) => { m.sea.provenance = "asserted"; },
      needle: "unknown SEA build provenance",
    },
    {
      name: "unpinned SEA rev refused",
      mutate: (m) => { m.sea.rev = "9b376846bb5b11c50c8c01585f2ff08d9ecaa2b9"; },
      needle: "not the pinned SEA rev",
    },
    {
      name: "unmeasured SEA binary refused",
      mutate: (m) => { m.sea.serverBinarySha256 = "not-a-sha"; },
      needle: "unmeasured SEA binary",
    },
    {
      name: "wrong RealityTrace version refused",
      mutate: (m) => { m.realitytrace.version = "realitytrace 0.4.0"; },
      needle: "realitytrace 0.7.0",
    },
    {
      name: "unpinned bubblewrap source refused",
      mutate: (m) => { m.bubblewrap.provenance = "operator-supplied bubblewrap"; },
      needle: "pinned v0.12.0 source commit",
    },
    {
      name: "widened qualification claim refused (AC7)",
      mutate: (m) => { m.platform.qualificationStatement = "Qualified on all Linux platforms."; },
      needle: "AC7 statement",
    },
    {
      name: "browser leg without screenshots refused",
      mutate: (m) => { m.journey.leg = "browser"; m.journey.screenshots = []; },
      needle: "no UI evidence recorded",
    },
    {
      name: "showing identity mismatch refused",
      mutate: (m) => { m.journey.identities.showingId = "showing-other"; },
      needle: "does not match journey.showing.id",
    },
  ];

  for (const c of cases) {
    test(`refuses: ${c.name}`, () => {
      const m = clone(baseManifest());
      c.mutate(m);
      const verdict = validateCge221Manifest(m);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.reasons.join("; ")).toContain(c.needle);
        // The builder recomputes the AC7 statement from the recorded backend/host, so a widened
        // hand-written statement is the one case the builder repairs rather than refuses; every
        // other stand-in shape refuses at build time too.
        if (c.name.includes("AC7")) {
          const built = buildCge221Manifest(m as unknown as Cge221Manifest);
          expect(built.platform.qualificationStatement).not.toContain("all Linux platforms");
          expect(validateCge221Manifest(built).ok).toBe(true);
        } else {
          expect(() => buildCge221Manifest(m as unknown as Cge221Manifest)).toThrow(/cge-221 manifest refused/);
        }
      }
    });
  }
});
