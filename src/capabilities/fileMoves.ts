// Moving files and folders so that nothing is ever replaced and nothing is removed unless it is the
// thing that was meant. A plain rename replaces whatever holds the target name, so checking first and
// renaming after loses a file when two moves race.
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { cp, link, lstat, readdir, readFile, readlink, rename, rm, unlink } from "node:fs/promises";
import * as path from "node:path";

export interface MoveIo {
  /** Move on one filesystem, failing with EEXIST when the target name is taken and EXDEV across filesystems. */
  readonly place: (from: string, to: string) => Promise<void>;
  readonly copy: (from: string, to: string) => Promise<void>;
}

const failed = (code: string, message = code): NodeJS.ErrnoException => Object.assign(new Error(message), { code });

type NoReplace = (from: string, to: string) => number;

/** The kernel's own no-replace rename, as an errno (0 on success). Undefined when it cannot be reached. */
const noReplace: NoReplace | undefined = (() => {
  const text = (value: string) => ptr(Buffer.from(`${value}\0`));
  try {
    if (process.platform === "linux") {
      const lib = dlopen("libc.so.6", {
        renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
        __errno_location: { args: [], returns: FFIType.ptr },
      });
      const AT_FDCWD = -100;
      const RENAME_NOREPLACE = 1;
      return (from, to) => (lib.symbols.renameat2(AT_FDCWD, text(from), AT_FDCWD, text(to), RENAME_NOREPLACE) === 0 ? 0 : read.i32(lib.symbols.__errno_location()!));
    }
    if (process.platform === "darwin") {
      const lib = dlopen("libSystem.B.dylib", {
        renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
        __error: { args: [], returns: FFIType.ptr },
      });
      const RENAME_EXCL = 4;
      return (from, to) => (lib.symbols.renamex_np(text(from), text(to), RENAME_EXCL) === 0 ? 0 : read.i32(lib.symbols.__error()!));
    }
  } catch {
    // Another C library: files fall back to link and unlink, folders are refused.
  }
  return undefined;
})();

const ERRNO: Readonly<Record<number, string>> = { 1: "EPERM", 2: "ENOENT", 13: "EACCES", 17: "EEXIST", 18: "EXDEV", 20: "ENOTDIR", 21: "EISDIR", 39: "ENOTEMPTY" };

export async function placeExclusive(from: string, to: string): Promise<void> {
  const errno = noReplace?.(from, to);
  if (errno === 0) return;
  const code = errno === undefined ? undefined : ERRNO[errno];
  if (code !== undefined && code !== "EPERM") throw failed(code);
  const source = await lstat(from);
  if (source.isDirectory()) {
    // Windows refuses to move a folder onto an existing name by itself.
    if (process.platform === "win32") return rename(from, to);
    throw failed("EUNSAFE", "this folder cannot be moved here without risking another one");
  }
  await link(from, to);
  const [now, linked] = await Promise.all([lstat(from), lstat(to)]);
  if (now.ino !== linked.ino || now.dev !== linked.dev) {
    await unlink(to);
    throw failed("ECHANGED", "it changed while being moved");
  }
  await unlink(from).catch(async (error) => {
    await unlink(to);
    throw error;
  });
}

const io: MoveIo = {
  place: placeExclusive,
  copy: (from, to) => cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false }),
};

async function same(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([lstat(a), lstat(b)]);
  if (left.isSymbolicLink()) return right.isSymbolicLink() && (await readlink(a)) === (await readlink(b));
  if (left.isFile()) return right.isFile() && left.size === right.size && (await readFile(a)).equals(await readFile(b));
  if (!left.isDirectory() || !right.isDirectory()) return false;
  const [names, copied] = await Promise.all([readdir(a), readdir(b)]);
  if (names.sort().join("\0") !== copied.sort().join("\0")) return false;
  for (const name of names) {
    if (!(await same(path.join(a, name), path.join(b, name)))) return false;
  }
  return true;
}

/**
 * Move `from` to the free name `to`. `check` sees what was actually taken, out of reach of its old
 * name, and throwing from it puts it back. Across filesystems the original is set aside, copied,
 * compared and only then removed.
 */
export async function moveExclusive(from: string, to: string, moves: MoveIo = io, check?: (taken: string) => Promise<void>): Promise<void> {
  const putBack = async (taken: string, error: unknown): Promise<never> => {
    await moves.place(taken, from).catch(() => {
      throw new Error(`the name was taken again while moving, so the original is kept at ${taken}`);
    });
    throw error;
  };
  try {
    await moves.place(from, to);
    await check?.(to).catch((error) => putBack(to, error));
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  const aside = path.join(path.dirname(from), `.wb-moving-${randomUUID()}`);
  const staging = path.join(path.dirname(to), `.wb-copying-${randomUUID()}`);
  await moves.place(from, aside);
  try {
    await check?.(aside);
    await moves.copy(aside, staging);
    if (!(await same(aside, staging))) throw failed("ECHANGED", "it changed while being moved, so it was left where it was");
    await moves.place(staging, to);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    await putBack(aside, error);
  }
  await rm(aside, { recursive: true, force: true });
}
