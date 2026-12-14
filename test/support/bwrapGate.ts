// The ONE place the real-bubblewrap tests decide whether they run, skip or fail. Every bwrap-gated suite takes its `test` from here, so the
// rule cannot drift between files.
//
//   COGNATE_BWRAP_TESTS=1     opt in: the host has Linux namespaces and a launcher (the local default for these suites).
//   COGNATE_REQUIRE_SEA_STACK=1  the same rule for the suites that also run real SEA-Forge / RealityTrace / SWE_SEED binaries (the
//                             `authority-settlement (linux)` CI job): an unset or missing binary FAILS instead of skipping.
//   COGNATE_REQUIRE_BWRAP=1   REQUIRED run (the `containment (linux)` CI job): a gated test that would skip FAILS instead, so the
//                             containment proof cannot silently vanish. Missing opt-in, a non-Linux host, a missing or non-running
//                             launcher, a missing attestation, or a user-namespace failure are all failures in this mode.
//   COGNATE_REQUIRE_OWNER_GATEWAY=1  a required run of a suite that needs the owner-installed Horizon gateway
//                             (COGNATE_OWNER_GATEWAY_BIN): a missing or unusable gateway FAILS instead of skipping.
//
// Without COGNATE_REQUIRE_BWRAP a gated test still skips when it is not opted in, and it fails (never skips) when it IS opted in but the
// host cannot run it, exactly as before.
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { test } from "bun:test";

/** The external binaries a live suite can need, and the environment variable that locates each. */
export const BINARY_ENV = { "sea-forge": "SEA_FORGE_SERVER_BIN", realitytrace: "REALITYTRACE_BIN", "sea-forge-cli": "SEA_FORGE_RECEIPT_BIN", "swe-seed": "SWE_SEED_BIN" } as const;
export type Binary = keyof typeof BINARY_ENV;

export interface GateOptions {
  /** The suite needs a host attestation JSON (COGNATE_BWRAP_TEST_ATTESTATION) and runs the launcher it names. */
  readonly attestation?: boolean;
  /** The suite also needs these real binaries. Each is located by its environment variable (BINARY_ENV). */
  readonly binaries?: readonly Binary[];
  /** The suite also needs the owner-installed Horizon gateway named by COGNATE_OWNER_GATEWAY_BIN. */
  readonly ownerGateway?: boolean;
}

export type GateVerdict = { readonly kind: "run" } | { readonly kind: "skip"; readonly reason: string } | { readonly kind: "fail"; readonly reason: string };

export const bwrapRequired = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => env.COGNATE_REQUIRE_BWRAP === "1";
export const seaStackRequired = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => env.COGNATE_REQUIRE_SEA_STACK === "1";
export const OWNER_GATEWAY_ENV = "COGNATE_OWNER_GATEWAY_BIN" as const;
export const ownerGatewayRequired = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => env.COGNATE_REQUIRE_OWNER_GATEWAY === "1";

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

/** The binaries group: `missing` names binaries whose variable is unset (skippable), `broken` names ones that are set but unusable (always a failure). */
function binaryProblems(env: Readonly<Record<string, string | undefined>>, binaries: readonly Binary[]): { missing: string[]; broken: string[] } {
  const missing: string[] = []; const broken: string[] = [];
  for (const name of binaries) {
    const variable = BINARY_ENV[name]; const path = env[variable];
    if (!path) { missing.push(`${variable} is not set (${name})`); continue; }
    try { accessSync(path, constants.X_OK); } catch { broken.push(`${variable}=${path} is not an executable file (${name})`); }
  }
  return { missing, broken };
}

export function gateVerdict(options: GateOptions = {}, env: Readonly<Record<string, string | undefined>> = process.env, platform: string = process.platform): GateVerdict {
  const skips: { reason: string; required: boolean }[] = [];
  const fails: string[] = [];
  // A suite that needs the SEA stack is also a required bwrap run when COGNATE_REQUIRE_SEA_STACK=1, so dropping the bwrap opt-in cannot skip it.
  const bwrapReq = bwrapRequired(env) || (Boolean(options.binaries?.length) && seaStackRequired(env));
  if (platform !== "linux") skips.push({ reason: "not Linux", required: bwrapReq });
  else if (env.COGNATE_BWRAP_TESTS !== "1") skips.push({ reason: "COGNATE_BWRAP_TESTS=1 is not set", required: bwrapReq });
  else { const problem = hostProblem(env, options); if (problem) fails.push(`BLOCKED: COGNATE_BWRAP_TESTS=1 but ${problem}`); }
  if (options.binaries?.length) {
    const { missing, broken } = binaryProblems(env, options.binaries);
    for (const reason of broken) fails.push(`BLOCKED: ${reason}`);
    for (const reason of missing) skips.push({ reason, required: seaStackRequired(env) });
  }
  if (options.ownerGateway) {
    const path = env[OWNER_GATEWAY_ENV];
    // A required gateway run is also required once the SEA stack itself is a required run: the
    // lane that proves the stack must not silently drop the gateway leg either.
    const required = ownerGatewayRequired(env) || seaStackRequired(env);
    if (!path) skips.push({ reason: `${OWNER_GATEWAY_ENV} is not set (the owner-installed Horizon gateway)`, required });
    else { try { accessSync(path, constants.X_OK); } catch { fails.push(`BLOCKED: ${OWNER_GATEWAY_ENV}=${path} is not an executable file`); } }
  }
  if (fails.length) return { kind: "fail", reason: fails.join("; ") };
  if (skips.length === 0) return { kind: "run" };
  const requiredSkips = skips.filter((s) => s.required);
  if (requiredSkips.length) return { kind: "fail", reason: `a required run (COGNATE_REQUIRE_BWRAP / COGNATE_REQUIRE_SEA_STACK / COGNATE_REQUIRE_OWNER_GATEWAY) would have skipped: ${requiredSkips.map((s) => s.reason).join("; ")}` };
  return { kind: "skip", reason: skips.map((s) => s.reason).join("; ") };
}

/** `test`, `test.skip` or a test that fails with the reason, per the verdict above. Use in place of `enabled ? test : test.skip`. */
export function gatedTest(options: GateOptions = {}): typeof test {
  const verdict = gateVerdict(options);
  if (verdict.kind === "run") return test;
  if (verdict.kind === "skip") return test.skip as typeof test;
  const failing = ((name: string, _fn: unknown, timeout?: unknown) => test(name, () => { throw new Error(verdict.reason); }, timeout as number | undefined)) as unknown as typeof test;
  return failing;
}
