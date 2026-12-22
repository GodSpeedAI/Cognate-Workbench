// Measures the Bubblewrap on this computer: what it is, whether it carries the CVE-2026-87766 fix, and whether it can
// actually start a sandbox here. It never vouches for a binary: only a person's attestation does that.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { bubblewrapExecutionWorld } from "@godspeedai/cognate-execution";
import type { ContainmentConfig } from "../capabilities/containedWorkspace.ts";

export const CVE = "CVE-2026-87766";
const FIXED_UPSTREAM: readonly number[] = [0, 12, 0];
/** Public program and library directories only. `/bin` is `/usr/bin` on a merged-/usr system; scripts need `/bin/sh`. */
const RUNTIME_ROOTS = ["/usr/bin", "/usr/lib", "/usr/lib64", "/bin", "/lib", "/lib64"];

export type CveState = "fixed-upstream" | "patched-by-distro" | "dropped-by-distro" | "unpatched";

export interface InstallHelp {
  readonly note: string;
  readonly commands: readonly string[];
}

export interface Measurement {
  readonly platform: string;
  readonly usable: boolean;
  /** Plain words, present when not usable. */
  readonly reason?: string;
  readonly executablePath?: string;
  readonly version?: string;
  readonly binarySha256?: string;
  readonly source?: string;
  readonly cve?: CveState;
  readonly install?: InstallHelp;
}

export interface PackageInfo {
  readonly name: string;
  readonly version: string;
  readonly changelog: string;
}

export interface MeasureOptions {
  /** Where to look, in order. Deliberately fixed directories, not PATH: a PATH entry can sit inside a project. */
  readonly candidates?: readonly string[];
  /** Folders agents can write. A binary inside one is never run. */
  readonly writableRoots?: readonly string[];
  /** Where a binary came from, when only the operator knows (the script's --source). */
  readonly source?: string;
  readonly platform?: string;
  readonly packageInfo?: (path: string) => PackageInfo | undefined;
  readonly osRelease?: string;
  /** Test seam: the real check starts a contained process the way the provider does. */
  readonly probe?: (config: ContainmentConfig, workspaceRoot: string) => Promise<void>;
}

export const defaultCandidates = (home = homedir()): readonly string[] => ["/usr/bin/bwrap", "/usr/local/bin/bwrap", join(home, ".local", "bin", "bwrap")];

export const sha256File = async (path: string): Promise<string> => createHash("sha256").update(await readFile(path)).digest("hex");

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

function run(argv: readonly string[]): string | undefined {
  try {
    const result = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 10_000 });
    return result.exitCode === 0 ? result.stdout.toString().trim() : undefined;
  } catch {
    return undefined;
  }
}

function dpkgInfo(path: string): PackageInfo | undefined {
  const name = run(["/usr/bin/dpkg-query", "-S", path])?.split(":")[0];
  if (!name || !/^[a-z0-9][a-z0-9+.-]*$/.test(name)) return undefined;
  const version = run(["/usr/bin/dpkg-query", "-W", "-f=${Version}", name]) ?? "unknown";
  let changelog = "";
  try { changelog = gunzipSync(readFileSync(`/usr/share/doc/${name}/changelog.Debian.gz`)).toString("utf8"); } catch { /* no changelog: no distro patch to credit */ }
  return { name, version, changelog };
}

export function atLeast(version: string, minimum: readonly number[]): boolean {
  const parts = version.split(/[.-]/).map((x) => Number.parseInt(x, 10));
  for (let i = 0; i < minimum.length; i++) {
    const have = parts[i] ?? 0;
    if (Number.isNaN(have)) return false;
    if (have !== minimum[i]) return have > minimum[i]!;
  }
  return true;
}

/** The newest changelog line naming the CVE decides: an applied patch counts, a "Drop" does not. */
export function cveState(version: string, changelog: string): CveState {
  if (atLeast(version, FIXED_UPSTREAM)) return "fixed-upstream";
  const line = changelog.split("\n").find((l) => l.includes(CVE));
  if (!line) return "unpatched";
  return /\b(drop|revert)/i.test(line) ? "dropped-by-distro" : "patched-by-distro";
}

const BUILD_FROM_SOURCE = [
  "git clone --depth 1 --branch v0.12.0 https://github.com/containers/bubblewrap.git ~/bubblewrap-src",
  "meson setup ~/bubblewrap-src/build ~/bubblewrap-src -Dtests=false -Dman=disabled -Dselinux=disabled",
  "ninja -C ~/bubblewrap-src/build",
  "install -Dm755 ~/bubblewrap-src/build/bwrap ~/.local/bin/bwrap",
];

/** Commands the person runs themselves; Workbench never installs anything. */
export function installHelp(osRelease: string, problem: "missing" | "old" | "userns", executablePath?: string): InstallHelp {
  if (problem === "userns") {
    return {
      note: `This computer blocks the user namespaces the sandbox needs. On Ubuntu, allow them for this one program with an AppArmor profile: save the text below as /etc/apparmor.d/workbench-bwrap, then run the last command.`,
      commands: [
        "abi <abi/4.0>,",
        "include <tunables/global>",
        `profile workbench-bwrap ${executablePath ?? "/usr/bin/bwrap"} flags=(unconfined) { userns, }`,
        "sudo apparmor_parser -r /etc/apparmor.d/workbench-bwrap",
      ],
    };
  }
  const ids = [...osRelease.matchAll(/^(?:ID|ID_LIKE)=["']?([^"'\n]*)/gm)].flatMap((m) => m[1]!.split(/\s+/));
  if (ids.includes("fedora") || ids.includes("rhel")) return { note: "Install or update the bubblewrap package. If it is still too old, build 0.12.0 from source.", commands: ["sudo dnf install bubblewrap"] };
  if (ids.includes("arch")) return { note: "Install or update the bubblewrap package.", commands: ["sudo pacman -S bubblewrap"] };
  if (ids.includes("debian") || ids.includes("ubuntu")) {
    return {
      note: `The Debian and Ubuntu packages can lack the ${CVE} fix, so build bubblewrap 0.12.0 from source (details: docs/bubblewrap-fixture-provenance.md).`,
      commands: ["sudo apt-get install -y meson ninja-build libcap-dev pkg-config git gcc", ...BUILD_FROM_SOURCE],
    };
  }
  return { note: "Install bubblewrap 0.12.0 or newer, or build it from source (needs meson, ninja, gcc and the libcap headers).", commands: BUILD_FROM_SOURCE };
}

function readOsRelease(): string {
  try { return readFileSync("/etc/os-release", "utf8"); } catch { return ""; }
}

/** The Bun that runs inside the sandbox is this server's own, when it really is a Bun program. */
function bundledBun(): string | undefined {
  const path = realpathSync(process.execPath);
  return run([path, "--version"]) === Bun.version ? path : undefined;
}

export function configFor(measured: Measurement): ContainmentConfig {
  if (!measured.usable || !measured.executablePath || !measured.binarySha256 || !measured.version || !measured.source) {
    throw new Error(measured.reason ?? "bubblewrap cannot be used on this computer");
  }
  const bun = bundledBun();
  return {
    executablePath: measured.executablePath,
    provenance: { operatorVerified: true, binarySha256: measured.binarySha256, version: measured.version, source: measured.source, patchedCve202687766: true },
    runtimeRoots: RUNTIME_ROOTS.filter((root) => existsSync(root) && statSync(root).isDirectory()),
    ...(bun ? { bunExecutable: bun } : {}),
    timeoutMs: 120_000,
    maxOutputBytes: 1_048_576,
  };
}

async function startOnce(config: ContainmentConfig, workspaceRoot: string): Promise<void> {
  // Creating the world runs its own namespace preflight.
  await (await bubblewrapExecutionWorld({ ...config, worldId: "containment-measure", workspaceRoot })).dispose();
}

async function measureOne(path: string, options: MeasureOptions, platform: string): Promise<Measurement> {
  const osRelease = options.osRelease ?? readOsRelease();
  const version = run([path, "--version"]) ?? "";
  const numeric = /^bubblewrap\s+(\S+)/.exec(version)?.[1];
  if (!numeric) return { platform, usable: false, executablePath: path, reason: `${path} did not report a bubblewrap version.`, install: installHelp(osRelease, "missing") };
  const binarySha256 = await sha256File(path);
  const pkg = (options.packageInfo ?? dpkgInfo)(path);
  const source = options.source ?? (pkg ? `distro package ${pkg.name} ${pkg.version}` : `installed on this computer at ${path}`);
  const cve = cveState(numeric, pkg?.changelog ?? "");
  const found = { platform, executablePath: path, version, binarySha256, source, cve };
  if (cve === "dropped-by-distro") return { ...found, usable: false, reason: `This package removed its fix for a sandbox escape (${CVE}).`, install: installHelp(osRelease, "old") };
  if (cve === "unpatched") return { ...found, usable: false, reason: `${numeric} is too old: it has a known sandbox escape (${CVE}). Version 0.12.0 or newer is needed.`, install: installHelp(osRelease, "old") };
  const usable: Measurement = { ...found, usable: true };
  const scratch = await mkdtemp(join(tmpdir(), "containment-measure-"));
  try {
    await (options.probe ?? startOnce)(configFor(usable), scratch);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const userns = /namespace|uid map|permission denied|not permitted/i.test(detail);
    return { ...found, usable: false, reason: userns ? "This computer does not let the sandbox create user namespaces." : `The sandbox could not start: ${detail.slice(0, 300)}`, ...(userns ? { install: installHelp(osRelease, "userns", path) } : {}) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return usable;
}

/** The first usable Bubblewrap among the candidates, else why the first one found cannot be used. */
export async function measureContainment(options: MeasureOptions = {}): Promise<Measurement> {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") return { platform, usable: false, reason: "Sandboxed editing needs Linux." };
  const writable = (options.writableRoots ?? []).flatMap((root) => { try { return [realpathSync(root)]; } catch { return []; } });
  let first: Measurement | undefined;
  for (const candidate of options.candidates ?? defaultCandidates()) {
    let path: string;
    try {
      path = realpathSync(candidate);
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    if (writable.some((root) => inside(root, path))) {
      first ??= { platform, usable: false, executablePath: path, reason: `${path} is inside a folder agents can use, so it cannot be trusted.` };
      continue;
    }
    const measured = await measureOne(path, options, platform);
    if (measured.usable) return measured;
    first ??= measured;
  }
  return first ?? { platform, usable: false, reason: "The sandbox program (bubblewrap) is not installed.", install: installHelp(options.osRelease ?? readOsRelease(), "missing") };
}
