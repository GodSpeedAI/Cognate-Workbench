// Replacing a file's content only if it is still what was read. A check before a rename leaves a gap in
// which another writer's work is lost, so the old file is taken out first and checked afterwards.
import { randomUUID } from "node:crypto";
import { open, rm, unlink } from "node:fs/promises";
import * as path from "node:path";
import { exchange, keptAt, placeExclusive, readBounded, systemIo, takeAside, type MoveIo } from "./fileMoves.ts";
import { contentVersion } from "./workspaceFiles.ts";

export interface Replaced {
  /** The new content is at the name, and the old content was what had been read. */
  readonly saved: boolean;
  /** Something that could not be put where it was; it is kept under this name in the same folder. */
  readonly kept?: string;
}

/** Cleanup of our own file: failing to is litter, and must not hide what happened to the person's. */
const discard = (file: string): Promise<void> => rm(file, { force: true }).catch(() => {});

/** The largest file a replacement will read to see what it took. */
const MAX_REPLACED_BYTES = 16 * 1024 * 1024;

const holds = async (file: string, version: string): Promise<boolean> => {
  const found = await readBounded(file, MAX_REPLACED_BYTES);
  return found !== undefined && contentVersion(found.bytes) === version;
};

/** `beforeCommit` runs right before the person's file is touched; throwing leaves it as it is, with nothing behind. */
export async function replaceIfUnchanged(file: string, bytes: Buffer, mode: number, expectedVersion: string, io: MoveIo = systemIo, beforeCommit?: () => Promise<void>): Promise<Replaced> {
  const beside = () => path.join(path.dirname(file), `.wb-save-${randomUUID()}`);
  let temp = beside();
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
    await handle.sync();
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  } finally {
    await handle.close();
  }
  const version = contentVersion(bytes);

  let swapped: boolean;
  try {
    await beforeCommit?.();
    swapped = exchange(temp, file, io);
  } catch (error) {
    await discard(temp); // Ours: nothing was swapped.
    throw error;
  }
  if (swapped) {
    // `temp` now holds what was at the name. It is removed only if that is what was read, with the new
    // content in its place.
    const kept = { saved: false, kept: path.basename(temp) };
    let failure: unknown;
    const same = await holds(temp, expectedVersion).catch((error: unknown) => { failure = error; return false; });
    if (same) {
      await unlink(temp).catch(() => {});
      return { saved: true };
    }
    try {
      if (!exchange(temp, file, io)) return kept;
    } catch {
      return kept;
    }
    // What came back out is ours, unless something was written there in the moment between.
    if (!(await holds(temp, version).catch(() => false))) return kept;
    await unlink(temp).catch(() => {});
    if (failure) throw failure;
    return { saved: false };
  }

  // No swap here: take the old file aside, check it, then place the new one on the freed name.
  let aside: string;
  try {
    // Also shows that this filesystem can move without replacing, before the person's file is touched.
    const staged = beside();
    await placeExclusive(temp, staged, io);
    temp = staged;
    await beforeCommit?.();
    aside = await takeAside(file, ".wb-save-", io);
  } catch (error) {
    await discard(temp); // Ours: the person's file has not moved.
    throw error;
  }
  let failure: unknown;
  let placed = false;
  try {
    if (await holds(aside, expectedVersion)) {
      await placeExclusive(temp, file, io);
      placed = true;
    }
  } catch (error) {
    failure = error;
  }
  if (placed) {
    await unlink(aside).catch(() => {}); // The new content is at the name.
    return { saved: true };
  }
  // The old file goes back, without replacing; where it cannot, it stays and is named.
  let kept: string | undefined;
  await placeExclusive(aside, file, io).catch((error: unknown) => { kept = path.basename(keptAt(error) ?? aside); });
  await discard(temp); // Ours: the new content, which the person still has in the editor.
  if (kept) return { saved: false, kept };
  if (failure && (failure as NodeJS.ErrnoException).code !== "EEXIST") throw failure;
  return { saved: false };
}
