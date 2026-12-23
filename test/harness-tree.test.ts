// Links, nested repositories, saves that race the apply, crashes and long copies: every file operation
// the governed lane makes in the workspace and in the sandbox's copy.
import { describe, expect, test } from "bun:test";
import { readdirSync, writeFileSync, unlinkSync, renameSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { settlePatch } from "../src/agents/governedPatch.ts";
import { applyPatch } from "../src/agents/harness/governed/apply.ts";
import { Dir, Slice } from "../src/agents/harness/governed/beneath.ts";
import { COPY_LIMITS, maskFolders, syncCopy } from "../src/agents/harness/governed/copy.ts";
import { GovernedHarness } from "../src/agents/harness/governed/host.ts";
import { readJournal, writeJournal } from "../src/agents/harness/governed/patch.ts";
import { gitInit, sandbox, writeTree } from "./support/sandboxPatch.ts";

type Box = Awaited<ReturnType<typeof sandbox>>;
const read = (path: string) => readFile(path, "utf8").catch(() => undefined);
const everyFile = async (dir: string) => (await readdir(dir, { recursive: true })).sort();

describe("links never lead an operation out of the tree", () => {
  const cases: { readonly name: string; readonly git?: boolean; readonly run: (box: Box, outside: string) => Promise<void> }[] = [
    {
      name: "a directory the sandbox put where a link was is removed without touching the link's target",
      run: async (box, outside) => {
        await mkdir(join(outside, "empty"));
        await symlink(outside, join(box.root, "a"));
        await box.sync();
        await rm(join(box.copy, "a"));
        await mkdir(join(box.copy, "a/empty"), { recursive: true });
        await box.sync();
        expect(await everyFile(outside)).toEqual(["empty", "token"]);
        expect(await readdir(box.copy)).toEqual(["a"]);
        expect((await lstat(join(box.copy, "a"))).isSymbolicLink()).toBe(true);
      },
    },
    {
      name: "a file the sandbox created under a directory it swapped for a link is not removed from outside",
      run: async (box, outside) => {
        await writeTree(box.root, { "d/one": "1" });
        await box.sync();
        await rm(join(box.copy, "d"), { recursive: true });
        await symlink(outside, join(box.copy, "d"));
        await box.sync();
        expect(await read(join(outside, "token"))).toBe("secret");
        expect(await everyFile(outside)).toEqual(["token"]);
        expect(await read(join(box.copy, "d/one"))).toBe("1");
      },
    },
    {
      name: "a tracked file whose folder became a link is absent, not read through it",
      git: true,
      run: async (box, outside) => {
        await writeTree(box.root, { "config/token": "tracked" });
        gitInit(box.root, ["add", "-A"], ["commit", "-qm", "x"]);
        await rm(join(box.root, "config"), { recursive: true });
        await symlink(outside, join(box.root, "config"));
        const { snapshot } = await box.sync();
        expect(snapshot["config/token"]).toBeUndefined();
        expect(snapshot.config).toMatchObject({ type: "link" });
      },
    },
    {
      name: "a change below a folder that became a link is not written through it",
      run: async (box, outside) => {
        await writeTree(box.root, { "d/token": "secret" });
        const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/token"), "agent"); });
        await rm(join(box.root, "d"), { recursive: true });
        await symlink(outside, join(box.root, "d"));
        expect((await change.apply()).outcome).toBe("conflict");
        expect(await read(join(outside, "token"))).toBe("secret");
      },
    },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const box = await sandbox();
      const outside = join(box.top, "outside");
      try {
        await mkdir(outside);
        await writeFile(join(outside, "token"), "secret");
        await c.run(box, outside);
      } finally { await box.done(); }
    });
  }
});

describe("what the sandbox is shown", () => {
  test("submodules and nested repositories keep their own ignore rules; secrets in dependency folders are masked", async () => {
    const box = await sandbox({ ".gitignore": "node_modules/\n", "app.js": "1" });
    try {
      const library = join(box.top, "library");
      await writeTree(library, { ".gitignore": ".env\nbuild.log\n", "lib.js": "2" });
      gitInit(library, ["add", "-A"], ["commit", "-qm", "x"]);
      gitInit(box.root, ["submodule", "add", "-q", library, "sub"], ["add", "-A"], ["commit", "-qm", "x"]);
      await writeTree(box.root, { "sub/.env": "KEY=1", "sub/build.log": "x", "sub/new.js": "3", "nested/.gitignore": ".env\n", "nested/.env": "KEY=2", "nested/code.js": "4" });
      gitInit(join(box.root, "nested"));
      await writeTree(box.root, { "node_modules/p/.env": "KEY=3", "node_modules/p/.npmrc": "token", "node_modules/p/server.pem": "key", "node_modules/p/.env.example": "KEY=", "node_modules/p/index.js": "5", "node_modules/p/.git/config": "url" });
      const { snapshot, listing } = await box.sync();
      expect(Object.keys(snapshot).filter((p) => /\.env|build\.log/.test(p))).toEqual([]);
      expect(Object.keys(snapshot)).toEqual(expect.arrayContaining(["sub/lib.js", "sub/new.js", "nested/code.js"]));
      expect(listing.readOnly).toEqual(["node_modules"]);
      const folder = Dir.root(join(box.root, "node_modules"));
      try {
        const { masks } = await maskFolders([{ path: "node_modules", dir: folder }], new Slice());
        expect(masks.map((m) => m.path).sort()).toEqual(["node_modules/p/.env", "node_modules/p/.git", "node_modules/p/.npmrc", "node_modules/p/server.pem"]);
        // A folder with more secrets than can be hidden is not shown at all.
        expect((await maskFolders([{ path: "node_modules", dir: folder }], new Slice(), { ...COPY_LIMITS, masks: 2 })).mounted).toEqual([]);
      } finally { folder.close(); }
      // A new ignored file inside the submodule is judged by the submodule's rules.
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "sub/build.log"), "agent"); await writeFile(join(copy, "sub/ok.js"), "ok"); });
      expect(change.patch.changes.map((c) => c.path)).toEqual(["sub/ok.js"]);
      expect(change.patch.leftOut.map((l) => l.path)).toEqual(["sub/build.log"]);
    } finally { await box.done(); }
  });
});

const editing = {
  modify: async (copy: string) => { await writeFile(join(copy, "d/f"), "agent\n"); },
  delete: async (copy: string) => { unlinkSync(join(copy, "d/f")); },
  create: async (copy: string) => { await writeFile(join(copy, "d/new"), "agent\n"); },
};
/** How a person's editor saves: by writing into the file, or by renaming a new one over it. */
const saves = {
  "in place": (path: string) => writeFileSync(path, "person\n"),
  "by rename": (path: string) => { writeFileSync(`${path}.swp`, "person\n"); renameSync(`${path}.swp`, path); },
};

describe("a save during the apply survives", () => {
  const moments = [["modify", "aside"], ["modify", "compared"], ["modify", "placed"], ["delete", "aside"], ["delete", "compared"], ["create", "placed"], ["create", "before"]] as const;
  for (const [op, moment] of moments) {
    for (const [how, save] of Object.entries(saves)) {
      test(`${op}, saved ${how} at "${moment}"`, async () => {
        const box = await sandbox({ "d/f": "base\n" });
        try {
          const change = await box.propose(editing[op]);
          const file = join(box.root, op === "create" ? "d/new" : "d/f");
          if (moment === "before") save(file);
          const done = await applyPatch(change.dir, change.patch, (step) => { if (step === moment) save(file); });
          const left = await Promise.all((await readdir(join(box.root, "d"))).map((name) => read(join(box.root, "d", name))));
          expect(left).toContain("person\n");
          expect((await readdir(join(box.root, "d"))).filter((n) => /^\.wb-/.test(n))).toEqual([]);
          if (op !== "create") expect(await read(file)).toBe("person\n");
          if (moment !== "placed" || op !== "create") expect(done.conflict !== undefined || await read(file) === "person\n").toBe(true);
        } finally { await box.done(); }
      });
    }
  }

  test("a save between the conflict check and the apply is reported, not overwritten", async () => {
    const box = await sandbox({ "d/f": "base\n", "d/g": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); await writeFile(join(copy, "d/g"), "agent\n"); });
      writeJournal(change.dir, "proposed");
      const done = await applyPatch(change.dir, change.patch, (step, path) => { if (step === "compared" && path === "d/f") writeFileSync(join(box.root, "d/g"), "person\n"); });
      expect(done).toMatchObject({ applied: ["d/f"], conflict: { path: "d/g" } });
      expect(await read(join(box.root, "d/g"))).toBe("person\n");
    } finally { await box.done(); }
  });
});

describe("a crash in the middle of an apply", () => {
  for (const [op, step] of [["modify", "aside"], ["modify", "compared"], ["modify", "placed"], ["delete", "aside"], ["create", "placed"]] as const) {
    test(`killed at "${step}" of a ${op}: nothing of ours is left, the file is old or new, and it is not applied again`, async () => {
      const box = await sandbox({ "d/f": "base\n" });
      try {
        const change = await box.propose(editing[op]);
        writeJournal(change.dir, "applying");
        const script = `import { applyPatch } from ${JSON.stringify(join(import.meta.dir, "../src/agents/harness/governed/apply.ts"))};
          import { loadPatch } from ${JSON.stringify(join(import.meta.dir, "../src/agents/harness/governed/patch.ts"))};
          await applyPatch(${JSON.stringify(change.dir)}, loadPatch(${JSON.stringify(change.dir)}), (s) => { if (s === ${JSON.stringify(step)}) process.kill(process.pid, "SIGKILL"); });`;
        const child = Bun.spawnSync([process.execPath, "-e", script]);
        expect(child.signalCode).toBe("SIGKILL");
        const host = new GovernedHarness({ directory: box.directory } as never);
        await host.recovered;
        const names = await readdir(join(box.root, "d"));
        expect(names.filter((n) => /^\.wb-/.test(n))).toEqual([]);
        const target = await read(join(box.root, op === "create" ? "d/new" : "d/f"));
        expect([op === "create" ? undefined : "base\n", op === "delete" ? undefined : "agent\n"]).toContain(target);
        const after = await everyFile(box.root);
        await host.apply(change.request, "r1", box.root);
        expect(await everyFile(box.root)).toEqual(after);
        expect(["applied", "interrupted"]).toContain(readJournal(change.dir).state);
        // What was there is still there: under its name, or in the recovery folder.
        if (op !== "create") expect([await read(join(box.root, "d/f")), await read(join(change.dir, "recovery/d/f"))]).toContain("base\n");
      } finally { await box.done(); }
    });
  }
});

describe("a large copy", () => {
  test("leaves the server answering, and stops when the run is cancelled", async () => {
    const box = await sandbox();
    try {
      const block = Buffer.alloc(8 * 1024 * 1024, 7);
      for (let i = 0; i < 40; i++) writeFileSync(join(box.root, `big${i}`), block);
      for (let i = 0; i < 5000; i++) writeFileSync(join(box.root, `small${i}`), "x");
      let last = performance.now();
      let longest = 0;
      const gaps: number[] = [];
      const beat = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); gaps.push(now - last); last = now; }, 5);
      // The same beat in a process that does nothing else: what this machine costs by itself.
      const idle = Bun.spawn([process.execPath, "-e", "let l=performance.now(),m=0;setInterval(()=>{const n=performance.now();m=Math.max(m,n-l);l=n},5);process.on('SIGTERM',()=>{console.log(Math.round(m));process.exit()})"], { stdout: "pipe" });
      await Bun.sleep(300);
      last = performance.now();
      longest = 0;
      gaps.length = 0;
      const started = performance.now();
      try { await box.sync(); }
      finally { clearInterval(beat); }
      const took = performance.now() - started;
      idle.kill("SIGTERM");
      const machine = Number(await new Response(idle.stdout).text());
      longest = Math.max(longest, performance.now() - last);
      console.log(`copy of ${(40 * 8)} MB and 5000 files took ${Math.round(took)} ms; longest stall ${Math.round(longest)} ms (idle process: ${machine} ms), p99 ${Math.round(gaps.sort((a, b) => a - b)[Math.floor(gaps.length * 0.99)] ?? 0)} ms over ${gaps.length} beats`);
      // Before the copy was sliced the whole duration was one stall.
      expect(longest).toBeLessThan(Math.max(1000, took / 8));
      expect(gaps[Math.floor(gaps.length * 0.99)]!).toBeLessThan(250);

      await rm(box.copy, { recursive: true });
      await mkdir(box.copy);
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(), 100);
      await expect(syncCopy(box.root, box.copy, {}, COPY_LIMITS, cancel.signal)).rejects.toThrow();
      expect(readdirSync(box.copy).length).toBeLessThan(5040);
    } finally { await box.done(); }
  }, 120_000);
});

describe("the reported count", () => {
  test("is the number of files applied, not the number shown", async () => {
    const files = Array.from({ length: 200 }, (_, i) => ({ path: `f${i}`, op: "create", binary: true }));
    const ctx = { emit: async () => {}, invoke: async () => ({ outcome: "applied", files: [] }) };
    const text = await settlePatch(ctx as never, { sessionId: "s", workspaceId: "w", agent: "OpenCode" }, { kind: "patch", patchId: "p", patchDigest: "d", baseDigest: "b", files, total: 201, leftOut: [] } as never);
    expect(text).toContain("Applied 201 changes");
  });
});
