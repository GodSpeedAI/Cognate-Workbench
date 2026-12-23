// The local machine's file port, held to the workspace root by where a path really leads. The check is
// made on the file that was opened, so a link swapped in between cannot redirect the read or the write.
import { assertMayAct } from "./effectGate.ts";
import { constants, realpathSync } from "node:fs";
import { mkdir, open, readdir, readlink, realpath, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { localExecutionWorld, PathEscapeError, type ExecutionWorldProvider, type LocalExecutionWorldOptions } from "@godspeedai/cognate-execution";
import { FileExistsError, type CreatingFileSystem } from "./capabilities/agentPorts.ts";
import { FileTooLargeError, MAX_HOST_READ_BYTES, readBounded as readHandle, readFileBounded } from "./boundedRead.ts";
import { placeExclusive, readBounded } from "./capabilities/fileMoves.ts";
import { replaceIfUnchanged } from "./capabilities/fileReplace.ts";
import { contentVersion } from "./capabilities/workspaceFiles.ts";

const LINUX = process.platform === "linux";
const DIRECTORY = constants.O_DIRECTORY ?? 0;
// A named pipe must not hold the server waiting for a writer.
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const code = (error: unknown) => (error as { code?: string }).code;

/** Where a folder really is, whether or not it exists yet. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (code(error) !== "ENOENT" || dirname(path) === path) throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

/** Where the opened file really is. Linux answers for the descriptor itself; elsewhere the path is
 *  followed again and must still name the same file. */
async function locationOf(handle: FileHandle, path: string): Promise<string> {
  if (LINUX) return readlink(`/proc/self/fd/${handle.fd}`);
  const real = await realpath(path);
  const [opened, named] = await Promise.all([handle.stat({ bigint: true }), stat(real, { bigint: true })]);
  if (opened.dev !== named.dev || opened.ino !== named.ino) throw new PathEscapeError(path);
  return real;
}

async function openInside(realRoot: string, path: string, flags: number): Promise<FileHandle> {
  const handle = await open(path, flags);
  try {
    if (!inside(realRoot, await locationOf(handle, path))) throw new PathEscapeError(path);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function using<T>(handle: FileHandle, work: (handle: FileHandle) => Promise<T>): Promise<T> {
  try {
    return await work(handle);
  } finally {
    await handle.close();
  }
}

/** Asked inside whatever puts bytes under a name, after the reads and preparation it needed. */
const commit = (): Promise<void> => assertMayAct("file");

/** Replaces the file at `path`, inside the folder held, only if it still holds what was read (`expected`, or
 *  what is there now). Without a file there, the content is put there as a new one. */
async function replaceHeld(root: string, resolved: string, path: string, content: string, expected?: string): Promise<void> {
  let existing: FileHandle;
  try {
    // Opened for writing, so a file the person made unwritable stays unwritten.
    existing = await openInside(root, path, constants.O_WRONLY | NONBLOCK);
  } catch (error) {
    if (code(error) !== "ENOENT" || expected !== undefined) throw error;
    return createInside(root, resolved, content);
  }
  await using(existing, async (handle) => {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error(`not a regular file: ${path}`);
    const target = await locationOf(handle, path);
    const folder = await openInside(root, dirname(target), constants.O_RDONLY | DIRECTORY);
    try {
      const file = join(LINUX ? `/proc/self/fd/${folder.fd}` : dirname(target), basename(target));
      let version = expected;
      if (version === undefined) {
        const now = await readBounded(file, MAX_HOST_READ_BYTES);
        if (!now) throw new FileTooLargeError(MAX_HOST_READ_BYTES);
        version = contentVersion(now.bytes);
      }
      await commit();
      const { saved, kept } = await replaceIfUnchanged(file, Buffer.from(content, "utf8"), stats.mode & 0o7777, version);
      if (saved) return;
      throw new Error(`${path} changed while it was being written, so it was not replaced${kept ? `; what could not be put back is kept beside it as ${kept}` : ""}. Read it again.`);
    } finally {
      await folder.close();
    }
  });
}

/** Creates `path` one folder at a time, each made inside an already checked and held parent. The content is
 *  written under a name of its own first, so the file appears whole or not at all, and replaces nothing. */
async function createInside(root: string, path: string, content: string): Promise<void> {
  const parts = relative(root, path).split(sep);
  const name = parts.pop()!;
  let at = root;
  let held = await openInside(root, at, constants.O_RDONLY | DIRECTORY);
  const within = (entry: string) => join(LINUX ? `/proc/self/fd/${held.fd}` : at, entry);
  try {
    for (const part of parts) {
      const next = within(part);
      await commit();
      await mkdir(next).catch((error) => { if (code(error) !== "EEXIST") throw error; });
      const child = await openInside(root, next, constants.O_RDONLY | DIRECTORY);
      at = await locationOf(child, next);
      await held.close();
      held = child;
    }
    const temp = within(`.wb-save-${randomUUID()}`);
    await commit();
    const file = await open(temp, "wx");
    try {
      await using(file, async (handle) => {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      });
      await commit();
      await placeExclusive(temp, within(name), undefined, commit);
    } catch (error) {
      await rm(temp, { force: true });
      throw code(error) === "EEXIST" ? new FileExistsError(path) : error;
    }
  } finally {
    await held.close();
  }
}

export function containedLocalWorld(options?: LocalExecutionWorldOptions): ExecutionWorldProvider {
  const world = localExecutionWorld(options);
  const base = world.fileSystem;
  // Real locations only, so what a path is checked against never depends on how a root was spelled.
  const roots = new Set<string>();
  /** The closest root containing the path. A path never issued (an operator's own browsing) has none. */
  const rootOf = (path: string) => [...roots].filter((root) => inside(root, path)).sort((a, b) => b.length - a.length)[0];

  /** For questions that open nothing: what exists must lie inside its root. */
  const checked = async (path: string): Promise<string> => {
    const root = rootOf(resolve(path));
    if (root === undefined) return path;
    const real = await realpath(path).catch(() => undefined);
    if (real === undefined) return path;
    if (!inside(root, real)) throw new PathEscapeError(path);
    return real;
  };

  const readTextUpTo = async (path: string, limit: number): Promise<string> => {
    const bound = Math.min(limit, MAX_HOST_READ_BYTES);
    const root = rootOf(resolve(path));
    if (root === undefined) return readFileBounded(path, bound);
    const handle = await openInside(root, path, constants.O_RDONLY | NONBLOCK);
    return using(handle, (file) => readHandle(file, bound));
  };

  const fileSystem: CreatingFileSystem = {
      ...base,
      /** Issues paths under the root's real location, whichever way the root and the path were written. */
      resolve(root, path) {
        const typed = resolve(root);
        const real = canonical(typed);
        const target = resolve(typed, path);
        const issued = inside(typed, target) ? join(real, relative(typed, target)) : base.resolve(real, path);
        roots.add(real);
        return issued;
      },
      async createText(path, content) {
        const root = rootOf(resolve(path));
        if (root !== undefined) return createInside(root, resolve(path), content);
        await commit();
        await mkdir(dirname(path), { recursive: true });
        await commit();
        await writeFile(path, content, { encoding: "utf8", flag: "wx" }).catch((error) => {
          throw code(error) === "EEXIST" ? new FileExistsError(path) : error;
        });
      },
      stat: async (path) => base.stat(await checked(path)),
      exists: async (path) => base.exists(await checked(path)),
      version: async (path) => base.version(await checked(path)),
      readText: (path) => readTextUpTo(path, MAX_HOST_READ_BYTES),
      readTextUpTo,
      async list(path) {
        const root = rootOf(resolve(path));
        if (root === undefined) return base.list(path);
        const handle = await openInside(root, path, constants.O_RDONLY | DIRECTORY);
        return using(handle, async (dir) => {
          const entries = await readdir(LINUX ? `/proc/self/fd/${dir.fd}` : path, { withFileTypes: true });
          return entries.map((e) => ({ name: e.name, kind: e.isFile() ? ("file" as const) : e.isDirectory() ? ("directory" as const) : ("other" as const) }));
        });
      },
      async writeText(path, content) {
        const root = rootOf(resolve(path));
        if (root === undefined) {
          await commit();
          return base.writeText(path, content);
        }
        await replaceHeld(root, resolve(path), path, content);
      },
      async replaceText(path, content, read) {
        const root = rootOf(resolve(path));
        if (root === undefined) throw new PathEscapeError(path);
        await replaceHeld(root, resolve(path), path, content, contentVersion(Buffer.from(read, "utf8")));
      },
  };
  return { ...world, fileSystem };
}
