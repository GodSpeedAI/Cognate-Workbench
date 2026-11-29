// COGNATE_REQUIRE_BWRAP: a bwrap-gated test that would skip must FAIL in a required run. Decided in one helper (test/support/bwrapGate.ts),
// so these tests state the rule once: pure verdicts, and a real `bun test` of a gated probe under the environments that matter.
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gateVerdict } from "./support/bwrapGate.ts";

let dir: string; let fakeLauncher: string; let attestation: string; let probe: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "bwrap-gate-"));
  fakeLauncher = join(dir, "fake-bwrap");
  await writeFile(fakeLauncher, "#!/bin/sh\nexit 0\n"); await chmod(fakeLauncher, 0o755);   // runs, and every probe argv succeeds
  attestation = join(dir, "attestation.json");
  await writeFile(attestation, JSON.stringify({ executablePath: fakeLauncher }));
  probe = join(dir, "gated.test.ts");
  await writeFile(probe, `import { gatedTest } from ${JSON.stringify(join(import.meta.dir, "support", "bwrapGate.ts"))};\nconst t = gatedTest(${"{}"});\nt("gated probe", () => {});\n`);
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("verdicts", () => {
  test("not opted in: skip, and under COGNATE_REQUIRE_BWRAP=1 fail", () => {
    expect(gateVerdict({}, {}).kind).toBe("skip");
    const required = gateVerdict({}, { COGNATE_REQUIRE_BWRAP: "1" });
    expect(required.kind).toBe("fail");
    expect((required as { reason: string }).reason).toMatch(/would have been skipped/);
  });
  test("a host that is not Linux is a skip, and a failure when required", () => {
    expect(gateVerdict({}, { COGNATE_BWRAP_TESTS: "1" }, "darwin").kind).toBe("skip");
    expect(gateVerdict({}, { COGNATE_BWRAP_TESTS: "1", COGNATE_REQUIRE_BWRAP: "1" }, "darwin").kind).toBe("fail");
  });
  test("opted in but no usable launcher fails, never skips, with or without the required switch", () => {
    for (const required of [undefined, "1"]) {
      const env = { COGNATE_BWRAP_TESTS: "1", COGNATE_BWRAP_PATH: "/nonexistent/bwrap", ...(required ? { COGNATE_REQUIRE_BWRAP: required } : {}) };
      const verdict = gateVerdict({}, env);
      expect(verdict.kind).toBe("fail");
      expect((verdict as { reason: string }).reason).toMatch(/does not exist/);
    }
  });
  test("an attestation suite fails when the attestation is missing or unreadable", () => {
    expect((gateVerdict({ attestation: true }, { COGNATE_BWRAP_TESTS: "1" }) as { reason: string }).reason).toMatch(/COGNATE_BWRAP_TEST_ATTESTATION is not set/);
    expect((gateVerdict({ attestation: true }, { COGNATE_BWRAP_TESTS: "1", COGNATE_BWRAP_TEST_ATTESTATION: join(dir, "absent.json") }) as { reason: string }).reason).toMatch(/does not exist/);
  });
  test("a launcher that runs and a probe that succeeds is a run (positive control), by path or by attestation", () => {
    expect(gateVerdict({}, { COGNATE_BWRAP_TESTS: "1", COGNATE_BWRAP_PATH: fakeLauncher, COGNATE_REQUIRE_BWRAP: "1" }).kind).toBe("run");
    expect(gateVerdict({ attestation: true }, { COGNATE_BWRAP_TESTS: "1", COGNATE_BWRAP_TEST_ATTESTATION: attestation, COGNATE_REQUIRE_BWRAP: "1" }).kind).toBe("run");
  });
  test("a launcher that cannot create the namespaces is a failure", async () => {
    const broken = join(dir, "broken-bwrap");
    await writeFile(broken, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo bubblewrap 0.12.0; exit 0; fi\necho "bwrap: No permissions to create new namespace" >&2\nexit 1\n'); await chmod(broken, 0o755);
    const verdict = gateVerdict({}, { COGNATE_BWRAP_TESTS: "1", COGNATE_BWRAP_PATH: broken });
    expect(verdict.kind).toBe("fail");
    expect((verdict as { reason: string }).reason).toMatch(/user namespaces are unavailable/);
  });
});

describe("a real bun test of a gated probe", () => {
  const run = (env: Record<string, string>) => {
    const out = Bun.spawnSync([process.execPath, "test", probe], { stdout: "pipe", stderr: "pipe", env: { PATH: "/nonexistent-bin", HOME: dir, ...env } });
    return { code: out.exitCode, text: out.stdout.toString() + out.stderr.toString() };
  };
  test("unrequired and not opted in: the probe skips and the run succeeds", () => {
    const r = run({});
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/\(skip\)/);
  });
  test("required with bwrap absent (bogus PATH and launcher path): the probe FAILS, it does not skip", () => {
    const r = run({ COGNATE_BWRAP_TESTS: "1", COGNATE_REQUIRE_BWRAP: "1", COGNATE_BWRAP_PATH: "/nonexistent/bwrap" });
    expect(r.code).not.toBe(0);
    expect(r.text).toMatch(/\(fail\)/);
    expect(r.text).not.toMatch(/\(skip\)/);
    expect(r.text).toMatch(/BLOCKED: COGNATE_BWRAP_TESTS=1 but the launcher \/nonexistent\/bwrap does not exist/);
  });
  test("required but not opted in: the probe FAILS rather than skipping", () => {
    const r = run({ COGNATE_REQUIRE_BWRAP: "1" });
    expect(r.code).not.toBe(0);
    expect(r.text).toMatch(/\(fail\)/);
    expect(r.text).not.toMatch(/\(skip\)/);
  });
  test("required with a working launcher: the probe runs and passes (positive control)", () => {
    const r = run({ COGNATE_BWRAP_TESTS: "1", COGNATE_REQUIRE_BWRAP: "1", COGNATE_BWRAP_PATH: fakeLauncher });
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/\(pass\)/);
    expect(r.text).not.toMatch(/\(skip\)/);
  });
});
