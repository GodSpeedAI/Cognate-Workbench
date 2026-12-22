// A move never replaces or loses anything, also where the kernel has no no-replace rename, and a
// deletion that no trash can take changes nothing.
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { writeFileSync, renameSync } from "node:fs";
import { newTrashEntry } from "../src/capabilities/workspaceTrash.ts";
import { replaceIfUnchanged } from "../src/capabilities/fileReplace.ts";
import { contentVersion } from "../src/capabilities/workspaceFiles.ts";
import { keepIfSeen, moveWithin, placeExclusive, systemIo, takeIntoTrash, type MoveIo, type TrashPlace } from "../src/capabilities/fileMoves.ts";

async function withFolder(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "cognate-moves-"));
  try {
    await writeFile(join(dir, "a.txt"), "mine\n");
    await mkdir(join(dir, "folder"));
    await writeFile(join(dir, "folder", "inner.txt"), "inner\n");
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const read = (...parts: string[]) => readFile(join(...parts), "utf8");
const names = async (dir: string) => (await readdir(dir)).sort();
const failure = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));
/** As on drvfs: the no-replace rename answers EINVAL. */
const without = (io: Partial<MoveIo> = {}): MoveIo => ({ noReplace: () => 22, exchange: () => 22, link, rename, ...io });

describe("moving without a no-replace rename", () => {
  test("moves a file and a folder, leaving nothing behind", async () => {
    await withFolder(async (dir) => {
      await placeExclusive(join(dir, "a.txt"), join(dir, "b.txt"), without());
      await placeExclusive(join(dir, "folder"), join(dir, "moved"), without());
      expect(await names(dir)).toEqual(["b.txt", "moved"]);
      expect(await read(dir, "b.txt")).toBe("mine\n");
    });
  });

  test("a file saved at the old name in the middle of a rename is kept", async () => {
    await withFolder(async (dir) => {
      const from = join(dir, "a.txt");
      const to = join(dir, "b.txt");
      const io = without({
        link: async (source, target) => {
          await link(source, target);
          if (target === to) {
            await writeFile(join(dir, "saving"), "theirs\n");
            await rename(join(dir, "saving"), from);
          }
        },
      });
      await placeExclusive(from, to, io);
      expect(await read(from)).toBe("theirs\n");
      expect(await read(to)).toBe("mine\n");
      expect(await names(dir)).toEqual(["a.txt", "b.txt", "folder"]);
    });
  });

  test("a name taken in the middle of a rename is not replaced, and the file goes back", async () => {
    await withFolder(async (dir) => {
      const to = join(dir, "b.txt");
      const io = without({
        link: async (source, target) => {
          if (target === to) await writeFile(to, "theirs\n");
          await link(source, target);
        },
      });
      await expect(placeExclusive(join(dir, "a.txt"), to, io)).rejects.toThrow();
      expect(await read(to)).toBe("theirs\n");
      expect(await read(dir, "a.txt")).toBe("mine\n");
      expect(await names(dir)).toEqual(["a.txt", "b.txt", "folder"]);
    });
  });

  test("where files cannot be linked nothing is moved", async () => {
    await withFolder(async (dir) => {
      let renames = 0;
      const io = without({ link: failure("EPERM"), rename: async (a, b) => { renames += 1; await rename(a, b); } });
      await expect(placeExclusive(join(dir, "a.txt"), join(dir, "b.txt"), io)).rejects.toThrow(/cannot be renamed/);
      expect(renames).toBe(0);
      expect(await names(dir)).toEqual(["a.txt", "folder"]);
    });
  });

  test("a folder never replaces a file, or a folder with something in it", async () => {
    await withFolder(async (dir) => {
      for (const target of ["taken-file", "taken-folder"]) {
        // The name is taken after it was found free.
        const io = without({
          rename: async (from, to) => {
            if (target === "taken-file") await writeFile(to, "theirs\n");
            else {
              await mkdir(to);
              await writeFile(join(to, "theirs.txt"), "theirs\n");
            }
            await rename(from, to);
          },
        });
        await expect(placeExclusive(join(dir, "folder"), join(dir, target), io)).rejects.toThrow();
        expect(await read(dir, "folder", "inner.txt")).toBe("inner\n");
      }
      expect(await read(dir, "taken-file")).toBe("theirs\n");
      expect(await names(join(dir, "taken-folder"))).toEqual(["theirs.txt"]);
    });
  });
});

describe("across filesystems", () => {
  test("a rename is refused in plain words and changes nothing", async () => {
    await withFolder(async (dir) => {
      const io = without({ noReplace: () => 18 });
      await expect(moveWithin(join(dir, "a.txt"), join(dir, "b.txt"), { from: "a.txt", to: "mount/b.txt" }, io)).rejects.toThrow(/different drive or mount.*Nothing was changed/);
      expect(await names(dir)).toEqual(["a.txt", "folder"]);
    });
  });

  test("a deletion no trash can take changes nothing, and the next trash is used when one can", async () => {
    await withFolder(async (dir) => {
      const discarded: string[] = [];
      const place = (item: string) => async (): Promise<TrashPlace> => ({ item: join(dir, item), discard: async () => void discarded.push(item) });
      expect(await takeIntoTrash(join(dir, "a.txt"), [place("home"), place("beside")], failure("EXDEV"))).toBeUndefined();
      expect(discarded).toEqual(["home", "beside"]);
      expect(await names(dir)).toEqual(["a.txt", "folder"]);
      const taken = await takeIntoTrash(join(dir, "a.txt"), [place("home"), place("beside")], (from, to) => (to.endsWith("home") ? failure("EXDEV")() : rename(from, to)));
      expect(taken?.item).toBe(join(dir, "beside"));
      expect(await names(dir)).toEqual(["beside", "folder"]);
    });
  });
});

describe("saving over a file", () => {
  const seen = contentVersion(Buffer.from("mine\n"));
  const save = (dir: string, io: MoveIo) => replaceIfUnchanged(join(dir, "a.txt"), Buffer.from("edited\n"), 0o644, seen, io);
  /** Another program saving the way editors do: a new file renamed over the name. */
  const intrude = (dir: string) => {
    writeFileSync(join(dir, "intruder"), "theirs\n");
    renameSync(join(dir, "intruder"), join(dir, "a.txt"));
  };

  for (const [name, io] of [["with", systemIo], ["without", without()]] as const) {
    test(`replaces what was read, ${name} a swap in the kernel`, async () => {
      await withFolder(async (dir) => {
        expect(await save(dir, io)).toEqual({ saved: true });
        expect(await read(dir, "a.txt")).toBe("edited\n");
        expect(await names(dir)).toEqual(["a.txt", "folder"]);
      });
    });
  }

  test("a file saved by someone else just before the swap comes back", async () => {
    await withFolder(async (dir) => {
      let swaps = 0;
      const io: MoveIo = { ...systemIo, exchange: (a, b) => {
        if (swaps++ === 0) intrude(dir);
        return systemIo.exchange!(a, b);
      } };
      expect(await save(dir, io)).toEqual({ saved: false });
      expect(await read(dir, "a.txt")).toBe("theirs\n");
      expect(await names(dir)).toEqual(["a.txt", "folder"]);
    });
  });

  test("without a swap, a file saved by someone else just before it is taken goes back", async () => {
    await withFolder(async (dir) => {
      const io = without({ rename: async (from, to) => {
        if (from === join(dir, "a.txt")) intrude(dir);
        await rename(from, to);
      } });
      expect(await save(dir, io)).toEqual({ saved: false });
      expect(await read(dir, "a.txt")).toBe("theirs\n");
      expect(await names(dir)).toEqual(["a.txt", "folder"]);
    });
  });

  test("without a swap, a file created at the freed name is not replaced", async () => {
    await withFolder(async (dir) => {
      const io = without({ link: async (from, to) => {
        if (to === join(dir, "a.txt")) await writeFile(to, "theirs\n", { flag: "wx" }).catch(() => {});
        await link(from, to);
      } });
      const outcome = await save(dir, io);
      expect(outcome.saved).toBe(false);
      expect(await read(dir, "a.txt")).toBe("theirs\n");
      expect(await read(dir, outcome.kept!)).toBe("mine\n");
    });
  });

  test("where nothing can be moved safely the file is left alone", async () => {
    await withFolder(async (dir) => {
      await expect(save(dir, without({ link: failure("EPERM") }))).rejects.toThrow(/cannot be renamed/);
      expect(await read(dir, "a.txt")).toBe("mine\n");
      expect(await names(dir)).toEqual(["a.txt", "folder"]);
    });
  });
});

describe("a save without a swap, failing part way", () => {
  const old = "mine\n";
  const fresh = "edited\n";
  const save = (dir: string, io: MoveIo) => replaceIfUnchanged(join(dir, "a.txt"), Buffer.from(fresh), 0o644, contentVersion(Buffer.from(old)), io);
  /** Counts the moves; those `fails` picks do not happen. */
  const faulty = (fails: (step: number) => boolean) => {
    let step = 0;
    const next = <A>(run: (from: string, to: string) => Promise<A>) => (from: string, to: string) =>
      fails(++step) ? (Promise.reject(Object.assign(new Error("no space"), { code: "ENOSPC" })) as Promise<A>) : run(from, to);
    return { io: without({ link: next(link), rename: next(rename) }), steps: () => step };
  };

  for (const [name, fails] of [["one step", (n: number) => (step: number) => step === n], ["every step from one on", (n: number) => (step: number) => step >= n]] as const) {
    test(`keeps the old or the new content at a name it reports, whichever ${name} fails`, async () => {
      let total = 0;
      await withFolder(async (dir) => {
        const counted = faulty(() => false);
        await save(dir, counted.io);
        total = counted.steps();
      });
      expect(total).toBeGreaterThan(4);
      for (let n = 1; n <= total; n++) {
        await withFolder(async (dir) => {
          const outcome = await save(dir, faulty(fails(n)).io).then((r) => r, (error: Error) => ({ saved: false, kept: undefined, error }));
          const at = await readFile(join(dir, "a.txt"), "utf8").catch(() => undefined);
          if (outcome.saved) expect({ step: n, at }).toEqual({ step: n, at: fresh });
          else if (outcome.kept) expect({ step: n, kept: await read(dir, outcome.kept) }).toEqual({ step: n, kept: old });
          else expect({ step: n, at }).toEqual({ step: n, at: old });
        });
      }
    });
  }
});

describe("the trash at a workspace root", () => {
  test("stays in the folder it opened when that folder is swapped for a link", async () => {
    await withFolder(async (dir) => {
      const outside = join(dir, "outside");
      await mkdir(outside);
      const root = { at: (name: string) => join(dir, name), close: async () => {} };
      const entry = await newTrashEntry(root, "one", async (real) => {
        if (real.endsWith(".wb-trash")) {
          await rename(join(dir, ".wb-trash"), join(dir, "moved-away"));
          await symlink(outside, join(dir, ".wb-trash"));
        }
      });
      await rename(join(dir, "a.txt"), entry.item);
      await entry.close();
      expect(await names(outside)).toEqual([]);
      expect(await read(dir, "moved-away", "one", "item")).toBe("mine\n");
    });
  });
});

describe("a deletion of something that changed", () => {
  test("goes back, or stays in the trash when its name is taken again", async () => {
    await withFolder(async (dir) => {
      const item = join(dir, "item");
      await rename(join(dir, "a.txt"), item);
      expect(await keepIfSeen(item, join(dir, "a.txt"), async () => false)).toBe("put-back");
      await rename(join(dir, "a.txt"), item);
      await writeFile(join(dir, "a.txt"), "theirs\n");
      expect(await keepIfSeen(item, join(dir, "a.txt"), async () => false)).toBe("kept");
      expect(await read(item)).toBe("mine\n");
      expect(await read(dir, "a.txt")).toBe("theirs\n");
    });
  });
});
