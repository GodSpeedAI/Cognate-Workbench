// Moving files and folders without replacing or losing anything. Nothing is ever copied and then
// removed. A plain rename replaces whatever holds the target name, so none is made onto a name anyone
// else could hold: a move takes a free name with the kernel's no-replace rename or with a second link.
// The two plain renames are `renameToFresh`, to a name made up that instant, and `renameFolder`,
// which by the kernel's own rules can replace nothing but an empty folder.
import { dlopen, FFIType, read } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, rmdir, stat, unlink, writeFile, type FileHandle } from "node:fs/promises";
import * as path from "node:path";

const failed = (code: string, message = code): NodeJS.ErrnoException => Object.assign(new Error(message), { code });

type Rename2 = (from: string, to: string) => number;

/**
 * The kernel's own renames that a plain one cannot do, as an errno (0 on success): to a name that must
 * be free, and swapping two names. Undefined when they cannot be reached.
 */
const kernel: { readonly noReplace: Rename2; readonly exchange: Rename2 } | undefined = (() => {
  // Passed as buffers, not as addresses: an address alone does not keep its bytes alive for the call.
  const text = (value: string) => Buffer.from(`${value}\0`);
  // A failed call is never reported as 0, which means success here.
  const reason = (errno: number) => (errno === 0 ? -1 : errno);
  try {
    if (process.platform === "linux") {
      const lib = dlopen("libc.so.6", {
        renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
        __errno_location: { args: [], returns: FFIType.ptr },
      });
      const AT_FDCWD = -100;
      const flagged = (flag: number): Rename2 => (from, to) =>
        (lib.symbols.renameat2(AT_FDCWD, text(from), AT_FDCWD, text(to), flag) === 0 ? 0 : reason(read.i32(lib.symbols.__errno_location()!)));
      return { noReplace: flagged(1), exchange: flagged(2) };
    }
    if (process.platform === "darwin") {
      const lib = dlopen("libSystem.B.dylib", {
        renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
        __error: { args: [], returns: FFIType.ptr },
      });
      const flagged = (flag: number): Rename2 => (from, to) =>
        (lib.symbols.renamex_np(text(from), text(to), flag) === 0 ? 0 : reason(read.i32(lib.symbols.__error()!)));
      return { noReplace: flagged(4), exchange: flagged(2) };
    }
  } catch {
    // Another C library: the fallback below does without it.
  }
  return undefined;
})();

const ERRNO: Readonly<Record<number, string>> = { 2: "ENOENT", 13: "EACCES", 16: "EBUSY", 17: "EEXIST", 18: "EXDEV", 20: "ENOTDIR", 21: "EISDIR", 30: "EROFS", 39: "ENOTEMPTY", 66: "ENOTEMPTY" };
/** What a kernel or filesystem answers when it has no no-replace rename (drvfs answers EINVAL). */
const UNSUPPORTED = new Set([1, 22, 38, 45, 78, 95]);

export interface MoveIo {
  readonly noReplace: Rename2 | undefined;
  readonly exchange: Rename2 | undefined;
  readonly link: (from: string, to: string) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  /** A plain rename of a folder cannot replace a file or a folder with anything in it (Linux's rename). */
  readonly renamesFolders: boolean;
  /** What a path leads to. */
  readonly identify: (file: string) => Promise<{ readonly dev: number; readonly ino: number }>;
}

export const systemIo: MoveIo = { noReplace: kernel?.noReplace, exchange: kernel?.exchange, link, rename, renamesFolders: process.platform === "linux", identify: lstat };

const exists = (file: string, look: (file: string) => Promise<unknown> = lstat): Promise<boolean> => look(file).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

/**
 * A file's bytes, read from one open descriptor and never more than `max` of them, or undefined when
 * it is not a file or holds more. A link at the name is not followed.
 */
export async function readBounded(file: string, max: number): Promise<{ readonly bytes: Buffer; readonly mode: number } | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP") return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > max) return undefined;
    const bytes = await upTo(handle, max);
    return bytes && { bytes, mode: stat.mode & 0o7777 };
  } finally {
    await handle.close();
  }
}

/** Everything left in an open file, or undefined when it is more than `max` bytes, however it grows. */
export async function upTo(handle: FileHandle, max: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(64 * 1024, max + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) return Buffer.concat(chunks, total);
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (total > max) return undefined;
  }
}

/** The one plain rename here. `fresh` was made up this instant, so there is nothing for it to replace. */
export async function renameToFresh(from: string, fresh: string, io: MoveIo = systemIo): Promise<void> {
  const errno = io.noReplace?.(from, fresh);
  if (errno === 0) return;
  if (errno !== undefined && !UNSUPPORTED.has(errno)) throw failed(ERRNO[errno] ?? `errno ${errno}`);
  await io.rename(from, fresh);
}

/** Take what is at `from` out of reach of its name, in one step, to a new name beside it. */
export async function takeAside(from: string, prefix: string, io: MoveIo = systemIo): Promise<string> {
  const aside = path.join(path.dirname(from), `${prefix}${randomUUID()}`);
  await renameToFresh(from, aside, io);
  return aside;
}

/**
 * A folder to a name that is free, where there is no no-replace rename. Linux's rename of a folder
 * fails on a file (ENOTDIR) and on a folder with contents (ENOTEMPTY), so the one thing it can replace
 * is an empty folder made at that name after it was found free: that is the limit that remains.
 *
 * `held` must be a name made up for this move. Nobody else knows it, so what is checked there is what
 * is moved: under a shared name a file could be swapped in and renamed over another file.
 */
export async function renameFolder(held: string, to: string, io: MoveIo = systemIo): Promise<void> {
  if (!(await lstat(held)).isDirectory()) throw failed("ECHANGED", "it changed while being moved");
  if (await exists(to, io.identify)) throw failed("EEXIST");
  await io.rename(held, to);
}

/** The name something has while it is being moved: visible, and saying what it was. */
export function movingName(from: string): string {
  let was = path.basename(from).replace(/ \(being moved [0-9a-f-]{36}\)$/, "");
  while (Buffer.byteLength(was) > 180) was = was.slice(0, -1);
  return path.join(path.dirname(from), `${was} (being moved ${randomUUID()})`);
}

/** The second step of a move: a held file or folder to a name that must be free. */
async function settle(held: string, to: string, io: MoveIo): Promise<void> {
  const errno = io.noReplace?.(held, to);
  if (errno === 0) return;
  if (errno !== undefined && !UNSUPPORTED.has(errno)) throw failed(ERRNO[errno] ?? `errno ${errno}`);
  if (io.renamesFolders && (await lstat(held)).isDirectory()) return renameFolder(held, to, io);
  await io.link(held, to);
  // It is at its new name: a second name left behind is litter, not a failed move.
  await unlink(held).catch(() => {});
}

/** Fails, having touched nothing of the person's, where `settle` cannot work: tried on a throwaway of our own. */
async function requireSettle(from: string, to: string, folder: boolean, io: MoveIo): Promise<void> {
  const [here, there] = await Promise.all([stat(path.dirname(from)), stat(path.dirname(to))]);
  if (here.dev !== there.dev) throw failed("EXDEV");
  const probe = path.join(path.dirname(to), `.wb-probe-${randomUUID()}`);
  const second = `${probe}-moved`;
  if (folder) await mkdir(probe);
  else await writeFile(probe, "", { flag: "wx" });
  try {
    await settle(probe, second, io);
  } catch {
    throw failed("EUNSAFE", `${folder ? "folders" : "files"} on this drive cannot be renamed without risking another one`);
  } finally {
    for (const left of [probe, second]) await (folder ? rmdir(left) : unlink(left)).catch(() => {});
  }
}

/** Whether a folder here can be moved to a name that must be free, and so put back after deleting. */
export const movesFolders = (folder: string, io: MoveIo = systemIo): Promise<boolean> =>
  requireSettle(path.join(folder, "from"), path.join(folder, "to"), true, io).then(() => true, () => false);

/** Told the name in between before anything takes it, so that whoever recovers knows where to look. */
export type NoteHeld = (held: string) => Promise<void>;

/**
 * A move in two steps: out of reach of its name, then to the free one, so that what is checked and moved
 * is what was taken. Nothing leaves its name unless the second step works here and `record` has the
 * name in between. Where the second step fails it goes back, or stays under that name.
 */
async function viaHeld(from: string, to: string, io: MoveIo, record: NoteHeld | undefined): Promise<void> {
  const folder = (await lstat(from)).isDirectory();
  await requireSettle(from, to, folder, io);
  const held = movingName(from);
  await record?.(held);
  await renameToFresh(from, held, io);
  try {
    if ((await lstat(held)).isDirectory() !== folder) throw failed("ECHANGED", "it changed while being moved");
    await settle(held, to, io);
  } catch (error) {
    await settle(held, from, io).catch(() => {
      throw Object.assign(failed("EKEPT", `it could not be moved, and is kept next to where it was as ${path.basename(held)}`), { keptAt: held });
    });
    throw error;
  }
}

/**
 * Whether `to` is only another spelling of `from`: the same file in the same folder, on a volume that
 * does not tell the two apart. Two real names for one file are both listed, and do not count.
 */
async function sameEntry(from: string, to: string, io: MoveIo): Promise<boolean> {
  const name = path.basename(to);
  if (path.basename(from) === name || path.basename(from).toLowerCase() !== name.toLowerCase()) return false;
  const [here, there, one, other] = await Promise.all([stat(path.dirname(from)), stat(path.dirname(to)), io.identify(from), io.identify(to).catch(() => undefined)]);
  return here.dev === there.dev && here.ino === there.ino && one.dev === other?.dev && one.ino === other.ino
    && !(await readdir(path.dirname(to))).includes(name);
}

/** Move to a name that must be free. EEXIST when it is taken, EXDEV across filesystems. */
export async function placeExclusive(from: string, to: string, io: MoveIo = systemIo, record?: NoteHeld): Promise<void> {
  const errno = io.noReplace?.(from, to);
  if (errno === 0) return;
  // Another spelling of the same entry: by way of a new name, so nothing is replaced if it was not.
  if (errno === 17 && (await sameEntry(from, to, io))) return viaHeld(from, to, io, record);
  if (errno !== undefined && !UNSUPPORTED.has(errno)) throw failed(ERRNO[errno] ?? `errno ${errno}`);
  if (!(await sameEntry(from, to, io).catch(() => false)) && (await exists(to, io.identify))) throw failed("EEXIST");
  return viaHeld(from, to, io, record);
}

/**
 * Swap what two names hold, in one step. False, with nothing changed, where the filesystem cannot.
 */
export function exchange(one: string, other: string, io: MoveIo = systemIo): boolean {
  const errno = io.exchange?.(one, other);
  if (errno === 0) return true;
  if (errno === undefined || UNSUPPORTED.has(errno)) return false;
  throw failed(ERRNO[errno] ?? `errno ${errno}`);
}

/** Where a failed `placeExclusive` had to leave the file, if not under the name it had. */
export const keptAt = (error: unknown): string | undefined => (error as { keptAt?: string } | undefined)?.keptAt;

const described = (from: string, to: string) => `"${from}" is on a different drive or mount than "${to}", so it cannot be moved there from here. Nothing was changed.`;

/** `placeExclusive`, saying in plain words when the two places are on different filesystems. */
export async function moveWithin(from: string, to: string, names: { readonly from: string; readonly to: string }, io: MoveIo = systemIo, record?: NoteHeld): Promise<void> {
  await placeExclusive(from, to, io, record).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EXDEV") throw new Error(described(names.from, names.to));
    throw error;
  });
}

/** A place in a trash: `item` is a name made up for this deletion, which nothing else has. */
export interface TrashPlace {
  readonly item: string;
  /** Remove the still empty place. */
  readonly discard: () => Promise<void>;
}

/**
 * Move `from` into the first of the trash places that is on its filesystem. Undefined, with nothing
 * changed, when none is.
 */
export async function takeIntoTrash(from: string, places: readonly (() => Promise<TrashPlace>)[], move: (from: string, to: string) => Promise<void> = renameToFresh): Promise<TrashPlace | undefined> {
  for (const open of places) {
    const place = await open();
    try {
      await move(from, place.item);
      return place;
    } catch (error) {
      await place.discard();
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    }
  }
  return undefined;
}

/**
 * After `item` was taken from `from` into the trash: if it is not what the person saw it goes back,
 * or, when its name is taken again, stays in the trash, under the name `item` in the answer.
 */
export async function keepIfSeen(item: string, from: string, seen: () => Promise<boolean>, io: MoveIo = systemIo, record?: NoteHeld): Promise<{ readonly outcome: "taken" | "put-back" | "kept"; readonly item: string }> {
  // What cannot be checked was not seen.
  if (await seen().catch(() => false)) return { outcome: "taken", item };
  return placeExclusive(item, from, io, record).then(
    () => ({ outcome: "put-back" as const, item }),
    (error: unknown) => ({ outcome: "kept" as const, item: keptAt(error) ?? item }),
  );
}

/** Remove a trash folder that has been emptied; anything still in it stays. */
export const removeIfEmpty = (folder: string): Promise<void> => rmdir(folder).catch(() => {});
