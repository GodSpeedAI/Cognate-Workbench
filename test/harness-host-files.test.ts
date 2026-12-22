// The person's files are changed only by moves that cannot replace anything: a folder moved away during an
// apply, a drive without hard links, a removal that was interrupted, and the code itself.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { link, mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemIo, type MoveIo } from "../src/capabilities/fileMoves.ts";
import { applyPatch, recover } from "../src/agents/harness/governed/apply.ts";
import { Dir, Slice, TooMany, walk } from "../src/agents/harness/governed/beneath.ts";
import { COPY_LIMITS, syncCopy } from "../src/agents/harness/governed/copy.ts";
import { writeJournal } from "../src/agents/harness/governed/patch.ts";
import { heldFiles, listRecovery, listStranded, removeRecovery, settleStranded } from "../src/agents/harness/governed/recovery.ts";
import { sandbox } from "./support/sandboxPatch.ts";

const digest = (text: string): string => `f:${createHash("sha256").update(text).digest("hex")}`;
const read = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

describe("a destination folder moved out of the workspace during an apply", () => {
  for (const [op, step] of [["create", "staged"], ["modify", "compared"], ["modify", "staged"], ["delete", "aside"]] as const) {
    test(`${op}, moved at "${step}": nothing new leaves the workspace and it is reported as not applied`, async () => {
      const box = await sandbox({ "d/f": "base\n" });
      try {
        const name = op === "create" ? "new" : "f";
        const change = await box.propose(async (copy) => {
          if (op === "delete") await Bun.file(join(copy, "d/f")).delete();
          else await writeFile(join(copy, "d", name), "agent\n");
        });
        const outside = join(box.top, "outside");
        const done = await applyPatch(change.dir, change.patch, async (at) => { if (at === step) await rename(join(box.root, "d"), outside); });
        expect(done.applied).toEqual([]);
        expect(done.conflict?.path).toBe(`d/${name}`);
        // The folder is as it was when it left, wherever it went.
        expect(await readdir(outside)).toEqual(["f"]);
        expect(read(join(outside, "f"))).toBe("base\n");
      } finally { await box.done(); }
    });
  }
});

/** A drive with hard links but no single-step no-replace rename, on which the program stops at the `call`th
 *  move made once `armed` says so: nothing works after that. */
function stopping(call: number, when: "before" | "after", armed: () => boolean = () => true): MoveIo {
  let calls = 0;
  let dead = false;
  const step = async (paths: string[], run: () => Promise<void>): Promise<void> => {
    if (!armed() || paths.some((p) => p.includes(".wb-probe"))) return run();
    const mine = ++calls === call;
    if (mine && when === "before") dead = true;
    if (dead) throw new Error("stopped");
    await run();
    if (mine) { dead = true; throw new Error("stopped"); }
  };
  return { ...systemIo, noReplace: undefined, link: (a, b) => step([a, b], () => link(a, b)), rename: (a, b) => step([a, b], () => rename(a, b)) };
}
const STEPS = [[1, "before"], [1, "after"], [2, "before"], [2, "after"]] as const;

describe("stopped while a file goes back to its name", () => {
  test("by an apply: every name it can have is listed with the kept versions", async () => {
    for (const [call, when] of STEPS) {
      const box = await sandbox({ "d/f": "base\n" });
      try {
        const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
        let armed = false;
        await applyPatch(change.dir, change.patch, async (step) => {
          if (step !== "aside") return;
          await writeFile(join(change.dir, "recovery/d/f"), "late edit\n");
          armed = true;
        }, stopping(call, when, () => armed)).catch(() => {});
        const found = (await heldFiles(change.dir)).map((h) => read(h.path)).concat(read(join(box.root, "d/f")));
        expect({ call, when, found: found.includes("late edit\n") }).toEqual({ call, when, found: true });
      } finally { await box.done(); }
    }
  });

  test("by a removal: it is listed until it is seen at its name", async () => {
    for (const [call, when] of STEPS) {
      const box = await sandbox({ "d/f": "base\n" });
      try {
        const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
        await applyPatch(change.dir, change.patch);
        const original = join(change.dir, "recovery/d/f");
        await writeFile(original, "changed since\n");
        const [entry] = await listRecovery(box.directory);
        await removeRecovery(box.directory, entry!.id, entry!.items, stopping(call, when));
        const [listed] = await listStranded(box.directory);
        expect({ call, when, found: read(listed?.item ?? original) }).toEqual({ call, when, found: "changed since\n" });
      } finally { await box.done(); }
    }
  });
});

describe("a drive that cannot link", () => {
  test("and cannot rename without replacing: nothing is moved, and the reason is given", async () => {
    const box = await sandbox({ "d/f": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
      const io: MoveIo = { ...systemIo, noReplace: undefined, link: async () => { throw Object.assign(new Error("no links"), { code: "EPERM" }); } };
      await expect(applyPatch(change.dir, change.patch, undefined, io)).rejects.toThrow(/cannot be renamed without risking/);
      expect(await readdir(join(box.root, "d"))).toEqual(["f"]);
      expect(read(join(box.root, "d/f"))).toBe("base\n");
    } finally { await box.done(); }
  });

  test("a save made as the original goes back is not replaced by it", async () => {
    const box = await sandbox({ "d/f": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
      const target = "/f";
      let giving = false;
      const io: MoveIo = {
        ...systemIo, noReplace: undefined,
        link: async (from, to) => {
          if (giving && to.endsWith(target)) await writeFile(to, "the person's save\n");
          await link(from, to);
        },
      };
      // The original changed under the apply, so it has to go back.
      const done = await applyPatch(change.dir, change.patch, async (step) => {
        if (step !== "aside") return;
        await writeFile(join(change.dir, "recovery/d/f"), "late edit\n");
        giving = true;
      }, io);
      expect(read(join(box.root, "d/f"))).toBe("the person's save\n");
      expect(read(done.conflict!.kept!)).toBe("late edit\n");
    } finally { await box.done(); }
  });
});

describe("a removal that was interrupted", () => {
  async function stranded() {
    const box = await sandbox({ "d/keep": "1" });
    const id = "11111111-2222-3333-4444-555555555555";
    const folder = join(box.directory, ".removing", id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "f"), "set aside\n");
    await writeFile(join(box.directory, ".removing", `${id}.json`), JSON.stringify({ from: join(box.root, "d/f"), names: [join(folder, "f")] }));
    return { box, id, folder, from: join(box.root, "d/f") };
  }

  test("is listed, and put back without replacing", async () => {
    const { box, id, folder, from } = await stranded();
    try {
      const item = join(folder, "f");
      expect(await listStranded(box.directory)).toEqual([{ id, from, names: [item], item, bytes: 10, digest: digest("set aside\n") }]);
      await writeFile(from, "newer\n");
      await expect(settleStranded(box.directory, id, { action: "put-back" })).rejects.toThrow(/Something else has that name/);
      expect(read(from)).toBe("newer\n");
      expect(read(join(folder, "f"))).toBe("set aside\n");
      await Bun.file(from).delete();
      await settleStranded(box.directory, id, { action: "put-back" });
      expect(read(from)).toBe("set aside\n");
      expect(await listStranded(box.directory)).toEqual([]);
      expect(await readdir(join(box.directory, ".removing"))).toEqual([]);
    } finally { await box.done(); }
  });

  test("can be deleted, and an unknown id is refused", async () => {
    const { box, id, folder } = await stranded();
    try {
      const shown = { action: "delete", item: join(folder, "f"), digest: digest("set aside\n") } as const;
      await expect(settleStranded(box.directory, "../x", shown)).rejects.toThrow(/unknown file/);
      await writeFile(join(folder, "f"), "edited since it was shown\n");
      await expect(settleStranded(box.directory, id, shown)).rejects.toThrow(/not as it was shown/);
      expect(read(join(folder, "f"))).toBe("edited since it was shown\n");
      await writeFile(join(folder, "f"), "set aside\n");
      await settleStranded(box.directory, id, shown);
      expect(existsSync(folder)).toBe(false);
      expect(await listStranded(box.directory)).toEqual([]);
    } finally { await box.done(); }
  });

  test("stopped after any step of putting a file back, it is never lost sight of", async () => {
    for (const [call, when] of STEPS) {
      const { box, id, folder, from } = await stranded();
      try {
        const io = stopping(call, when);
        await expect(settleStranded(box.directory, id, { action: "put-back" }, io)).rejects.toThrow();
        const [listed] = await listStranded(box.directory);
        expect({ call, when, found: read(listed?.item ?? "") }).toEqual({ call, when, found: "set aside\n" });
        await settleStranded(box.directory, id, { action: "put-back" });
        expect(read(from)).toBe("set aside\n");
        expect(await listStranded(box.directory)).toEqual([]);
        expect(await readdir(folder).catch(() => [])).toEqual([]);
      } finally { await box.done(); }
    }
  });

  test("put back and stopped before its record went, it is seen at its name and the record goes", async () => {
    const { box, folder, from } = await stranded();
    try {
      await rename(join(folder, "f"), from);
      const record = join(box.directory, ".removing", "11111111-2222-3333-4444-555555555555.json");
      await writeFile(record, JSON.stringify({ from, names: [join(folder, "f")], is: digest("set aside\n") }));
      expect(await listStranded(box.directory)).toEqual([]);
      expect(existsSync(record)).toBe(false);
    } finally { await box.done(); }
  });

  test("a file that cannot be found stays listed until the person dismisses it", async () => {
    const { box, id, folder, from } = await stranded();
    try {
      // The drive is away: nothing is at any recorded name.
      await rename(folder, `${folder}-away`);
      expect(await listStranded(box.directory)).toEqual([{ id, from, names: [join(folder, "f")] }]);
      expect(await listStranded(box.directory)).toHaveLength(1);
      await expect(settleStranded(box.directory, id, { action: "put-back" })).rejects.toThrow(/cannot be found/);
      await rename(`${folder}-away`, folder);
      expect((await listStranded(box.directory))[0]?.item).toBe(join(folder, "f"));
      await expect(settleStranded(box.directory, id, { action: "dismiss" })).rejects.toThrow(/can be found again/);
      await rename(folder, `${folder}-away`);
      await settleStranded(box.directory, id, { action: "dismiss" });
      expect(await listStranded(box.directory)).toEqual([]);
      expect(read(join(`${folder}-away`, "f"))).toBe("set aside\n");
    } finally { await box.done(); }
  });
});

describe("a removal deletes what was confirmed", () => {
  test("an apply that is running is not offered, and what is set aside after the listing stays", async () => {
    const box = await sandbox({ "a": "1\n", "b": "2\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "a"), "x\n"); await writeFile(join(copy, "b"), "y\n"); });
      writeJournal(change.dir, "applying");
      let early: readonly { path: string; digest: string | undefined }[] = [];
      await applyPatch(change.dir, change.patch, async (step, path) => {
        if (step !== "aside" || path !== "b") return;
        expect(await listRecovery(box.directory)).toEqual([]);
        early = (await heldFiles(change.dir)).filter((h) => h.path.endsWith("/a")).map((h) => ({ path: h.path, digest: h.was }));
      });
      writeJournal(change.dir, "applied");
      const [entry] = await listRecovery(box.directory);
      expect(entry?.items).toHaveLength(2);
      expect(await removeRecovery(box.directory, entry!.id, early)).toMatchObject({ files: 1, kept: [] });
      expect((await listRecovery(box.directory))[0]?.items.map((i) => i.path)).toEqual([join(change.dir, "recovery/b")]);
      expect(read(join(change.dir, "recovery/b"))).toBe("2\n");
    } finally { await box.done(); }
  });
});

describe("links that would lead outside", () => {
  const two = async (copy: string): Promise<void> => {
    await symlink("external/file", join(copy, "a"));
    await symlink("external/file", join(copy, "b"));
    await writeFile(join(copy, "z"), "agent\n");
  };

  test("through a link only the real folder has: nothing is published, and it says which and why", async () => {
    const box = await sandbox({ "z": "base\n" });
    try {
      const change = await box.propose(two);
      expect(change.patch.changes.map((c) => c.path)).toEqual(["a", "b", "z"]);
      await symlink(tmpdir(), join(box.root, "external"));
      const done = await applyPatch(change.dir, change.patch);
      expect(done.applied).toEqual([]);
      expect(done.conflict?.path).toBe("a");
      expect(done.conflict?.why).toContain("outside the workspace");
      expect((await readdir(box.root)).sort()).toEqual(["external", "z"]);
      expect(read(join(box.root, "z"))).toBe("base\n");
    } finally { await box.done(); }
  });

  for (const how of ["a later conflict", "an error"] as const) {
    test(`both are taken out again after ${how}`, async () => {
      const box = await sandbox({ "z": "base\n" });
      try {
        const change = await box.propose(two);
        writeJournal(change.dir, "applying");
        const done = await applyPatch(change.dir, change.patch, async (step, path) => {
          if (step !== "aside" || path !== "z") return;
          await symlink(tmpdir(), join(box.root, "external"));
          if (how === "an error") throw new Error("stopped");
          await writeFile(join(change.dir, "recovery/z"), "late edit\n");
        }).catch(() => undefined);
        // The error stops the apply with z still set aside.
        expect((await readdir(box.root)).sort()).toEqual(done ? ["external", "z"] : ["external"]);
        if (done) expect(done).toMatchObject({ applied: [], unsafe: ["a", "b"], conflict: { path: "z" } });
      } finally { await box.done(); }
    });
  }

  test("a crash between publishing and checking is put right at the next start", async () => {
    const box = await sandbox({ "z": "base\n" });
    try {
      const change = await box.propose(two);
      await applyPatch(change.dir, change.patch);
      await symlink(tmpdir(), join(box.root, "external"));
      expect((await recover(change.dir, change.patch)).unsafe).toEqual(["a", "b"]);
      expect((await readdir(box.root)).sort()).toEqual(["external", "z"]);
    } finally { await box.done(); }
  });
});

describe("a directory an agent filled", () => {
  test("is given up on at the limit, without the list being built", async () => {
    const box = await sandbox({ "f": "1" });
    try {
      for (let i = 0; i < 300; i++) await writeFile(join(box.copy, `n${i}`), "");
      const dir = Dir.root(box.copy);
      try {
        await expect(dir.entries(new Slice(), { left: 10 })).rejects.toThrow(TooMany);
        let seen = 0;
        await expect(walk(dir, new Slice(), { limit: 10, odd: () => {}, file: () => void seen++ })).rejects.toThrow(TooMany);
        expect(seen).toBe(0);
      } finally { dir.close(); }
      const source = await readFile(new URL("../src/agents/harness/governed/beneath.ts", import.meta.url), "utf8");
      expect(source).not.toMatch(/readdir(Sync)?\(/);
    } finally { await box.done(); }
  });

  test("in the copy: it is emptied and made again", async () => {
    const box = await sandbox({ "f": "1" });
    try {
      const first = await syncCopy(box.root, box.copy, {});
      for (let i = 0; i < 300; i++) await writeFile(join(box.copy, `n${i}`), "");
      const again = await syncCopy(box.root, box.copy, first.snapshot, { ...COPY_LIMITS, scanned: 100 });
      expect(again.copied).toBe(1);
      expect(await readdir(box.copy)).toEqual(["f"]);
    } finally { await box.done(); }
  });
});

describe("the governed code that touches a person's files", () => {
  test("has no rename, and removes only by names Workbench made up", async () => {
    const found: string[] = [];
    // Every governed module, so that a new one is looked at too. Left out: beneath defines the calls; copy,
    // jobs, launch and patch write only in Workbench's own storage.
    const directory = new URL("../src/agents/harness/governed/", import.meta.url);
    const modules = (await readdir(directory)).filter((f) => f.endsWith(".ts") && !["beneath.ts", "copy.ts", "jobs.ts", "launch.ts", "patch.ts"].includes(f)).sort();
    expect(modules).toContain("apply.ts");
    for (const file of modules) {
      const module = file.slice(0, -3);
      const source = await readFile(new URL(file, directory), "utf8");
      const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").replace(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
      for (const line of code.split("\n")) if (/\b(rename|renameSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|removeRaw)\b/.test(line)) found.push(`${module}: ${line.trim()}`);
    }
    expect(found).toEqual([
      "recovery: import { lstat, readdir, readFile, rm } from \"\";",
      // Workbench's own record of a removal, once its file is settled.
      "recovery: await rm(join(records, \"\"), { force: true });",
      // In a folder made for this one file, whose name nothing else knows.
      "recovery: private_.unlink(name);",
      // The person's decision about a file already in such a folder: delete, or drop the second name.
      "recovery: holder.unlink(name);",
      "recovery: if (there && here && there.dev === here.dev && there.ino === here.ino && privateFolder(id, item)) holder.unlink(name);",
    ]);
  });
});
