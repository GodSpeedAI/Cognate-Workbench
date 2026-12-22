// The earlier versions Workbench set aside while applying changes. The apply log says what was moved
// where and which file it was, so what is listed or removed is exactly what Workbench put there. Nothing
// here runs by itself.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Dir } from "./beneath.ts";
import { RECOVERY_IN_TREE } from "./names.ts";
import { loadPatch, readJournal } from "./patch.ts";

/** One journal line. `mine` identifies a file we created. `original` (or `leftover`, a new file a crash
 *  left behind) is where a file is being moved, `was` which file, `folder` the recovery folder made for
 *  it. `done` closes the change. */
export interface Line {
  readonly i: number;
  readonly mine?: string;
  readonly original?: string;
  readonly leftover?: string;
  readonly was?: string;
  readonly folder?: string;
  readonly done?: true;
}

/** A file that is in a recovery folder now. */
export interface Held { readonly path: string; readonly folder: string; readonly bytes: number }

export const identity = (info: { readonly dev: bigint; readonly ino: bigint }): string => `${info.dev}:${info.ino}`;

export function readLog(dir: string): Line[] {
  try {
    // A line cut short by a crash says nothing.
    return readFileSync(join(dir, "apply.log"), "utf8").split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as Line] : []; } catch { return []; } });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function heldFiles(dir: string): Held[] {
  return readLog(dir).flatMap((line) => {
    const path = line.original ?? line.leftover;
    if (!path || !line.folder) return [];
    try {
      const info = lstatSync(path, { bigint: true });
      return identity(info) === line.was ? [{ path, folder: line.folder, bytes: Number(info.size) }] : [];
    } catch { return []; }
  });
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

const ENTRY_ID = /^[0-9a-f]{32}\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const patchDir = (store: string, id: string): string => {
  if (!ENTRY_ID.test(id)) throw new Error("unknown recovery folder");
  const [session, patch] = id.split("/") as [string, string];
  return join(store, session, "patches", patch);
};

export function listRecovery(store: string): RecoveryEntry[] {
  const entries = (path: string): string[] => { try { return readdirSync(path); } catch { return []; } };
  const found: RecoveryEntry[] = [];
  for (const session of entries(store)) {
    for (const patch of entries(join(store, session, "patches"))) {
      const id = `${session}/${patch}`;
      try {
        const dir = patchDir(store, id);
        const held = heldFiles(dir);
        if (!held.length) continue;
        found.push({ id, workspace: loadPatch(dir).root, folders: foldersOf(held), files: held.length, bytes: held.reduce((sum, h) => sum + h.bytes, 0), at: lstatSync(join(dir, "apply.log")).mtime.toISOString() });
      } catch { /* not a change set, or unreadable: nothing is offered for removal */ }
    }
  }
  return found.sort((a, b) => b.at.localeCompare(a.at));
}

/** Delete the files one change set set aside, then whatever folders that left empty. */
export function removeRecovery(store: string, id: string): { files: number; bytes: number } {
  const dir = patchDir(store, id);
  if (readJournal(dir).state === "applying") throw new Error("These changes are still being applied.");
  const held = heldFiles(dir);
  for (const file of held) {
    const holder = Dir.root(dirname(file.path));
    try { holder.unlink(basename(file.path)); }
    finally { holder.close(); }
  }
  for (const file of held) prune(dirname(file.path), file.folder);
  return { files: held.length, bytes: held.reduce((sum, h) => sum + h.bytes, 0) };
}

const removeEmpty = (path: string): boolean => {
  try {
    const above = Dir.root(dirname(path));
    try { above.rmdir(basename(path)); return true; }
    finally { above.close(); }
  } catch { return false; }
};

/** Remove `from` and its parents up to the recovery folder, as far as they are empty. */
function prune(from: string, folder: string): void {
  for (let at = from; at === folder || at.startsWith(`${folder}/`); at = dirname(at)) if (!removeEmpty(at)) return;
  // Inside a project, the folder above holds only the ignore file Workbench wrote.
  const top = dirname(folder);
  if (basename(top) !== RECOVERY_IN_TREE) return;
  try {
    const holder = Dir.root(top);
    try {
      const { names, odd } = holder.entries();
      if (odd.length === 0 && names.length === 1 && names[0] === ".gitignore" && readFileSync(holder.at(".gitignore"), "utf8") === "*\n") holder.unlink(".gitignore");
    } finally { holder.close(); }
    removeEmpty(top);
  } catch { /* already gone */ }
}
