// I0 version gate for the CognitiveOS convergence work (#109).
//
// Workbench consumes published @godspeedai/cognate-* packages, never monorepo
// source. This gate keeps the manifest, the lockfile-resolved install and the
// CaseContext contract on one version line, and it fails closed if the runtime
// that is actually installed cannot carry a case-anchored run.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { caseContextIssues } from "@godspeedai/cognate-runtime-api";

const root = join(import.meta.dir, "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  dependencies: Record<string, string>;
  devDependencies?: Record<string, string>;
  overrides?: Record<string, string>;
};

// WP-23 (SEA-Forge#120): every @godspeedai/cognate-* package named in the manifest or the
// overrides was verified on npm at 0.20.0 (2026-12-11) before this pin moved; no package was
// held at an older pin. Raising the line again must re-verify each name the same way.
// #221 (2026-12-11): line raised 0.20.0 -> 0.21.0; all 35 unique names verified individually
// on npm at 0.21.0 (the SDK unblocker: SeaForgeAuthority.requestDecision + typed envelopes).
// #229 (2026-12-11): line raised 0.21.0 -> 0.22.0; all 35 unique names verified individually
// on npm at 0.22.0 (release d5521421 / Cognate PR #133: settle() comparisonEvidence +
// ComparisonSettlementReport for SEA-Forge#229 comparison settlement).
// SEA-Forge#142 (2026-12-12): line raised 0.22.0 -> 0.23.0; all 35 unique names verified
// individually on npm at 0.23.0 (W3C traceparent public API: header extraction in the Connect
// serving layer, optional startRun/invoke traceparent, frozen traceId on run.started, and
// correlation.trace_id on the realitytrace interaction event).
// SEA-Forge#153 (2026-12-12): line raised 0.23.0 -> 0.24.0; all 35 unique names verified
// individually on npm at 0.24.0 (resumable idempotent Connect stream envelopes: monotonic
// sequence cursor + echoed request token, and the named terminal `invalid_cursor` error
// that closes an unsatisfiable stream instead of blocking).
// SEA-Forge#111 (2026-12-13): line raised 0.24.0 -> 0.25.0 (read-only SeaForgeAuthority.previewAuthority
// and assignmentBudgetRemaining, Cognate PR #141).
// Workbench #100 (2026-12-23): line raised 0.28.6 -> 0.28.9; all 35 unique names verified individually on npm at
// 0.28.9 (a timed-out request cannot end the server, Cognate PR #174; a failed first read is tried again, PR #172;
// SSH and WSL ask `beforeSend` right before they send, PR #170).
// Workbench #119 (2026-12-25): line raised 0.28.9 -> 0.29.0; all 36 unique names verified individually on npm at
// 0.29.0 (the shared workspace, its artifacts and personal surfaces, Cognate PR #179).
// Workbench #120 (2026-12-25): line raised 0.29.0 -> 0.30.0; all 36 names verified individually on npm at 0.30.0
// (the trajectory view, Cognate PR #181).
// Workbench #121 (2026-12-26): line raised 0.30.0 -> 0.32.0; all names verified individually on npm at 0.32.0
// (recordings have a lane of their own, Cognate PR #184; the host names who may use it, Cognate PR #186).
const EXPECTED_PIN = "0.32.1";

const cognateDeps = Object.entries(manifest.dependencies).filter(([name]) =>
  name.startsWith("@godspeedai/cognate-"),
);

function installedVersion(name: string): string {
  const pkg = JSON.parse(
    readFileSync(join(root, "node_modules", name, "package.json"), "utf8"),
  ) as { version: string };
  return pkg.version;
}

describe("Cognate version gate", () => {
  test("every Cognate dependency is pinned to one exact version", () => {
    expect(cognateDeps.length).toBeGreaterThan(0);
    const versions = new Set(cognateDeps.map(([, version]) => version));
    expect(versions.size).toBe(1);
    const [version] = [...versions];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(version).toBe(EXPECTED_PIN);
  });

  test("every Cognate override is pinned to the same exact version", () => {
    const overrides = Object.entries(manifest.overrides ?? {}).filter(([name]) =>
      name.startsWith("@godspeedai/cognate-"),
    );
    expect(overrides.length).toBeGreaterThan(0);
    for (const [name, version] of overrides) {
      expect({ name, version }).toEqual({ name, version: EXPECTED_PIN });
    }
  });

  test("the installed tree matches the manifest pin", () => {
    for (const [name, pinned] of cognateDeps) {
      expect({ name, version: installedVersion(name) }).toEqual({ name, version: pinned });
    }
  });

  test("the installed runtime carries the CaseContext compatibility gate", () => {
    const pin = cognateDeps[0]?.[1] ?? "0.0.0";
    const [major = 0, minor = 0] = pin.split(".").map(Number);
    expect(major > 0 || minor >= 10).toBe(true);
    // The gate is executable, not a type-only claim: the installed package
    // exports the shape check the run boundary uses.
    expect(typeof caseContextIssues).toBe("function");
  });

  test("CaseContext validation accepts an evaluated context and refuses a missing episode", () => {
    const worldRef = `world:convergence@sha256:${"a".repeat(64)}`;
    expect(
      caseContextIssues({
        worldRef,
        semanticRef: "convergence::investigation",
        caseId: "case:1",
        planItemId: "item:1",
        role: "verifier",
        kind: "exploratory",
      }),
    ).toEqual([]);
    expect(
      caseContextIssues({
        worldRef,
        semanticRef: "convergence::investigation",
        caseId: "case:1",
        planItemId: "item:1",
        role: "verifier",
        kind: "evaluated",
      }),
    ).toContain("an evaluated run needs episodeRef");
  });
});
