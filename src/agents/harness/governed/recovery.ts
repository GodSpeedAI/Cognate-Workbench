// The earlier versions Workbench set aside while applying changes. The apply log says what was moved
// where and which file it was, so what is listed or removed is exactly what Workbench put there. Nothing
// here runs by itself. A file is deleted only after it was taken out of its public name and its content
// found to be what was recorded when it was set aside.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { keepIfSeen, placeExclusive, removeIfEmpty, takeIntoTrash, type TrashPlace } from "../../../capabilities/fileMoves.ts";
import { Dir, Slice } from "./beneath.ts";
import { hashAt } from "./copy.ts";
import { RECOVERY_IN_TREE } from "./names.ts";
import { loadPatch, readJournal } from "./patch.ts";

/** One journal line. `original` is where a file is being set aside to (`leftover`: where new content is
 *  written before it moves into place), `was` its content, `folder` the recovery folder. `held` is the
 *  name in between on a drive without a single-step move. `removed` is a set-aside file the person had
 *  deleted. `done` closes the change. */
export interface Line {
  readonly i: number;
  readonly original?: string;
  readonly leftover?: string;
  readonly was?: string | undefined;
  readonly folder?: string;
  readonly held?: string;
  readonly removed?: string;
  readonly done?: true;
}

/** A file that is in a recovery folder now. */
export interface Held { readonly i: number; readonly path: string; readonly folder: string; readonly bytes: number; readonly was: string | undefined }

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
        const left = await deleteIfSame(holder, dirname(file.path), basename(file.path), file.was, dir);
        if (left) kept.push(left);
        else {
          appendFileSync(join(dir, "apply.log"), `${JSON.stringify({ i: file.i, removed: file.path })}\n`);
          gone.push(file);
        }
      } finally { holder.close(); }
    } catch { kept.push(file.path); }
  }
  for (const file of gone) await pruneRecovery(dirname(file.path), file.folder, dir);
  return { files: gone.length, bytes: gone.reduce((sum, h) => sum + h.bytes, 0), kept };
}

/** Where a removal in progress is written down, so that one a crash interrupts is not lost sight of. */
const removingDir = (patch: string): string => join(patch, "..", "..", "..", ".removing");
const active = new Set<string>();

/** Take `name` into a folder nobody else knows, and delete it there if it holds `was`. Otherwise it goes
 *  back to its name, which is never replaced; returns where it is then. `folder` is `holder`'s path and
 *  `patch` the change set's directory. */
export async function deleteIfSame(holder: Dir, folder: string, name: string, was: string | undefined, patch: string): Promise<string | undefined> {
  const records = removingDir(patch);
  mkdirSync(records, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const record = join(records, `${id}.json`);
  /** A private folder for this one file: in the application's own storage, else on the file's drive. */
  const place = (dir: string, access: string) => async (): Promise<TrashPlace> => {
    mkdirSync(access, { mode: 0o700 });
    await writeFile(record, JSON.stringify({ from: join(folder, name), item: join(dir, name) }), { mode: 0o600 });
    return { item: join(access, name), discard: () => removeIfEmpty(access) };
  };
  const local = `.wb-removing-${id}`;
  active.add(id);
  try {
    let taken: TrashPlace | undefined;
    const own = join(realpathSync(records), id);
    try { taken = await takeIntoTrash(holder.at(name), [place(own, own), place(join(folder, local), holder.at(local))]); }
    catch (error) {
      await rm(record, { force: true });
      throw error;
    }
    if (!taken) throw new Error(`${name} cannot be taken aside on its own drive.`);
    const where = (JSON.parse(await readFile(record, "utf8")) as { item: string }).item;
    const private_ = Dir.root(dirname(where));
    try {
      const outcome = await keepIfSeen(taken.item, holder.at(name), async () => was !== undefined && await contentAt(private_, name) === was);
      // The only removal of a file: by a name that was made up a moment ago and nothing else knows.
      if (outcome.outcome === "taken") private_.unlink(name);
      if (outcome.outcome === "kept") return where;
      await taken.discard();
      await rm(record, { force: true });
      return outcome.outcome === "taken" ? undefined : join(folder, name);
    } finally { private_.close(); }
  } finally { active.delete(id); }
}

/** A file a removal took aside and did not finish with, because Workbench stopped or could not put it back. */
export interface Stranded { readonly id: string; readonly from: string; readonly item: string; readonly bytes: number }

const RECORD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

async function readRecord(store: string, id: string): Promise<{ from: string; item: string }> {
  if (!RECORD_ID.test(id)) throw new Error("unknown file");
  return JSON.parse(await readFile(join(store, ".removing", `${id}.json`), "utf8")) as { from: string; item: string };
}

export async function listStranded(store: string): Promise<Stranded[]> {
  const found: Stranded[] = [];
  for (const file of await readdir(join(store, ".removing")).catch(() => [] as string[])) {
    const id = file.replace(/\.json$/, "");
    if (id === file || active.has(id)) continue;
    try {
      const { from, item } = await readRecord(store, id);
      const info = await lstat(item).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (info) found.push({ id, from, item, bytes: info.size });
      // Nothing was taken, or it is gone: there is nothing to decide. An empty folder of ours goes too.
      else await forget(store, id, item);
    } catch { /* unreadable, or its drive is away: stays */ }
  }
  return found;
}

async function forget(store: string, id: string, item: string): Promise<void> {
  await removeIfEmpty(dirname(item));
  await rm(join(store, ".removing", `${id}.json`), { force: true });
}

/** The person's decision about such a file. Putting it back never replaces anything. */
export async function settleStranded(store: string, id: string, action: "put-back" | "delete"): Promise<void> {
  if (active.has(id)) throw new Error("This file is being removed.");
  const { from, item } = await readRecord(store, id);
  const holder = Dir.root(dirname(item));
  try {
    if (action === "delete") holder.unlink(basename(item));
    else {
      const to = Dir.root(dirname(from));
      try {
        await placeExclusive(holder.at(basename(item)), to.at(basename(from))).catch((error: NodeJS.ErrnoException) => {
          throw new Error(error.code === "EEXIST" ? "Something else has that name now. Move it away, then put this back."
            : error.code === "EXDEV" ? `It is on another drive than where it was. Copy it yourself from ${item}.` : error.message);
        });
      } finally { to.close(); }
    }
  } finally { holder.close(); }
  await forget(store, id, item);
}

const removeEmpty = async (path: string): Promise<boolean> => {
  await removeIfEmpty(path);
  return lstat(path).then(() => false, () => true);
};

/** The ignore file Workbench writes into a recovery folder inside a project. */
export const IGNORE_ALL = "*\n";

/** Remove `from` and its parents up to the recovery folder, as far as they are empty. */
export async function pruneRecovery(from: string, folder: string, patch: string): Promise<void> {
  for (let at = from; at === folder || at.startsWith(`${folder}/`); at = dirname(at)) if (!await removeEmpty(at)) return;
  // Inside a project, the folder above holds only that ignore file.
  const top = dirname(folder);
  if (basename(top) !== RECOVERY_IN_TREE) return;
  try {
    const holder = Dir.root(top);
    try {
      const { names, odd } = holder.entries();
      if (odd.length === 0 && names.length === 1 && names[0] === ".gitignore") await deleteIfSame(holder, top, ".gitignore", `f:${createHash("sha256").update(IGNORE_ALL).digest("hex")}`, patch);
    } finally { holder.close(); }
    await removeEmpty(top);
  } catch { /* already gone */ }
}
