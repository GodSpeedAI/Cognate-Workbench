// Puts a decided patch into the workspace without ever destroying what was there. Each original is moved
// into the turn's recovery folder, compared with the base the decision was about, and only then replaced;
// new content arrives under a name that must be free. Workbench never removes the recovery folder, so a
// program still writing through an open descriptor loses nothing. What is about to happen is written to a
// journal first, so a crash leaves nothing unknown.
import { appendFileSync, closeSync, fchmodSync, fstatSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { Dir, Slice, segments } from "./beneath.ts";
import { digestFile, hashAt, type Entry } from "./copy.ts";
import { RECOVERY_IN_TREE } from "./names.ts";
import { contentAt, foldersOf, heldFiles, identity, IGNORE_ALL, readLog, type Line } from "./recovery.ts";
import { linkStaysInside, pathRefusal, PatchRefused, sameEntry, writeDurably, type Change, type Patch } from "./patch.ts";

/** The new file one change may leave beside its target. */
interface Operation { readonly path: string; readonly temp: string }
interface Plan { readonly operations: readonly Operation[] }
export interface Applied {
  readonly applied: readonly string[];
  /** Set when the apply stopped: the file that was not what the decision saw, and where its other version is. */
  readonly conflict?: { readonly path: string; readonly kept?: string | undefined };
  /** The folders that hold replaced and deleted originals now. */
  readonly recovery?: readonly string[] | undefined;
}
export interface Recovered { readonly restored: readonly string[]; readonly kept: readonly string[]; readonly left: readonly string[]; readonly recovery: readonly string[] }

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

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

/** Where a file set aside now is: a held directory and a name in it. */
interface Original { readonly dir: Dir; readonly name: string; readonly path: string }

/** Move `name` out of the way into a recovery folder on the same file system: beside the change set, else
 *  inside the workspace. Returns undefined when there is nothing at `name`. */
async function moveAside(store: string, patch: Patch, i: number, parent: Dir, parts: readonly string[], name: string, what: "original" | "leftover" = "original"): Promise<Original | undefined> {
  const info = parent.lstat(name);
  if (!info) return undefined;
  const was = await contentAt(parent, name);
  const tag = patch.id.slice(0, 8);
  const inTree = [RECOVERY_IN_TREE, tag];
  const candidates = [
    { base: store, dirs: ["recovery", ...parts], folder: join(store, "recovery") },
    { base: patch.root, dirs: [...inTree, ...parts], folder: join(patch.root, ...inTree) },
    // A file system mounted inside the workspace.
    { base: patch.root, dirs: [...parts, ...inTree], folder: join(patch.root, ...parts, ...inTree) },
  ];
  for (const [n, candidate] of candidates.entries()) {
    const base = Dir.root(candidate.base);
    try {
      const dir = base.down(candidate.dirs, true);
      if (!dir) continue;
      try {
        if (n > 0) ignoreInTree(base, candidate.dirs.slice(0, candidate.dirs.indexOf(RECOVERY_IN_TREE) + 1));
        const path = join(candidate.base, ...candidate.dirs, name);
        // Never onto something already there.
        if (dir.lstat(name)) throw new PatchRefused(`${path} already exists.`);
        log(store, { i, [what]: path, was, folder: candidate.folder });
        parent.rename(name, dir, name);
        return { dir, name, path };
      } catch (error) {
        dir.close();
        if (code(error) === "ENOENT") return undefined;
        if (code(error) !== "EXDEV") throw error;
      }
    } finally { base.close(); }
  }
  throw new PatchRefused(`${join(...parts, name)} cannot be set aside on its own file system.`);
}

/** The recovery folder inside a workspace must not show up as changes of the project. */
function ignoreInTree(root: Dir, parts: readonly string[]): void {
  const dir = root.down(parts);
  if (!dir) return;
  try { if (!dir.lstat(".gitignore")) { const fd = dir.createFile(".gitignore", 0o600); try { writeSync(fd, IGNORE_ALL); } finally { closeSync(fd); } } }
  finally { dir.close(); }
}

/** Give the original its name back; false when something else took the name, so it stays where it is. */
function putBack(original: Original, parent: Dir, name: string): boolean {
  try {
    original.dir.link(original.name, parent, name);
    original.dir.unlink(original.name);
    return true;
  } catch (error) {
    // A directory or a file system without hard links: rename, but only onto a free name.
    if (code(error) !== "EEXIST" && !parent.lstat(name)) { original.dir.rename(original.name, parent, name); return true; }
    return false;
  }
}

/** Write the decided content at `as`, which must be free. `created` runs as soon as the file is ours. */
async function place(parent: Dir, as: string, after: Entry, blobs: Dir, slice: Slice, created: (identity: string) => void = () => {}): Promise<void> {
  if (after.type === "link") {
    parent.symlink(after.target, as);
    return created(identity(parent.lstat(as)!));
  }
  const from = blobs.openFile(after.sha);
  try {
    const to = parent.createFile(as, after.mode);
    try {
      created(identity(fstatSync(to, { bigint: true })));
      const read = await digestFile(from, slice, to);
      if (read.sha !== after.sha) throw new PatchRefused("The stored content no longer matches its digest.");
      fchmodSync(to, after.mode);
    } finally { closeSync(to); }
  } finally { closeSync(from); }
}

export type ApplyStep = "planned" | "aside" | "compared" | "placed";

/** Apply a patch whose conflicts were checked. `onStep` is for tests: it runs between the steps of one file. */
export async function applyPatch(dir: string, patch: Patch, onStep?: (step: ApplyStep, path: string) => void | Promise<void>): Promise<Applied> {
  const slice = new Slice();
  const blobs = Dir.root(join(dir, "blobs"));
  let root: Dir | undefined;
  /** Looked up at the end, so a file that was put back is not promised. */
  const result = async (rest: Omit<Applied, "recovery">): Promise<Applied> => {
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
    const tag = patch.id.slice(0, 8);
    const operations: Operation[] = patch.changes.map((c, i) => ({ path: c.path, temp: `.wb-new-${tag}-${i}` }));
    writeDurably(join(dir, "plan.json"), { operations } satisfies Plan);

    const order = patch.changes.map((change, i) => ({ change, i, temp: operations[i]!.temp }));
    const deletes = order.filter((o) => !o.change.after).sort((a, b) => b.change.path.length - a.change.path.length);
    const applied: string[] = [];
    for (const { change, i, temp } of [...deletes, ...order.filter((o) => o.change.after)]) {
      await slice.pause();
      const parts = segments(change.path);
      const name = parts.pop()!;
      const stop = (kept?: string): Promise<Applied> => result({ applied, conflict: { path: change.path, ...(kept ? { kept } : {}) } });
      let parent: Dir | undefined;
      try { parent = root.down(parts, change.after !== null); }
      catch { return stop(); }
      if (!parent) return stop();
      let original: Original | undefined;
      try {
        const { after, before } = change;
        await onStep?.("planned", change.path);
        let mine = "";
        // Ours to remove only while it is still the file we created.
        const discard = (): void => { if (after && mine && identity(parent!.lstat(temp) ?? { dev: -1n, ino: -1n }) === mine) parent!.unlink(temp); };
        if (after) await place(parent, temp, after, blobs, slice, (made) => { mine = made; log(dir, { i, mine }); });
        const unchanged = async (): Promise<boolean> => equals(await entryAt(original!.dir, original!.name, slice), before);
        /** Undo the move, or say where the other version is. */
        const give = (): string | undefined => (putBack(original!, parent!, name) ? undefined : original!.path);
        if (before) {
          original = await moveAside(dir, patch, i, parent, parts, name);
          if (!original) { discard(); return stop(); }
          await onStep?.("aside", change.path);
          if (!await unchanged()) { discard(); return stop(give()); }
          await onStep?.("compared", change.path);
        }
        if (after) {
          // An emptied directory may still be where a file goes now.
          if (!before && parent.lstat(name)?.isDirectory()) { try { parent.rmdir(name); } catch { /* not empty: the link below refuses */ } }
          try {
            try { parent.link(temp, parent, name); }
            catch (error) {
              if (!NO_HARD_LINKS.has(code(error) ?? "")) throw error;
              await place(parent, name, after, blobs, slice);
            }
          } catch (error) {
            if (code(error) !== "EEXIST") throw error;
            // Someone made this file while we worked: theirs stays, the original stays in recovery.
            discard();
            return stop(original?.path);
          }
          discard();
          await onStep?.("placed", change.path);
        }
        // Looked at once more: what a program wrote into the old file meanwhile is reported, not replaced.
        if (before && !await unchanged()) return stop(after ? original!.path : give());
        log(dir, { i, done: true });
        applied.push(change.path);
      } finally {
        original?.dir.close();
        parent.close();
      }
      if (!change.after) {
        for (let n = parts.length; n > 0; n--) {
          const above = root.down(parts.slice(0, n - 1));
          try { above?.rmdir(parts[n - 1]!); }
          catch { break; }
          finally { above?.close(); }
        }
      }
    }
    // A link is only safe for where it points in the tree that now exists.
    for (const change of patch.changes) {
      if (change.after?.type === "link" && !linkStaysInside(root, change.path)) {
        root.within(change.path, (parent, name) => parent.unlink(name), undefined);
        return result({ applied: applied.filter((p) => p !== change.path), conflict: { path: change.path } });
      }
    }
    return result({ applied });
  } finally {
    blobs.close();
    root?.close();
  }
}

/** Clean up after a crash in `applyPatch`: a temporary file the journal shows to be ours is set aside like
 *  an original, and a moved original whose name is free goes back. Nothing is deleted: a file system can
 *  give a new file the number of one that is gone. */
export async function recover(dir: string, patch: Patch): Promise<Recovered> {
  const restored: string[] = [];
  const kept: string[] = [];
  const left: string[] = [];
  let plan: Plan;
  try { plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")) as Plan; }
  catch (error) { if (code(error) === "ENOENT") return { restored, kept, left, recovery: [] }; throw error; }
  const lines = await readLog(dir);
  const slice = new Slice();
  const root = Dir.root(patch.root);
  try {
    for (const [i, op] of plan.operations.entries()) {
      await slice.pause();
      const mine = new Set(lines.filter((l) => l.i === i && l.mine).map((l) => l.mine));
      const parts = segments(op.path);
      const name = parts.pop()!;
      const parent = root.down(parts);
      try {
        const temp = parent?.lstat(op.temp);
        if (temp) {
          let moved: Original | undefined;
          try { if (mine.has(identity(temp))) moved = await moveAside(dir, patch, i, parent!, parts, op.temp, "leftover"); }
          catch (error) { if (!(error instanceof PatchRefused)) throw error; }
          if (moved) moved.dir.close();
          else left.push([...parts, op.temp].join("/"));
        }
        if (lines.some((l) => l.i === i && l.done)) continue;
        for (const path of lines.filter((l) => l.i === i && l.original).map((l) => l.original!)) {
          const folder = join(path, "..");
          let holder: Dir;
          try { holder = Dir.root(folder); } catch { continue; }
          try {
            const file = path.slice(folder.length + 1);
            if (!holder.lstat(file)) continue;
            const change = patch.changes.find((c) => c.path === op.path);
            if (parent && !parent.lstat(name) && putBack({ dir: holder, name: file, path }, parent, name)) restored.push(op.path);
            // The change is complete and only its closing line is missing: the original stays in recovery.
            else if (!(parent && change && equals(await entryAt(parent, name, slice), change.after))) kept.push(path);
          } finally { holder.close(); }
        }
      } finally { parent?.close(); }
    }
    return { restored, kept, left, recovery: foldersOf(await heldFiles(dir)) };
  } finally { root.close(); }
}
