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
    expect((required as { reason: string }).reason).toMatch(/would have skipped/);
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

describe("the SEA-Forge / RealityTrace / SWE_SEED binaries", () => {
  const all = ["sea-forge", "realitytrace", "swe-seed"] as const;
  let host: Record<string, string>;
  beforeAll(() => { host = { COGNATE_BWRAP_TESTS: "1", COGNATE_BWRAP_TEST_ATTESTATION: attestation }; });
  const withBins = (extra: Record<string, string>) => ({ ...host, ...extra });
  test("unset binaries skip, and fail under COGNATE_REQUIRE_SEA_STACK=1 even when bwrap is fine", () => {
    expect(gateVerdict({ attestation: true, binaries: all }, withBins({})).kind).toBe("skip");
    const required = gateVerdict({ attestation: true, binaries: all }, withBins({ COGNATE_REQUIRE_SEA_STACK: "1" }));
    expect(required.kind).toBe("fail");
    expect((required as { reason: string }).reason).toMatch(/SEA_FORGE_SERVER_BIN is not set.*REALITYTRACE_BIN is not set.*SWE_SEED_BIN is not set/);
  });
  test("a binary that is set but missing or not executable fails, never skips, with or without the switch", () => {
    for (const switchOn of [false, true]) {
      const verdict = gateVerdict({ attestation: true, binaries: ["sea-forge"] }, withBins({ SEA_FORGE_SERVER_BIN: "/nonexistent/sea-forge-server", ...(switchOn ? { COGNATE_REQUIRE_SEA_STACK: "1" } : {}) }));
      expect(verdict.kind).toBe("fail");
      expect((verdict as { reason: string }).reason).toMatch(/SEA_FORGE_SERVER_BIN=\/nonexistent\/sea-forge-server is not an executable file/);
    }
  });
  test("all binaries present and bwrap fine is a run (positive control); only the listed binaries are needed", () => {
    const run = gateVerdict({ attestation: true, binaries: all }, withBins({ SEA_FORGE_SERVER_BIN: fakeLauncher, REALITYTRACE_BIN: fakeLauncher, SWE_SEED_BIN: fakeLauncher, COGNATE_REQUIRE_SEA_STACK: "1", COGNATE_REQUIRE_BWRAP: "1" }));
    expect(run.kind).toBe("run");
    expect(gateVerdict({ attestation: true, binaries: ["sea-forge"] }, withBins({ SEA_FORGE_SERVER_BIN: fakeLauncher, COGNATE_REQUIRE_SEA_STACK: "1" })).kind).toBe("run");
  });
  test("a required SEA stack also fails a binary suite that lost its bwrap opt-in, never skips it", () => {
    const verdict = gateVerdict({ attestation: true, binaries: ["sea-forge"] }, { COGNATE_REQUIRE_SEA_STACK: "1", SEA_FORGE_SERVER_BIN: fakeLauncher }, "linux");
    expect(verdict.kind).toBe("fail");
    expect((verdict as { reason: string }).reason).toMatch(/COGNATE_BWRAP_TESTS=1 is not set/);
  });
  test("a required SEA stack does not make a plain bwrap suite fail, and the bwrap switch does not require binaries", () => {
    expect(gateVerdict({ attestation: true }, withBins({ COGNATE_REQUIRE_SEA_STACK: "1" })).kind).toBe("run");
    expect(gateVerdict({ attestation: true, binaries: ["sea-forge"] }, withBins({ COGNATE_REQUIRE_BWRAP: "1" })).kind).toBe("skip");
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
  test("required SEA stack with the binary variable unset: a probe that needs the binary FAILS rather than skipping", async () => {
    const needy = join(dir, "needy.test.ts");
    await writeFile(needy, `import { gatedTest } from ${JSON.stringify(join(import.meta.dir, "support", "bwrapGate.ts"))};\nconst t = gatedTest({ attestation: true, binaries: ["sea-forge"] });\nt("needs sea-forge", () => {});\n`);
    const env = { PATH: "/nonexistent-bin", HOME: dir, COGNATE_BWRAP_TESTS: "1", COGNATE_BWRAP_TEST_ATTESTATION: attestation };
    const plain = Bun.spawnSync([process.execPath, "test", needy], { stdout: "pipe", stderr: "pipe", env });
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout.toString() + plain.stderr.toString()).toMatch(/\(skip\)/);
    const required = Bun.spawnSync([process.execPath, "test", needy], { stdout: "pipe", stderr: "pipe", env: { ...env, COGNATE_REQUIRE_SEA_STACK: "1" } });
    const text = required.stdout.toString() + required.stderr.toString();
    expect(required.exitCode).not.toBe(0);
    expect(text).toMatch(/\(fail\)/);
    expect(text).not.toMatch(/\(skip\)/);
    expect(text).toMatch(/SEA_FORGE_SERVER_BIN is not set/);
  });
  test("required with a working launcher: the probe runs and passes (positive control)", () => {
    const r = run({ COGNATE_BWRAP_TESTS: "1", COGNATE_REQUIRE_BWRAP: "1", COGNATE_BWRAP_PATH: fakeLauncher });
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/\(pass\)/);
    expect(r.text).not.toMatch(/\(skip\)/);
  });
});
