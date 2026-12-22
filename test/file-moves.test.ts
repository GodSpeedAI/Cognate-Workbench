// Moving to another filesystem: nothing is removed unless the copy holds the same bytes.
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "bun:test";
import { moveExclusive, placeExclusive, type MoveIo } from "../src/capabilities/fileMoves.ts";

async function withFolders(fn: (near: string, far: string) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "cognate-moves-"));
  const near = join(base, "workspace");
  const far = join(base, "trash");
  await mkdir(join(near, "folder", "inner"), { recursive: true });
  await mkdir(far);
  await writeFile(join(near, "folder", "inner", "a.txt"), "first\n");
  try {
    await fn(near, far);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** As if the two folders were on different filesystems. */
const across = (far: string, afterCopy: (copied: string) => Promise<void> = async () => {}): MoveIo => ({
  place: (from, to) => (dirname(to) === far && dirname(from) !== far ? Promise.reject(Object.assign(new Error("cross-device"), { code: "EXDEV" })) : placeExclusive(from, to)),
  copy: async (from, to) => {
    await cp(from, to, { recursive: true, verbatimSymlinks: true });
    await afterCopy(from);
  },
});

describe("moving across filesystems", () => {
  test("moves a folder and leaves nothing behind", async () => {
    await withFolders(async (near, far) => {
      await moveExclusive(join(near, "folder"), join(far, "item"), across(far));
      expect(await readFile(join(far, "item", "inner", "a.txt"), "utf8")).toBe("first\n");
      expect(await readdir(near)).toEqual([]);
    });
  });

  test("keeps the folder when a file in it is written during the copy", async () => {
    await withFolders(async (near, far) => {
      const io = across(far, (copied) => writeFile(join(copied, "inner", "a.txt"), "newer\n"));
      await expect(moveExclusive(join(near, "folder"), join(far, "item"), io)).rejects.toThrow(/changed/);
      expect(await readFile(join(near, "folder", "inner", "a.txt"), "utf8")).toBe("newer\n");
      expect(await readdir(near)).toEqual(["folder"]);
      expect(await readdir(far)).toEqual([]);
    });
  });

  test("keeps the folder when a file is added during the copy, and never replaces a taken name", async () => {
    await withFolders(async (near, far) => {
      const io = across(far, (copied) => writeFile(join(copied, "inner", "late.txt"), "late\n"));
      await expect(moveExclusive(join(near, "folder"), join(far, "item"), io)).rejects.toThrow(/changed/);
      expect((await readdir(join(near, "folder", "inner"))).sort()).toEqual(["a.txt", "late.txt"]);
      await writeFile(join(far, "taken"), "theirs\n");
      await expect(moveExclusive(join(near, "folder"), join(far, "taken"), across(far))).rejects.toThrow();
      expect(await readFile(join(far, "taken"), "utf8")).toBe("theirs\n");
      expect(await readdir(near)).toEqual(["folder"]);
    });
  });
});
