// Names that are not text, what a recovery does with a file it finds, where the result says the earlier
// versions are, what the person is told when a turn fails, and how those versions are listed and removed.
import { describe, expect, test } from "bun:test";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { cp, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentHarnessAgent } from "../src/agents/agentHarness.ts";
import { settlePatch } from "../src/agents/governedPatch.ts";
import { applyPatch } from "../src/agents/harness/governed/apply.ts";
import { Dir, Slice } from "../src/agents/harness/governed/beneath.ts";
import { digestFile, maskFolders } from "../src/agents/harness/governed/copy.ts";
import { GovernedHarness } from "../src/agents/harness/governed/host.ts";
import { applyToolEvent, editsOf } from "../src/toolTimeline.ts";
import { patchDigest, writeJournal } from "../src/agents/harness/governed/patch.ts";
import { listRecovery, removeRecovery } from "../src/agents/harness/governed/recovery.ts";
import { bootHarnessApp, makeFakeHost } from "./harness-helpers.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { withTempHome } from "./helpers.ts";
import { gitInit, sandbox } from "./support/sandboxPatch.ts";

const read = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };
/** A path whose last name is not valid UTF-8. */
const odd = (dir: string, under = ""): Buffer => Buffer.concat([Buffer.from(`${dir}/a`), Buffer.from([0xff]), Buffer.from(under)]);

describe("a name that is not valid text", () => {
  for (const git of [false, true]) {
    test(`is left out of the copy and named, ${git ? "in a git workspace" : "without git"}`, async () => {
      const box = await sandbox({ "ok.txt": "ok" });
      try {
        await writeFile(odd(box.root), "file");
        if (git) gitInit(box.root, ["add", "ok.txt"], ["commit", "-qm", "x"]);
        const { snapshot, listing } = await box.sync();
        expect(Object.keys(snapshot)).toEqual(["ok.txt"]);
        expect(listing.unnamed).toEqual(["a\ufffd"]);
      } finally { await box.done(); }
    });
  }

  test("keeps a dependency folder that holds one out of the sandbox, secret and all", async () => {
    const box = await sandbox({ "node_modules/p/index.js": "code" });
    try {
      await mkdir(odd(join(box.root, "node_modules/p")));
      await writeFile(odd(join(box.root, "node_modules/p"), "/.env"), "SECRET");
      const folder = Dir.root(join(box.root, "node_modules"));
      try { expect((await maskFolders([{ path: "node_modules", dir: folder }], new Slice())).mounted).toEqual([]); }
      finally { folder.close(); }
    } finally { await box.done(); }
  });

  test("made by the sandbox is reported, never applied, and gone from the next copy", async () => {
    const box = await sandbox({ "ok.txt": "ok" });
    try {
      const change = await box.propose(async (copy) => { await mkdir(odd(copy)); await writeFile(odd(copy, "/inner"), "x"); });
      expect(change.patch.changes).toEqual([]);
      expect(change.patch.leftOut.map((l) => l.path)).toEqual(["a\ufffd"]);
      await box.sync();
      expect(await readdir(box.copy)).toEqual(["ok.txt"]);
    } finally { await box.done(); }
  });
});

describe("a file a recovery finds under its temporary name", () => {
  test("is set aside, not deleted, even when it carries the number of the file Workbench made", async () => {
    const box = await sandbox({ "d/f": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
      writeJournal(change.dir, "applying");
      await applyPatch(change.dir, change.patch, (step) => { if (step === "compared") throw new Error("crash"); }).catch(() => {});
      const name = `.wb-new-${change.patch.id.slice(0, 8)}-0`;
      // Our file is there by now; writing into it keeps its number, as reuse of the number would.
      await writeFile(join(box.root, "d", name), "someone's own file");
      await new GovernedHarness({ directory: box.directory } as never).recovered;
      expect(existsSync(join(box.root, "d", name))).toBe(false);
      expect(read(join(change.dir, "recovery/d", name))).toBe("someone's own file");
      expect(read(join(box.root, "d/f"))).toBe("base\n");
    } finally { await box.done(); }
  });
});

const settle = async (result: Record<string, unknown>): Promise<string> => {
  const ctx = { emit: async () => {}, invoke: async () => result };
  return settlePatch(ctx as never, { sessionId: "s", workspaceId: "w" }, { kind: "patch", patchId: "p", patchDigest: "d", baseDigest: "b", files: [{ path: "f", op: "modify", binary: false }], total: 1, leftOut: [] } as never);
};

describe("where the earlier versions are", () => {
  test("is the folder they were put in, also on a file system mounted inside the workspace", async () => {
    const box = await sandbox({ "keep": "1" });
    try {
      await mkdir(join(box.root, "mounted-project-files"));
      const script = join(box.top, "apply.ts");
      await writeFile(script, `
        import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
        import { applyPatch } from ${JSON.stringify(join(import.meta.dir, "../src/agents/harness/governed/apply.ts"))};
        import { syncCopy } from ${JSON.stringify(join(import.meta.dir, "../src/agents/harness/governed/copy.ts"))};
        import { computePatch } from ${JSON.stringify(join(import.meta.dir, "../src/agents/harness/governed/patch.ts"))};
        const root = ${JSON.stringify(box.root)}, top = "/dev/shm/gov-mounted-" + process.pid;
        mkdirSync(top + "/copy", { recursive: true });
        writeFileSync(root + "/mounted-project-files/f", "base\\n");
        const synced = await syncCopy(root, top + "/copy", {});
        writeFileSync(top + "/copy/mounted-project-files/f", "agent\\n");
        const { patch } = await computePatch({ root, copy: top + "/copy", snapshot: synced.snapshot, readOnly: [], repositories: [], store: top + "/patches", identity: { runId: "r", sessionId: "s", workspaceId: "w" } });
        const done = await applyPatch(top + "/patches/" + patch.id, patch);
        console.log(JSON.stringify({ recovery: done.recovery, id: patch.id.slice(0, 8), held: readFileSync(root + "/mounted-project-files/.wb-recovery/" + patch.id.slice(0, 8) + "/f", "utf8") }));
        (await import("node:fs")).rmSync(top, { recursive: true, force: true });
        process.exit(0);
      `);
      const child = Bun.spawnSync(["bwrap", "--dev-bind", "/", "/", "--tmpfs", join(box.root, "mounted-project-files"), process.execPath, script]);
      const out = JSON.parse(child.stdout.toString() || JSON.stringify({ error: child.stderr.toString() })) as { recovery: unknown; id: string; held: string };
      expect(out.held).toBe("base\n");
      expect(out.recovery).toEqual([join(box.root, "mounted-project-files/.wb-recovery", out.id)]);
    } finally { await box.done(); }
  }, 30_000);

  test("is named in the reply, with no instruction to delete a folder", async () => {
    const text = await settle({ outcome: "applied", files: ["f"], recovery: ["/a/recovery", "/b/.wb-recovery/0000"] });
    expect(text).toContain("/a/recovery and /b/.wb-recovery/0000");
    expect(text).toContain("Nothing removes them by itself");
    expect(text).not.toMatch(/delete that folder/);
  });
});

describe("a turn that fails", () => {
  test("still tells the person what was withheld from the agent", async () => {
    const emitted: { type: string; payload: { message?: string } }[] = [];
    const ctx = {
      invoke: async (id: string) => id === "session.harness.resolve"
        ? { harnessId: "opencode" }
        : { stop: "failed", error: { code: "FAILED", message: "It crashed." }, events: [{ kind: "notice", text: "Not shown: .env." }] },
      emit: async (type: string, payload: { message?: string }) => { emitted.push({ type, payload }); },
    };
    await expect(agentHarnessAgent.run({ sessionId: "s", workspaceId: "w", message: "m" } as never, ctx as never)).rejects.toThrow("It crashed.");
    expect(emitted.find((e) => e.type === "turn.failed")?.payload.message).toBe("It crashed.\n\nNot shown: .env.");
  });
});

describe("the earlier versions kept", () => {
  async function applied() {
    const box = await sandbox({ "d/f": "base\n", "d/g": "gone\n" });
    const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); await rm(join(copy, "d/g")); });
    await applyPatch(change.dir, change.patch);
    return { box, change };
  }

  test("are listed with their size and stay until removed; removing takes only what Workbench put there", async () => {
    const { box, change } = await applied();
    try {
      const [entry, ...others] = await listRecovery(box.directory);
      expect(others).toEqual([]);
      expect(entry).toMatchObject({ workspace: box.root, files: 2, bytes: 10, folders: [join(change.dir, "recovery")] });
      expect(await listRecovery(box.directory)).toHaveLength(1);
      await writeFile(join(change.dir, "recovery/d/mine.txt"), "the person's");
      expect(await removeRecovery(box.directory, entry!.id)).toEqual({ files: 2, bytes: 10, kept: [] });
      expect(await readdir(join(change.dir, "recovery/d"))).toEqual(["mine.txt"]);
      expect(await listRecovery(box.directory)).toEqual([]);
      // Gone for good: the same content at the same name later is not Workbench's to offer.
      await writeFile(join(change.dir, "recovery/d/f"), "base\n");
      expect(await listRecovery(box.directory)).toEqual([]);
      await expect(removeRecovery(box.directory, "../..")).rejects.toThrow(/unknown recovery folder/);
    } finally { await box.done(); }
  });

  test("are not deleted once they hold something else, even under the same file number", async () => {
    const { box, change } = await applied();
    try {
      const [entry] = await listRecovery(box.directory);
      const changed = join(change.dir, "recovery/d/f");
      // Written in place: same file, same number as the one Workbench moved there.
      await writeFile(changed, "someone's own file");
      const done = await removeRecovery(box.directory, entry!.id);
      expect(done).toEqual({ files: 1, bytes: 5, kept: [changed] });
      expect(read(changed)).toBe("someone's own file");
      expect((await listRecovery(box.directory))[0]).toMatchObject({ files: 1 });
      expect(await readdir(join(box.directory, ".removing"))).toEqual([]);
    } finally { await box.done(); }
  });

  test("are listed without holding the server", async () => {
    const { box } = await applied();
    try {
      let ran = false;
      setImmediate(() => { ran = true; });
      await listRecovery(box.directory);
      expect(ran).toBe(true);
    } finally { await box.done(); }
  });

  test("inside a project are removed even past a pipe where the ignore file was, without waiting on it", async () => {
    // The project on this disk and the change sets on a memory file system, so originals stay in the project.
    const root = await mkdtemp(join(import.meta.dir, "../.tmp/gov-ws-"));
    const store = await mkdtemp("/dev/shm/gov-store-");
    const box = await sandbox({ "f": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "f"), "agent\n"); });
      await writeFile(join(root, "f"), "base\n");
      const dir = join(store, "0".repeat(32), "patches", change.patch.id);
      await cp(change.dir, dir, { recursive: true });
      const patch = { ...change.patch, root, patchDigest: patchDigest({ ...change.patch, root }) };
      await writeFile(join(dir, "patch.json"), JSON.stringify(patch));
      const done = await applyPatch(dir, patch);
      const ignore = join(root, ".wb-recovery/.gitignore");
      await rm(ignore);
      Bun.spawnSync(["mkfifo", ignore]);
      const script = `import { listRecovery, removeRecovery } from ${JSON.stringify(join(import.meta.dir, "../src/agents/harness/governed/recovery.ts"))};
        const [entry] = await listRecovery(${JSON.stringify(store)});
        console.log(JSON.stringify(await removeRecovery(${JSON.stringify(store)}, entry.id)));
        process.exit(0);`;
      const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: 20_000 });
      expect(child.stdout.toString().trim() || child.stderr.toString()).toBe(JSON.stringify({ files: 1, bytes: 5, kept: [] }));
      expect(done.recovery).toEqual([join(root, ".wb-recovery", patch.id.slice(0, 8))]);
      // The pipe is not Workbench's: it stays.
      expect((await lstat(ignore)).isFIFO()).toBe(true);
      expect(await readdir(join(root, ".wb-recovery"))).toEqual([".gitignore"]);
    } finally {
      await box.done();
      await rm(root, { recursive: true, force: true });
      await rm(store, { recursive: true, force: true });
    }
  }, 40_000);

  test("cannot be removed while the change is being applied", async () => {
    const { box, change } = await applied();
    try {
      const [entry] = await listRecovery(box.directory);
      writeJournal(change.dir, "applying");
      await expect(removeRecovery(box.directory, entry!.id)).rejects.toThrow(/still being applied/);
    } finally { await box.done(); }
  });

  test("are the person's to list and remove: an agent is refused", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      try {
        expect(await client.invoke("harness.recovery.list", {} as never)).toEqual({ entries: [] } as never);
        const agent = { actor: { id: "wb-agent:coding", kind: "agent" }, tenant: LOCAL_OPERATOR.tenant } as never;
        for (const capability of ["harness.recovery.list", "harness.recovery.remove"]) {
          await expect(app.runtime.service.invoke(agent, { capability, input: { id: "x" } as never })).rejects.toThrow(/operator|not allowed|denied/i);
        }
      } finally { await app.stop(); }
    });
  }, 30_000);
});

describe("the files a governed turn says it changed", () => {
  for (const [posture, expected] of [["governed-sandbox", ["src/a.ts"]], ["harness-bridged-approvals", ["/workspace/src/a.ts", "src/a.ts"]]] as const) {
    test(`with ${posture}: ${expected.length === 1 ? "only what reached the files" : "the agent's own edits too"}`, async () => {
      const steps = new Map();
      const emit = async (eventType: string, payload: unknown) => { applyToolEvent(steps, { eventType, payload } as never); };
      const diff = "--- a\n+++ /workspace/src/a.ts\n@@\n-x\n+y";
      const ctx = {
        invoke: async (id: string) => id === "session.harness.resolve"
          ? { harnessId: "opencode", posture }
          : { stop: "completed", events: [
            { kind: "tool.started", id: "t", name: "edit", category: "edit", args: { filePath: "/workspace/src/a.ts" } },
            { kind: "tool.completed", id: "t", name: "edit", result: "ok", diff },
          ] },
        emit,
      };
      await agentHarnessAgent.run({ sessionId: "s", workspaceId: "w", message: "m" } as never, ctx as never);
      // What the change set reports once it is applied.
      await emit("tool.call.started", { toolCallId: "p", tool: "edit", args: { file_path: "src/a.ts" } });
      await emit("tool.call.completed", { toolCallId: "p", result: { file_path: "src/a.ts", diffLines: ["-x", "+y"] } });
      expect(editsOf<{ file_path: string }>(steps.values()).map((e) => e.file_path).sort()).toEqual([...expected]);
    });
  }
});

describe("a file that grows while it is read", () => {
  test("is read to just past the size it had, so the read ends and differs", async () => {
    const top = await mkdtemp(join(tmpdir(), "gov-grow-"));
    try {
      await writeFile(join(top, "f"), "base");
      const fd = openSync(join(top, "f"), "r");
      let grown = 0;
      const slice = { pause: async () => { if (++grown < 1000) appendFileSync(join(top, "f"), "more"); } };
      const result = await digestFile(fd, slice as never);
      closeSync(fd);
      expect(result.size).toBe(5);
    } finally { await rm(top, { recursive: true, force: true }); }
  });
});
