// The private copy the sandbox works on. A real copy, not an overlay: the patch is judged against a
// snapshot, and an overlay over a workspace that keeps changing has no stable base. Symlinks are copied
// as links and never followed. What any repository in the workspace ignores is left out, and so is every
// file whose name suggests a secret, ignored or not. Ignored dependency folders are mounted read-only
// instead, with their secret-looking files hidden. `.git` is never copied.
import { createHash } from "node:crypto";
import { closeSync, fchmodSync, fstatSync, read, readSync, write, writeSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Dir, Parents, Slice, segments, textOf, TooMany, walk } from "./beneath.ts";
import { RECOVERY_IN_TREE } from "./names.ts";

export const HEAVY_DIRECTORIES = new Set(["node_modules", "target", ".venv", "venv", "vendor", "__pycache__", ".next", ".gradle"]);

export interface CopyLimits { readonly files: number; readonly bytes: number; readonly readOnlyMounts: number; readonly scanned: number; readonly masks: number }
export const COPY_LIMITS: CopyLimits = { files: 100_000, bytes: 4 * 1024 ** 3, readOnlyMounts: 64, scanned: 300_000, masks: 500 };

/** As git sees a file: content and whether its owner may run it. A link is the bytes of its target. */
export type Entry =
  | { readonly type: "file"; readonly executable: boolean; readonly sha: string; readonly size: number }
  | { readonly type: "link"; readonly bytes: string };

export const runnable = (mode: number): boolean => (mode & 0o100) !== 0;

/** An entry plus what proves neither side changed since it was copied (ctime cannot be set by a process). */
export type Tracked = Entry & { readonly source: string; readonly copy: string };
export type Snapshot = Record<string, Tracked>;

export interface Mask { readonly path: string; readonly kind: "file" | "directory" }

export interface Listing {
  readonly files: readonly string[];
  /** Ignored dependency folders, workspace-relative; mounted read-only. */
  readonly readOnly: readonly string[];
  /** Files left out of the copy because their names suggest a secret. */
  readonly withheld: readonly string[];
  /** Left out because their names are not valid text; spelled only closely enough to show. */
  readonly unnamed: readonly string[];
  /** Where git's ignore rules apply: "" for the workspace, then submodules and nested repositories. */
  readonly repositories: readonly string[];
}

export const stamp = (s: BigIntStats): string => `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode}`;

const SECRET_NAMES = [/^\.env(\..*)?$/, /\.(pem|key|p12|pfx)$/, /^id_(rsa|ed25519)/, /^credentials(.*\.(json|toml))?$/, /^\.(npmrc|yarnrc|yarnrc\.yml|netrc|pypirc|git-credentials)$/];
/** The Changes tab's rule for a name that suggests a secret, plus the package-manager credential files. */
export const maySecret = (name: string): boolean => {
  const lower = name.toLowerCase();
  return !/\.(example|sample|template)$/.test(lower) && SECRET_NAMES.some((pattern) => pattern.test(lower));
};

export async function git(cwd: string, args: readonly string[], input?: string, signal?: AbortSignal): Promise<{ status: number; out: string; raw: Buffer }> {
  const child = Bun.spawn(["git", "-C", cwd, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotepath=false", ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/nonexistent", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "ignore",
    ...(signal ? { signal } : {}),
  });
  const [bytes, status] = await Promise.all([new Response(child.stdout as ReadableStream).arrayBuffer(), child.exited]);
  signal?.throwIfAborted();
  const raw = Buffer.from(bytes);
  return { status, raw, out: raw.toString("utf8") };
}

/** The NUL-separated names git printed: those that are text, and the rest spelled for showing. */
function names(raw: Buffer): { text: string[]; unnamed: string[] } {
  const text: string[] = [];
  const unnamed: string[] = [];
  for (let start = 0, end = raw.indexOf(0); end >= 0; start = end + 1, end = raw.indexOf(0, start)) {
    const part = raw.subarray(start, end);
    if (!part.length) continue;
    const name = textOf(part);
    if (name === undefined) unnamed.push(part.toString("utf8"));
    else text.push(name);
  }
  return { text, unnamed };
}

export async function listWorkspace(rootPath: string, root: Dir, slice: Slice, limits: CopyLimits = COPY_LIMITS, signal?: AbortSignal): Promise<Listing> {
  const files = new Set<string>();
  const readOnly = new Set<string>();
  const repositories: string[] = [];
  const withheld = new Set<string>();
  const unnamed = new Set<string>();
  const add = (path: string): void => {
    const parts = segments(path);
    if (parts.includes(RECOVERY_IN_TREE)) return;
    if (maySecret(parts[parts.length - 1]!)) return void withheld.add(path);
    files.add(path);
    if (files.size > limits.files) throw new Error(`more than ${limits.files} files`);
  };

  const repository = async (prefix: string): Promise<void> => {
    repositories.push(prefix);
    const cwd = join(rootPath, prefix);
    const listed = await git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], undefined, signal);
    if (listed.status !== 0) throw new Error(`git could not list ${prefix || "the workspace"}`);
    const under = (name: string): string => prefix ? `${prefix}/${name}` : name;
    const tracked = names(listed.raw);
    for (const name of tracked.unnamed) unnamed.add(under(name));
    const parents = new Parents(root);
    for (const name of new Set(tracked.text)) {
      await slice.pause();
      const path = prefix ? `${prefix}/${name.replace(/\/$/, "")}` : name.replace(/\/$/, "");
      const info = parents.info(path);
      if (!info) continue;
      if (!info.isDirectory()) { add(path); continue; }
      // A submodule or an untracked nested repository: its own ignore rules decide. Any other directory
      // here replaced a tracked file, and what is in it is listed by name.
      const inside = root.down(segments(path));
      if (!inside) continue;
      try { if (inside.lstat(".git")) await repository(path); }
      finally { inside.close(); }
    }
    parents.close();
    const ignored = await git(cwd, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], undefined, signal);
    const skipped = names(ignored.raw);
    // An ignored file is left out anyway; a dependency folder under such a name would have been mounted.
    for (const name of skipped.unnamed) if (name.endsWith("/") && HEAVY_DIRECTORIES.has(name.slice(0, -1).split("/").pop()!)) unnamed.add(under(name.slice(0, -1)));
    for (const name of skipped.text) {
      if (!name.endsWith("/") || !HEAVY_DIRECTORIES.has(name.slice(0, -1).split("/").pop()!)) continue;
      readOnly.add(prefix ? `${prefix}/${name.slice(0, -1)}` : name.slice(0, -1));
    }
  };

  const inGit = await git(rootPath, ["rev-parse", "--is-inside-work-tree"], undefined, signal);
  if (inGit.status === 0 && inGit.out.trim() === "true") await repository("");
  else {
    const nested: string[] = [];
    await walk(root, slice, {
      limit: limits.scanned,
      file: ({ path }) => add(path),
      odd: (path) => void unnamed.add(path),
      enter: ({ path, name, parent }) => {
        if (name === ".git" || name === RECOVERY_IN_TREE) return false;
        if (HEAVY_DIRECTORIES.has(name)) { readOnly.add(path); return false; }
        const inside = parent.dir(name);
        const repo = Boolean(inside?.lstat(".git"));
        inside?.close();
        if (repo) nested.push(path);
        return !repo;
      },
    });
    for (const path of nested) await repository(path);
  }

  return { files: [...files], readOnly: [...readOnly].slice(0, limits.readOnlyMounts), withheld: [...withheld].sort(), unnamed: [...unnamed].sort(), repositories };
}

/** What to hide inside the dependency folders about to be mounted, read through the descriptors that will
 *  be mounted. A folder that cannot be checked completely is not shown at all. */
export async function maskFolders(folders: readonly { readonly path: string; readonly dir: Dir }[], slice: Slice, limits: CopyLimits = COPY_LIMITS, signal?: AbortSignal): Promise<{ mounted: string[]; masks: Mask[] }> {
  const masks: Mask[] = [];
  const mounted: string[] = [];
  let scanned = 0;
  for (const { path, dir } of folders) {
    const found: Mask[] = [];
    try {
      await walk(dir, slice, {
        limit: limits.scanned,
        file: ({ path: rel, name, info }) => {
          scanned++;
          // A link needs no mask: what it points to is masked where it is, or is not in the sandbox.
          if (!info.isSymbolicLink() && (name === ".git" || maySecret(name))) found.push({ path: `${path}/${rel}`, kind: "file" });
        },
        enter: ({ path: rel, name }) => {
          scanned++;
          if (name !== ".git") return true;
          found.push({ path: `${path}/${rel}`, kind: "directory" });
          return false;
        },
        // Masks are named as text, so what is under such a name cannot be hidden: the folder is not shown.
        odd: () => { throw new Error("a name that is not valid text"); },
      });
    } catch { signal?.throwIfAborted(); continue; }
    if (scanned > limits.scanned || masks.length + found.length > limits.masks) continue;
    mounted.push(path);
    masks.push(...found);
  }
  return { mounted, masks };
}

const CHUNK_BYTES = 1 << 20;
/** Below this a read is served from the cache faster than a hand-over to another thread. */
const SMALL_BYTES = 64 * 1024;
// Large content moves on the runtime's file threads: a full disk queue must not hold the server.
const readChunk = promisify(read);
const writeChunk = promisify(write);
/** Read an open file to its end, hashing it and optionally writing it to `into`. */
export async function digestFile(from: number, slice: Slice, into?: number): Promise<{ sha: string; size: number }> {
  // Sized to the file: a fixed megabyte for each of a hundred thousand small files is mostly garbage.
  const expected = fstatSync(from).size;
  const small = expected < SMALL_BYTES;
  const chunk = Buffer.allocUnsafe(small ? SMALL_BYTES : CHUNK_BYTES);
  const hash = createHash("sha256");
  let size = 0;
  for (;;) {
    await slice.pause();
    // One byte past the size it had is enough to see that it grew; a file being appended to has no end.
    const room = Math.min(chunk.length, expected + 1 - size);
    const n = room <= 0 ? 0 : small ? readSync(from, chunk, 0, room, size) : (await readChunk(from, chunk, 0, room, size)).bytesRead;
    if (n <= 0) return { sha: hash.digest("hex"), size };
    hash.update(chunk.subarray(0, n));
    for (let done = 0; into !== undefined && done < n; ) done += small ? writeSync(into, chunk, done, n - done) : (await writeChunk(into, chunk, done, n - done, null)).bytesWritten;
    size += n;
  }
}

/** The content of a regular file of at most `max` bytes, without ever waiting on it. */
export function readAt(dir: Dir, name: string, max: number): Buffer | undefined {
  const fd = dir.openFile(name);
  try {
    const content = Buffer.allocUnsafe(Math.min(fstatSync(fd).size, max) + 1);
    let size = 0;
    for (let n = 1; n > 0 && size < content.length; size += n) n = readSync(fd, content, size, content.length - size, size);
    return size < content.length ? content.subarray(0, size) : undefined;
  } finally { closeSync(fd); }
}

/** Hash `name` in `dir`; with `into`, also copy it there under `as`, exclusively. */
export async function hashAt(dir: Dir, name: string, slice: Slice, into?: { readonly dir: Dir; readonly as: string; readonly mode: number }): Promise<{ sha: string; size: number; mode: number }> {
  const from = dir.openFile(name);
  let to: number | undefined;
  try {
    const mode = fstatSync(from).mode & 0o777;
    if (into) to = into.dir.createFile(into.as, into.mode);
    const read = await digestFile(from, slice, to);
    if (into && to !== undefined) fchmodSync(to, into.mode);
    return { ...read, mode };
  } finally {
    closeSync(from);
    if (to !== undefined) closeSync(to);
  }
}

export interface Synced {
  readonly snapshot: Snapshot;
  readonly listing: Listing;
  readonly copied: number;
}

/** Make the copy equal to the workspace now, reusing files neither side has touched since `previous`. */
export async function syncCopy(rootPath: string, copyPath: string, previous: Snapshot = {}, limits: CopyLimits = COPY_LIMITS, signal?: AbortSignal): Promise<Synced> {
  const slice = new Slice(signal);
  const root = Dir.root(rootPath);
  let copy: Dir | undefined;
  let sources: Parents | undefined;
  let targets: Parents | undefined;
  try {
    copy = Dir.root(copyPath);
    const listing = await listWorkspace(rootPath, root, slice, limits, signal);
    // Only what is really there now: a tracked path under a linked parent is not that file.
    const present: string[] = [];
    const listed = new Parents(root);
    try {
      for (const path of listing.files) {
        await slice.pause();
        const info = listed.info(path);
        if (info && (info.isFile() || info.isSymbolicLink())) present.push(path);
      }
    } finally { listed.close(); }
    const wanted = new Set(present);
    const keep = new Set<string>();
    for (const path of [...present.map((p) => p.slice(0, Math.max(p.lastIndexOf("/"), 0))), ...listing.readOnly]) {
      const parts = segments(path);
      for (let i = 1; path && i <= parts.length; i++) keep.add(parts.slice(0, i).join("/"));
    }
    // First remove what the workspace does not have, including anything the sandbox created.
    try {
      await walk(copy, slice, {
        repair: true,
        limit: limits.scanned,
        file: ({ path, name, parent }) => { if (!wanted.has(path)) parent.unlink(name); },
        left: ({ path, name, parent }) => { if (!keep.has(path)) parent.rmdir(name); },
        // Only the sandbox can have made such a name in the copy.
        odd: (_path, parent, raw) => parent.removeRaw(raw, slice),
      });
    } catch (error) {
      // More than a workspace can have: the sandbox filled it, and it is made again from nothing.
      if (!(error instanceof TooMany)) throw error;
      await copy.empty(slice);
      previous = {};
    }

    const snapshot: Snapshot = {};
    let bytes = 0;
    let copied = 0;
    sources = new Parents(root);
    targets = new Parents(copy, true);
    for (const path of present) {
      await slice.pause();
      const parts = segments(path);
      const name = parts.pop()!;
      const from = sources.at(parts);
      if (!from) continue;
      const info = from.lstat(name);
      if (!info || (!info.isFile() && !info.isSymbolicLink())) continue;
      bytes += Number(info.size);
      if (bytes > limits.bytes) throw new Error(`more than ${limits.bytes} bytes of files`);
      const to = targets.at(parts);
      if (!to) throw new Error(`the sandbox copy cannot hold ${path}`);
      const known = previous[path];
      const there = to.lstat(name);
      if (known && there && known.source === stamp(info) && known.copy === stamp(there)) { snapshot[path] = known; continue; }
      if (there) to.unlink(name);
      copied++;
      if (info.isSymbolicLink()) {
        const bytes = from.linkBytes(name);
        to.symlink(Buffer.from(bytes, "base64"), name);
        snapshot[path] = { type: "link", bytes, source: stamp(info), copy: stamp(to.lstat(name)!) };
      } else {
        const mode = Number(info.mode) & 0o777;
        const { sha, size } = await hashAt(from, name, slice, { dir: to, as: name, mode });
        snapshot[path] = { type: "file", executable: runnable(mode), sha, size, source: stamp(info), copy: stamp(to.lstat(name)!) };
      }
    }
    // The mount points must exist before the sandbox starts.
    for (const path of listing.readOnly) copy.down(segments(path), true)?.close();
    return { snapshot, listing, copied };
  } finally {
    sources?.close();
    targets?.close();
    root.close();
    copy?.close();
  }
}

export function snapshotDigest(snapshot: Snapshot): string {
  const hash = createHash("sha256");
  for (const rel of Object.keys(snapshot).sort()) {
    const e = snapshot[rel]!;
    hash.update(e.type === "file" ? `${rel}\0f\0${e.executable ? "x" : "-"}\0${e.sha}\n` : `${rel}\0l\0${e.bytes}\n`);
  }
  return `sha256:${hash.digest("hex")}`;
}
