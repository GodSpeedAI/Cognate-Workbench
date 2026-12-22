// The change set of a sandboxed agent, without a sandbox: what may be applied, and what a crash leaves behind.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCopy } from "../src/agents/harness/governed/copy.ts";
import { GovernedHarness } from "../src/agents/harness/governed/host.ts";
import { computePatch, pathRefusal, writeJournal } from "../src/agents/harness/governed/patch.ts";

async function proposed(edit: (copy: string) => Promise<void>) {
  const top = await mkdtemp(join(tmpdir(), "gov-patch-"));
  const root = join(top, "ws");
  const directory = join(top, "sandboxes");
  const session = join(directory, createHash("sha256").update("s1").digest("hex").slice(0, 32));
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src/a.txt"), "a\n");
  await writeFile(join(root, "src/b.txt"), "b\n");
  const copy = join(session, "copy");
  await mkdir(session, { recursive: true });
  const synced = syncCopy(root, copy);
  await edit(copy);
  const computed = computePatch({ root, copy, snapshot: synced.snapshot, readOnly: synced.listing.readOnly, git: synced.listing.git, store: join(session, "patches"), identity: { runId: "r1", sessionId: "s1", workspaceId: "w1" } })!;
  const host = new GovernedHarness({ directory } as never);
  const { patch } = computed;
  const request = { sessionId: "s1", patchId: patch.id, patchDigest: patch.patchDigest, baseDigest: patch.baseDigest };
  return { top, root, patch, host, request, patchDir: join(session, "patches", patch.id), apply: (over: Record<string, string> = {}, run = "r1", at = root) => host.apply({ ...request, ...over }, run, at), done: () => rm(top, { recursive: true, force: true }) };
}

const twoEdits = async (copy: string) => {
  await writeFile(join(copy, "src/a.txt"), "A\n");
  await writeFile(join(copy, "src/b.txt"), "B\n");
};

describe("sandbox change set", () => {
  test("is applied only for the run and digests it was decided for", async () => {
    const t = await proposed(twoEdits);
    try {
      expect(() => t.apply({ patchDigest: "0".repeat(64) })).toThrow(/nothing was applied/);
      expect(() => t.apply({ baseDigest: "0".repeat(64) })).toThrow(/nothing was applied/);
      expect(() => t.apply({}, "another-run")).toThrow(/nothing was applied/);
      expect(() => t.apply({}, "r1", t.top)).toThrow(/nothing was applied/);
      expect(await readFile(join(t.root, "src/a.txt"), "utf8")).toBe("a\n");
      expect(t.apply().outcome).toBe("applied");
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
        expect(t.apply()).toMatchObject({ outcome: "interrupted", state });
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
      expect(t.apply().outcome).not.toBe("applied");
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
