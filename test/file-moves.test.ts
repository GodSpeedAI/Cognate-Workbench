// A move never replaces or loses anything, also where the kernel has no no-replace rename, and a
// deletion that no trash can take changes nothing.
import { link, mkdir, mkdtemp, readdir, readFile, lstat, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync, renameSync } from "node:fs";
import { readInside, walkTree } from "../src/capabilities/workspaceWalk.ts";
import { newTrashEntry } from "../src/capabilities/workspaceTrash.ts";
import { replaceIfUnchanged } from "../src/capabilities/fileReplace.ts";
import { contentVersion } from "../src/capabilities/workspaceFiles.ts";
import { keepIfSeen, moveWithin, movesFolders, placeExclusive, renameFolder, renameToFresh, systemIo, takeIntoTrash, type MoveIo, type TrashPlace, readBounded, upTo } from "../src/capabilities/fileMoves.ts";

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
const without = (io: Partial<MoveIo> = {}): MoveIo => ({ noReplace: () => 22, exchange: () => 22, link, rename, renamesFolders: true, identify: lstat, ...io });

describe("moving without a no-replace rename", () => {
  test("moves a file and a folder, leaving nothing behind", async () => {
    await withFolder(async (dir) => {
      await placeExclusive(join(dir, "a.txt"), join(dir, "b.txt"), without());
      await placeExclusive(join(dir, "folder"), join(dir, "moved"), without());
      expect(await names(dir)).toEqual(["b.txt", "moved"]);
      expect(await read(dir, "moved", "inner.txt")).toBe("inner\n");
    });
  });

  test("where a folder's rename may replace more than an empty folder, a folder is refused", async () => {
    await withFolder(async (dir) => {
      const elsewhere = without({ renamesFolders: false });
      await expect(placeExclusive(join(dir, "folder"), join(dir, "moved"), elsewhere)).rejects.toThrow(/folders on this drive cannot be renamed/);
      expect(await movesFolders(dir, elsewhere)).toBe(false);
      expect(await movesFolders(dir, without())).toBe(true);
      expect(await names(dir)).toEqual(["a.txt", "folder"]);
    });
  });

  test("the rule it rests on: a folder's rename replaces no file and no folder with contents", async () => {
    if (process.platform !== "linux") return;
    await withFolder(async (dir) => {
      const folder = join(dir, "folder");
      await mkdir(join(dir, "full"));
      await writeFile(join(dir, "full", "theirs.txt"), "theirs\n");
      await expect(rename(folder, join(dir, "a.txt"))).rejects.toMatchObject({ code: "ENOTDIR" });
      await expect(rename(folder, join(dir, "full"))).rejects.toMatchObject({ code: expect.stringMatching(/^(ENOTEMPTY|EEXIST)$/) });
      expect(await read(dir, "a.txt")).toBe("mine\n");
      await mkdir(join(dir, "empty"));
      await rename(folder, join(dir, "empty")); // The limit: an empty folder is replaced.
      expect(await read(dir, "empty", "inner.txt")).toBe("inner\n");
    });
  });

  test("a file never takes the folder's way, also when the name is swapped after it was looked at", async () => {
    await withFolder(async (dir) => {
      await writeFile(join(dir, "taken"), "theirs\n");
      const io = without({
        rename: async (from, to) => {
          // As the folder is taken, a file is what is at its name.
          if (from === join(dir, "folder")) {
            await rename(from, join(dir, "elsewhere"));
            await writeFile(from, "swapped\n");
          }
          await rename(from, to);
        },
      });
      await expect(placeExclusive(join(dir, "folder"), join(dir, "moved"), io)).rejects.toThrow(/changed while being moved/);
      expect(await read(dir, "folder")).toBe("swapped\n");
      expect(await read(dir, "taken")).toBe("theirs\n");
      await expect(renameFolder(join(dir, "a.txt"), join(dir, "taken"), io)).rejects.toThrow(/changed while being moved/);
      expect(await read(dir, "taken")).toBe("theirs\n");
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
});

describe("a rename that only changes case", () => {
  /** As on a volume that does not tell the two apart: the other spelling leads to the same file. */
  const folding = (noReplace: MoveIo["noReplace"]): MoveIo => without({ noReplace, identify: (file) => lstat(join(dirname(file), basename(file).toLowerCase())) });

  for (const [name, noReplace] of [["where the kernel says the name is taken", (from: string, to: string) => (from.endsWith("/a.txt") && to.endsWith("/A.txt") ? 17 : 22)], ["without a no-replace rename", () => 22]] as const) {
    test(`is allowed ${name}`, async () => {
      await withFolder(async (dir) => {
        await placeExclusive(join(dir, "a.txt"), join(dir, "A.txt"), folding(noReplace));
        expect(await names(dir)).toEqual(["A.txt", "folder"]);
      });
    });
  }

  test("is still refused when both spellings are real names", async () => {
    await withFolder(async (dir) => {
      if (existsSync(join(dir, "A.txt"))) return; // this folder folds case, so it cannot hold both
      await link(join(dir, "a.txt"), join(dir, "A.txt"));
      await expect(placeExclusive(join(dir, "a.txt"), join(dir, "A.txt"), folding(() => 17))).rejects.toThrow("EEXIST");
      expect(await names(dir)).toEqual(["A.txt", "a.txt", "folder"]);
    });
  });
});

describe("reading without /proc", () => {
  test("what was opened must be what the checked path leads to", async () => {
    await withFolder(async (dir) => {
      const inside = join(dir, "workspace");
      await mkdir(inside);
      await writeFile(join(inside, "ok.txt"), "inside\n");
      await symlink(join(dir, "a.txt"), join(inside, "swapped.txt"));
      const within = async (real: string) => real.startsWith(`${await realpath(inside)}/`);
      const noProc = async () => undefined;
      expect(await readInside(join(inside, "ok.txt"), within, 100, noProc)).toBe("inside\n");
      // The link is gone again by the time the path is resolved, so it resolves to a file inside.
      await expect(readInside(join(inside, "swapped.txt"), within, 100, noProc, async () => join(inside, "ok.txt"))).rejects.toThrow(/changed while being opened/);
    });
  });
});

describe("walking a tree", () => {
  const limits = { files: 100, folders: 10, entries: 1000, deadline: Date.now() + 60_000 };

  test("reads a folder only as far as its limits, however large it is", async () => {
    let pulled = 0;
    async function* endless() {
      for (;;) yield { name: `f${pulled++}`, kind: "file" };
    }
    const found = await walkTree(() => endless(), () => false, limits);
    expect(found.paths.length).toBe(100);
    expect(found.truncated).toBe(true);
    expect(pulled).toBeLessThan(110);
  });

  test("keeps no more folders waiting than allowed, and stops at its number of entries", async () => {
    let listed = 0;
    const many = async () => {
      listed += 1;
      return Array.from({ length: 50 }, (_, i) => ({ name: `d${i}`, kind: "directory" }));
    };
    const found = await walkTree(many, () => false, { ...limits, entries: 200 });
    expect(found.truncated).toBe(true);
    expect(listed).toBeLessThan(20);
  });
});

describe("reading what was taken", () => {
  test("stops at its bound and does not follow a link", async () => {
    await withFolder(async (dir) => {
      await writeFile(join(dir, "ten"), "0123456789");
      await symlink(join(dir, "ten"), join(dir, "link"));
      expect((await readBounded(join(dir, "ten"), 10))?.bytes.toString()).toBe("0123456789");
      expect(await readBounded(join(dir, "ten"), 9)).toBeUndefined();
      expect(await readBounded(join(dir, "link"), 100)).toBeUndefined();
      // A file that keeps growing: its size said nothing about how much it would give.
      let reads = 0;
      const growing = { read: async (into: Buffer) => ({ bytesRead: ++reads && into.length }) };
      expect(await upTo(growing as never, 200_000)).toBeUndefined();
      expect(reads).toBeLessThan(6);
    });
  });
});

describe("another writer takes every name at every step", () => {
  /** Every file under `dir`, by content: whatever it is called now. */
  async function contents(dir: string): Promise<string[]> {
    const found = await readdir(dir, { recursive: true, withFileTypes: true });
    return Promise.all(found.filter((e) => e.isFile()).map((e) => readFile(join(e.parentPath, e.name), "utf8")));
  }
  /** Before each step from `first` on, the writer creates a file of its own at every name that is free. */
  function writer(watched: readonly string[], first: number, io: Partial<MoveIo> = {}) {
    const wrote: string[] = [];
    let step = 0;
    const strike = () => {
      if (++step < first) return;
      for (const file of watched) {
        const text = `theirs ${wrote.length}\n`;
        try { writeFileSync(file, text, { flag: "wx" }); wrote.push(text); } catch { /* taken */ }
      }
    };
    const inner = without(io);
    return {
      wrote,
      io: {
        ...inner,
        noReplace: (a: string, b: string) => { strike(); return inner.noReplace!(a, b); },
        link: async (a: string, b: string) => { strike(); await inner.link(a, b); },
        rename: async (a: string, b: string) => { strike(); await inner.rename(a, b); },
      } satisfies MoveIo,
    };
  }
  const folding = { identify: (file: string) => lstat(join(dirname(file), basename(file).toLowerCase())) };
  const survives = async (dir: string, wrote: readonly string[], ...ours: string[]) => {
    const have = await contents(dir);
    for (const text of [...ours, ...wrote, "inner\n"]) expect(have).toContain(text);
  };

  for (let first = 1; first <= 8; first++) {
    test(`from step ${first}: moving, changing case, deleting and saving lose nothing`, async () => {
      await withFolder(async (dir) => {
        const from = join(dir, "a.txt");
        const other = writer([from, join(dir, "b.txt")], first);
        await placeExclusive(from, join(dir, "b.txt"), other.io).catch(() => {});
        await survives(dir, other.wrote, "mine\n");
      });
      await withFolder(async (dir) => {
        const from = join(dir, "a.txt");
        const other = writer([from, join(dir, "A.txt")], first, folding);
        await placeExclusive(from, join(dir, "A.txt"), other.io).catch(() => {});
        await survives(dir, other.wrote, "mine\n");
      });
      await withFolder(async (dir) => {
        const from = join(dir, "a.txt");
        await mkdir(join(dir, "bin"));
        const item = join(dir, "bin", "item-made-up");
        const place = async (): Promise<TrashPlace> => ({ item, discard: async () => {} });
        // Its name in the trash is made up for this deletion, so the writer learns it only afterwards.
        await takeIntoTrash(from, [place], (a, b) => renameToFresh(a, b, without()));
        const other = writer([from, item], first);
        // Put back after all: what is answered is where the deleted file is.
        const back = await keepIfSeen(item, from, async () => false, other.io);
        if (back.outcome === "kept") expect(await read(back.item)).toBe("mine\n");
        await survives(dir, other.wrote, "mine\n");
      });
      await withFolder(async (dir) => {
        const file = join(dir, "a.txt");
        const other = writer([file], first);
        const outcome = await replaceIfUnchanged(file, Buffer.from("edited\n"), 0o644, contentVersion(Buffer.from("mine\n")), other.io).then((r) => r.saved, () => false);
        await survives(dir, other.wrote, outcome ? "edited\n" : "mine\n");
      });
    });
  }
});

describe("cleaning up after a save that failed", () => {
  test("does not hide where the old file was kept", async () => {
    await withFolder(async (dir) => {
      const file = join(dir, "a.txt");
      const io = without({
        link: async (source, target) => {
          // Placing the new file fails once the old one is aside, and so does removing our copy of the
          // new one afterwards: by then something else is at its name.
          const gone = !(await lstat(file).catch(() => undefined));
          if (gone && target === file) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
          if (gone && (await readFile(source, "utf8")) === "edited\n") await mkdir(target);
          await link(source, target);
        },
      });
      const outcome = await replaceIfUnchanged(file, Buffer.from("edited\n"), 0o644, contentVersion(Buffer.from("mine\n")), io);
      expect(await read(dir, outcome.kept!)).toBe("mine\n");
    });
  });
});

describe("the host-files code", () => {
  test("makes no plain rename but the one to a new name", async () => {
    const found: string[] = [];
    for (const module of ["fileMoves", "fileReplace", "workspaceFileEdits", "workspaceFiles", "workspaceScope", "workspaceSearch", "workspaceTrash", "workspaceWalk"]) {
      const source = await readFile(new URL(`../src/capabilities/${module}.ts`, import.meta.url), "utf8");
      const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").replace(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
      for (const line of code.split("\n")) if (/\brename(Sync)?\b/.test(line)) found.push(`${module}: ${line.trim()}`);
    }
        expect(found).toEqual([
      expect.stringContaining("fileMoves: import { link,"),
      "fileMoves: readonly rename: (from: string, to: string) => Promise<void>;",
      expect.stringContaining("fileMoves: export const systemIo: MoveIo"),
      "fileMoves: await io.rename(from, fresh);",
      "fileMoves: await io.rename(held, to);",
      // Workbench's own: the trash record, written beside itself and renamed into place.
      expect.stringContaining("workspaceFileEdits: import {"),
      "workspaceFileEdits: await rename(temp, path.join(bin, \"\"));",
    ]);
  });
});

describe("a move cut short after any step", () => {
  /** Stops for good at step `at`: nothing runs from then on, not even putting back. */
  const stopping = (at: number, io: Partial<MoveIo> = {}) => {
    let step = 0;
    const inner = without(io);
    const go = () => { if (++step >= at) throw Object.assign(new Error("stopped"), { code: "EIO" }); };
    return {
      steps: () => step,
      io: {
        ...inner,
        noReplace: (a: string, b: string) => { go(); return inner.noReplace!(a, b); },
        link: async (a: string, b: string) => { go(); await inner.link(a, b); },
        rename: async (a: string, b: string) => { go(); await inner.rename(a, b); },
      } satisfies MoveIo,
    };
  };
  const cases = [
    ["a file", "a.txt", "b.txt", {}, (dir: string) => read(dir, "a.txt")],
    ["a folder", "folder", "moved", {}, undefined],
    ["a case-only rename", "a.txt", "A.txt", { identify: (file: string) => lstat(join(dirname(file), basename(file).toLowerCase())) }, undefined],
  ] as const;

  for (const [name, from, to, io] of cases) {
    test(`leaves ${name} at its old name, its new one, or a visible one that says what it was`, async () => {
      for (let at = 1; at <= 12; at++) {
        await withFolder(async (dir) => {
          const noted: string[] = [];
          await placeExclusive(join(dir, from), join(dir, to), stopping(at, io).io, async (held) => { noted.push(basename(held)); }).catch(() => {});
          const there = (await names(dir)).filter((n) => n === from || n === to || n.startsWith(`${from} (being moved `));
          expect({ at, there: there.length > 0 }).toEqual({ at, there: true });
          // Whatever it is called in between was told beforehand.
          for (const held of there.filter((n) => n !== from && n !== to)) expect(noted).toContain(held);
          const found = join(dir, there[0]!);
          expect(await read(from === "folder" ? join(found, "inner.txt") : found)).toBe(from === "folder" ? "inner\n" : "mine\n");
        });
      }
    });
  }

  test("does not start where the name in between cannot be written down", async () => {
    await withFolder(async (dir) => {
      const full = async () => { throw Object.assign(new Error("no space"), { code: "ENOSPC" }); };
      await expect(placeExclusive(join(dir, "a.txt"), join(dir, "b.txt"), without(), full)).rejects.toThrow("no space");
      expect(await names(dir)).toEqual(["a.txt", "folder"]);
    });
  });

  test("does not start where the second step cannot work", async () => {
    await withFolder(async (dir) => {
      const moved: string[] = [];
      // A case-only rename on a drive with neither a no-replace rename nor second names for a file.
      const io = without({
        noReplace: (_from: string, to: string) => (to.endsWith("/A.txt") ? 17 : 22),
        identify: (file) => lstat(join(dirname(file), basename(file).toLowerCase())),
        link: failure("EPERM"),
        rename: async (a, b) => { moved.push(a); await rename(a, b); },
      });
      await expect(placeExclusive(join(dir, "a.txt"), join(dir, "A.txt"), io)).rejects.toThrow(/cannot be renamed/);
      expect(moved).toEqual([]);
      expect(await names(dir)).toEqual(["a.txt", "folder"]);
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
  // Only Linux names an open folder by its descriptor.
  test.skipIf(process.platform !== "linux")("stays in the folder it opened when that folder is swapped for a link", async () => {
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
      expect(await read(dir, "moved-away", "one", basename(entry.item))).toBe("mine\n");
    });
  });
});

describe("a deletion of something that changed", () => {
  test("goes back, or stays in the trash when its name is taken again", async () => {
    await withFolder(async (dir) => {
      const item = join(dir, "item");
      await rename(join(dir, "a.txt"), item);
      expect(await keepIfSeen(item, join(dir, "a.txt"), async () => false)).toMatchObject({ outcome: "put-back" });
      await rename(join(dir, "a.txt"), item);
      await writeFile(join(dir, "a.txt"), "theirs\n");
      expect(await keepIfSeen(item, join(dir, "a.txt"), async () => false)).toMatchObject({ outcome: "kept", item });
      expect(await read(item)).toBe("mine\n");
      expect(await read(dir, "a.txt")).toBe("theirs\n");
    });
  });
});

describe("replaceIfUnchanged: a last check before the person's file is touched", () => {
  const paths = [["with a swap", systemIo], ["without a swap", without()]] as const;
  for (const [name, io] of paths) {
    test(`${name}, a refusal leaves the file as it was and nothing beside it`, async () => {
      await withFolder(async (dir) => {
        const file = join(dir, "a.txt");
        await writeFile(file, "mine\n");
        const before = await lstat(file);
        const there = await names(dir);
        await expect(replaceIfUnchanged(file, Buffer.from("edited\n"), 0o644, contentVersion(Buffer.from("mine\n")), io, async () => {
          expect(await read(file)).toBe("mine\n"); // not touched yet
          throw new Error("no longer allowed");
        })).rejects.toThrow("no longer allowed");
        expect(await read(file)).toBe("mine\n");
        expect((await lstat(file)).ino).toBe(before.ino);
        expect(await names(dir)).toEqual(there);
        // Allowed, it saves.
        let asked = 0;
        const done = await replaceIfUnchanged(file, Buffer.from("edited\n"), 0o644, contentVersion(Buffer.from("mine\n")), io, async () => void (asked += 1));
        expect(done.saved).toBe(true);
        expect(asked).toBeGreaterThan(0);
        expect(await read(file)).toBe("edited\n");
        expect(await names(dir)).toEqual(there);
      });
    });
  }
});
