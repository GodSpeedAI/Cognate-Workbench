// Replacing a file's content only if it is still what was read. A check before a rename leaves a gap in
// which another writer's work is lost, so the old file is taken out first and checked afterwards.
import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rm, unlink } from "node:fs/promises";
import * as path from "node:path";
import { exchange, placeExclusive, systemIo, type MoveIo } from "./fileMoves.ts";
import { contentVersion } from "./workspaceFiles.ts";

export interface Replaced {
  /** The new content is at the name and the old content, checked, is gone. */
  readonly saved: boolean;
  /** Something that could not be put where it was; it is kept under this name in the same folder. */
  readonly kept?: string;
}

const holds = async (file: string, version: string): Promise<boolean> =>
  (await lstat(file)).isFile() && contentVersion(await readFile(file)) === version;

export async function replaceIfUnchanged(file: string, bytes: Buffer, mode: number, expectedVersion: string, io: MoveIo = systemIo): Promise<Replaced> {
  const beside = () => path.join(path.dirname(file), `.wb-save-${randomUUID()}`);
  let temp = beside();
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
    await handle.sync();
  } catch (error) {
    await unlink(temp);
    throw error;
  } finally {
    await handle.close();
  }
  const version = contentVersion(bytes);

  if (exchange(temp, file, io)) {
    // `temp` now holds what was at the name.
    if (await holds(temp, expectedVersion)) {
      await unlink(temp);
      return { saved: true };
    }
    exchange(temp, file, io);
    // What came back out is ours, unless something was written there in the moment between.
    if (!(await holds(temp, version))) return { saved: false, kept: path.basename(temp) };
    await unlink(temp);
    return { saved: false };
  }

  // No swap here: take the old file aside, check it, then place the new one on the freed name.
  const aside = beside();
  try {
    // Also shows that this filesystem can move without replacing, before the person's file is touched.
    const staged = beside();
    await placeExclusive(temp, staged, io);
    temp = staged;
    await io.rename(file, aside);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  const same = await holds(aside, expectedVersion);
  try {
    await placeExclusive(same ? temp : aside, file, io);
  } catch (error) {
    await rm(temp, { force: true });
    // The name was taken meanwhile. A checked old file can go; anything else stays where it can be found.
    if (same) await unlink(aside);
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return same ? { saved: false } : { saved: false, kept: path.basename(aside) };
  }
  if (same) await unlink(aside);
  else await rm(temp, { force: true });
  return { saved: same };
}
