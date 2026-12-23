// The trash at a workspace root, for files the application's own trash cannot take. Every folder on
// the way in is opened without following links and held open, so nothing placed there can be
// redirected. Only a folder carrying our marker is used; nothing else is adopted, and nothing but the
// empty folder of one entry is ever removed.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { removeIfEmpty } from "./fileMoves.ts";
import { WORKSPACE_TRASH, isWorkspaceTrash } from "./workspaceScope.ts";

export interface Folder {
  /** A path to `name` in the folder that keeps meaning this folder while it is open. */
  readonly at: (name: string) => string;
  readonly close: () => Promise<void>;
}

/** Refuses a folder whose real location is not allowed. */
export type CheckFolder = (real: string) => Promise<void>;

const MARKER = ".workbench-trash";
const MARK = "Deleted files waiting for Undo in Cognate Workbench.\n";
const IGNORE = "*\n"; // Keeps them out of Git.

/** The folder called `name` inside `parent`, refused when it is a link or not a folder. */
async function child(parent: Folder, name: string, check: CheckFolder): Promise<Folder> {
  const at = parent.at(name);
  if (!(await lstat(at)).isDirectory()) throw new Error(`${name} is not a folder`);
  if (process.platform !== "linux") return { at: (inner) => path.join(at, inner), close: async () => {} };
  const handle = await open(at, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const through = `/proc/self/fd/${handle.fd}`;
  try {
    await check(await readlink(through));
  } catch (error) {
    await handle.close();
    throw error;
  }
  return { at: (inner) => `${through}/${inner}`, close: () => handle.close() };
}

async function content(file: string): Promise<string | undefined> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      return stat.isFile() && stat.size < 1024 ? await handle.readFile("utf8") : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

const ours = async (folder: Folder): Promise<boolean> =>
  (await content(folder.at(MARKER))) === MARK && (await content(folder.at(".gitignore"))) === IGNORE;

/** A trash folder of ours at the root: an existing one, or a new one under a name nothing has. */
async function trashFolder(root: Folder, check: CheckFolder): Promise<{ readonly name: string; readonly folder: Folder }> {
  const names = (await readdir(root.at("."))).filter(isWorkspaceTrash).sort();
  for (const name of names) {
    const folder = await child(root, name, check).catch(() => undefined);
    if (!folder) continue;
    if (await ours(folder)) return { name, folder };
    await folder.close();
  }
  const name = names.includes(WORKSPACE_TRASH) ? `${WORKSPACE_TRASH}-${randomUUID()}` : WORKSPACE_TRASH;
  try {
    await mkdir(root.at(name), { mode: 0o700 });
  } catch (error) {
    // Another deletion made it first: look again, and use it only if it is one of ours.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return trashFolder(root, check);
    throw error;
  }
  const folder = await child(root, name, check);
  try {
    await writeFile(folder.at(".gitignore"), IGNORE, { flag: "wx" });
    await writeFile(folder.at(MARKER), MARK, { flag: "wx" });
  } catch (error) {
    await folder.close();
    throw error;
  }
  return { name, folder };
}

export interface TrashEntry {
  /** The trash folder's name at the root, to find the entry again. */
  readonly folder: string;
  readonly item: string;
  /** Remove the entry's folder, if nothing is in it. */
  readonly discard: () => Promise<void>;
  readonly close: () => Promise<void>;
}

/** What a deleted thing is called inside its entry: made up, with a suffix while it is being moved. */
const ITEM = /^item-[0-9a-f-]{36}( \(being moved [0-9a-f-]{36}\))?$/;
export const newItemName = (): string => `item-${randomUUID()}`;
export const isItemName = (name: unknown): name is string => typeof name === "string" && ITEM.test(name);

async function entry(name: string, top: Folder, id: string, item: string, check: CheckFolder): Promise<TrashEntry> {
  try {
    const inner = await child(top, id, check);
    return {
      folder: name,
      item: inner.at(item),
      discard: () => removeIfEmpty(top.at(id)),
      close: async () => {
        await inner.close();
        await top.close();
      },
    };
  } catch (error) {
    await top.close();
    throw error;
  }
}

export async function newTrashEntry(root: Folder, id: string, check: CheckFolder): Promise<TrashEntry> {
  const { name, folder } = await trashFolder(root, check);
  await mkdir(folder.at(id), { mode: 0o700 }).catch(async (error: unknown) => {
    await folder.close();
    throw error;
  });
  return entry(name, folder, id, newItemName(), check);
}

export async function openTrashEntry(root: Folder, name: string, id: string, item: string, check: CheckFolder): Promise<TrashEntry> {
  if (!isWorkspaceTrash(name) || !isItemName(item)) throw new Error("unknown trash folder");
  return entry(name, await child(root, name, check), id, item, check);
}
