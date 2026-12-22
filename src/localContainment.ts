// The local machine's file port, held to the workspace root by where a path really leads. The check is
// made on the file that was opened, so a link swapped in between cannot redirect the read or the write.
import { constants } from "node:fs";
import { mkdir, open, readdir, readlink, realpath, stat, type FileHandle } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { localExecutionWorld, PathEscapeError, type ExecutionWorldProvider, type LocalExecutionWorldOptions } from "@godspeedai/cognate-execution";

const LINUX = process.platform === "linux";
const DIRECTORY = constants.O_DIRECTORY ?? 0;
// A named pipe must not hold the server waiting for a writer.
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const code = (error: unknown) => (error as { code?: string }).code;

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

/** Creates `path` one folder at a time, each made inside an already checked and held parent. */
async function createInside(root: string, realRoot: string, path: string, content: string): Promise<void> {
  const parts = relative(root, path).split(sep);
  const name = parts.pop()!;
  let at = realRoot;
  let held = await openInside(realRoot, at, constants.O_RDONLY | DIRECTORY);
  const within = (entry: string) => join(LINUX ? `/proc/self/fd/${held.fd}` : at, entry);
  try {
    for (const part of parts) {
      const next = within(part);
      await mkdir(next).catch((error) => { if (code(error) !== "EEXIST") throw error; });
      const child = await openInside(realRoot, next, constants.O_RDONLY | DIRECTORY);
      at = await locationOf(child, next);
      await held.close();
      held = child;
    }
    // O_EXCL refuses a link already sitting at the name, so nothing is created wherever it points.
    const file = await open(within(name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW).catch((error) => {
      throw code(error) === "EEXIST" ? new PathEscapeError(path) : error;
    });
    await using(file, (handle) => handle.writeFile(content, "utf8"));
  } finally {
    await held.close();
  }
}

export function containedLocalWorld(options?: LocalExecutionWorldOptions): ExecutionWorldProvider {
  const world = localExecutionWorld(options);
  const base = world.fileSystem;
  const roots = new Set<string>();
  /** The closest root this path was issued under. A path never issued (an operator's own browsing) has none. */
  const rootOf = (path: string) => [...roots].filter((root) => inside(root, path)).sort((a, b) => b.length - a.length)[0];

  /** For questions that open nothing: what exists must lie inside its root. */
  const checked = async (path: string): Promise<string> => {
    const root = rootOf(resolve(path));
    if (root === undefined) return path;
    const real = await realpath(path).catch(() => undefined);
    if (real === undefined) return path;
    if (!inside(await realpath(root), real)) throw new PathEscapeError(path);
    return real;
  };

  return {
    ...world,
    fileSystem: {
      ...base,
      resolve(root, path) {
        const resolved = base.resolve(root, path);
        roots.add(resolve(root));
        return resolved;
      },
      stat: async (path) => base.stat(await checked(path)),
      exists: async (path) => base.exists(await checked(path)),
      version: async (path) => base.version(await checked(path)),
      async readText(path) {
        const root = rootOf(resolve(path));
        if (root === undefined) return base.readText(path);
        const handle = await openInside(await realpath(root), path, constants.O_RDONLY | NONBLOCK);
        return using(handle, async (file) => {
          if ((await file.stat()).isFIFO()) throw new Error(`not a regular file: ${path}`);
          return file.readFile("utf8");
        });
      },
      async list(path) {
        const root = rootOf(resolve(path));
        if (root === undefined) return base.list(path);
        const handle = await openInside(await realpath(root), path, constants.O_RDONLY | DIRECTORY);
        return using(handle, async (dir) => {
          const entries = await readdir(LINUX ? `/proc/self/fd/${dir.fd}` : path, { withFileTypes: true });
          return entries.map((e) => ({ name: e.name, kind: e.isFile() ? ("file" as const) : e.isDirectory() ? ("directory" as const) : ("other" as const) }));
        });
      },
      async writeText(path, content) {
        const root = rootOf(resolve(path));
        if (root === undefined) return base.writeText(path, content);
        const realRoot = await realpath(root);
        let handle: FileHandle;
        try {
          // Opened without truncating: nothing changes until the file is known to be inside.
          handle = await openInside(realRoot, path, constants.O_WRONLY | NONBLOCK);
        } catch (error) {
          if (code(error) !== "ENOENT") throw error;
          return createInside(resolve(root), realRoot, resolve(path), content);
        }
        await using(handle, async (file) => {
          if (!(await file.stat()).isFile()) throw new Error(`not a regular file: ${path}`);
          await file.truncate(0);
          await file.writeFile(content, "utf8");
        });
      },
    },
  };
}
