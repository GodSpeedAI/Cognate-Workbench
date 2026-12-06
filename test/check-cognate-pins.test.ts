import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../scripts/check-cognate-pins.ts");
const work = mkdtempSync(join(tmpdir(), "cognate-pins-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const OK_ENTRY = `    "@godspeedai/cognate-a": ["@godspeedai/cognate-a@0.12.0", "", {}, "sha512-x"],\n`;

function fixture(name: string, lockEntries: string, deps: Record<string, string> = { "@godspeedai/cognate-a": "0.12.0" }): string {
  const root = join(work, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", dependencies: deps }));
  writeFileSync(join(root, "bun.lock"), `{\n  "lockfileVersion": 1,\n  "packages": {\n${lockEntries}  }\n}\n`);
  return root;
}

function run(root: string): { code: number; stderr: string } {
  const r = Bun.spawnSync(["bun", "run", SCRIPT, root], { stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? 1, stderr: r.stderr.toString() };
}

describe("check-cognate-pins", () => {
  test("a clean registry lockfile passes", () => {
    expect(run(fixture("clean", OK_ENTRY)).code).toBe(0);
  });
  test("a non-exact package.json spec fails", () => {
    expect(run(fixture("range", OK_ENTRY, { "@godspeedai/cognate-a": "^0.12.0" })).code).toBe(1);
  });
  test("a nested lockfile key (parent/@godspeedai/cognate-x) resolving a tarball is checked", () => {
    const nested = `    "other/@godspeedai/cognate-b": ["@godspeedai/cognate-b@file:vendor/b.tgz", {}, "sha512-y"],\n`;
    const r = run(fixture("nested", OK_ENTRY + nested));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("cognate-b");
  });
  test("a nested lockfile key with a non-npm registry fails", () => {
    const nested = `    "other/@godspeedai/cognate-b": ["@godspeedai/cognate-b@0.12.0", "https://evil.example/", {}, "sha512-y"],\n`;
    expect(run(fixture("nested-registry", OK_ENTRY + nested)).code).toBe(1);
  });
  test("a .tgz belonging to an unrelated dependency does not fail the gate", () => {
    const unrelated = `    "left-pad": ["left-pad@https://example.com/left-pad-1.0.0.tgz", {}, "sha512-z"],\n`;
    expect(run(fixture("unrelated-tgz", OK_ENTRY + unrelated)).code).toBe(0);
  });
  test("a Cognate entry resolved from a .tgz still fails", () => {
    const bad = `    "@godspeedai/cognate-b": ["@godspeedai/cognate-b@https://example.com/b-0.12.0.tgz", {}, "sha512-z"],\n`;
    expect(run(fixture("cognate-tgz", OK_ENTRY + bad)).code).toBe(1);
  });
});
