// Measures the Bubblewrap on this computer: what it is, whether it carries the CVE-2026-87766 fix, and whether it can
// actually start a sandbox here. It never vouches for a binary: only a person's attestation does that, and a program
// the person's account could have changed is not run until they give it.
import type { Stats } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { bubblewrapExecutionWorld } from "@godspeedai/cognate-execution";
import type { ContainmentConfig } from "../capabilities/containedWorkspace.ts";
import { openProgram, type OpenProgram } from "./program.ts";

export const CVE = "CVE-2026-87766";
const FIXED_UPSTREAM: readonly number[] = [0, 12, 0];
/** Public program and library directories only. `/bin` is `/usr/bin` on a merged-/usr system; scripts need `/bin/sh`. */
const RUNTIME_ROOTS = ["/usr/bin", "/usr/lib", "/usr/lib64", "/bin", "/lib", "/lib64"];

export type CveState = "fixed-upstream" | "patched-by-distro" | "dropped-by-distro" | "unconfirmed" | "unpatched";

export interface InstallHelp {
  readonly note: string;
  readonly commands: readonly string[];
}

export interface Measurement {
  readonly platform: string;
  readonly usable: boolean;
  /** The program has not been run: only its path and digest are known until the person trusts it. */
  readonly unverified?: boolean;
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
  readonly packageInfo?: (path: string) => PackageInfo | undefined | Promise<PackageInfo | undefined>;
  readonly osRelease?: string;
  /** The digest the person said they trust: the program with exactly these bytes may be run. */
  readonly trustedSha256?: string;
  /** Test seam. The real check: root's file, in folders only root can change. */
  readonly systemProtected?: (path: string) => Promise<boolean>;
  /** The longest any one program is waited for. */
  readonly timeoutMs?: number;
  /** Test seam: the real check starts a contained process the way the provider does. */
  readonly probe?: (config: ContainmentConfig, workspaceRoot: string) => Promise<void>;
}

export const defaultCandidates = (home = homedir()): readonly string[] => ["/usr/bin/bwrap", "/usr/local/bin/bwrap", join(home, ".local", "bin", "bwrap")];

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const DEFAULT_TIMEOUT_MS = 10_000;

/** A program's output, or nothing when it fails or takes longer than `timeoutMs`. Never blocks the server. */
async function run(argv: readonly string[], timeoutMs = DEFAULT_TIMEOUT_MS): Promise<{ readonly out?: string; readonly late?: boolean }> {
  try {
    const child = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((done) => { timer = setTimeout(() => done("late"), timeoutMs); });
    // A grandchild can keep the pipe open after the program is killed, so the read is raced too.
    const finished = Promise.all([new Response(child.stdout).text(), child.exited]);
    const result = await Promise.race([finished, late]);
    clearTimeout(timer);
    if (result === "late") {
      child.kill("SIGKILL");
      return { late: true };
    }
    return result[1] === 0 ? { out: result[0].trim() } : {};
  } catch {
    return {};
  }
}

/** True only for a file no one but root could have changed: root's, and so is every folder above it. */
export async function systemProtected(path: string, file?: Stats): Promise<boolean> {
  for (let at = path; ; at = dirname(at)) {
    const info = at === path && file ? file : await stat(at);
    if (info.uid !== 0 || (info.mode & 0o022) !== 0) return false;
    if (at === dirname(at)) return true;
  }
}

async function dpkgInfo(path: string): Promise<PackageInfo | undefined> {
  const name = (await run(["/usr/bin/dpkg-query", "-S", path])).out?.split(":")[0];
  if (!name || !/^[a-z0-9][a-z0-9+.-]*$/.test(name)) return undefined;
  const version = (await run(["/usr/bin/dpkg-query", "-W", "-f=${Version}", name])).out ?? "unknown";
  let changelog = "";
  try { changelog = (await promisify(gunzip)(await readFile(`/usr/share/doc/${name}/changelog.Debian.gz`))).toString("utf8"); } catch { /* no changelog: no distro patch to credit */ }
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

/** The whole of a changelog line that says the CVE was fixed, in the few forms that can mean nothing else. */
const SAYS_FIXED = [
  /^(?:fix|fixes|fixed|apply|applied|backport|backported)(?: the)?(?: upstream)?(?: (?:fix|patch|patches))?(?: for)? CVE$/i,
  /^CVE: (?:fixed|patched|resolved)$/i,
];

/** The signature that closes a version's entries: ` -- Name <address>  date`. */
const SIGNATURE = /^ -- [^<>]*<[^<>]*>  \S/;

/** The newest changelog entry naming the CVE, on one line. An entry is its `*` line and every line after it, whatever it
 *  looks like, up to the next `*` at the same level or the signature. `alone` says nothing hangs under it: only such an
 *  entry can be credited, because how further lines relate to it cannot be told from their indentation. */
function entryNaming(changelog: string): { readonly text: string; readonly alone: boolean } | undefined {
  const lines = changelog.split("\n");
  const entries: { readonly start: number; readonly lines: string[] }[] = [];
  let open: { readonly level: number; readonly lines: string[] } | undefined;
  lines.forEach((line, start) => {
    const bullet = /^(\s*)\*\s/.exec(line);
    if (SIGNATURE.test(line)) open = undefined;
    else if (bullet && (!open || bullet[1]!.length <= open.level)) {
      open = { level: bullet[1]!.length, lines: [line] };
      entries.push({ start, lines: open.lines });
    } else if (open) open.lines.push(line);
    else if (line.includes(CVE)) entries.push({ start, lines: [line] });
  });
  const join = (entry: { readonly lines: string[] }) => entry.lines.join(" ").replace(/\s+/g, " ").trim();
  const found = entries.find((entry) => join(entry).includes(CVE));
  if (!found) return undefined;
  // A top-level bullet: spaces only, in the column of the changelog's first one.
  const column = /^( *)\*\s/.exec(lines.find((line) => /^\s*\*\s/.test(line)) ?? "")?.[1];
  const topBullet = (line: string) => column !== undefined && /^( *)\*\s/.exec(line)?.[1] === column;
  const next = lines.slice(found.start + 1).find((line) => line.trim() !== "");
  return { text: join(found), alone: topBullet(lines[found.start]!) && (next === undefined || SIGNATURE.test(next) || topBullet(next)) };
}

/** The newest changelog entry naming the CVE decides. A version counts by comparison with the fixed one, a package by an
 *  entry that is nothing but a statement from the closed list above; any other wording is not a fix. */
export function cveState(version: string, changelog: string): CveState {
  if (atLeast(version, FIXED_UPSTREAM)) return "fixed-upstream";
  const entry = entryNaming(changelog);
  if (entry === undefined) return "unpatched";
  if (/\b(drop|dropped|revert|reverted)\b/i.test(entry.text)) return "dropped-by-distro";
  // Only a bulleted entry with nothing under it can be credited.
  if (!entry.alone) return "unconfirmed";
  const statement = entry.text.slice(2).replace(/\.$/, "").replace(/(?: \((?:Closes|LP): #\d+(?:, #\d+)*\))+$/i, "").replace(/\.$/, "").replace(CVE, "CVE");
  return SAYS_FIXED.some((form) => form.test(statement)) ? "patched-by-distro" : "unconfirmed";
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

const readOsRelease = (): Promise<string> => readFile("/etc/os-release", "utf8").catch(() => "");

/** The Bun that runs inside the sandbox is this server's own, when it really is a Bun program. */
async function bundledBun(): Promise<string | undefined> {
  const path = await realpath(process.execPath);
  return (await run([path, "--version"])).out === Bun.version ? path : undefined;
}

export async function configFor(measured: Measurement): Promise<ContainmentConfig> {
  if (!measured.usable || !measured.executablePath || !measured.binarySha256 || !measured.version || !measured.source) {
    throw new Error(measured.reason ?? "bubblewrap cannot be used on this computer");
  }
  const bun = await bundledBun();
  const runtimeRoots: string[] = [];
  for (const root of RUNTIME_ROOTS) if (await stat(root).then((info) => info.isDirectory(), () => false)) runtimeRoots.push(root);
  return {
    executablePath: measured.executablePath,
    provenance: { operatorVerified: true, binarySha256: measured.binarySha256, version: measured.version, source: measured.source, patchedCve202687766: true },
    runtimeRoots,
    ...(bun ? { bunExecutable: bun } : {}),
    timeoutMs: 120_000,
    maxOutputBytes: 1_048_576,
  };
}

async function startOnce(config: ContainmentConfig, workspaceRoot: string): Promise<void> {
  // Creating the world runs its own namespace preflight, which has its own time limit.
  await (await bubblewrapExecutionWorld({ ...config, worldId: "containment-measure", workspaceRoot })).dispose();
}

/** A candidate as far as it can be known without running it, or, when it may be run, the whole measurement. */
async function measureOne(path: string, options: MeasureOptions, platform: string): Promise<Measurement> {
  const program = await openProgram(path);
  if (typeof program === "string") {
    const reason = program === "not-executable" ? `${path} is not executable.` : program === "too-large" ? `${path} is too large to be bubblewrap, so it was not read.` : `${path} cannot be read.`;
    return { platform, usable: false, executablePath: path, reason };
  }
  try {
    return await measureProgram(path, program, options, platform);
  } finally {
    await program.close();
  }
}

async function measureProgram(path: string, program: OpenProgram, options: MeasureOptions, platform: string): Promise<Measurement> {
  const osRelease = options.osRelease ?? await readOsRelease();
  const binarySha256 = program.sha256;
  const pkg = await (options.packageInfo ?? dpkgInfo)(path);
  const source = options.source ?? (pkg ? `distro package ${pkg.name} ${pkg.version}` : `installed on this computer at ${path}`);
  const known = { platform, executablePath: path, binarySha256, source };
  const rootOwned = options.systemProtected ?? ((at: string) => systemProtected(at, program.info));
  if (binarySha256 !== options.trustedSha256 && !(await rootOwned(path))) {
    return { ...known, usable: false, unverified: true, reason: "This program is in a folder your account can change, so it has not been run." };
  }
  const answer = await run([program.runPath, "--version"], options.timeoutMs);
  if (answer.late) return { ...known, usable: false, reason: `${path} did not answer in time.` };
  const version = answer.out ?? "";
  const numeric = /^bubblewrap\s+(\S+)/.exec(version)?.[1];
  if (!numeric) return { ...known, usable: false, reason: `${path} did not report a bubblewrap version.`, install: installHelp(osRelease, "missing") };
  const cve = cveState(numeric, pkg?.changelog ?? "");
  const found = { ...known, version, cve };
  if (cve === "dropped-by-distro") return { ...found, usable: false, reason: `This package removed its fix for a sandbox escape (${CVE}).`, install: installHelp(osRelease, "old") };
  if (cve === "unconfirmed") return { ...found, usable: false, reason: `Nothing confirms that this package fixed a known sandbox escape (${CVE}). Version 0.12.0 or newer is needed.`, install: installHelp(osRelease, "old") };
  if (cve === "unpatched") return { ...found, usable: false, reason: `${numeric} is too old: it has a known sandbox escape (${CVE}). Version 0.12.0 or newer is needed.`, install: installHelp(osRelease, "old") };
  const usable: Measurement = { ...found, usable: true };
  // The sandbox is started by path, so the path must still hold the file that was just checked.
  if (!(await program.stillAt(path))) return { ...found, usable: false, reason: `${path} changed while it was being checked. Check again.` };
  const scratch = await mkdtemp(join(tmpdir(), "containment-measure-"));
  try {
    await (options.probe ?? startOnce)(await configFor(usable), scratch);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const userns = /namespace|uid map|permission denied|not permitted/i.test(detail);
    return { ...found, usable: false, reason: userns ? "This computer does not let the sandbox create user namespaces." : `The sandbox could not start: ${detail.slice(0, 300)}`, ...(userns ? { install: installHelp(osRelease, "userns", path) } : {}) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return usable;
}

/** The first usable Bubblewrap among the candidates; else one the person could choose to trust; else why the first
 *  one found cannot be used. */
export async function measureContainment(options: MeasureOptions = {}): Promise<Measurement> {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") return { platform, usable: false, reason: "Sandboxed editing needs Linux." };
  const writable: string[] = [];
  for (const root of options.writableRoots ?? []) await realpath(root).then((path) => writable.push(path), () => undefined);
  let first: Measurement | undefined;
  let unrun: Measurement | undefined;
  for (const candidate of options.candidates ?? defaultCandidates()) {
    let path: string;
    try {
      path = await realpath(candidate);
      if (!(await stat(path)).isFile()) continue;
    } catch {
      continue;
    }
    if (writable.some((root) => inside(root, path))) {
      first ??= { platform, usable: false, executablePath: path, reason: `${path} is inside a folder agents can use, so it cannot be trusted.` };
      continue;
    }
    const measured = await measureOne(path, options, platform);
    if (measured.usable) return measured;
    if (measured.unverified) unrun ??= measured;
    else first ??= measured;
  }
  return unrun ?? first ?? { platform, usable: false, reason: "The sandbox program (bubblewrap) is not installed.", install: installHelp(options.osRelease ?? await readOsRelease(), "missing") };
}
