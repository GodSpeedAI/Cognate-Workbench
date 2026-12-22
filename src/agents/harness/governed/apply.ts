// Puts a decided patch into the workspace without ever destroying content it did not expect. Each file is
// moved aside, compared with the base the decision was about, and only then replaced; new content arrives
// under a name that must be free. The names used are written down first, so a crash leaves nothing unknown.
import { closeSync, fchmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Dir, Slice, segments } from "./beneath.ts";
import { digestFile, hashAt, type Entry } from "./copy.ts";
import { linkStaysInside, pathRefusal, PatchRefused, sameEntry, writeDurably, type Change, type Patch } from "./patch.ts";

/** The names one change may leave beside its file. */
interface Operation { readonly path: string; readonly temp: string; readonly aside: string; readonly kept: string }
interface Plan { readonly operations: readonly Operation[] }

export interface Applied {
  readonly applied: readonly string[];
  /** Set when the apply stopped: the file that was not what the decision saw, and where a version was kept. */
  readonly conflict?: { readonly path: string; readonly kept?: string | undefined };
}
export interface Recovered { readonly restored: readonly string[]; readonly kept: readonly string[] }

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

/** Give `aside` its old name back; if something else took the name, keep both and say where. */
function putBack(parent: Dir, op: Operation, name: string): string | undefined {
  try {
    parent.link(op.aside, parent, name);
    parent.unlink(op.aside);
    return undefined;
  } catch (error) {
    // A directory or a file system without hard links: rename, but only onto a free name.
    if (code(error) !== "EEXIST" && !parent.lstat(name)) { parent.rename(op.aside, parent, name); return undefined; }
    parent.rename(op.aside, parent, op.kept);
    return join(segments(op.path).slice(0, -1).join("/"), op.kept);
  }
}

/** Write the decided content at `as`, which must be free. */
async function place(parent: Dir, as: string, after: Entry, blobs: Dir, slice: Slice): Promise<void> {
  if (after.type === "link") return parent.symlink(after.target, as);
  const from = blobs.openFile(after.sha);
  try {
    const to = parent.createFile(as, after.mode);
    try {
      const read = await digestFile(from, slice, to);
      if (read.sha !== after.sha) throw new PatchRefused("The stored content no longer matches its digest.");
      fchmodSync(to, after.mode);
    } finally { closeSync(to); }
  } finally { closeSync(from); }
}

/** Apply a patch whose conflicts were checked. `onStep` is for tests: it runs between the steps of one file. */
export async function applyPatch(dir: string, patch: Patch, onStep?: (step: "aside" | "compared" | "placed", path: string) => void | Promise<void>): Promise<Applied> {
  const slice = new Slice();
  const blobs = Dir.root(join(dir, "blobs"));
  let root: Dir | undefined;
  try {
    for (const change of patch.changes) {
      const refused = pathRefusal(change.path);
      if (refused) throw new PatchRefused(`${change.path}: ${refused}`);
      if (change.after?.type === "file" && (await hashAt(blobs, change.after.sha, slice)).sha !== change.after.sha) throw new PatchRefused("The stored content no longer matches its digest.");
    }
    root = Dir.root(patch.root);
    const tag = patch.id.slice(0, 8);
    const operations: Operation[] = patch.changes.map((c, i) => ({ path: c.path, temp: `.wb-new-${tag}-${i}`, aside: `.wb-old-${tag}-${i}`, kept: `${segments(c.path).pop()!.slice(0, 200)}.wb-kept-${tag}` }));
    writeDurably(join(dir, "plan.json"), { operations } satisfies Plan);

    const order = patch.changes.map((change, i) => ({ change, op: operations[i]! }));
    const deletes = order.filter((o) => !o.change.after).sort((a, b) => b.change.path.length - a.change.path.length);
    const applied: string[] = [];
    for (const { change, op } of [...deletes, ...order.filter((o) => o.change.after)]) {
      await slice.pause();
      const parts = segments(change.path);
      const name = parts.pop()!;
      const stop = (kept?: string): Applied => ({ applied, conflict: { path: change.path, ...(kept ? { kept } : {}) } });
      let parent: Dir | undefined;
      try { parent = root.down(parts, change.after !== null); }
      catch { return stop(); }
      if (!parent) return stop();
      try {
        const { after, before } = change;
        if (after) await place(parent, op.temp, after, blobs, slice);
        if (before) {
          try { parent.rename(name, parent, op.aside); }
          catch (error) { if (code(error) !== "ENOENT") throw error; if (after) parent.unlink(op.temp); return stop(); }
          await onStep?.("aside", change.path);
          if (!equals(await entryAt(parent, op.aside, slice), before)) {
            if (after) parent.unlink(op.temp);
            return stop(putBack(parent, op, name));
          }
          await onStep?.("compared", change.path);
        }
        if (after) {
          // An emptied directory may still be where a file goes now.
          if (!before && parent.lstat(name)?.isDirectory()) { try { parent.rmdir(name); } catch { /* not empty: the link below refuses */ } }
          try {
            try { parent.link(op.temp, parent, name); }
            catch (error) {
              if (!NO_HARD_LINKS.has(code(error) ?? "")) throw error;
              await place(parent, name, after, blobs, slice);
            }
          } catch (error) {
            if (code(error) !== "EEXIST") throw error;
            // Someone made this file while we worked: theirs stays.
            parent.unlink(op.temp);
            return stop(before && !equals(await entryAt(parent, op.aside, slice), before) ? keep(parent, op) : drop(parent, op, Boolean(before)));
          }
          parent.unlink(op.temp);
          await onStep?.("placed", change.path);
        }
        // Looked at once more: a program still writing into the old file must not lose what it wrote.
        if (before) {
          if (!equals(await entryAt(parent, op.aside, slice), before)) return stop(after ? keep(parent, op) : putBack(parent, op, name));
          parent.unlink(op.aside);
        }
        applied.push(change.path);
      } finally { parent.close(); }
      if (!change.after) {
        for (let i = parts.length; i > 0; i--) {
          const above = root.down(parts.slice(0, i - 1));
          try { above?.rmdir(parts[i - 1]!); }
          catch { break; }
          finally { above?.close(); }
        }
      }
    }
    // A link is only safe for where it points in the tree that now exists.
    for (const change of patch.changes) {
      if (change.after?.type === "link" && !linkStaysInside(root, change.path)) {
        root.within(change.path, (parent, name) => parent.unlink(name), undefined);
        return { applied: applied.filter((p) => p !== change.path), conflict: { path: change.path } };
      }
    }
    return { applied };
  } finally {
    blobs.close();
    root?.close();
  }
}

function keep(parent: Dir, op: Operation): string {
  parent.rename(op.aside, parent, op.kept);
  return join(segments(op.path).slice(0, -1).join("/"), op.kept);
}
function drop(parent: Dir, op: Operation, had: boolean): undefined {
  if (had) parent.unlink(op.aside);
  return undefined;
}

/** Clean up after a crash in `applyPatch`: our temporary files go, a set-aside file is restored or, when
 *  its name is taken by something unexpected, kept beside it. Safe to run again. */
export async function recover(dir: string, patch: Patch): Promise<Recovered> {
  let plan: Plan;
  try { plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")) as Plan; }
  catch (error) { if (code(error) === "ENOENT") return { restored: [], kept: [] }; throw error; }
  const slice = new Slice();
  const root = Dir.root(patch.root);
  const restored: string[] = [];
  const kept: string[] = [];
  try {
    for (const op of plan.operations) {
      await slice.pause();
      const change = patch.changes.find((c) => c.path === op.path);
      if (!change) continue;
      const parts = segments(op.path);
      const name = parts.pop()!;
      const parent = root.down(parts);
      if (!parent) continue;
      try {
        if (parent.lstat(op.temp)) parent.unlink(op.temp);
        if (!parent.lstat(op.aside)) continue;
        if (!parent.lstat(name)) {
          const where = putBack(parent, op, name);
          if (where) kept.push(where); else restored.push(op.path);
        } else if (equals(await entryAt(parent, op.aside, slice), change.before) && equals(await entryAt(parent, name, slice), change.after)) parent.unlink(op.aside);
        else kept.push(keep(parent, op));
      } finally { parent.close(); }
    }
    return { restored, kept };
  } finally { root.close(); }
}
