// The change set of a sandboxed agent, without a sandbox: what may be applied, and what a crash leaves behind.
import { describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathRefusal, writeJournal } from "../src/agents/harness/governed/patch.ts";
import { sandbox } from "./support/sandboxPatch.ts";

async function proposed(edit: (copy: string) => Promise<void>) {
  const box = await sandbox({ "src/a.txt": "a\n", "src/b.txt": "b\n" });
  const change = await box.propose(edit);
  return { ...change, top: box.top, root: box.root, patchDir: change.dir, done: box.done };
}

const twoEdits = async (copy: string) => {
  await writeFile(join(copy, "src/a.txt"), "A\n");
  await writeFile(join(copy, "src/b.txt"), "B\n");
};

describe("sandbox change set", () => {
  test("is applied only for the run and digests it was decided for", async () => {
    const t = await proposed(twoEdits);
    try {
      await expect(t.apply({ patchDigest: "0".repeat(64) })).rejects.toThrow(/nothing was applied/);
      await expect(t.apply({ baseDigest: "0".repeat(64) })).rejects.toThrow(/nothing was applied/);
      await expect(t.apply({}, "another-run")).rejects.toThrow(/nothing was applied/);
      await expect(t.apply({}, "r1", t.top)).rejects.toThrow(/nothing was applied/);
      expect(await readFile(join(t.root, "src/a.txt"), "utf8")).toBe("a\n");
      expect((await t.apply()).outcome).toBe("applied");
      expect(await readFile(join(t.root, "src/a.txt"), "utf8")).toBe("A\n");
    } finally {
      await t.done();
    }
  });

  for (const [state, halfway] of [["not applied", []], ["partly applied", ["src/a.txt"]], ["applied", ["src/a.txt", "src/b.txt"]]] as const) {
    test(`an apply interrupted when ${state} is reported and never run again`, async () => {
      const t = await proposed(twoEdits);
      try {
        writeJournal(t.patchDir, "applying");
        for (const path of halfway) await writeFile(join(t.root, path), path === "src/a.txt" ? "A\n" : "B\n");
        const before = await Promise.all(["src/a.txt", "src/b.txt"].map((p) => readFile(join(t.root, p), "utf8")));
        expect(await t.apply()).toMatchObject({ outcome: "interrupted", state });
        expect(await Promise.all(["src/a.txt", "src/b.txt"].map((p) => readFile(join(t.root, p), "utf8")))).toEqual(before);
      } finally {
        await t.done();
      }
    });
  }

  test("a parent that became a link out of the workspace is not written through", async () => {
    const t = await proposed(async (copy) => { await writeFile(join(copy, "src/a.txt"), "A\n"); });
    try {
      const outside = join(t.top, "outside");
      await mkdir(outside);
      await writeFile(join(outside, "a.txt"), "a\n");
      await rm(join(t.root, "src"), { recursive: true });
      await symlink(outside, join(t.root, "src"));
      expect((await t.apply()).outcome).not.toBe("applied");
      expect(await readFile(join(outside, "a.txt"), "utf8")).toBe("a\n");
    } finally {
      await t.done();
    }
  });

  test("git's own files, absolute paths and parent paths are refused", () => {
    for (const path of ["/etc/passwd", "../x", "a/../../x", ".git/config", "a/.GIT/hooks/x", "git~1/config"]) expect(pathRefusal(path)).toBeDefined();
    expect(pathRefusal("src/.gitignore")).toBeUndefined();
  });
});
