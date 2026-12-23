// The one thing besides model requests that leaves the sandbox: a patch. It is computed from the copy
// after the sandbox is dead, stored outside the copy and identified by a digest. apply.ts puts it in
// the workspace.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { canonicalJson } from "../../../capabilities/containedLaunch.ts";
import { simpleDiff, type HarnessEvent } from "../types.ts";
import { Dir, Slice, segments, TooMany, walk } from "./beneath.ts";
import { RECOVERY_IN_TREE } from "./names.ts";
import { git, HEAVY_DIRECTORIES, hashAt, readAt, runnable, snapshotDigest, stamp, type Entry, type Snapshot } from "./copy.ts";

export interface PatchLimits { readonly scanned: number; readonly changes: number; readonly fileBytes: number; readonly totalBytes: number; readonly diffBytes: number }
export const PATCH_LIMITS: PatchLimits = { scanned: 200_000, changes: 2_000, fileBytes: 10 * 1024 * 1024, totalBytes: 50 * 1024 * 1024, diffBytes: 256 * 1024 };

export interface Change {
  readonly path: string;
  readonly op: "create" | "modify" | "delete";
  /** What the path is in the workspace now (the sandbox's base); null when it must not exist. */
  readonly before: Entry | null;
  readonly after: Entry | null;
  readonly binary: boolean;
  /** The special bits the file in the workspace has and a written one does not get. */
  readonly drops?: string | undefined;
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

/** "interrupted": a crashed apply that has been cleaned up; it is only reported from then on. */
export type PatchState = "proposed" | "applying" | "applied" | "conflict" | "refused" | "interrupted";
export interface Journal { readonly state: PatchState; readonly detail?: string; readonly at: string }

export class PatchRefused extends Error {}

export const patchDigest = (p: Pick<Patch, "root" | "baseDigest" | "changes">): string =>
  `sha256:${createHash("sha256").update(canonicalJson({ root: p.root, baseDigest: p.baseDigest, changes: p.changes })).digest("hex")}`;

/** A path the patch may write: relative, normal, and never inside a `.git` directory. */
export function pathRefusal(path: string): string | undefined {
  if (!path || path.includes("\0") || isAbsolute(path) || posix.normalize(path) !== path || path === ".." || path.startsWith("../")) return "not a path inside the workspace";
  // Git reads these names case-insensitively on some file systems, and `git~1` is its short form.
  if (path.split("/").some((part) => /^(\.git[. ]*|git~1)$/i.test(part))) return "git's own files (hooks and config can run commands) are never changed";
  if (path.split("/").some((part) => part.toLowerCase() === RECOVERY_IN_TREE)) return "Workbench's recovery folder is never changed";
  return undefined;
}

/** A link's target as text, for showing it. Never for comparing. */
const linkText = (bytes: string): string => Buffer.from(bytes, "base64").toString("utf8");

/** What a change does to a file's permissions, said in words; nothing when it changes none. */
export function modeNote(change: Pick<Change, "before" | "after" | "drops">): string | undefined {
  if (change.after?.type !== "file") return undefined;
  const was = change.before?.type === "file" && change.before.executable;
  const run = was === change.after.executable ? undefined : change.after.executable ? "becomes executable" : "no longer executable";
  return [run, change.drops ? `loses ${change.drops}` : undefined].filter(Boolean).join(", ") || undefined;
}

/** The special bits of a file, by name: no written file keeps them. */
const specialBits = (mode: number): string | undefined =>
  [[0o4000, "set-user-id"], [0o2000, "set-group-id"], [0o1000, "sticky"]].flatMap(([bit, name]) => mode & (bit as number) ? [name] : []).join(" and ") || undefined;

export interface NewLink { readonly path: string; readonly target: string; readonly created: boolean }

/** The links a change set would create or point elsewhere. Where a link leads depends on everything it
 *  passes through, now and later, so none is published: a set that has one is refused as a whole. */
export const newLinks = (changes: readonly Change[]): NewLink[] =>
  changes.flatMap((c) => c.after?.type === "link" ? [{ path: c.path, target: linkText(c.after.bytes), created: c.before?.type !== "link" }] : []);

export function linkRefusal(agent: string, links: readonly NewLink[]): string {
  const wanted = links.slice(0, 10).map((l) => l.created ? `create the link \`${l.path} -> ${l.target}\`` : `change the link \`${l.path}\` to \`${l.path} -> ${l.target}\``);
  const more = links.length > 10 ? `, and ${links.length - 10} more links` : "";
  return `${agent} wants to ${wanted.join(" and ")}${more}. Workbench does not apply links; ${links.length === 1 ? "create it" : "create them"} yourself if you want ${links.length === 1 ? "it" : "them"}, then ask again.`;
}

/** Which of these (new) paths the ignore rules of the repository holding them would hide. */
export async function ignoredPaths(root: string, paths: readonly string[], repositories: readonly string[], signal?: AbortSignal): Promise<Set<string>> {
  const out = new Set<string>();
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const repository = repositories.filter((r) => r === "" || path.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
    if (repository === undefined) { if (segments(path).some((part) => HEAVY_DIRECTORIES.has(part))) out.add(path); continue; }
    groups.set(repository, [...(groups.get(repository) ?? []), path]);
  }
  for (const [prefix, group] of groups) {
    const skip = prefix ? prefix.length + 1 : 0;
    const r = await git(join(root, prefix), ["check-ignore", "-z", "--stdin"], `${group.map((p) => p.slice(skip)).join("\0")}\0`, signal);
    if (r.status > 1) throw new Error("git could not check the ignore rules");
    for (const name of r.out.split("\0").filter(Boolean)) out.add(prefix ? `${prefix}/${name}` : name);
  }
  return out;
}

const looksBinary = (fd: number): boolean => {
  const head = Buffer.alloc(8000);
  return head.subarray(0, readSync(fd, head, 0, head.length, 0)).includes(0);
};

export interface ComputeInput {
  readonly root: string;
  readonly copy: string;
  readonly snapshot: Snapshot;
  readonly readOnly: readonly string[];
  readonly repositories: readonly string[];
  /** Files the sandbox was not shown; it does not get to replace them. */
  readonly withheld?: readonly string[];
  /** Where patches are kept (outside the copy). */
  readonly store: string;
  readonly identity: { readonly runId: string; readonly sessionId: string; readonly workspaceId: string };
  readonly limits?: Partial<PatchLimits>;
  readonly signal?: AbortSignal | undefined;
}

/** Compare the copy with the snapshot and keep the difference. Undefined when nothing changed. */
export async function computePatch(input: ComputeInput): Promise<{ patch: Patch; diffs: ReadonlyMap<string, string> } | undefined> {
  const limits = { ...PATCH_LIMITS, ...input.limits };
  const { snapshot, root } = input;
  const slice = new Slice(input.signal);
  const withheld = new Set(input.withheld);
  const mounted = new Set(input.readOnly);
  const present = new Set<string>();
  const found: { path: string; after: Entry }[] = [];
  const leftOut: { path: string; reason: string }[] = [];
  let total = 0;
  const tooLarge = (what: string): never => { throw new PatchRefused(`The agent's changes are too large to review (${what}). None of them were applied.`); };

  const copy = Dir.root(input.copy);
  const real = Dir.root(root);
  try {
    await walk(copy, slice, {
      repair: true,
      limit: limits.scanned,
      enter: ({ path }) => !mounted.has(path),
      odd: (path) => { leftOut.push({ path, reason: "its name is not valid text, so it is never changed" }); },
      file: async ({ path, name, info, parent }) => {
        present.add(path);
        const known = snapshot[path];
        if (known && known.copy === stamp(info)) return;
        let after: Entry;
        if (info.isSymbolicLink()) after = { type: "link", bytes: parent.linkBytes(name) };
        else if (!info.isFile()) return void leftOut.push({ path, reason: "not a regular file or link" });
        else {
          if (info.size > limits.fileBytes) return void leftOut.push({ path, reason: `larger than ${limits.fileBytes} bytes` });
          total += Number(info.size);
          if (total > limits.totalBytes) tooLarge(`more than ${limits.totalBytes} bytes`);
          let read: { sha: string; size: number; mode: number };
          try { read = await hashAt(parent, name, slice); }
          catch (error) { input.signal?.throwIfAborted(); void error; return void leftOut.push({ path, reason: "not readable" }); }
          after = { type: "file", executable: runnable(Number(info.mode)), sha: read.sha, size: read.size };
        }
        if (known && sameEntry(known, after)) return;
        found.push({ path, after });
        if (found.length > limits.changes) tooLarge(`more than ${limits.changes} files`);
      },
    }).catch((error: unknown) => { if (error instanceof TooMany) tooLarge(`more than ${limits.scanned} files`); throw error; });

    const ignored = await ignoredPaths(root, found.filter((f) => !snapshot[f.path]).map((f) => f.path), input.repositories, input.signal);
    const changes: Change[] = [];
    const diffs = new Map<string, string>();
    const id = randomUUID();
    const dir = join(input.store, id);
    mkdirSync(join(dir, "blobs"), { recursive: true, mode: 0o700 });
    const blobs = Dir.root(join(dir, "blobs"));
    let diffLeft = limits.diffBytes;
    const describe = (path: string, before: string, after: string): void => {
      if (diffLeft <= 0 || before.length + after.length > 200_000) return void diffs.set(path, `--- ${path}\n+++ ${path}\n@@\n (too large to show)`);
      const text = simpleDiff(path, before, after);
      diffLeft -= text.length;
      diffs.set(path, text);
    };
    /** The base text, read from the real workspace only while it still equals the base. */
    const baseText = (path: string, before: Entry | null): string => {
      if (!before) return "";
      if (before.type === "link") return linkText(before.bytes); // a link that becomes a file is shown as what it was
      // What cannot be shown must not look like an empty file: it counts as too large to show.
      const notShown = " ".repeat(200_001);
      if (before.size > 200_000) return notShown;
      return real.within(path, (parent, name) => {
        try {
          const text = readAt(parent, name, 200_000);
          return text && createHash("sha256").update(text).digest("hex") === before.sha ? text.toString("utf8") : before.size === 0 ? "" : notShown;
        } catch { return notShown; }
      }, notShown);
    };
    const entryOf = (path: string): Entry | null => {
      const known = snapshot[path];
      if (!known) return null;
      return known.type === "file" ? { type: "file", executable: known.executable, sha: known.sha, size: known.size } : { type: "link", bytes: known.bytes };
    };
    try {
      for (const { path, after } of found) {
        await slice.pause();
        const before = entryOf(path);
        const reason = pathRefusal(path)
          ?? (withheld.has(path) ? "not shown to the agent because its name suggests a secret, so it is never changed" : undefined)
          ?? (ignored.has(path) ? "ignored by the workspace's ignore rules" : undefined);
        if (reason) { leftOut.push({ path, reason }); continue; }
        let binary = false;
        if (after.type === "file") {
          // The same content twice is stored once.
          if (!blobs.lstat(after.sha)) {
            const parts = segments(path);
            const name = parts.pop()!;
            const from = copy.down(parts)!;
            try { await hashAt(from, name, slice, { dir: blobs, as: after.sha, mode: 0o600 }); }
            finally { from.close(); }
          }
          const fd = blobs.openFile(after.sha);
          try {
            binary = looksBinary(fd);
            if (!binary) describe(path, baseText(path, before), after.size > 200_000 ? " ".repeat(200_001) : readFileSync(fd, "utf8"));
          } finally { closeSync(fd); }
        } else describe(path, before?.type === "link" ? linkText(before.bytes) : "", linkText(after.bytes));
        const drops = before?.type === "file" && after.type === "file" ? real.within(path, (parent, name) => specialBits(Number(parent.lstat(name)?.mode ?? 0n)), undefined) : undefined;
        changes.push({ path, op: before ? "modify" : "create", before, after, binary, ...(drops ? { drops } : {}) });
      }
    } finally { blobs.close(); }
    for (const path of Object.keys(snapshot)) {
      await slice.pause();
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
    const links = newLinks(changes);
    if (links.length) writeJournal(dir, "refused", linkRefusal("The agent", links));
    else writeJournal(dir, "proposed");
    return { patch, diffs };
  } finally {
    copy.close();
    real.close();
  }
}

export const sameEntry = (a: Entry, b: Entry): boolean =>
  a.type === "link" ? b.type === "link" && a.bytes === b.bytes : b.type === "file" && a.sha === b.sha && a.executable === b.executable;

/** Write a file of the patch store so that it is either the old or the new one after a crash. */
export function writeDurably(path: string, value: unknown): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  const fd = openSync(temp, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
}

export function writeJournal(dir: string, state: PatchState, detail?: string): void {
  writeDurably(join(dir, "journal.json"), { state, ...(detail ? { detail } : {}), at: new Date().toISOString() } satisfies Journal);
}

export const readJournal = (dir: string): Journal => JSON.parse(readFileSync(join(dir, "journal.json"), "utf8")) as Journal;

export function loadPatch(dir: string): Patch {
  const patch = JSON.parse(readFileSync(join(dir, "patch.json"), "utf8")) as Patch;
  if (patch.patchDigest !== patchDigest(patch)) throw new PatchRefused("The stored change set no longer matches its digest.");
  return patch;
}

/** What the recorded turn says about a change set. */
export function patchEvent(patch: Patch, diffs: ReadonlyMap<string, string>): HarnessEvent {
  return {
    kind: "patch", total: patch.changes.length, patchId: patch.id, patchDigest: patch.patchDigest, baseDigest: patch.baseDigest,
    // The event is recorded, so it carries what a person reads, not every byte.
    files: patch.changes.slice(0, 200).map((c) => ({ path: c.path, op: c.op, binary: c.binary, ...(modeNote(c) ? { note: modeNote(c)! } : {}), ...(diffs.has(c.path) ? { diff: diffs.get(c.path)!.slice(0, 20_000) } : {}) })),
    leftOut: patch.leftOut,
    ...(newLinks(patch.changes).length ? { links: newLinks(patch.changes) } : {}),
  };
}

