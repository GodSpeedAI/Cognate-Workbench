// The private copy the sandbox works on. A real copy, not an overlay: the patch is judged against a
// snapshot, and an overlay over a workspace that keeps changing has no stable base. Symlinks are copied
// as links and never followed. Ignored files are left out; ignored heavy directories are mounted
// read-only by the sandbox instead. `.git` is never copied.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import { join, sep } from "node:path";

export const HEAVY_DIRECTORIES = new Set(["node_modules", "target", ".venv", "venv", "vendor", "__pycache__", ".next", ".gradle"]);

export interface CopyLimits { readonly files: number; readonly bytes: number; readonly readOnlyMounts: number }
export const COPY_LIMITS: CopyLimits = { files: 100_000, bytes: 4 * 1024 ** 3, readOnlyMounts: 64 };

export type Entry =
  | { readonly type: "file"; readonly mode: number; readonly sha: string; readonly size: number }
  | { readonly type: "link"; readonly target: string };

/** An entry plus what proves neither side changed since it was copied (ctime cannot be set by a process). */
export type Tracked = Entry & { readonly source: string; readonly copy: string };
export type Snapshot = Record<string, Tracked>;

export interface Listing {
  readonly files: readonly string[];
  /** Ignored heavy directories, workspace-relative. */
  readOnly: string[];
  readonly git: boolean;
}

export const lstatOrNull = (path: string): BigIntStats | null => {
  try { return lstatSync(path, { bigint: true }); } catch { return null; }
};
export const stamp = (s: BigIntStats): string => `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode}`;

const git = (root: string, args: readonly string[], input?: string): { ok: boolean; status: number; out: string } => {
  const r = Bun.spawnSync(["git", "-C", root, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotepath=false", ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/nonexistent", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    ...(input === undefined ? {} : { stdin: Buffer.from(input) }),
    stdout: "pipe", stderr: "pipe",
  });
  return { ok: r.success, status: r.exitCode, out: r.stdout.toString() };
};

/** Walk without following links; `skip` decides which directories are not entered. `repair` is for the private copy
 *  only: a directory the sandbox made unreadable is made readable again instead of hiding what is in it. */
export function walk(root: string, start: string, limit: number, skip: (rel: string, name: string) => boolean, visit: (rel: string, info: BigIntStats) => void, repair = false): void {
  let count = 0;
  const stack = [start];
  while (stack.length) {
    const dir = stack.pop()!;
    const full = dir ? join(root, dir) : root;
    if (repair) { const mode = lstatOrNull(full)?.mode; if (mode !== undefined && (mode & 0o700n) !== 0o700n) chmodSync(full, Number(mode & 0o777n) | 0o700); }
    for (const name of readdirSync(full)) {
      const rel = dir ? `${dir}/${name}` : name;
      const info = lstatOrNull(join(root, rel));
      if (!info) continue;
      if (++count > limit) throw new Error(`more than ${limit} files`);
      if (info.isDirectory()) { if (!skip(rel, name)) stack.push(rel); }
      else visit(rel, info);
    }
  }
}

export function listWorkspace(root: string, limits: CopyLimits = COPY_LIMITS): Listing {
  const inGit = git(root, ["rev-parse", "--is-inside-work-tree"]);
  const files: string[] = [];
  const readOnly: string[] = [];
  const skip = (rel: string, name: string): boolean => {
    if (name === ".git") return true;
    if (HEAVY_DIRECTORIES.has(name)) { readOnly.push(rel); return true; }
    return false;
  };
  if (inGit.ok && inGit.out.trim() === "true") {
    const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    if (!listed.ok) throw new Error("git could not list the workspace");
    for (const path of new Set(listed.out.split("\0").filter(Boolean))) {
      const info = lstatOrNull(join(root, path));
      if (!info) continue;
      // A submodule or an untracked nested repository is listed as its directory.
      if (info.isDirectory()) walk(root, path.replace(/\/$/, ""), limits.files, skip, (rel) => files.push(rel));
      else files.push(path);
      if (files.length > limits.files) throw new Error(`more than ${limits.files} files`);
    }
    const ignored = git(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
    for (const path of ignored.out.split("\0")) {
      if (path.endsWith("/") && HEAVY_DIRECTORIES.has(path.slice(0, -1).split("/").pop()!)) readOnly.push(path.slice(0, -1));
    }
    return { files, readOnly: [...new Set(readOnly)].slice(0, limits.readOnlyMounts), git: true };
  }
  walk(root, "", limits.files, skip, (rel) => files.push(rel));
  return { files, readOnly: readOnly.slice(0, limits.readOnlyMounts), git: false };
}

/** Which of these (new) paths the workspace's own ignore rules would hide. */
export function ignoredPaths(root: string, paths: readonly string[], inGit: boolean): Set<string> {
  if (!inGit) return new Set(paths.filter((p) => p.split("/").some((part) => HEAVY_DIRECTORIES.has(part))));
  if (paths.length === 0) return new Set();
  const r = git(root, ["check-ignore", "-z", "--stdin"], `${paths.join("\0")}\0`);
  if (r.status > 1) throw new Error("git could not check the ignore rules");
  return new Set(r.out.split("\0").filter(Boolean));
}

const CHUNK = Buffer.alloc(1 << 20);
/** Read a regular file without following a link, hashing it and optionally copying it. */
export function hashFile(path: string, into?: string, mode = 0o644): { sha: string; size: number } {
  const from = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let to: number | undefined;
  try {
    if (!fstatSync(from).isFile()) throw new Error(`${path} is not a regular file`);
    if (into) to = openSync(into, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    const hash = createHash("sha256");
    let size = 0;
    for (;;) {
      const n = readSync(from, CHUNK, 0, CHUNK.length, null);
      if (n <= 0) break;
      hash.update(CHUNK.subarray(0, n));
      for (let done = 0; to !== undefined && done < n; ) done += writeSync(to, CHUNK, done, n - done);
      size += n;
    }
    return { sha: hash.digest("hex"), size };
  } finally {
    closeSync(from);
    if (to !== undefined) closeSync(to);
  }
}

/** Make every parent of `rel` a real directory inside the copy, replacing whatever else is there. */
function ensureParents(dir: string, rel: string, seen: Set<string>): void {
  const parts = rel.split("/").slice(0, -1);
  let current = dir;
  for (const part of parts) {
    current = `${current}${sep}${part}`;
    if (seen.has(current)) continue;
    const info = lstatOrNull(current);
    if (info && !info.isDirectory()) unlinkSync(current);
    if (!info?.isDirectory()) mkdirSync(current);
    seen.add(current);
  }
}

export interface Synced {
  readonly snapshot: Snapshot;
  readonly listing: Listing;
  readonly copied: number;
}

/** Make the copy equal to the workspace now, reusing files neither side has touched since `previous`. */
export function syncCopy(root: string, dir: string, previous: Snapshot = {}, limits: CopyLimits = COPY_LIMITS): Synced {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const listing = listWorkspace(root, limits);
  const wanted = new Set(listing.files);
  const mounted = new Set(listing.readOnly);
  // First remove what the workspace does not have, including anything the sandbox created.
  const directories: string[] = [];
  walk(dir, "", Number.MAX_SAFE_INTEGER, (rel) => { directories.push(rel); return false; }, (rel) => { if (!wanted.has(rel)) unlinkSync(join(dir, rel)); }, true);
  const keep = new Set<string>();
  for (const rel of [...wanted, ...mounted]) { const parts = rel.split("/"); for (let i = 1; i <= parts.length; i++) keep.add(parts.slice(0, i).join("/")); }
  for (const rel of directories.sort((a, b) => b.length - a.length)) if (!keep.has(rel) || wanted.has(rel)) rmSync(join(dir, rel), { recursive: true, force: true });

  const snapshot: Snapshot = {};
  const seen = new Set<string>();
  let bytes = 0;
  let copied = 0;
  for (const rel of listing.files) {
    const from = join(root, rel);
    const to = join(dir, rel);
    const info = lstatOrNull(from);
    if (!info || (!info.isFile() && !info.isSymbolicLink())) continue;
    bytes += Number(info.size);
    if (bytes > limits.bytes) throw new Error(`more than ${limits.bytes} bytes of files`);
    const known = previous[rel];
    const there = lstatOrNull(to);
    if (known && there && known.source === stamp(info) && known.copy === stamp(there)) { snapshot[rel] = known; continue; }
    ensureParents(dir, rel, seen);
    if (there) rmSync(to, { recursive: true, force: true });
    copied++;
    if (info.isSymbolicLink()) {
      const target = readlinkSync(from);
      symlinkSync(target, to);
      snapshot[rel] = { type: "link", target, source: stamp(info), copy: stamp(lstatSync(to, { bigint: true })) };
    } else {
      const mode = Number(info.mode) & 0o777;
      const { sha, size } = hashFile(from, to, mode);
      chmodSync(to, mode);
      snapshot[rel] = { type: "file", mode, sha, size, source: stamp(info), copy: stamp(lstatSync(to, { bigint: true })) };
    }
  }
  // The read-only mount points must exist before the sandbox starts.
  for (const rel of listing.readOnly) {
    ensureParents(dir, `${rel}/x`, seen);
  }
  for (const rel of directories) { try { if (!keep.has(rel)) rmdirSync(join(dir, rel)); } catch { /* gone or in use */ } }
  return { snapshot, listing, copied };
}

export function snapshotDigest(snapshot: Snapshot): string {
  const hash = createHash("sha256");
  for (const rel of Object.keys(snapshot).sort()) {
    const e = snapshot[rel]!;
    hash.update(e.type === "file" ? `${rel}\0f\0${e.mode}\0${e.sha}\n` : `${rel}\0l\0${e.target}\n`);
  }
  return `sha256:${hash.digest("hex")}`;
}
