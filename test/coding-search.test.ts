// The read, search and edit tools' limits, on a real folder.
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { localExecutionWorld } from "@godspeedai/cognate-execution";
import { glob, grep, type SearchIo } from "../src/capabilities/searchTools.ts";
import { cap, sliceLines } from "../src/capabilities/tools.ts";
import { contextWindowFrom } from "../src/agents/modelWindow.ts";
import { isContextOverflow } from "../src/agents/contextCompaction.ts";

function ioFor(root: string): SearchIo {
  const fs = localExecutionWorld().fileSystem;
  return { resolve: async (p) => fs.resolve(root, p), list: (p) => fs.list(p), stat: (p) => fs.stat(p), read: (p) => fs.readText(p) };
}

describe("search", () => {
  test("grep matches the whole of a long line and says when it cut what it shows", async () => {
    const root = await mkdtemp(join(tmpdir(), "coding-long-"));
    try {
      await writeFile(join(root, "a.txt"), `${"x".repeat(600)}NEEDLE\n`);
      for (const rg of [Bun.which("rg"), null]) {
        const out = await grep(ioFor(root), { pattern: "NEEDLE" }, { rg });
        expect(out.count).toBe(1);
        expect(out.text).toContain("a.txt:1: xxx");
        expect(out.text).toContain("line cut, 606 characters");
        expect(out.text).toContain("NEEDLE");
        expect(out.text.length).toBeLessThan(900);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an aborted call ends a search that is matching", async () => {
    const root = await mkdtemp(join(tmpdir(), "coding-abort-"));
    try {
      await writeFile(join(root, "a.txt"), `${"a".repeat(40)}!\n`);
      const abort = new AbortController();
      setTimeout(() => abort.abort(new Error("cancelled")), 200);
      const from = Date.now();
      await expect(grep(ioFor(root), { pattern: "(a+)+$" }, { rg: null, timeoutMs: 8_000, signal: abort.signal })).rejects.toThrow("cancelled");
      expect(Date.now() - from).toBeLessThan(4_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("build folders are not walked into, and are searched when named", async () => {
    const root = await mkdtemp(join(tmpdir(), "coding-build-"));
    try {
      for (const dir of ["target", "dist", ".venv", "src"]) {
        await mkdir(join(root, dir), { recursive: true });
        await writeFile(join(root, dir, "a.txt"), "needle\n");
      }
      expect((await grep(ioFor(root), { pattern: "needle" })).text).toBe("src/a.txt:1: needle");
      expect((await glob(ioFor(root), { pattern: "**/*.txt" })).text).toBe("src/a.txt");
      expect((await grep(ioFor(root), { pattern: "needle", path: "target" })).text).toBe("target/a.txt:1: needle");
      expect((await glob(ioFor(root), { pattern: "*.txt", path: "dist" })).text).toBe("dist/a.txt");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  for (const [name, rg] of [["with ripgrep", Bun.which("rg")], ["without ripgrep", null]] as const) {
    test(`a slow pattern neither stalls the server nor runs on, ${name}`, async () => {
      const root = await mkdtemp(join(tmpdir(), "coding-slow-"));
      try {
        // Each line costs a backtracking engine about half a second.
        await writeFile(join(root, "a.txt"), `${"a".repeat(60)}!\n`.repeat(12));
        let ticks = 0;
        const timer = setInterval(() => ticks++, 50);
        const began = Date.now();
        const out = await grep(ioFor(root), { pattern: "(a+)+$" }, { rg, timeoutMs: 1_500 }).then((r) => r.text, (e: Error) => e.message);
        clearInterval(timer);
        expect(Date.now() - began).toBeLessThan(4_000);
        if (!rg) expect(ticks).toBeGreaterThan(10); // ripgrep is done before the first tick
        expect(out).toContain(rg ? "No matches." : "stopped after 1.5 seconds");
        expect((await grep(ioFor(root), { pattern: "a!$", limit: 1 }, { rg })).text).toStartWith("a.txt:1: aaa");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }, 30_000);
  }

  test("syntax ripgrep does not take still works", async () => {
    const root = await mkdtemp(join(tmpdir(), "coding-ahead-"));
    try {
      await writeFile(join(root, "a.txt"), "foobar\nfoobaz\n");
      expect((await grep(ioFor(root), { pattern: "foo(?=baz)" })).text).toBe("a.txt:2: foobaz");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });


  test("grep and glob stay inside the root, skip links and mark what they cut", async () => {
    const root = await mkdtemp(join(tmpdir(), "coding-search-"));
    const outside = await mkdtemp(join(tmpdir(), "coding-outside-"));
    try {
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(join(root, "src", "a.ts"), "Alpha\nbeta\n");
      await writeFile(join(root, "src", "b.md"), "alpha\n");
      await writeFile(join(outside, "secret.ts"), "alpha outside\n");
      await symlink(outside, join(root, "link"));
      await symlink(join(outside, "secret.ts"), join(root, "src", "s.ts"));
      const io = ioFor(root);
      expect((await grep(io, { pattern: "alpha", case_insensitive: true })).text).toBe("src/a.ts:1: Alpha\nsrc/b.md:1: alpha");
      expect((await grep(io, { pattern: "alpha", glob: "*.md" })).text).toBe("src/b.md:1: alpha");
      const cut = await grep(io, { pattern: ".", limit: 1 });
      expect(cut.truncated).toBe(true);
      expect(cut.text).toContain("[truncated: only the first 1 matches are shown");
      expect((await glob(io, { pattern: "**/*.ts" })).text).toBe("src/a.ts");
      expect((await glob(io, { pattern: "*.md", path: "src" })).text).toBe("src/b.md");
      await expect(grep(io, { pattern: "alpha", path: "link" })).rejects.toThrow("symbolic link");
      await expect(grep(io, { pattern: "alpha", path: "src/s.ts" })).rejects.toThrow("symbolic link");
      await expect(grep(io, { pattern: "alpha", path: "../" })).rejects.toThrow();
      await expect(grep(io, { pattern: "(" })).rejects.toThrow("not a valid regular expression");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("read says when it cut, and long output keeps both ends", () => {
    expect(sliceLines("a\nb\n")).toEqual({ content: "a\nb\n", truncated: false });
    const part = sliceLines("a\nb\nc\nd\n", 2, 2);
    expect(part.content).toBe("b\nc\n[cut: showing lines 2-3 of 4; call read with offset 4 for more]");
    expect(sliceLines("x\n".repeat(3000)).truncated).toBe(true);
    expect(sliceLines("y".repeat(60_000)).content).toContain("line 1 shortened");
    const long = cap(`HEAD${"m".repeat(40_000)}TAIL`);
    expect(long.startsWith("HEAD")).toBe(true);
    expect(long.endsWith("TAIL")).toBe(true);
    expect(long).toContain("cut ");
  });

  test("window and overflow detection", () => {
    expect(contextWindowFrom({ data: [{ id: "m", context_length: 128_000 }] }, "m")).toBe(128_000);
    expect(contextWindowFrom({ data: [{ id: "m" }] }, "m")).toBeUndefined();
    expect(isContextOverflow({ message: "prompt is too long: 210000 tokens", details: { status: 400 } })).toBe(true);
    expect(isContextOverflow({ message: "rate limit: too many tokens per minute", details: { status: 429 } })).toBe(false);
    expect(isContextOverflow({ message: "invalid api key", details: { status: 400 } })).toBe(false);
  });
});
