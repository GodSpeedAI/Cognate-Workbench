// What must never be lost or shown: secret files, the originals an apply replaces, files a recovery cannot
// prove are its own, and a manifest that would hang detection.
import { maySecret } from "../src/agents/harness/governed/copy.ts";
import { describe, expect, test } from "bun:test";
import { closeSync, existsSync, openSync, readFileSync, writeSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentHarness } from "../src/agents/agentHarness.ts";
import { applyPatch } from "../src/agents/harness/governed/apply.ts";
import { GovernedHarness } from "../src/agents/harness/governed/host.ts";
import { loadPatch, readJournal, writeJournal } from "../src/agents/harness/governed/patch.ts";
import { listRecovery } from "../src/agents/harness/governed/recovery.ts";
import { HarnessSessionHost } from "../src/agents/harness/sessions.ts";
import { gitInit, sandbox, writeTree } from "./support/sandboxPatch.ts";

const agentHarnessAgent = createAgentHarness({ defaultAccess: async () => "ask", accessChoices: async () => [] });

const read = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

describe("secret-looking files", () => {
  for (const git of [false, true]) {
    test(`are withheld from the copy and listed, ${git ? "tracked or not ignored by git" : "without git"}`, async () => {
      const box = await sandbox({ ".env": "A", "conf/.env.local": "B", "key.pem": "C", "credentials-prod.json": "D", ".env.example": "E", "app.js": "F" });
      try {
        if (git) gitInit(box.root, ["config", "core.excludesfile", "/dev/null"], ["add", "-f", "app.js", ".env"], ["commit", "-qm", "x"]);
        const { snapshot, listing } = await box.sync();
        expect(Object.keys(snapshot).sort()).toEqual([".env.example", "app.js"]);
        expect(listing.withheld).toEqual([".env", "conf/.env.local", "credentials-prod.json", "key.pem"]);
        expect((await readdir(box.copy, { recursive: true })).filter((p) => /\.env$|local|pem|credentials/.test(p))).toEqual([]);
      } finally { await box.done(); }
    });
  }

  test("are not replaced by what the agent writes under the same name", async () => {
    const box = await sandbox({ ".env": "mine" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, ".env"), "agent"); await writeFile(join(copy, "ok"), "ok"); });
      expect(change.patch.changes.map((c) => c.path)).toEqual(["ok"]);
      expect(change.patch.leftOut.map((l) => l.path)).toEqual([".env"]);
    } finally { await box.done(); }
  });
});

describe("the originals an apply replaces or deletes", () => {
  for (const op of ["modify", "delete"] as const) {
    for (const elsewhere of [false, true]) {
      test(`${op}: a write through a descriptor held open survives${elsewhere ? " when the change set is on another file system" : ""}`, async () => {
        const box = await sandbox({ "d/f": "base\n" });
        // The workspace on this disk, the change sets on a memory file system.
        const disk = elsewhere ? await mkdtemp(join(import.meta.dir, "../.tmp/gov-ws-")) : undefined;
        try {
          const change = await box.propose(async (copy) => { op === "modify" ? await writeFile(join(copy, "d/f"), "agent\n") : await rm(join(copy, "d/f")); });
          let patch = change.patch;
          let root = box.root;
          if (disk) {
            root = disk;
            await writeTree(root, { "d/f": "base\n" });
            patch = { ...patch, root };
          }
          const memory = disk ? await mkdtemp("/dev/shm/gov-store-") : undefined;
          const store = memory ? join(memory, "session/patches", change.patch.id) : change.dir;
          if (disk) await cp(change.dir, store, { recursive: true });
          const editor = openSync(join(root, "d/f"), "r+");
          const done = await applyPatch(store, patch);
          writeSync(editor, "late edit\n", 0);
          closeSync(editor);
          expect(done.conflict).toBeUndefined();
          expect(done.recovery).toBeDefined();
          expect(read(join(done.recovery![0]!, "d/f"))).toBe("late edit\n");
          expect(read(join(root, "d/f"))).toBe(op === "modify" ? "agent\n" : undefined);
          if (disk) {
            expect(done.recovery![0]!.startsWith(join(root, ".wb-recovery"))).toBe(true);
            expect(read(join(root, ".wb-recovery/.gitignore"))).toBe("*\n");
            await rm(memory!, { recursive: true });
          }
        } finally {
          if (disk) await rm(disk, { recursive: true, force: true });
          await box.done();
        }
      });
    }
  }
});

describe("recovery after a crash", () => {
  test("leaves nothing of Workbench's in the workspace; the new content it had written is kept", async () => {
    const box = await sandbox({ "d/f": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
      writeJournal(change.dir, "applying");
      await applyPatch(change.dir, change.patch, (step) => { if (step === "staged") throw new Error("crash"); }).catch(() => {});
      await new GovernedHarness({ directory: box.directory } as never).recovered;
      expect(await readdir(join(box.root, "d"))).toEqual(["f"]);
      expect(read(join(box.root, "d/f"))).toBe("base\n");
      const staging = join(change.dir, "recovery/.wb-new-staging");
      const [staged] = await readdir(staging);
      expect(read(join(staging, staged!))).toBe("agent\n");
      expect((await listRecovery(box.directory))[0]).toMatchObject({ files: 1 });
    } finally { await box.done(); }
  });

  test("runs once: a partly applied change set is not cleaned up again", async () => {
    const box = await sandbox({ "d/f": "base\n", "d/g": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); await writeFile(join(copy, "d/g"), "agent\n"); });
      writeJournal(change.dir, "applying");
      await applyPatch(change.dir, change.patch, (step, path) => { if (step === "compared" && path === "d/g") throw new Error("crash"); }).catch(() => {});
      await new GovernedHarness({ directory: box.directory } as never).recovered;
      expect(readJournal(change.dir).state).toBe("interrupted");
      expect(read(join(box.root, "d/f"))).toBe("agent\n");
      expect(read(join(box.root, "d/g"))).toBe("base\n");
      const journal = read(join(change.dir, "journal.json"));
      const host = new GovernedHarness({ directory: box.directory } as never);
      await host.recovered;
      expect((await host.apply(change.request, "r1", box.root)).outcome).toBe("interrupted");
      expect(read(join(change.dir, "journal.json"))).toBe(journal!);
      expect(read(join(box.root, "d/g"))).toBe("base\n");
    } finally { await box.done(); }
  });
});

describe("a package manifest that cannot be read", () => {
  for (const [what, make] of [["a FIFO with no writer", "fifo"], ["too large", "large"]] as const) {
    test(`${what} gives no version and does not hang detection`, async () => {
      const top = await mkdtemp(join(tmpdir(), "gov-manifest-"));
      try {
        const pkg = join(top, "lib/node_modules/claude");
        await mkdir(pkg, { recursive: true });
        await mkdir(join(top, "bin"));
        await writeFile(join(pkg, "cli.js"), "#!/bin/sh\n", { mode: 0o755 });
        await symlink(join(pkg, "cli.js"), join(top, "bin/claude"));
        if (make === "fifo") Bun.spawnSync(["mkfifo", join(pkg, "package.json")]);
        else await writeFile(join(pkg, "package.json"), JSON.stringify({ version: "1.0.0", pad: "x".repeat(2_000_000) }));
        // In its own process: a blocking read would stop this one's timers too.
        const script = `import { HarnessDetector } from ${JSON.stringify(join(import.meta.dir, "../src/agents/harness/detect.ts"))};
          const d = new HarnessDetector({ env: { PATH: ${JSON.stringify(join(top, "bin"))} }, homeDir: ${JSON.stringify(top)}, execute: false });
          const found = (await d.list()).harnesses.find((h) => h.id === "claude");
          console.log(JSON.stringify({ installed: found.installed, version: found.version ?? null }));
          process.exit(0);`;
        const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: 20_000 });
        expect(child.stdout.toString().trim()).toBe('{"installed":true,"version":null}');
      } finally { await rm(top, { recursive: true, force: true }); }
    }, 30_000);
  }
});

describe("a session's next turn", () => {
  test("ends the sandbox still held for the turn before it", async () => {
    const order: string[] = [];
    let turns = 0;
    const governed = {
      async start() {
        const turn = ++turns;
        order.push(`start ${turn}`);
        let line: (text: string) => void = () => {};
        let asked = false;
        return {
          message: "m", withheld: [], unnamed: [], unmounted: [],
          finish: async () => { order.push(`finish ${turn}`); return []; },
          proc: {
            pid: 0, stderrTail: "", stopReason: undefined, frameTooLarge: false, exited: new Promise<number>(() => {}),
            subscribe: (onLine: (text: string) => void) => { line = onLine; },
            // Ask for a permission at once, which the host answers and reports, so the step yields.
            write: () => { if (!asked) queueMicrotask(() => line(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { toolCall: { toolCallId: "t", title: "x" }, options: [{ optionId: "a", kind: "allow_once" }] } }))); asked = true; },
            terminate: async () => {},
          },
        };
      },
    };
    const host = new HarnessSessionHost({ launchFor: async () => ({ path: "/bin/true", prefix: [] }) } as never, governed as never);
    const step = (runId: string) => host.advance({ runId, op: "start", harnessId: "opencode", cwd: "/tmp", message: "m", mode: "ask", governed: { sessionId: "s", workspaceId: "w" } });
    expect((await step("run-1")).stop).toBe("yield");
    await step("run-2");
    expect(order).toEqual(["start 1", "finish 1", "start 2"]);
  }, 20_000);
});

describe("files withheld from the agent", () => {
  test("include the files package managers and clouds keep tokens in", () => {
    for (const name of [".env", ".npmrc", ".yarnrc", ".yarnrc.yml", ".netrc", "credentials", "credentials.toml", "credentials.json"]) expect([name, maySecret(name)]).toEqual([name, true]);
    for (const name of ["package.json", "yarn.lock", "credentials.ts", ".env.example"]) expect([name, maySecret(name)]).toEqual([name, false]);
  });
  test("are named in the reply the person reads", async () => {
    const emitted: { type: string; payload: { text?: string } }[] = [];
    const ctx = {
      step: async (_name: string, work: () => Promise<unknown>) => work(),
      invoke: async (id: string) => id === "session.access.chosen" ? { choices: [] } : id === "session.harness.resolve"
        ? { harnessId: "opencode" }
        : { stop: "completed", events: [{ kind: "notice", text: "Not shown to the agent: .env." }, { kind: "text", text: "Done." }] },
      emit: async (type: string, payload: { text?: string }) => { emitted.push({ type, payload }); },
    };
    await agentHarnessAgent.run({ sessionId: "s", workspaceId: "w", message: "m" } as never, ctx as never);
    expect(emitted.find((e) => e.type === "message.completed")?.payload.text).toBe("Not shown to the agent: .env.\n\nDone.");
  });

  test("are reported by the session host", async () => {
    let line: (text: string) => void = () => {};
    let asked = false;
    const governed = {
      async start() {
        return {
          message: "m", withheld: [".env"], unnamed: ["a\ufffd"], unmounted: ["node_modules"], finish: async () => [],
          proc: { pid: 0, stderrTail: "", stopReason: undefined, frameTooLarge: false, exited: new Promise<number>(() => {}), subscribe: (on: (text: string) => void) => { line = on; }, write: () => { if (!asked) queueMicrotask(() => line(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { toolCall: { toolCallId: "t", title: "x" }, options: [{ optionId: "a", kind: "allow_once" }] } }))); asked = true; }, terminate: async () => {} },
        };
      },
    };
    const host = new HarnessSessionHost({ launchFor: async () => ({ path: "/bin/true", prefix: [] }) } as never, governed as never);
    const result = await host.advance({ runId: "r", op: "start", harnessId: "opencode", cwd: "/tmp", message: "m", mode: "ask", governed: { sessionId: "s", workspaceId: "w" } });
    expect(result.events[0]).toEqual({ kind: "notice", text: [
      "Not shown to the agent, because the name suggests a secret: .env.",
      "Not shown to the agent, because the name is not valid text: a\ufffd.",
      "Dependency folders not shown to the agent, because they could not be checked for secrets: node_modules.",
    ].join("\n") });
  }, 20_000);
});
