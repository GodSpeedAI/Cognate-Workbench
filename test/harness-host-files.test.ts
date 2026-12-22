// The person's files are changed only by moves that cannot replace anything: a folder moved away during an
// apply, a drive without hard links, a removal that was interrupted, and the code itself.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { link, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { systemIo, type MoveIo } from "../src/capabilities/fileMoves.ts";
import { applyPatch } from "../src/agents/harness/governed/apply.ts";
import { listStranded, settleStranded } from "../src/agents/harness/governed/recovery.ts";
import { sandbox } from "./support/sandboxPatch.ts";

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
    await writeFile(join(box.directory, ".removing", `${id}.json`), JSON.stringify({ from: join(box.root, "d/f"), item: join(folder, "f") }));
    return { box, id, folder, from: join(box.root, "d/f") };
  }

  test("is listed, and put back without replacing", async () => {
    const { box, id, folder, from } = await stranded();
    try {
      expect(await listStranded(box.directory)).toEqual([{ id, from, item: join(folder, "f"), bytes: 10 }]);
      await writeFile(from, "newer\n");
      await expect(settleStranded(box.directory, id, "put-back")).rejects.toThrow(/Something else has that name/);
      expect(read(from)).toBe("newer\n");
      expect(read(join(folder, "f"))).toBe("set aside\n");
      await Bun.file(from).delete();
      await settleStranded(box.directory, id, "put-back");
      expect(read(from)).toBe("set aside\n");
      expect(await listStranded(box.directory)).toEqual([]);
      expect(await readdir(join(box.directory, ".removing"))).toEqual([]);
    } finally { await box.done(); }
  });

  test("can be deleted, and an unknown id is refused", async () => {
    const { box, id, folder } = await stranded();
    try {
      await expect(settleStranded(box.directory, "../x", "delete")).rejects.toThrow(/unknown file/);
      await settleStranded(box.directory, id, "delete");
      expect(existsSync(folder)).toBe(false);
      expect(await listStranded(box.directory)).toEqual([]);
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
      "recovery: import { lstat, readdir, readFile, rm, writeFile } from \"\";",
      "recovery: await rm(record, { force: true });",
      // In a folder made for this one file, whose name nothing else knows.
      "recovery: if (outcome.outcome === \"\") private_.unlink(name);",
      // Workbench's own record of a removal in progress.
      "recovery: await rm(record, { force: true });",
      "recovery: await rm(join(store, \"\", \"\"), { force: true });",
      // The person's decision about a file already in such a folder.
      "recovery: if (action === \"\") holder.unlink(basename(item));",
    ]);
  });
});
