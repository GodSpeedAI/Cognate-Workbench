// The one thing besides model requests that leaves the sandbox: a patch. It is computed from the copy
// after the sandbox is dead, stored outside the copy, identified by a digest, and applied only to files
// that still equal the base it was made from.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, fsyncSync, mkdirSync, openSync, closeSync, readFileSync, readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { canonicalJson } from "../../../capabilities/containedLaunch.ts";
import { simpleDiff } from "../types.ts";
import { hashFile, ignoredPaths, lstatOrNull, snapshotDigest, stamp, walk, type Entry, type Snapshot } from "./copy.ts";

export interface PatchLimits { readonly scanned: number; readonly changes: number; readonly fileBytes: number; readonly totalBytes: number; readonly diffBytes: number }
export const PATCH_LIMITS: PatchLimits = { scanned: 200_000, changes: 2_000, fileBytes: 10 * 1024 * 1024, totalBytes: 50 * 1024 * 1024, diffBytes: 256 * 1024 };

export interface Change {
  readonly path: string;
  readonly op: "create" | "modify" | "delete";
  /** What the path is in the workspace now (the sandbox's base); null when it must not exist. */
  readonly before: Entry | null;
  readonly after: Entry | null;
  readonly binary: boolean;
}

export interface Patch {
  readonly version: 1;
  readonly id: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly root: string;
  readonly baseDigest: string;
  readonly patchDigest: string;
  readonly changes: readonly Change[];
  /** Changes the sandbox made that are never applied, with the reason. */
  readonly leftOut: readonly { readonly path: string; readonly reason: string }[];
}

export type PatchState = "proposed" | "applying" | "applied" | "conflict" | "refused";
export interface Journal { readonly state: PatchState; readonly detail?: string; readonly at: string }

export class PatchRefused extends Error {}

export const patchDigest = (p: Pick<Patch, "root" | "baseDigest" | "changes">): string =>
  `sha256:${createHash("sha256").update(canonicalJson({ root: p.root, baseDigest: p.baseDigest, changes: p.changes })).digest("hex")}`;

/** A path the patch may write: relative, normal, and never inside a `.git` directory. */
export function pathRefusal(path: string): string | undefined {
  if (!path || path.includes("\0") || isAbsolute(path) || posix.normalize(path) !== path || path === ".." || path.startsWith("../")) return "not a path inside the workspace";
  // Git reads these names case-insensitively on some file systems, and `git~1` is its short form.
  if (path.split("/").some((part) => /^(\.git[. ]*|git~1)$/i.test(part))) return "git's own files (hooks and config can run commands) are never changed";
  return undefined;
}

/** Follow a link inside the copy, one component at a time. It may not leave the copy by any route. */
export function linkStaysInside(copy: string, path: string): boolean {
  const pending = path.split("/");
  const at: string[] = [];
  for (let hops = 0; pending.length; ) {
    const part = pending.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!at.pop()) return false; continue; }
    const next = [...at, part];
    const info = lstatOrNull(join(copy, ...next));
    if (info?.isSymbolicLink()) {
      const target = readlinkSync(join(copy, ...next));
      if (isAbsolute(target) || ++hops > 40) return false;
      pending.unshift(...target.split("/"));
    } else at.push(part);
  }
  return at[0]?.toLowerCase() !== ".git";
}

const looksBinary = (path: string): boolean => readFileSync(path).subarray(0, 8000).includes(0);

export interface ComputeInput {
  readonly root: string;
  readonly copy: string;
  readonly snapshot: Snapshot;
  readonly readOnly: readonly string[];
  readonly git: boolean;
  /** Where patches are kept (outside the copy). */
  readonly store: string;
  readonly identity: { readonly runId: string; readonly sessionId: string; readonly workspaceId: string };
  readonly limits?: Partial<PatchLimits>;
}

/** Compare the copy with the snapshot and keep the difference. Undefined when nothing changed. */
export function computePatch(input: ComputeInput): { patch: Patch; diffs: ReadonlyMap<string, string> } | undefined {
  const limits = { ...PATCH_LIMITS, ...input.limits };
  const { copy, snapshot, root } = input;
  const mounted = new Set(input.readOnly);
  const present = new Set<string>();
  const found: { path: string; after: Entry }[] = [];
  const leftOut: { path: string; reason: string }[] = [];
  let total = 0;
  const tooLarge = (what: string): never => { throw new PatchRefused(`The agent's changes are too large to review (${what}). None of them were applied.`); };
  try {
    walk(copy, "", limits.scanned, (rel) => mounted.has(rel), (rel, info) => {
      present.add(rel);
      const known = snapshot[rel];
      if (known && known.copy === stamp(info)) return;
      const full = join(copy, rel);
      let after: Entry;
      if (info.isSymbolicLink()) after = { type: "link", target: readlinkSync(full) };
      else if (!info.isFile()) return void leftOut.push({ path: rel, reason: "not a regular file or link" });
      else {
        if (info.size > limits.fileBytes) return void leftOut.push({ path: rel, reason: `larger than ${limits.fileBytes} bytes` });
        total += Number(info.size);
        if (total > limits.totalBytes) tooLarge(`more than ${limits.totalBytes} bytes`);
        let read: { sha: string; size: number };
        try { read = hashFile(full); } catch { return void leftOut.push({ path: rel, reason: "not readable" }); }
        const { sha, size } = read;
        after = { type: "file", mode: Number(info.mode) & 0o777, sha, size };
      }
      if (known && sameEntry(known, after)) return;
      found.push({ path: rel, after });
      if (found.length > limits.changes) tooLarge(`more than ${limits.changes} files`);
    }, true);
  } catch (error) {
    if (error instanceof Error && /^more than \d+ files$/.test(error.message)) tooLarge(error.message);
    throw error;
  }
  const ignored = ignoredPaths(root, found.filter((f) => !snapshot[f.path]).map((f) => f.path), input.git);
  const changes: Change[] = [];
  const diffs = new Map<string, string>();
  const id = randomUUID();
  const dir = join(input.store, id);
  mkdirSync(join(dir, "blobs"), { recursive: true, mode: 0o700 });
  let diffLeft = limits.diffBytes;
  const describe = (path: string, before: string, after: string): void => {
    if (diffLeft <= 0 || before.length + after.length > 200_000) return void diffs.set(path, `--- ${path}\n+++ ${path}\n@@\n (too large to show)`);
    const text = simpleDiff(path, before, after);
    diffLeft -= text.length;
    diffs.set(path, text);
  };
  /** The base text, read from the real workspace only while it still equals the base. */
  const baseText = (path: string, before: Entry | null): string => {
    if (before?.type !== "file" || before.size > 200_000) return "";
    try { return hashFile(join(root, path)).sha === before.sha ? readFileSync(join(root, path), "utf8") : ""; } catch { return ""; }
  };
  const entryOf = (path: string): Entry | null => {
    const known = snapshot[path];
    if (!known) return null;
    return known.type === "file" ? { type: "file", mode: known.mode, sha: known.sha, size: known.size } : { type: "link", target: known.target };
  };
  for (const { path, after } of found) {
    const before = entryOf(path);
    const reason = pathRefusal(path)
      ?? (ignored.has(path) ? "ignored by the workspace's ignore rules" : undefined)
      ?? (after.type === "link" && (isAbsolute(after.target) || !linkStaysInside(copy, path)) ? "a link that leads out of the workspace" : undefined);
    if (reason) { leftOut.push({ path, reason }); continue; }
    let binary = false;
    if (after.type === "file") {
      const blob = join(dir, "blobs", after.sha);
      if (!lstatOrNull(blob)) { try { hashFile(join(copy, path), blob, 0o600); } catch { /* same content twice */ } }
      binary = looksBinary(blob);
      if (!binary) describe(path, baseText(path, before), readFileSync(blob, "utf8"));
    } else describe(path, before?.type === "link" ? before.target : "", after.target);
    changes.push({ path, op: before ? "modify" : "create", before, after, binary });
  }
  for (const path of Object.keys(snapshot)) {
    if (present.has(path)) continue;
    const reason = pathRefusal(path);
    if (reason) { leftOut.push({ path, reason }); continue; }
    const before = entryOf(path)!;
    changes.push({ path, op: "delete", before, after: null, binary: false });
    if (changes.length > limits.changes) tooLarge(`more than ${limits.changes} files`);
    describe(path, baseText(path, before), "");
  }
  if (changes.length === 0 && leftOut.length === 0) return undefined;
  changes.sort((a, b) => a.path.localeCompare(b.path));
  const body = { root, baseDigest: snapshotDigest(snapshot), changes };
  const patch: Patch = { version: 1, id, ...input.identity, ...body, patchDigest: patchDigest(body), leftOut: leftOut.slice(0, 100) };
  writeFileSync(join(dir, "patch.json"), JSON.stringify(patch), { mode: 0o600 });
  writeFileSync(join(dir, "diffs.json"), JSON.stringify(Object.fromEntries(diffs)), { mode: 0o600 });
  writeJournal(dir, "proposed");
  return { patch, diffs };
}

const sameEntry = (a: Entry, b: Entry): boolean =>
  a.type === "link" ? b.type === "link" && a.target === b.target : b.type === "file" && a.sha === b.sha && a.mode === b.mode;

export function writeJournal(dir: string, state: PatchState, detail?: string): void {
  const path = join(dir, "journal.json");
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify({ state, ...(detail ? { detail } : {}), at: new Date().toISOString() } satisfies Journal), { mode: 0o600 });
  const fd = openSync(temp, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
}

export const readJournal = (dir: string): Journal => JSON.parse(readFileSync(join(dir, "journal.json"), "utf8")) as Journal;

export function loadPatch(dir: string): Patch {
  const patch = JSON.parse(readFileSync(join(dir, "patch.json"), "utf8")) as Patch;
  if (patch.patchDigest !== patchDigest(patch)) throw new PatchRefused("The stored change set no longer matches its digest.");
  return patch;
}

/** What the workspace holds at `path` now. "other" is anything a patch cannot have expected. */
function current(root: string, path: string): Entry | null | "other" {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const info = lstatOrNull(join(root, ...parts.slice(0, i)));
    if (!info) return null;
    if (!info.isDirectory()) return "other";
  }
  const full = join(root, path);
  const info = lstatOrNull(full);
  if (!info) return null;
  if (info.isSymbolicLink()) return { type: "link", target: readlinkSync(full) };
  if (!info.isFile()) return "other";
  const { sha, size } = hashFile(full);
  return { type: "file", mode: Number(info.mode) & 0o777, sha, size };
}

const equals = (now: Entry | null | "other", expected: Entry | null): boolean =>
  now !== "other" && (now === null || expected === null ? now === expected : sameEntry(expected, now));

/** Paths the patch cannot be applied to because the workspace is no longer what the sandbox saw. */
export function conflicts(patch: Patch): string[] {
  const deleted = new Set(patch.changes.filter((c) => c.op === "delete").map((c) => c.path));
  return patch.changes.filter((change) => {
    const parts = change.path.split("/");
    // A file the patch deletes may be making way for a directory, and the reverse.
    if (change.before === null && parts.some((_, i) => i > 0 && deleted.has(parts.slice(0, i).join("/")))) return false;
    const info = lstatOrNull(join(patch.root, change.path));
    if (change.before === null && info?.isDirectory()) return ![...deleted].some((p) => p.startsWith(`${change.path}/`));
    return !equals(current(patch.root, change.path), change.before);
  }).map((c) => c.path);
}

/** After an interrupted apply: compare the files with both digests. Never writes. */
export function reconcile(patch: Patch): "applied" | "not applied" | "partly applied" {
  if (patch.changes.every((c) => equals(current(patch.root, c.path), c.after))) return "applied";
  if (patch.changes.every((c) => equals(current(patch.root, c.path), c.before))) return "not applied";
  return "partly applied";
}

/** Create the parents of `path` one level at a time, refusing to go through anything but a real directory. */
function parents(root: string, path: string): void {
  let at = root;
  for (const part of path.split("/").slice(0, -1)) {
    at = join(at, part);
    const info = lstatOrNull(at);
    if (!info) mkdirSync(at);
    else if (!info.isDirectory()) throw new PatchRefused(`${path} would be written through a link or a file.`);
  }
}

/** Apply a patch whose conflicts were checked. The caller journals around this. */
export function applyPatch(dir: string, patch: Patch): void {
  const { root, changes } = patch;
  for (const change of changes) {
    const refused = pathRefusal(change.path);
    if (refused) throw new PatchRefused(`${change.path}: ${refused}`);
    if (change.after?.type === "file" && hashFile(join(dir, "blobs", change.after.sha)).sha !== change.after.sha) throw new PatchRefused("The stored content no longer matches its digest.");
  }
  const deletes = changes.filter((c) => c.op === "delete").sort((a, b) => b.path.length - a.path.length);
  for (const { path } of deletes) {
    parents(root, path);
    unlinkSync(join(root, path));
    const parts = path.split("/");
    for (let i = parts.length - 1; i > 0; i--) {
      try { rmdirSync(join(root, ...parts.slice(0, i))); } catch { break; }
    }
  }
  for (const change of changes) {
    if (!change.after) continue;
    parents(root, change.path);
    const target = join(root, change.path);
    const temp = join(target, "..", `.wb-patch-${randomUUID()}`);
    try {
      if (change.after.type === "link") symlinkSync(change.after.target, temp);
      else {
        copyFileSync(join(dir, "blobs", change.after.sha), temp, constants.COPYFILE_EXCL);
        chmodSync(temp, change.after.mode);
      }
      renameSync(temp, target);
    } finally {
      if (lstatOrNull(temp)) unlinkSync(temp);
    }
  }
  // A link is only safe for where it points in the tree that now exists.
  for (const change of changes) {
    if (change.after?.type === "link" && !linkStaysInside(root, change.path)) {
      unlinkSync(join(root, change.path));
      throw new PatchRefused(`${change.path} would lead out of the workspace.`);
    }
  }
}
