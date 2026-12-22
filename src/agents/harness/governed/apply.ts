// Puts a decided patch into the workspace without ever destroying what was there. Each original is moved
// into the turn's recovery folder, compared with the base the decision was about, and only then is new
// content moved to the freed name; both moves are ones that cannot replace anything. New content is
// written in the recovery folder first, so nothing here removes or renames over a name in the workspace.
// What is about to happen is written to a journal first, so a crash leaves nothing unknown.
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fchmodSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { keptAt, placeExclusive, removeIfEmpty, systemIo, type MoveIo } from "../../../capabilities/fileMoves.ts";
import { Dir, Slice, segments } from "./beneath.ts";
import { digestFile, hashAt, type Entry } from "./copy.ts";
import { RECOVERY_IN_TREE } from "./names.ts";
import { linkStaysInside, pathRefusal, PatchRefused, sameEntry, type Change, type Patch } from "./patch.ts";
import { contentAt, deleteIfSame, foldersOf, heldFiles, IGNORE_ALL, pruneRecovery, readLog, type Line } from "./recovery.ts";

export interface Applied {
  readonly applied: readonly string[];
  /** Set when the apply stopped: the file that was not what the decision saw, and where its other version is. */
  readonly conflict?: { readonly path: string; readonly kept?: string | undefined; /** Said instead of "changed meanwhile". */ readonly why?: string };
  /** Links that led outside the workspace once published, and were taken out again. */
  readonly unsafe?: readonly string[] | undefined;
  /** The folders that hold replaced and deleted originals now. */
  readonly recovery?: readonly string[] | undefined;
}
export interface Recovered { readonly restored: readonly string[]; readonly kept: readonly string[]; readonly recovery: readonly string[]; readonly unsafe: readonly string[] }

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** What the workspace holds at `path` now. "other" is anything a patch cannot have expected. */
async function current(root: Dir, path: string, slice: Slice): Promise<Entry | null | "other"> {
  const parts = segments(path);
  for (let i = 1; i < parts.length; i++) {
    const info = root.info(parts.slice(0, i).join("/"));
    if (!info) return null;
    if (!info.isDirectory()) return "other";
  }
  const name = parts.pop()!;
  const parent = root.down(parts);
  if (!parent) return "other";
  try { return await entryAt(parent, name, slice); }
  finally { parent.close(); }
}

async function entryAt(parent: Dir, name: string, slice: Slice): Promise<Entry | null | "other"> {
  const info = parent.lstat(name);
  if (!info) return null;
  if (info.isSymbolicLink()) return { type: "link", target: parent.readlink(name) };
  if (!info.isFile()) return "other";
  const { sha, size, mode } = await hashAt(parent, name, slice);
  return { type: "file", mode, sha, size };
}

const equals = (now: Entry | null | "other", expected: Entry | null): boolean =>
  now !== "other" && (now === null || expected === null ? now === expected : sameEntry(expected, now));

/** Paths the patch cannot be applied to because the workspace is no longer what the sandbox saw. */
export async function conflicts(patch: Patch): Promise<string[]> {
  const slice = new Slice();
  const root = Dir.root(patch.root);
  try {
    const deleted = new Set(patch.changes.filter((c) => c.op === "delete").map((c) => c.path));
    const stale: string[] = [];
    for (const change of patch.changes) {
      await slice.pause();
      const parts = segments(change.path);
      // A file the patch deletes may be making way for a directory, and the reverse.
      if (change.before === null && parts.some((_, i) => i > 0 && deleted.has(parts.slice(0, i).join("/")))) continue;
      if (change.before === null && root.info(change.path)?.isDirectory() && [...deleted].some((p) => p.startsWith(`${change.path}/`))) continue;
      if (!equals(await current(root, change.path, slice), change.before)) stale.push(change.path);
    }
    return stale;
  } finally { root.close(); }
}

/** After an interrupted apply: compare the files with both digests. Never writes. */
export async function reconcile(patch: Patch): Promise<"applied" | "not applied" | "partly applied"> {
  const slice = new Slice();
  const root = Dir.root(patch.root);
  try {
    const all = async (side: (c: Change) => Entry | null): Promise<boolean> => {
      for (const change of patch.changes) if (!equals(await current(root, change.path, slice), side(change))) return false;
      return true;
    };
    if (await all((c) => c.after)) return "applied";
    if (await all((c) => c.before)) return "not applied";
    return "partly applied";
  } finally { root.close(); }
}

const log = (dir: string, line: Line): void => appendFileSync(join(dir, "apply.log"), `${JSON.stringify(line)}\n`, { mode: 0o600 });

/** A file set aside or staged: a held recovery folder and a name in it. */
interface Kept { readonly dir: Dir; readonly name: string; readonly path: string; readonly folder: string; readonly was: string | undefined }
/** A place for a change's recovery files on some file system: `folder` is the recovery folder itself. */
interface Candidate { readonly base: string; readonly dirs: readonly string[]; readonly folder: string; readonly inTree: boolean; /** Beside the file itself, so its path need not be repeated. */ readonly beside?: boolean }

/** Beside the change set, else inside the workspace, else beside the file (a file system mounted there). */
function candidates(store: string, patch: Patch, parts: readonly string[]): Candidate[] {
  const inTree = [RECOVERY_IN_TREE, patch.id.slice(0, 8)];
  return [
    { base: store, dirs: ["recovery"], folder: join(store, "recovery"), inTree: false },
    { base: patch.root, dirs: inTree, folder: join(patch.root, ...inTree), inTree: true },
    { base: patch.root, dirs: [...parts, ...inTree], folder: join(patch.root, ...parts, ...inTree), inTree: true, beside: true },
  ];
}

/** The directory `below` a candidate, made if need be; in the workspace its contents are ignored by git. */
function open(candidate: Candidate, below: readonly string[]): Dir | undefined {
  const base = Dir.root(candidate.base);
  try {
    const dir = base.down([...candidate.dirs, ...below], true);
    if (dir && candidate.inTree) ignoreInTree(base, candidate.dirs.slice(0, candidate.dirs.indexOf(RECOVERY_IN_TREE) + 1));
    return dir;
  } finally { base.close(); }
}

/** The recovery folder inside a workspace must not show up as changes of the project. */
function ignoreInTree(root: Dir, parts: readonly string[]): void {
  const dir = root.down(parts);
  if (!dir) return;
  try { if (!dir.lstat(".gitignore")) { const fd = dir.createFile(".gitignore", 0o600); try { writeSync(fd, IGNORE_ALL); } finally { closeSync(fd); } } }
  finally { dir.close(); }
}

/** Why a move did not happen, for the person: the shared moves refuse where they cannot be safe. */
function refusal(error: unknown, path: string): PatchRefused {
  const held = keptAt(error);
  if (held) return new PatchRefused(`${path} could not be moved, and is kept beside where it was as ${basename(held)}.`);
  return new PatchRefused(`${path}: ${error instanceof Error ? error.message : String(error)}`);
}

/** Move `name` out of the way into a recovery folder on the same file system. Undefined when it is not a
 *  file or link that is there; nothing has moved then. `staged` takes back new content that was already
 *  moved into place. */
async function moveAside(store: string, patch: Patch, i: number, parent: Dir, parts: readonly string[], name: string, io: MoveIo, staged = false): Promise<Kept | undefined> {
  const was = await contentAt(parent, name);
  if (was === undefined) return undefined;
  for (const candidate of candidates(store, patch, parts)) {
    // In the recovery folder an original keeps its path, so that the person can find it.
    const below = staged ? [STAGING] : candidate.beside ? [] : parts;
    const as = staged ? `${i}-${randomUUID()}` : name;
    const dir = open(candidate, below);
    if (!dir) continue;
    const path = join(candidate.folder, ...below, as);
    try {
      log(store, { i, [staged ? "leftover" : "original"]: path, was, folder: candidate.folder });
      await placeExclusive(parent.at(name), dir.at(as), io, async (held) => log(store, { i, [staged ? "leftover" : "held"]: join(patch.root, ...parts, basename(held)), was, folder: candidate.folder }));
      return { dir, name: as, path, folder: candidate.folder, was };
    } catch (error) {
      dir.close();
      if (code(error) === "ENOENT") return undefined;
      if (code(error) !== "EXDEV") throw refusal(error, join(...parts, name));
    }
  }
  throw new PatchRefused(`${join(...parts, name)} cannot be set aside on its own file system.`);
}

/** Give a file set aside its name back; says where it stays when something else has the name. */
async function putBack(store: string, i: number, kept: Kept, parent: Dir, name: string, io: MoveIo): Promise<string | undefined> {
  try {
    await placeExclusive(kept.dir.at(kept.name), parent.at(name), io, async (held) => log(store, { i, held: join(dirname(kept.path), basename(held)), was: kept.was, folder: kept.folder }));
    return undefined;
  } catch (error) {
    const held = keptAt(error);
    return held ? join(dirname(kept.path), basename(held)) : kept.path;
  }
}

/** Write the decided content into a recovery folder's staging directory and move it to `name`, which must
 *  be free. False when it is taken; what was staged is removed again. */
async function publish(store: string, patch: Patch, i: number, parent: Dir, parts: readonly string[], name: string, after: Entry, blobs: Dir, slice: Slice, io: MoveIo, written: () => void | Promise<void>): Promise<boolean> {
  for (const candidate of candidates(store, patch, parts)) {
    const dir = open(candidate, [STAGING]);
    if (!dir) continue;
    // Another drive: nothing could be moved from there, so nothing is written there.
    if (dir.stat().dev !== parent.stat().dev) { dir.close(); continue; }
    const staged = `${i}-${randomUUID()}`;
    const was = after.type === "link" ? `l:${after.target}` : `f:${after.sha}`;
    const path = join(candidate.folder, STAGING, staged);
    try {
      // Recorded first: a crash leaves it where the person can see and remove it.
      log(store, { i, leftover: path, was, folder: candidate.folder });
      await write(dir, staged, after, blobs, slice);
      await written();
      try {
        await placeExclusive(dir.at(staged), parent.at(name), io, async (held) => log(store, { i, leftover: join(dirname(path), basename(held)), was, folder: candidate.folder }));
        return true;
      } catch (error) {
        await deleteIfSame(dir, dirname(path), staged, was, store);
        if (code(error) === "EEXIST") return false;
        if (code(error) !== "EXDEV") throw refusal(error, join(...parts, name));
      }
    } finally { dir.close(); }
  }
  throw new PatchRefused(`${join(...parts, name)} cannot be written on its own file system.`);
}

const STAGING = ".wb-new-staging";

async function write(dir: Dir, name: string, after: Entry, blobs: Dir, slice: Slice): Promise<void> {
  if (after.type === "link") return dir.symlink(after.target, name);
  const from = blobs.openFile(after.sha);
  try {
    const to = dir.createFile(name, after.mode);
    try {
      const read = await digestFile(from, slice, to);
      if (read.sha !== after.sha) throw new PatchRefused("The stored content no longer matches its digest.");
      fchmodSync(to, after.mode);
    } finally { closeSync(to); }
  } finally { closeSync(from); }
}

/** Whether the held folder is still the one at its path beneath the workspace. A folder that was moved
 *  away takes what is put in it along, out of the workspace. */
function stillAt(root: Dir, parts: readonly string[], held: Dir): boolean {
  const now = root.down(parts);
  if (!now) return false;
  try {
    const one = now.stat();
    const other = held.stat();
    return one.dev === other.dev && one.ino === other.ino;
  } finally { now.close(); }
}

/** A link is only safe for where it points in the tree that exists now. Every link of the set that leads
 *  out is taken out again, and what it replaced goes back. Undoing one can change where another leads, so
 *  this is repeated until none does. */
async function takeOutLinks(store: string, patch: Patch, root: Dir, io: MoveIo): Promise<string[]> {
  const out: string[] = [];
  const slice = new Slice();
  const published = (change: Change): boolean => change.after?.type === "link"
    && root.within(change.path, (parent, name) => parent.lstat(name)?.isSymbolicLink() === true && parent.readlink(name) === (change.after as { target: string }).target, false);
  for (;;) {
    const bad = [...patch.changes.entries()].filter(([, change]) => !out.includes(change.path) && published(change) && !linkStaysInside(root, change.path));
    if (!bad.length) return out;
    const lines = await readLog(store);
    for (const [i, change] of bad) {
      await slice.pause();
      const parts = segments(change.path);
      const name = parts.pop()!;
      const parent = root.down(parts);
      if (!parent) continue;
      try {
        (await moveAside(store, patch, i, parent, parts, name, io, true))?.dir.close();
        out.push(change.path);
        for (const line of lines) {
          if (line.i !== i || !line.original || !line.folder || parent.lstat(name)) continue;
          let dir: Dir;
          try { dir = Dir.root(dirname(line.original)); } catch { continue; }
          try { if (dir.lstat(basename(line.original))) await putBack(store, i, { dir, name: basename(line.original), path: line.original, folder: line.folder, was: line.was }, parent, name, io); }
          finally { dir.close(); }
        }
      } finally { parent.close(); }
    }
  }
}

export type ApplyStep = "planned" | "aside" | "compared" | "staged" | "placed";

/** Apply a patch whose conflicts were checked. `onStep` and `io` are for tests: the first runs between the
 *  steps of one file, the second stands in for a drive that cannot do all that this one can. */
export async function applyPatch(dir: string, patch: Patch, onStep?: (step: ApplyStep, path: string) => void | Promise<void>, io: MoveIo = systemIo): Promise<Applied> {
  const slice = new Slice();
  const blobs = Dir.root(join(dir, "blobs"));
  let root: Dir | undefined;
  /** Looked up at the end, so a file that was put back is not promised. */
  const result = async (rest: Omit<Applied, "recovery">): Promise<Applied> => {
    const lines = await readLog(dir);
    for (const folder of new Set(lines.flatMap((l) => l.folder ? [l.folder] : []))) await pruneRecovery(join(folder, STAGING), folder, dir);
    const folders = foldersOf(await heldFiles(dir));
    return folders.length ? { ...rest, recovery: folders } : rest;
  };
  try {
    for (const change of patch.changes) {
      const refused = pathRefusal(change.path);
      if (refused) throw new PatchRefused(`${change.path}: ${refused}`);
      if (change.after?.type === "file" && (await hashAt(blobs, change.after.sha, slice)).sha !== change.after.sha) throw new PatchRefused("The stored content no longer matches its digest.");
    }
    root = Dir.root(patch.root);
    // Decided before anything is published, against the real folder with the other changes in place.
    const planned = new Map(patch.changes.map((change) => [change.path, change.after]));
    const escaping = patch.changes.find((change) => change.after?.type === "link" && !linkStaysInside(root!, change.path, planned));
    if (escaping) return result({ applied: [], conflict: { path: escaping.path, why: `its link to ${JSON.stringify((escaping.after as { target: string }).target)} would lead outside the workspace, so none of these changes were applied` } });
    const top = root;
    const publishAll = async (): Promise<Omit<Applied, "recovery">> => {
    const order = patch.changes.map((change, i) => ({ change, i }));
    const deletes = order.filter((o) => !o.change.after).sort((a, b) => b.change.path.length - a.change.path.length);
    const applied: string[] = [];
    for (const { change, i } of [...deletes, ...order.filter((o) => o.change.after)]) {
      await slice.pause();
      const parts = segments(change.path);
      const name = parts.pop()!;
      const stop = (kept?: string): Omit<Applied, "recovery"> => ({ applied, conflict: { path: change.path, ...(kept ? { kept } : {}) } });
      let parent: Dir | undefined;
      try { parent = top.down(parts, change.after !== null); }
      catch { return stop(); }
      if (!parent) return stop();
      let original: Kept | undefined;
      try {
        const { after, before } = change;
        await onStep?.("planned", change.path);
        const unchanged = async (): Promise<boolean> => equals(await entryAt(original!.dir, original!.name, slice), before);
        /** Undo the move, or say where the other version is. */
        const give = (): Promise<string | undefined> => putBack(dir, i, original!, parent!, name, io);
        if (before) {
          original = await moveAside(dir, patch, i, parent, parts, name, io);
          if (!original) return stop();
          await onStep?.("aside", change.path);
          if (!await unchanged() || !stillAt(top, parts, parent)) return stop(await give());
          await onStep?.("compared", change.path);
        }
        if (after) {
          // An emptied directory may still be where a file goes now; one that is not empty stays.
          if (!before && parent.lstat(name)?.isDirectory()) await removeIfEmpty(parent.at(name));
          // Someone made this file while we worked: theirs stays, the original stays in recovery.
          if (!await publish(dir, patch, i, parent, parts, name, after, blobs, slice, io, () => onStep?.("staged", change.path))) return stop(original?.path);
          await onStep?.("placed", change.path);
        }
        if (!stillAt(top, parts, parent)) {
          // The folder was moved away meanwhile: take the new file back out, and restore what it replaced.
          if (after) {
            const taken = await moveAside(dir, patch, i, parent, parts, name, io, true);
            // Someone else's by now: it goes back where it was.
            if (taken && !equals(await entryAt(taken.dir, taken.name, slice), after)) await putBack(dir, i, taken, parent, name, io);
            taken?.dir.close();
          }
          return stop(before ? await give() : undefined);
        }
        // Looked at once more: what a program wrote into the old file meanwhile is reported, not replaced.
        if (before && !await unchanged()) return stop(after ? original!.path : await give());
        log(dir, { i, done: true });
        applied.push(change.path);
      } finally {
        original?.dir.close();
        parent.close();
      }
      if (!change.after) {
        for (let n = parts.length; n > 0; n--) {
          const above = top.down(parts.slice(0, n - 1));
          if (!above) break;
          try {
            await removeIfEmpty(above.at(parts[n - 1]!));
            if (above.lstat(parts[n - 1]!)) break;
          } finally { above.close(); }
        }
      }
    }
      return { applied };
    };
    let done: Omit<Applied, "recovery">;
    let unsafe: string[] = [];
    try { done = await publishAll(); }
    finally { unsafe = await takeOutLinks(dir, patch, top, io); }
    if (unsafe.length) {
      const why = "its link led outside the workspace once it was in place, so it was taken out";
      done = { applied: done.applied.filter((path) => !unsafe.includes(path)), conflict: done.conflict ?? { path: unsafe[0]!, why }, unsafe };
    }
    return result(done);
  } finally {
    blobs.close();
    root?.close();
  }
}

/** Clean up after a crash in `applyPatch`: a moved original whose name is free goes back. Nothing is
 *  deleted; new content that was not moved into place stays in the recovery folder. */
export async function recover(dir: string, patch: Patch): Promise<Recovered> {
  const restored: string[] = [];
  const kept: string[] = [];
  const lines = await readLog(dir);
  const slice = new Slice();
  const root = Dir.root(patch.root);
  try {
    for (const [i, change] of patch.changes.entries()) {
      await slice.pause();
      if (lines.some((l) => l.i === i && l.done)) continue;
      const parts = segments(change.path);
      const name = parts.pop()!;
      const parent = root.down(parts);
      try {
        // `held` is the name a file has in the middle of a move on a drive without a single-step one.
        for (const line of lines.filter((l) => l.i === i)) {
          const path = line.original ?? line.held;
          if (!path || !line.folder) continue;
          let holder: Dir;
          try { holder = Dir.root(dirname(path)); } catch { continue; }
          try {
            if (!holder.lstat(basename(path))) continue;
            if (parent && !parent.lstat(name) && !await putBack(dir, i, { dir: holder, name: basename(path), path, folder: line.folder, was: line.was }, parent, name, systemIo)) restored.push(change.path);
            // The change is complete and only its closing line is missing: the original stays in recovery.
            else if (!(parent && equals(await entryAt(parent, name, slice), change.after))) kept.push(path);
          } finally { holder.close(); }
        }
      } finally { parent?.close(); }
    }
    const unsafe = await takeOutLinks(dir, patch, root, systemIo);
    return { restored, kept, unsafe, recovery: foldersOf(await heldFiles(dir)) };
  } finally { root.close(); }
}
