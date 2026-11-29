// The ONE place the real-bubblewrap tests decide whether they run, skip or fail. Every bwrap-gated suite takes its `test` from here, so the
// rule cannot drift between files.
//
//   COGNATE_BWRAP_TESTS=1     opt in: the host has Linux namespaces and a launcher (the local default for these suites).
//   COGNATE_REQUIRE_BWRAP=1   REQUIRED run (the `containment (linux)` CI job): a gated test that would skip FAILS instead, so the
//                             containment proof cannot silently vanish. Missing opt-in, a non-Linux host, a missing or non-running
//                             launcher, a missing attestation, or a user-namespace failure are all failures in this mode.
//
// Without COGNATE_REQUIRE_BWRAP a gated test still skips when it is not opted in, and it fails (never skips) when it IS opted in but the
// host cannot run it, exactly as before.
import { existsSync, readFileSync } from "node:fs";
import { test } from "bun:test";

export interface GateOptions {
  /** The suite needs a host attestation JSON (COGNATE_BWRAP_TEST_ATTESTATION) and runs the launcher it names. */
  readonly attestation?: boolean;
}

export type GateVerdict = { readonly kind: "run" } | { readonly kind: "skip"; readonly reason: string } | { readonly kind: "fail"; readonly reason: string };

export const bwrapRequired = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => env.COGNATE_REQUIRE_BWRAP === "1";

/** The launcher the suite will run: the attested executable, or COGNATE_BWRAP_PATH, or `bwrap` on PATH. */
function launcherFor(env: Readonly<Record<string, string | undefined>>, options: GateOptions): { path?: string; problem?: string } {
  if (options.attestation) {
    const proof = env.COGNATE_BWRAP_TEST_ATTESTATION;
    if (!proof) return { problem: "COGNATE_BWRAP_TEST_ATTESTATION is not set (a reviewed host attestation JSON is required)" };
    if (!existsSync(proof)) return { problem: `COGNATE_BWRAP_TEST_ATTESTATION ${proof} does not exist` };
    try {
      const path = (JSON.parse(readFileSync(proof, "utf8")) as { executablePath?: string }).executablePath;
      if (!path) return { problem: `the attestation ${proof} names no executablePath` };
      return { path };
    } catch (error) { return { problem: `the attestation ${proof} is unreadable: ${error instanceof Error ? error.message : String(error)}` }; }
  }
  const path = env.COGNATE_BWRAP_PATH ?? Bun.which("bwrap") ?? undefined;
  return path ? { path } : { problem: "no bwrap on PATH (set COGNATE_BWRAP_PATH)" };
}

/** What the host can actually do: the launcher exists and runs, and an unprivileged user namespace plus a pid namespace can be created. */
function hostProblem(env: Readonly<Record<string, string | undefined>>, options: GateOptions): string | undefined {
  const launcher = launcherFor(env, options);
  if (launcher.problem) return launcher.problem;
  const path = launcher.path!;
  if (!existsSync(path)) return `the launcher ${path} does not exist`;
  const version = Bun.spawnSync([path, "--version"], { stdout: "pipe", stderr: "pipe", env: {} });
  if (version.exitCode !== 0) return `the launcher ${path} does not run (--version exited ${version.exitCode})`;
  const probe = Bun.spawnSync([path, "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "true"], { stdout: "pipe", stderr: "pipe", env: {} });
  if (probe.exitCode !== 0) return `user namespaces are unavailable: ${probe.stderr.toString().trim().slice(0, 300)}`;
  return undefined;
}

export function gateVerdict(options: GateOptions = {}, env: Readonly<Record<string, string | undefined>> = process.env, platform: string = process.platform): GateVerdict {
  const required = bwrapRequired(env);
  if (platform !== "linux") return required ? { kind: "fail", reason: "COGNATE_REQUIRE_BWRAP=1 but this host is not Linux" } : { kind: "skip", reason: "not Linux" };
  if (env.COGNATE_BWRAP_TESTS !== "1") {
    return required ? { kind: "fail", reason: "COGNATE_REQUIRE_BWRAP=1 but COGNATE_BWRAP_TESTS=1 is not set: the containment test would have been skipped" } : { kind: "skip", reason: "COGNATE_BWRAP_TESTS=1 is not set" };
  }
  const problem = hostProblem(env, options);
  if (problem) return { kind: "fail", reason: `BLOCKED: COGNATE_BWRAP_TESTS=1 but ${problem}` };
  return { kind: "run" };
}

/** `test`, `test.skip` or a test that fails with the reason, per the verdict above. Use in place of `enabled ? test : test.skip`. */
export function gatedTest(options: GateOptions = {}): typeof test {
  const verdict = gateVerdict(options);
  if (verdict.kind === "run") return test;
  if (verdict.kind === "skip") return test.skip as typeof test;
  const failing = ((name: string, _fn: unknown, timeout?: unknown) => test(name, () => { throw new Error(verdict.reason); }, timeout as number | undefined)) as unknown as typeof test;
  return failing;
}
