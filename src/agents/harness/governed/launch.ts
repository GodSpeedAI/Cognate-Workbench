// Launch profile "harness": an external agent CLI (OpenCode) inside bubblewrap. It sits beside the RLM
// worker's profile (capabilities/containedLaunch.ts) and reuses its trust checks, seccomp filter and
// SEA-Forge authorization; the RLM profile is unchanged. SEA-Forge approves the profile's digest, and
// every pinned file is hashed through the descriptor the sandbox then binds, so the approved bytes run.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertTrustedPath, canonicalJson } from "../../../capabilities/containedLaunch.ts";
import { noUnixSocketFilter } from "../../../capabilities/containedSeccomp.ts";

/** The policy target of a governed harness launch, separate from the RLM worker's. */
export const HARNESS_SPAWN_CAPABILITY = "workbench.harness.contained-spawn";
export const RELAY_PORT = 8099;
export const RELAY_FD = 5;
/** The only model name the sandbox knows; the host maps it to the operator's configured model. */
export const SANDBOX_MODEL = "model";
export const SHIM_PATH = join(import.meta.dir, "shim.ts");

export interface HarnessLimits {
  readonly wallSecondsPerTurn: number;
  readonly cpuSeconds: number;
  readonly residentBytes: number;
  readonly processes: number;
  readonly nofile: number;
  readonly fileBytes: number;
  readonly tmpBytes: number;
  readonly lineBytes: number;
  readonly outputBytesPerTurn: number;
  /** A turn may not eat more than this much of the disk that holds the copy. */
  readonly diskBytesPerTurn: number;
}

export const HARNESS_LIMITS: HarnessLimits = {
  wallSecondsPerTurn: 15 * 60,
  cpuSeconds: 30 * 60,
  residentBytes: 3 * 1024 ** 3,
  processes: 256,
  nofile: 4096,
  fileBytes: 256 * 1024 ** 2,
  tmpBytes: 512 * 1024 ** 2,
  lineBytes: 4 * 1024 ** 2,
  outputBytesPerTurn: 64 * 1024 ** 2,
  diskBytesPerTurn: 2 * 1024 ** 3,
};

/** Fixed, credential-free environment. The permission block allows everything: the sandbox is the boundary. */
export function sandboxEnv(): Record<string, string> {
  const config = {
    model: `relay/${SANDBOX_MODEL}`,
    small_model: `relay/${SANDBOX_MODEL}`,
    autoupdate: false,
    share: "disabled",
    provider: { relay: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `http://127.0.0.1:${RELAY_PORT}/v1`, apiKey: "none" }, models: { [SANDBOX_MODEL]: { tool_call: true, limit: { context: 128_000, output: 16_000 } } } } },
    permission: { "*": "allow" },
  };
  return {
    HOME: "/home/agent",
    PATH: "/usr/bin:/bin",
    XDG_CONFIG_HOME: "/state/config",
    XDG_DATA_HOME: "/state/data",
    SEA_EGRESS_FD: String(RELAY_FD),
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  };
}

export interface HarnessMounts {
  /** The private workspace copy, mounted writable at /workspace. */
  readonly copy: string;
  /** The session's private CLI state (its own conversation history), mounted at /state. */
  readonly state: string;
  /** Heavy ignored directories of the real workspace, mounted read-only inside the copy. */
  readonly readOnly: readonly { readonly fd: number; readonly path: string }[];
  /** Secret-looking entries inside those, covered so the sandbox cannot read them. */
  readonly masks: readonly { readonly path: string; readonly kind: "file" | "directory" }[];
}

export interface HarnessLaunchInput {
  readonly launcher: string;
  /** The operator's pin for the launcher, when the host has one. */
  readonly launcherSha256?: string | undefined;
  readonly cli: string;
  readonly runtime?: string;
  readonly limits?: Partial<HarnessLimits>;
}

/** Opened, hashed files; `close` after the spawn (or a refusal). */
export interface PreparedLaunch {
  readonly profileDigest: string;
  readonly limits: HarnessLimits;
  /** Descriptors in stdio order 3..7: cli, runtime, relay (filled by the caller), shim, seccomp. */
  readonly files: { readonly cli: number; readonly runtime: number; readonly shim: number; readonly seccomp: number };
  argv(mounts: HarnessMounts): string[];
  close(): void;
}

const hashes = new Map<string, string>();
/** Hash through the descriptor, cached by the file's identity so a large CLI is read once. */
function hashFd(fd: number): string {
  const info = fstatSync(fd, { bigint: true });
  const key = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const known = hashes.get(key);
  if (known) return known;
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(1 << 20);
  for (let at = 0; ; ) {
    const n = readSync(fd, buffer, 0, buffer.length, at);
    if (n <= 0) break;
    hash.update(buffer.subarray(0, n));
    at += n;
  }
  const digest = hash.digest("hex");
  hashes.set(key, digest);
  return digest;
}

export async function prepareHarnessLaunch(input: HarnessLaunchInput): Promise<PreparedLaunch> {
  if (process.platform !== "linux") throw new Error("A governed agent needs Linux namespaces; there is no uncontained fallback.");
  const opened: number[] = [];
  const close = (): void => { for (const fd of opened.splice(0)) { try { closeSync(fd); } catch { /* closed */ } } };
  try {
    const pin = async (path: string, what: string): Promise<{ path: string; fd: number; sha256: string }> => {
      const real = await realpath(path).catch(() => { throw new Error(`${what} ${path} is missing`); });
      assertTrustedPath(real, what, "rlm-containment-unavailable", false);
      const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
      opened.push(fd);
      return { path: real, fd, sha256: hashFd(fd) };
    };
    const launcher = await pin(input.launcher, "bubblewrap");
    if (input.launcherSha256 && launcher.sha256 !== input.launcherSha256) throw new Error("bubblewrap does not match the operator's pinned digest");
    const cli = await pin(input.cli, "the agent CLI");
    const runtime = await pin(input.runtime ?? process.execPath, "the sandbox runtime");
    const shim = await pin(SHIM_PATH, "the sandbox relay shim");
    const filter = noUnixSocketFilter();
    const dir = mkdtempSync(join(tmpdir(), "harness-seccomp-"));
    try {
      writeFileSync(join(dir, "filter"), filter.bytes, { mode: 0o600 });
      opened.push(openSync(join(dir, "filter"), constants.O_RDONLY));
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const seccomp = opened[opened.length - 1]!;
    const limits = { ...HARNESS_LIMITS, ...input.limits };
    const env = sandboxEnv();
    const argv = (mounts: HarnessMounts): string[] => [
      launcher.path,
      "--unshare-all", "--unshare-user", "--disable-userns", "--assert-userns-disabled", "--new-session", "--die-with-parent", "--cap-drop", "ALL", "--clearenv",
      "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib", "--symlink", "usr/lib", "/lib", "--symlink", "usr/bin", "/bin",
      "--ro-bind-try", "/lib64", "/lib64",
      "--proc", "/proc", "--dev", "/dev", "--size", String(limits.tmpBytes), "--tmpfs", "/dev/shm",
      "--size", String(limits.tmpBytes), "--tmpfs", "/tmp", "--size", String(limits.tmpBytes), "--tmpfs", "/home/agent",
      "--dir", "/opt/agent", "--ro-bind-fd", "3", "/opt/agent/cli", "--ro-bind-fd", "4", "/opt/agent/bun", "--ro-bind-fd", "6", "/opt/agent/shim.ts",
      "--bind", mounts.copy, "/workspace",
      // Descriptors 8 and up, in order (see SandboxProcess.spawn).
      ...mounts.readOnly.flatMap((m, i) => ["--ro-bind-fd", String(8 + i), `/workspace/${m.path}`]),
      ...mounts.masks.flatMap((m) => m.kind === "file" ? ["--ro-bind", "/dev/null", `/workspace/${m.path}`] : ["--size", "4096", "--tmpfs", `/workspace/${m.path}`]),
      "--bind", mounts.state, "/state",
      "--chdir", "/workspace",
      ...Object.entries(env).flatMap(([name, value]) => ["--setenv", name, value]),
      "--seccomp", "7",
      "--", "/usr/bin/prlimit", `--cpu=${limits.cpuSeconds}`, `--nofile=${limits.nofile}`, `--nproc=${limits.processes * 8}`, `--fsize=${limits.fileBytes}`, "--core=0", "--",
      "/opt/agent/bun", "/opt/agent/shim.ts", "/opt/agent/cli", "acp",
    ];
    const profile = {
      version: 1,
      kind: "harness",
      launcher: { path: launcher.path, sha256: launcher.sha256 },
      cli: { path: cli.path, sha256: cli.sha256 },
      runtime: { sha256: runtime.sha256 },
      shim: { sha256: shim.sha256 },
      seccomp: { id: filter.id, sha256: filter.sha256 },
      // Every flag except the launcher path, with per-session host paths replaced by their roles.
      flags: argv({ copy: "<copy>", state: "<state>", readOnly: [], masks: [] }).slice(1),
      workspace: { mode: "private-copy", ignoredHeavyDirectories: "read-only, secret-looking files hidden", network: "relay-descriptor-only", credentials: "none" },
      limits,
    };
    const profileDigest = `sha256:${createHash("sha256").update(canonicalJson(profile)).digest("hex")}`;
    return { profileDigest, limits, files: { cli: cli.fd, runtime: runtime.fd, shim: shim.fd, seccomp }, argv, close };
  } catch (error) {
    close();
    throw error;
  }
}
