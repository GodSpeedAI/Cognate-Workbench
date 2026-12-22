// Journey J-WS-files-find: finding files by name and lines by text, with and without Git.
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { bootApp, gitIn, inv, withTempHome } from "./wb-helpers.ts";

interface Name { files: { path: string }[]; truncated: boolean }
interface Content { matches: { path: string; line: number; column: number; text: string }[]; truncated: boolean }

async function withRepo(git: boolean, fn: (ctx: {
  dir: string;
  find: (query: string, extra?: object) => Promise<string[]>;
  grep: (query: string, extra?: object) => Promise<Content>;
}) => Promise<void>) {
  await withTempHome(async (home) => {
    const { app, client } = await bootApp(home);
    const dir = await mkdtemp(join(tmpdir(), "cognate-find-"));
    try {
      await mkdir(join(dir, "src"));
      await mkdir(join(dir, "node_modules", "dep"), { recursive: true });
      await writeFile(join(dir, "node_modules", "dep", "needle.js"), "needle\n");
      await writeFile(join(dir, ".gitignore"), "node_modules/\nignored.log\n");
      await writeFile(join(dir, "ignored.log"), "needle\n");
      await writeFile(join(dir, "src", "Payment Service ü.ts"), "const a = 1;\nconst é = 'Needle'; // needle42\n");
      await writeFile(join(dir, "src", "gone.ts"), "needle\n");
      await writeFile(join(dir, "blob.bin"), Buffer.from("needle\0"));
      await symlink("/etc/hostname", join(dir, "outside-link"));
      if (git) {
        await gitIn(dir, ["init", "-q"]);
        await gitIn(dir, ["add", "-A"]);
        // A repository's file monitor would run its command during a search.
        await gitIn(dir, ["config", "core.fsmonitor", `touch ${join(dir, "PWNED")}`]);
        // Common in a person's own configuration; Git refuses it together with --untracked.
        await gitIn(dir, ["config", "submodule.recurse", "true"]);
        await writeFile(join(dir, "untracked.md"), "a needle\n");
      }
      await rm(join(dir, "src", "gone.ts"));
      const { workspaceId } = (await inv(client, "workspace.select", { path: dir })) as { workspaceId: string };
      await app.runtime.idle();
      const call = async <T,>(input: object) => (await inv(client, "workspace.files.search", { workspaceId, ...input })) as unknown as T;
      await fn({
        dir,
        find: async (query, extra) => (await call<Name>({ mode: "name", query, ...extra })).files.map((f) => f.path),
        grep: (query, extra) => call<Content>({ mode: "content", query, ...extra }),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
      await client.close();
      await app.stop();
    }
  });
}

describe("J-WS-files-find", () => {
  for (const git of [true, false]) {
    describe(git ? "in a Git repository" : "outside Git", () => {
      test("finds names fuzzily, with spaces and unicode, never dependencies", async () => {
        await withRepo(git, async ({ find }) => {
          expect((await find("paysvc"))[0]).toBe("src/Payment Service ü.ts");
          expect((await find("service ü"))[0]).toBe("src/Payment Service ü.ts");
          expect(await find("needle")).toEqual([]);
          expect(await find("gone")).toEqual([]);
        });
      }, 60_000);

      test("finds lines with column, case and regular expression options, and truncates", async () => {
        await withRepo(git, async ({ grep, dir }) => {
          const all = await grep("needle");
          const hit = all.matches.find((m) => m.path === "src/Payment Service ü.ts")!;
          expect(hit).toEqual({ path: "src/Payment Service ü.ts", line: 2, column: 12, text: "const é = 'Needle'; // needle42" });
          expect(all.matches.some((m) => /node_modules|blob/.test(m.path))).toBe(false);
          expect(all.matches.some((m) => m.path === "ignored.log")).toBe(!git);
          if (git) expect(all.matches.some((m) => m.path === "untracked.md")).toBe(true);
          expect((await grep("Needle", { caseSensitive: true })).matches.length).toBe(1);
          expect((await grep("needle\\d+", { regex: true })).matches.map((m) => m.line)).toEqual([2]);
          expect((await grep("needle\\d+")).matches).toEqual([]);
          const one = await grep("const", { limit: 1 });
          expect([one.matches.length, one.truncated]).toEqual([1, true]);
          await expect(grep("(", { regex: true })).rejects.toThrow(/regular expression is not valid/);
          const { existsSync } = await import("node:fs");
          expect(existsSync(join(dir, "PWNED"))).toBe(false);
        });
      }, 60_000);
    });
  }

  // The pattern backtracks for seconds and ripgrep does not take it, so it runs in JavaScript.
  test("a slow regular expression does not stop the server answering", async () => {
    await withRepo(false, async ({ dir, grep, find }) => {
      await writeFile(join(dir, "slow.txt"), `${"a".repeat(36)}!\n`);
      // A second request must be answered while the first is still searching.
      await find("payment");
      let searched = false;
      const search = grep("^(a+)+\\1$", { regex: true }).then(() => (searched = true));
      await Bun.sleep(300);
      const asked = Date.now();
      await find("payment");
      expect({ waited: Date.now() - asked < 1000, searched }).toEqual({ waited: true, searched: false });
      await search;
    });
  }, 120_000);

  test("answers a name search in a 5,000 file repository quickly", async () => {
    await withRepo(true, async ({ dir, find }) => {
      for (let folder = 0; folder < 50; folder++) {
        await mkdir(join(dir, `m${folder}`));
        await Promise.all(Array.from({ length: 100 }, (_, n) => writeFile(join(dir, `m${folder}`, `component-${folder}-${n}.tsx`), "x\n")));
      }
      let started = performance.now();
      await find("component-7-42", { refresh: true });
      const cold = performance.now() - started;
      started = performance.now();
      expect((await find("comp742"))[0]).toContain("component-7-42");
      const warm = performance.now() - started;
      console.log(`name search over 5,000 files: first (lists files) ${cold.toFixed(0)} ms, cached ${warm.toFixed(0)} ms`);
      expect(cold).toBeLessThan(2000);
      expect(warm).toBeLessThan(500);
    });
  }, 120_000);
});
