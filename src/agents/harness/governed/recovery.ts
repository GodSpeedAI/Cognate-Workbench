// The earlier versions Workbench set aside while applying changes. The apply log says what was moved
// where and which file it was, so what is listed or removed is exactly what Workbench put there. Nothing
// here runs by itself. A file is deleted only after it was taken out of its public name and its content
// found to be what was recorded when it was set aside.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { keepIfSeen, placeExclusive, removeIfEmpty, systemIo, takeIntoTrash, type MoveIo, type TrashPlace } from "../../../capabilities/fileMoves.ts";
import { Dir, Slice } from "./beneath.ts";
import { hashAt } from "./copy.ts";
import { RECOVERY_IN_TREE } from "./names.ts";
import { loadPatch, readJournal, writeDurably } from "./patch.ts";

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
  // The target as bytes: two that read the same as text need not be the same.
  if (info?.isSymbolicLink()) return `l:${dir.readlinkBytes(name).toString("base64")}`;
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
    const path = line.original ?? line.leftover ?? line.held;
    if (!path || !line.folder || removed.has(path)) continue;
    try {
      const info = await lstat(path);
      if (!info.isDirectory()) held.set(path, { i: line.i, path, folder: line.folder, bytes: info.size, was: line.was });
    } catch { /* put back, or never moved there */ }
  }
  return [...held.values()];
}

export const foldersOf = (held: readonly Held[]): string[] => [...new Set(held.map((h) => h.folder))];

/** A kept file as the person was shown it; a removal deletes exactly these. */
export interface Item { readonly path: string; readonly digest: string | undefined }

export interface RecoveryEntry {
  readonly items: readonly Item[];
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
        // One still being applied is not offered for removal.
        if (readJournal(dir).state === "applying") continue;
        const held = await heldFiles(dir);
        if (!held.length) continue;
        found.push({ id, items: held.map((h) => ({ path: h.path, digest: h.was })), workspace: loadPatch(dir).root, folders: foldersOf(held), files: held.length, bytes: held.reduce((sum, h) => sum + h.bytes, 0), at: (await lstat(join(dir, "apply.log"))).mtime.toISOString() });
      } catch { /* not a change set, or unreadable: nothing is offered for removal */ }
    }
  }
  return found.sort((a, b) => b.at.localeCompare(a.at));
}

/** Delete the listed files of one change set, then whatever folders that left empty. What was set aside
 *  since they were listed stays. */
export async function removeRecovery(store: string, id: string, items: readonly Item[], io: MoveIo = systemIo): Promise<Removed> {
  const dir = patchDir(store, id);
  if (readJournal(dir).state === "applying") throw new Error("These changes are still being applied.");
  const gone: Held[] = [];
  const kept: string[] = [];
  const confirmed = new Map(items.map((item) => [item.path, item.digest]));
  for (const file of await heldFiles(dir)) {
    if (!confirmed.has(file.path) || confirmed.get(file.path) !== file.was) continue;
    try {
      const holder = Dir.root(dirname(file.path));
      try {
        const left = await deleteIfSame(holder, dirname(file.path), basename(file.path), file.was, dir, io);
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

/** What is known of a file a removal is moving: its names, each written down before the file gets it,
 *  and its content, as it was set aside (`was`) and as it was found (`is`). */
interface Removal { readonly from: string; readonly names: string[]; readonly was?: string | undefined; is?: string | undefined }

/** A name a move gives a file in between, beside `source`, as a path that outlives this process. */
const besideOf = (source: string, held: string): string => join(dirname(source), basename(held));

const privateFolder = (id: string, name: string): boolean => [id, `.wb-removing-${id}`].includes(basename(dirname(name)));

/** Drop the record of a file that is settled, and the folders made for it if they are empty. */
async function forget(records: string, id: string, names: readonly string[]): Promise<void> {
  for (const name of names) if (privateFolder(id, name)) await removeIfEmpty(dirname(name));
  await rm(join(records, `${id}.json`), { force: true });
}

/** What a file is recognised by: its content, or for what has none (a pipe) which one it is. */
async function markAt(dir: Dir, name: string): Promise<string | undefined> {
  const info = dir.lstat(name);
  return info ? await contentAt(dir, name) ?? `o:${info.dev}:${info.ino}` : undefined;
}

/** Whether `from` holds the file: seen there with a digest it is known by. */
async function seenAt(from: string, digests: readonly (string | undefined)[]): Promise<boolean> {
  try {
    const dir = Dir.root(dirname(from));
    try {
      const now = await markAt(dir, basename(from));
      return now !== undefined && digests.includes(now);
    } finally { dir.close(); }
  } catch { return false; }
}

/** Take `name` into a folder nobody else knows, and delete it there if it holds `was`. Otherwise it goes
 *  back to its name, which is never replaced; returns where it is then. `folder` is `holder`'s path and
 *  `patch` the change set's directory; `io` is for tests. */
export async function deleteIfSame(holder: Dir, folder: string, name: string, was: string | undefined, patch: string, io: MoveIo = systemIo): Promise<string | undefined> {
  const records = removingDir(patch);
  mkdirSync(records, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const record = join(records, `${id}.json`);
  const known: Removal = { from: join(folder, name), names: [], was, is: await markAt(holder, name) };
  const note = (path: string): void => { known.names.push(path); writeDurably(record, known); };
  /** A private folder for this one file: in the application's own storage, else on the file's drive. */
  const place = (dir: string, access: string) => async (): Promise<TrashPlace> => {
    mkdirSync(access, { mode: 0o700 });
    note(join(dir, name));
    return { item: join(access, name), discard: () => removeIfEmpty(access) };
  };
  const local = `.wb-removing-${id}`;
  active.add(id);
  try {
    let taken: TrashPlace | undefined;
    const own = join(realpathSync(records), id);
    try {
      taken = await takeIntoTrash(holder.at(name), [place(own, own), place(join(folder, local), holder.at(local))]);
      if (!taken) throw new Error(`${name} cannot be taken aside on its own drive.`);
    } catch (error) {
      // The one move that was tried is a single step: with the name still here, nothing was taken.
      if (holder.lstat(name)) await forget(records, id, known.names);
      throw error;
    }
    const item = known.names.at(-1)!;
    const private_ = Dir.root(dirname(item));
    try {
      const outcome = await keepIfSeen(taken.item, holder.at(name), async () => {
        known.is = await markAt(private_, name);
        writeDurably(record, known);
        return was !== undefined && known.is === was;
      }, io, async (held) => note(besideOf(item, held)));
      if (outcome.outcome === "taken") {
        // The only removal of a file: by a name that was made up a moment ago and nothing else knows.
        private_.unlink(name);
        await forget(records, id, known.names);
        return undefined;
      }
      if (outcome.outcome === "kept") return join(dirname(item), basename(outcome.item));
      await taken.discard();
      if (await seenAt(known.from, [known.is])) await forget(records, id, known.names);
      return known.from;
    } finally { private_.close(); }
  } finally { active.delete(id); }
}

/** A file a removal moved and did not finish with. Without `item` it cannot be found now. */
export interface Stranded {
  readonly id: string;
  readonly from: string;
  /** Every name it may have, as recorded. */
  readonly names: readonly string[];
  readonly item?: string;
  readonly bytes?: number;
  readonly digest?: string | undefined;
}

const RECORD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

async function readRecord(store: string, id: string): Promise<Removal> {
  if (!RECORD_ID.test(id)) throw new Error("unknown file");
  return JSON.parse(await readFile(join(store, ".removing", `${id}.json`), "utf8")) as Removal;
}

/** The first recorded name that holds something now. Not finding one proves nothing. */
async function locate(names: readonly string[]): Promise<{ item: string; bytes: number } | undefined> {
  for (const item of names) {
    try {
      const info = await lstat(item);
      if (!info.isDirectory()) return { item, bytes: info.size };
    } catch { /* not there, or its drive is away */ }
  }
  return undefined;
}

export async function listStranded(store: string): Promise<Stranded[]> {
  const found: Stranded[] = [];
  const records = join(store, ".removing");
  for (const file of await readdir(records).catch(() => [] as string[])) {
    const id = file.replace(/\.json$/, "");
    if (id === file || !RECORD_ID.test(id) || active.has(id)) continue;
    try {
      const known = await readRecord(store, id);
      const at = await locate(known.names);
      if (!at && await seenAt(known.from, [known.was, known.is])) { await forget(records, id, known.names); continue; }
      let digest: string | undefined;
      if (at) {
        const holder = Dir.root(dirname(at.item));
        try { digest = await markAt(holder, basename(at.item)); }
        finally { holder.close(); }
      }
      found.push({ id, from: known.from, names: known.names, ...at, ...(at ? { digest } : {}) });
    } catch { /* an unreadable record stays as it is */ }
  }
  return found;
}

export type Decision =
  | { readonly action: "put-back" }
  /** The file as it was shown: only that is deleted. */
  | { readonly action: "delete"; readonly item: string; readonly digest: string | undefined }
  /** Stop listing a file that cannot be found. Nothing is touched. */
  | { readonly action: "dismiss" };

/** The person's decision about such a file. Putting it back never replaces anything. `io` is for tests. */
export async function settleStranded(store: string, id: string, decision: Decision, io: MoveIo = systemIo): Promise<void> {
  if (active.has(id)) throw new Error("This file is being removed.");
  const known = await readRecord(store, id);
  const records = join(store, ".removing");
  const at = await locate(known.names);
  active.add(id);
  try {
    if (decision.action === "dismiss") {
      if (at) throw new Error("It can be found again. Put it back or delete it.");
      return await forget(records, id, known.names);
    }
    const item = decision.action === "delete" ? decision.item : at?.item;
    if (!item || !known.names.includes(item)) throw new Error("It cannot be found now, perhaps its drive is not connected.");
    const holder = Dir.root(dirname(item));
    try {
      const name = basename(item);
      const now = await markAt(holder, name);
      if (decision.action === "delete") {
        if (now === undefined || now !== decision.digest) throw new Error("It is not as it was shown. Look again before deleting it.");
        holder.unlink(name);
        // Other names it may have been copied or linked to stay listed.
        if (!await locate(known.names)) await forget(records, id, known.names);
        return;
      }
      known.is = now;
      writeDurably(join(records, `${id}.json`), known);
      const to = Dir.root(dirname(known.from));
      try {
        const there = to.lstat(basename(known.from));
        const here = holder.lstat(name);
        // Linked into place already, and only the name Workbench made up is left over.
        if (there && here && there.dev === here.dev && there.ino === here.ino && privateFolder(id, item)) holder.unlink(name);
        else await placeExclusive(holder.at(name), to.at(basename(known.from)), io, async (held) => {
          known.names.push(besideOf(item, held));
          writeDurably(join(records, `${id}.json`), known);
        }).catch((error: NodeJS.ErrnoException) => {
          throw new Error(error.code === "EEXIST" ? "Something else has that name now. Move it away, then put this back."
            : error.code === "EXDEV" ? `It is on another drive than where it was. Copy it yourself from ${item}.` : error.message);
        });
      } finally { to.close(); }
      if (!await seenAt(known.from, [now])) throw new Error("It was moved back but cannot be seen there as it was. It stays listed.");
      await forget(records, id, known.names);
    } finally { holder.close(); }
  } finally { active.delete(id); }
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
      const { names, odd } = await holder.entries(new Slice(), { left: 2 });
      if (odd.length === 0 && names.length === 1 && names[0] === ".gitignore") await deleteIfSame(holder, top, ".gitignore", `f:${createHash("sha256").update(IGNORE_ALL).digest("hex")}`, patch);
    } finally { holder.close(); }
    await removeEmpty(top);
  } catch { /* already gone */ }
}
