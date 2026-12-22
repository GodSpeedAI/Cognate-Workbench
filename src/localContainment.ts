// The local machine's file port, held to the workspace root by where a path really leads. The check is
// made on the file that was opened, so a link swapped in between cannot redirect the read or the write.
import { constants, realpathSync } from "node:fs";
import { mkdir, open, readdir, readlink, realpath, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { localExecutionWorld, PathEscapeError, type ExecutionWorldProvider, type LocalExecutionWorldOptions } from "@godspeedai/cognate-execution";
import { FileExistsError, type CreatingFileSystem } from "./capabilities/agentPorts.ts";
import { MAX_HOST_READ_BYTES, readBounded, readFileBounded } from "./boundedRead.ts";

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

/** Puts `content` where `existing` is by renaming a new file over its name, inside the same held folder.
 *  Nothing is written into the old file: another name for it (a hard link) keeps what it had, and a crash
 *  leaves the old content or the new, never part of one. */
async function replaceInside(root: string, existing: FileHandle, path: string, content: string): Promise<void> {
  const target = await locationOf(existing, path);
  const { mode } = await existing.stat();
  const folder = await openInside(root, dirname(target), constants.O_RDONLY | DIRECTORY);
  const within = (entry: string) => join(LINUX ? `/proc/self/fd/${folder.fd}` : dirname(target), entry);
  const next = within(`.${randomUUID()}.tmp`);
  try {
    const file = await open(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    await using(file, async (handle) => {
      await handle.writeFile(content, "utf8");
      await handle.chmod(mode & 0o7777);
      await handle.sync();
    });
    await rename(next, within(basename(target)));
  } catch (error) {
    await rm(next, { force: true });
    throw error;
  } finally {
    await folder.close();
  }
}

/** Creates `path` one folder at a time, each made inside an already checked and held parent. */
async function createInside(root: string, path: string, content: string): Promise<void> {
  const parts = relative(root, path).split(sep);
  const name = parts.pop()!;
  let at = root;
  let held = await openInside(root, at, constants.O_RDONLY | DIRECTORY);
  const within = (entry: string) => join(LINUX ? `/proc/self/fd/${held.fd}` : at, entry);
  try {
    for (const part of parts) {
      const next = within(part);
      await mkdir(next).catch((error) => { if (code(error) !== "EEXIST") throw error; });
      const child = await openInside(root, next, constants.O_RDONLY | DIRECTORY);
      at = await locationOf(child, next);
      await held.close();
      held = child;
    }
    // O_EXCL refuses a link already sitting at the name, so nothing is created wherever it points.
    const file = await open(within(name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW).catch((error) => {
      throw code(error) === "EEXIST" ? new FileExistsError(path) : error;
    });
    await using(file, (handle) => handle.writeFile(content, "utf8"));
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
    return using(handle, (file) => readBounded(file, bound));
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
        await mkdir(dirname(path), { recursive: true });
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
        if (root === undefined) return base.writeText(path, content);
        let handle: FileHandle;
        try {
          // Opened for writing, so a file the person made unwritable stays unwritten.
          handle = await openInside(root, path, constants.O_WRONLY | NONBLOCK);
        } catch (error) {
          if (code(error) !== "ENOENT") throw error;
          return createInside(root, resolve(path), content);
        }
        await using(handle, async (file) => {
          if (!(await file.stat()).isFile()) throw new Error(`not a regular file: ${path}`);
          await replaceInside(root, file, path, content);
        });
      },
  };
  return { ...world, fileSystem };
}
