import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  buildManifest,
  parseBaseline,
  prepareWorkspace,
  resolvedCognatePackages,
  RolloutRequiresPublishedPackagesError,
  UnresolvedRefError,
  verifyManifest,
  type Baseline,
  type WorkspaceFacts,
} from "../scripts/run-manifest";

const baseline: Baseline = {
  schema: "cognate-integration-baseline/1",
  recordedAt: "2026-12-07",
  spec: "GodSpeedAI/SEA-Forge#201",
  reviewedRefs: {
    "sea-forge": "10c34d8e",
    cognate: "7eeac555",
    "cognate-workbench": "6a0eab15",
    realitytrace: "1151d0b3",
  },
  repositories: {
    "sea-forge": { url: "https://github.com/GodSpeedAI/SEA-Forge.git", ref: "10c34d8e" },
    cognate: { url: "https://github.com/GodSpeedAI/Cognate.git", ref: "7eeac555" },
    "cognate-workbench": { url: "https://github.com/GodSpeedAI/Cognate-Workbench.git", ref: "6a0eab15" },
    realitytrace: { url: "https://github.com/GodSpeedAI/RealityTrace.git", ref: "1151d0b3" },
  },
};

const facts: WorkspaceFacts = {
  repositories: {
    "sea-forge": { url: baseline.repositories["sea-forge"]!.url, ref: "10c34d8e", commit: "10c34d8ea69ea62e5a04897b4286a1d7894c90a3" },
    cognate: { url: baseline.repositories["cognate"]!.url, ref: "7eeac555", commit: "7eeac555faa9b13a88f7f44008c3af26c1858416" },
    "cognate-workbench": { url: baseline.repositories["cognate-workbench"]!.url, ref: "6a0eab15", commit: "6a0eab15d3d56fc2ce59dbe4cef901ee50210411" },
    realitytrace: { url: baseline.repositories["realitytrace"]!.url, ref: "1151d0b3", commit: "1151d0b3361a0c839f23b4e5da705d633c64ac40" },
  },
  lockfiles: { "cognate-workbench:bun.lock": { sha256: "aa" }, "sea-forge:Cargo.lock": { sha256: "bb" } },
  cognatePackages: {
    "@godspeedai/cognate-execution": { version: "0.16.0", source: "registry" },
    "@godspeedai/cognate-runtime-api": { version: "0.16.0", source: "registry" },
  },
  bubblewrap: { path: "/usr/local/bin/bwrap", version: "bubblewrap 0.12.0", sha256: "cc", provenance: "pinned v0.12.0" },
  executionProfile: null,
  host: { hostname: "ci", platform: "linux", arch: "x64", kernel: "6.1.0" },
  toolchain: { bun: "1.4.0", node: "22.0.0", cargo: "1.83.0", rustc: "1.83.0", git: "git 2.43.0" },
};

describe("prepare: refuses a ref that does not resolve", () => {
  test("names the unresolved repository and checks out nothing", () => {
    const checkedOut: string[] = [];
    const probe = (name: string): string | null =>
      name === "realitytrace" ? null : `${name}-commit`;

    expect(() =>
      prepareWorkspace({
        baseline,
        dest: "/tmp/opencode/never-used",
        probe,
        checkout: (name) => checkedOut.push(name),
      }),
    ).toThrow(UnresolvedRefError);

    // It must refuse before touching the workspace, so no repo is fetched.
    expect(checkedOut).toEqual([]);
    try {
      prepareWorkspace({
        baseline,
        dest: "/tmp/opencode/never-used",
        probe,
        checkout: (name) => checkedOut.push(name),
      });
    } catch (error) {
      expect(String(error)).toContain("realitytrace");
    }
  });
});

describe("verify: reports a loaded artifact that does not match", () => {
  const matching = () => ({
    commits: Object.fromEntries(Object.entries(facts.repositories).map(([n, r]) => [n, r.commit])),
    lockfiles: Object.fromEntries(Object.entries(facts.lockfiles).map(([k, v]) => [k, v.sha256])),
    cognatePackages: { ...facts.cognatePackages },
    bubblewrap: { version: facts.bubblewrap.version, sha256: facts.bubblewrap.sha256 },
    executionProfile: null,
  });

  test("a workspace that matches the manifest reports no mismatch", () => {
    const manifest = buildManifest({ ...facts, kind: "isolated-run", baseline, baselineSource: "integration/baseline.json" });
    expect(verifyManifest(manifest, matching())).toEqual([]);
  });

  test("names each mismatched commit, lockfile, package and binary", () => {
    const manifest = buildManifest({ ...facts, kind: "isolated-run", baseline, baselineSource: "integration/baseline.json" });
    const observed = matching();
    observed.commits["realitytrace"] = "deadbeef";
    observed.lockfiles["cognate-workbench:bun.lock"] = "other";
    observed.cognatePackages["@godspeedai/cognate-execution"] = { version: "0.15.0", source: "registry" };
    observed.bubblewrap.sha256 = "unpatched";

    const mismatches = verifyManifest(manifest, observed);
    expect(mismatches.map((m) => m.artifact).sort()).toEqual([
      "bubblewrap:sha256",
      "cognate-package:@godspeedai/cognate-execution",
      "lockfile:cognate-workbench:bun.lock",
      "repository:realitytrace",
    ]);
  });
});

describe("manifest kind separates an isolated run from a rollout", () => {
  test("an isolated run may carry a locally resolved (unpublished) Cognate package", () => {
    const isolated = buildManifest({
      ...facts,
      kind: "isolated-run",
      baseline,
      baselineSource: "integration/baseline.json",
      cognatePackages: { "@godspeedai/cognate-execution": { version: "0.17.0-next.1", source: "local" } },
    });
    expect(isolated.kind).toBe("isolated-run");
    expect(isolated.notes.join(" ")).toContain("may precede package publication");
  });

  test("a rollout refuses a Cognate package that did not resolve from the registry", () => {
    expect(() =>
      buildManifest({
        ...facts,
        kind: "rollout",
        baseline,
        baselineSource: "integration/baseline.json",
        cognatePackages: { "@godspeedai/cognate-execution": { version: "file:../cognate/packages/execution", source: "local" } },
      }),
    ).toThrow(RolloutRequiresPublishedPackagesError);
  });

  test("a rollout over published packages is accepted", () => {
    const rollout = buildManifest({ ...facts, kind: "rollout", baseline, baselineSource: "integration/baseline.json" });
    expect(rollout.kind).toBe("rollout");
    expect(rollout.notes.join(" ")).toContain("may not precede publication");
  });
});

describe("resolved Cognate package identities come from the lockfile", () => {
  test("reads name, resolved version and registry/local source, including nested keys", () => {
    const lock = `{
      "lockfileVersion": 2,
      "packages": {
        "@godspeedai/cognate-execution": ["@godspeedai/cognate-execution@0.16.0", "", {}, "sha512-x"],
        "parent/@godspeedai/cognate-ui-astryx": ["@godspeedai/cognate-ui-astryx@0.16.0", "https://registry.npmjs.org/", {}, "sha512-y"],
        "@godspeedai/cognate-local": ["@godspeedai/cognate-local@file:../cognate/packages/local", "file:../cognate/packages/local", {}]
      }
    }`;
    expect(resolvedCognatePackages(lock)).toEqual({
      "@godspeedai/cognate-execution": { version: "0.16.0", source: "registry" },
      "@godspeedai/cognate-ui-astryx": { version: "0.16.0", source: "registry" },
      "@godspeedai/cognate-local": { version: "file:../cognate/packages/local", source: "local" },
    });
  });

  test("the committed baseline records the reviewed starting refs", () => {
    const committed = parseBaseline(
      readFileSync(new URL("../integration/baseline.json", import.meta.url), "utf8"),
    );
    expect(committed.reviewedRefs).toEqual({
      "sea-forge": "10c34d8e",
      cognate: "7eeac555",
      "cognate-workbench": "6a0eab15",
      realitytrace: "1151d0b3",
    });
    expect(committed.repositories["sea-forge"]!.ref).toMatch(/^10c34d8e/);
    expect(committed.repositories["realitytrace"]!.ref).toMatch(/^1151d0b3/);
  });
});


