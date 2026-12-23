// Reading a tree without Git: how much of it is held at once, and that what is read is inside it.
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { upTo } from "./fileMoves.ts";

export interface WalkEntry {
  readonly name: string;
  readonly kind: string;
}

export interface WalkLimits {
  readonly files: number;
  /** Folders waiting to be looked into. */
  readonly folders: number;
  /** Entries looked at in all, whatever they are. */
  readonly entries: number;
  readonly deadline: number;
}

/** Breadth first, one entry at a time, so that no folder's size decides what is held. */
export async function walkTree(
  list: (dir: string) => AsyncIterable<WalkEntry> | Promise<Iterable<WalkEntry>>,
  skip: (rel: string, entry: WalkEntry) => boolean,
  limits: WalkLimits,
): Promise<{ paths: string[]; truncated: boolean }> {
  const paths: string[] = [];
  const queue = [""];
  let seen = 0;
  let truncated = false;
  const full = () => paths.length >= limits.files || seen >= limits.entries || Date.now() > limits.deadline;
  while (queue.length > 0) {
    if (full()) return { paths: paths.sort(), truncated: true };
    const dir = queue.shift()!;
    try {
      for await (const entry of await list(dir)) {
        if (full()) return { paths: paths.sort(), truncated: true };
        seen++;
        const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
        if (skip(rel, entry)) continue;
        if (entry.kind === "file") paths.push(rel);
        else if (entry.kind === "directory") {
          if (queue.length < limits.folders) queue.push(rel);
          else truncated = true;
        }
      }
    } catch (error) {
      if (dir === "") throw error; // A folder that cannot be listed is left out; the root is not.
    }
  }
  return { paths: paths.sort(), truncated };
}

/** The real path of an open file where the system can say it from the descriptor itself. */
export type DescriptorPath = (fd: number) => Promise<string | undefined>;
const procPath: DescriptorPath = async (fd) => (process.platform === "linux" ? readlink(`/proc/self/fd/${fd}`) : undefined);

/**
 * The text of a file that is really inside, or undefined when it is too large. A listed path may have
 * become a link out since, so what was opened is what is checked.
 */
export async function readInside(
  abs: string,
  inside: (real: string) => Promise<boolean>,
  maxBytes: number,
  descriptorPath: DescriptorPath = procPath,
  resolve: (file: string) => Promise<string> = realpath,
): Promise<string | undefined> {
  const handle = await open(abs, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    let real = await descriptorPath(handle.fd);
    if (real === undefined) {
      // The path is looked up a second time here, so it must still lead to the file that is open.
      real = await resolve(abs);
      const at = await lstat(real);
      if (at.dev !== opened.dev || at.ino !== opened.ino) throw new Error("the file changed while being opened");
    }
    if (!opened.isFile() || !(await inside(real))) throw new Error("not a file of this workspace");
    return opened.size > maxBytes ? undefined : (await upTo(handle, maxBytes))?.toString("utf8");
  } finally {
    await handle.close();
  }
}
