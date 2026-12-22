// The earlier versions Workbench set aside while applying changes. The apply log says what was moved
// where and which file it was, so what is listed or removed is exactly what Workbench put there. Nothing
// here runs by itself. A file is deleted only after it was taken out of its public name and its content
// found to be what was recorded when it was set aside.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Dir, Slice } from "./beneath.ts";
import { hashAt } from "./copy.ts";
import { RECOVERY_IN_TREE } from "./names.ts";
import { loadPatch, readJournal } from "./patch.ts";

/** One journal line. `mine` identifies a file we created. `original` (or `leftover`, a new file a crash
 *  left behind) is where a file is being moved, `was` its content, `folder` the recovery folder made for
 *  it. `removed` is a set-aside file the person had deleted. `done` closes the change. */
export interface Line {
  readonly i: number;
  readonly mine?: string;
  readonly original?: string;
  readonly leftover?: string;
  readonly was?: string | undefined;
  readonly folder?: string;
  readonly removed?: string;
  readonly done?: true;
}

/** A file that is in a recovery folder now. */
export interface Held { readonly i: number; readonly path: string; readonly folder: string; readonly bytes: number; readonly was: string | undefined }

export const identity = (info: { readonly dev: bigint; readonly ino: bigint }): string => `${info.dev}:${info.ino}`;

/** What `name` holds, as recorded and compared: a file's digest or a link's target. */
export async function contentAt(dir: Dir, name: string): Promise<string | undefined> {
  const info = dir.lstat(name);
  if (info?.isSymbolicLink()) return `l:${dir.readlink(name)}`;
  return info?.isFile() ? `f:${(await hashAt(dir, name, new Slice())).sha}` : undefined;
}

export async function readLog(dir: string): Promise<Line[]> {
  try {
    // A line cut short by a crash says nothing.
    return (await readFile(join(dir, "apply.log"), "utf8")).split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as Line] : []; } catch { return []; } });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function heldFiles(dir: string): Promise<Held[]> {
  const lines = await readLog(dir);
  const removed = new Set(lines.map((l) => l.removed));
  const held = new Map<string, Held>();
  for (const line of lines) {
    const path = line.original ?? line.leftover;
    if (!path || !line.folder || removed.has(path)) continue;
    try {
      const info = await lstat(path);
      if (!info.isDirectory()) held.set(path, { i: line.i, path, folder: line.folder, bytes: info.size, was: line.was });
    } catch { /* put back, or never moved there */ }
  }
  return [...held.values()];
}

export const foldersOf = (held: readonly Held[]): string[] => [...new Set(held.map((h) => h.folder))];

export interface RecoveryEntry {
  readonly id: string;
  /** The project the files came from. */
  readonly workspace: string;
  readonly folders: readonly string[];
  readonly files: number;
  readonly bytes: number;
  readonly at: string;
}

export interface Removed {
  readonly files: number;
  readonly bytes: number;
  /** Not deleted, because they are not what Workbench set aside, and where each is now. */
  readonly kept: readonly string[];
}

const ENTRY_ID = /^[0-9a-f]{32}\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const patchDir = (store: string, id: string): string => {
  if (!ENTRY_ID.test(id)) throw new Error("unknown recovery folder");
  const [session, patch] = id.split("/") as [string, string];
  return join(store, session, "patches", patch);
};

export async function listRecovery(store: string): Promise<RecoveryEntry[]> {
  const entries = (path: string): Promise<string[]> => readdir(path).catch(() => []);
  const found: RecoveryEntry[] = [];
  for (const session of await entries(store)) {
    for (const patch of await entries(join(store, session, "patches"))) {
      const id = `${session}/${patch}`;
      try {
        const dir = patchDir(store, id);
        const held = await heldFiles(dir);
        if (!held.length) continue;
        found.push({ id, workspace: loadPatch(dir).root, folders: foldersOf(held), files: held.length, bytes: held.reduce((sum, h) => sum + h.bytes, 0), at: (await lstat(join(dir, "apply.log"))).mtime.toISOString() });
      } catch { /* not a change set, or unreadable: nothing is offered for removal */ }
    }
  }
  return found.sort((a, b) => b.at.localeCompare(a.at));
}

/** Delete the files one change set set aside, then whatever folders that left empty. */
export async function removeRecovery(store: string, id: string): Promise<Removed> {
  const dir = patchDir(store, id);
  if (readJournal(dir).state === "applying") throw new Error("These changes are still being applied.");
  const gone: Held[] = [];
  const kept: string[] = [];
  for (const file of await heldFiles(dir)) {
    try {
      const holder = Dir.root(dirname(file.path));
      try {
        const left = await deleteIfSame(holder, dirname(file.path), basename(file.path), file.was, store);
        if (left) kept.push(left);
        else {
          appendFileSync(join(dir, "apply.log"), `${JSON.stringify({ i: file.i, removed: file.path })}\n`);
          gone.push(file);
        }
      } finally { holder.close(); }
    } catch { kept.push(file.path); }
  }
  for (const file of gone) await prune(dirname(file.path), file.folder, store);
  return { files: gone.length, bytes: gone.reduce((sum, h) => sum + h.bytes, 0), kept };
}

/** Take `name` into a folder nobody else knows, and delete it there if it holds `was`. Otherwise it goes
 *  back to its name, which is never replaced; returns where it is then. */
async function deleteIfSame(holder: Dir, folder: string, name: string, was: string | undefined, store: string): Promise<string | undefined> {
  mkdirSync(join(store, ".removing"), { recursive: true, mode: 0o700 });
  let path = realpathSync(mkdtempSync(join(store, ".removing", "r-")));
  let aside = Dir.root(path);
  try {
    try { holder.rename(name, aside, name); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      // Another file system: the private folder has to be on the same one as the file.
      aside.close();
      rmdirSync(path);
      const local = `.wb-removing-${randomUUID()}`;
      holder.mkdir(local, 0o700);
      path = join(folder, local);
      aside = holder.dir(local)!;
      holder.rename(name, aside, name);
    }
    let same = false;
    try { same = was !== undefined && await contentAt(aside, name) === was; }
    catch { /* unreadable: not known to be ours */ }
    if (same) return void aside.unlink(name);
    try { aside.link(name, holder, name); }
    catch { return join(path, name); }
    aside.unlink(name);
    return join(folder, name);
  } finally {
    aside.close();
    try { rmdirSync(path); } catch { /* it still holds something, which is reported */ }
  }
}

const removeEmpty = (path: string): boolean => {
  try {
    const above = Dir.root(dirname(path));
    try { above.rmdir(basename(path)); return true; }
    finally { above.close(); }
  } catch { return false; }
};

/** The ignore file Workbench writes into a recovery folder inside a project. */
export const IGNORE_ALL = "*\n";

/** Remove `from` and its parents up to the recovery folder, as far as they are empty. */
async function prune(from: string, folder: string, store: string): Promise<void> {
  for (let at = from; at === folder || at.startsWith(`${folder}/`); at = dirname(at)) if (!removeEmpty(at)) return;
  // Inside a project, the folder above holds only that ignore file.
  const top = dirname(folder);
  if (basename(top) !== RECOVERY_IN_TREE) return;
  try {
    const holder = Dir.root(top);
    try {
      const { names, odd } = holder.entries();
      if (odd.length === 0 && names.length === 1 && names[0] === ".gitignore") await deleteIfSame(holder, top, ".gitignore", `f:${createHash("sha256").update(IGNORE_ALL).digest("hex")}`, store);
    } finally { holder.close(); }
    removeEmpty(top);
  } catch { /* already gone */ }
}
