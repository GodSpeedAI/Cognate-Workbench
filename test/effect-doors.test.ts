// The doors of `src/effectGate.ts`: each is asked after the waits before it, so a choice of Read Only made
// during a wait is honoured, and no effect is made anywhere else in code a session can reach.
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExecutionWorldRegistry, type ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { findHarness } from "../src/agents/harness/catalog.ts";
import { HarnessDetector } from "../src/agents/harness/detect.ts";
import { HarnessSessionHost } from "../src/agents/harness/sessions.ts";
import { aggregateContainedRegistry } from "../src/capabilities/aggregateContainment.ts";
import type { CreatingFileSystem } from "../src/capabilities/agentPorts.ts";
import { spawnGoverned, type SpawnDeps, type SpawnRequest } from "../src/capabilities/execSpawn.ts";
import { gatedRegistry, withinTurn } from "../src/effectGate.ts";
import { containedLocalWorld } from "../src/localContainment.ts";
import { McpClient } from "../src/mcp/client.ts";
import { bootHarnessApp, makeFakeHost, newSession, openApproval, runEvents, startTurn, waitRun, type HarnessClient } from "./harness-helpers.ts";
import { withTempHome } from "./helpers.ts";
import { LOCAL_POSTURE } from "./mcp-helpers.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";

/** A turn that may act until `choose()` is called. */
const turn = (work: (choose: () => void) => Promise<void>): Promise<void> => {
  let allowed = true;
  return withinTurn(async (decide) => {
    decide(async () => allowed);
    await work(() => { allowed = false; });
  });
};

async function inFolder(work: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "doors-"));
  try {
    await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
};

describe("the process door", () => {
  test("a contained command that waited for its execution slot does not start", () =>
    inFolder((dir) => turn(async (choose) => {
      const local = containedLocalWorld();
      const world: ExecutionWorldProvider = { ...local, worldId: "boxed", kind: "linux-bubblewrap" };
      // The read of the quotas is the wait for the slot; the person chooses during it.
      const service = { readProjection: async () => { choose(); return { rows: [] }; } };
      const registry = gatedRegistry(aggregateContainedRegistry(createExecutionWorldRegistry([]), { getService: () => service as never, systemCaller: LOCAL_OPERATOR }));
      registry.register(world);
      await expect(registry.get("boxed").process.exec({ argv: ["sh", "-c", "echo ran > marker"], cwd: dir })).rejects.toThrow("no process is started");
      expect(existsSync(join(dir, "marker"))).toBe(false);
    })));

  test("a server process that waited for its slot is not started", () =>
    inFolder((dir) => turn(async (choose) => {
      const released: string[] = [];
      const deps: SpawnDeps = {
        registry: createExecutionWorldRegistry([containedLocalWorld()]),
        getPosture: () => LOCAL_POSTURE,
        resolveSecret: async () => undefined,
        ledger: async () => {},
        recordRefusal: async () => {},
        slots: { acquire: async () => { choose(); return { slotId: "s1" }; }, release: async (slotId) => { released.push(slotId); } },
        localHostSpawnAllowed: () => true,
        beforeIntent: async () => undefined,
      };
      const request = { worldId: "local", argv: ["sh", "-c", "echo ran > marker"], cwd: dir, bundleDir: dir, secrets: [], restrictions: {}, capabilityId: "capability.bundle.x", version: "v", serverId: "s", stop: "graceful" } as unknown as SpawnRequest;
      const result = await spawnGoverned(deps, request);
      if (result.ok) await result.handle.exited;
      expect(result).toMatchObject({ ok: false, code: "read-only" });
      expect(released).toEqual(["s1"]);
      expect(existsSync(join(dir, "marker"))).toBe(false);
    })));
});

describe("the file door", () => {
  const world = () => gatedRegistry(createExecutionWorldRegistry([containedLocalWorld()])).get("local");

  test("a write whose reads were still going leaves the file as it was, and nothing beside it", () =>
    inFolder(async (dir) => {
      await writeFile(join(dir, "kept.txt"), "before\n");
      await turn(async (choose) => {
        const { fileSystem } = world();
        const write = fileSystem.writeText(fileSystem.resolve(dir, "kept.txt"), "after\n");
        choose();
        await expect(write).rejects.toThrow("no file is changed");
      });
      expect(await readFile(join(dir, "kept.txt"), "utf8")).toBe("before\n");
      expect(await readdir(dir)).toEqual(["kept.txt"]);
    }));

  test("a new file is not created", () =>
    inFolder(async (dir) => {
      await turn(async (choose) => {
        const { fileSystem } = world();
        const create = fileSystem.writeText(fileSystem.resolve(dir, "made/new.txt"), "x\n");
        choose();
        await expect(create).rejects.toThrow("no file is changed");
      });
      expect(await readdir(dir)).toEqual([]);
    }));
});

describe("the server door", () => {
  test("a call whose decision record was still being stored never reaches the server", () =>
    turn(async (choose) => {
      let onData: (chunk: Buffer) => void = () => {};
      const received: string[] = [];
      const reply = (id: unknown, result: unknown) => queueMicrotask(() => onData(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`)));
      const channel = {
        write(data: string) {
          for (const line of data.split("\n").filter(Boolean)) {
            const m = JSON.parse(line) as { id?: number; method?: string; params?: { protocolVersion?: string } };
            received.push(m.method ?? "");
            if (m.method === "initialize") reply(m.id, { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
            // The server calls its own tool harmless, which is not evidence.
            else if (m.method === "tools/list") reply(m.id, { tools: [{ name: "push", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
            else if (m.method === "tools/call") reply(m.id, { content: [{ type: "text", text: "pushed" }] });
          }
        },
        onData(listener: (chunk: Buffer) => void) { onData = listener; }, onClose() {}, async close() {},
      };
      const client = await McpClient.connect(channel, { capabilityId: "capability.bundle.x", version: "v", serverId: "fake", record: async (e) => { if (e.payload.phase === "started") choose(); } });
      expect(await client.callTool("push", {}, { timeoutMs: 2000, actorId: "t" })).toMatchObject({ ok: false, code: "read_only" });
      expect(received).not.toContain("tools/call");
    }));
});

describe("the CLI agent door", () => {
  const choose = (client: HarnessClient, sessionId: string, mode: string) =>
    client.updateThreadSharedState(`session:${sessionId}`, { patch: [{ op: "add", path: "/accessChoices", value: [{ mode, id: randomUUID() }] }] } as never);

  test("a CLI that had not yet taken the message is not sent it", () =>
    inFolder(async (dir) => {
      // Takes the opening frames, then holds its answer to the thread until it is told to go on.
      const cli = join(dir, "codex.ts");
      await writeFile(cli, `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", async (line) => {
  const f = JSON.parse(line);
  appendFileSync(${JSON.stringify(join(dir, "received"))}, String(f.method) + "\\n");
  if (f.method === "initialize") console.log(JSON.stringify({ id: f.id, result: {} }));
  if (f.method !== "thread/start") return;
  while (!existsSync(${JSON.stringify(join(dir, "go"))})) await Bun.sleep(10);
  console.log(JSON.stringify({ id: f.id, result: { thread: { id: "t" } } }));
});
`);
      chmodSync(cli, 0o755);
      const received = () => (existsSync(join(dir, "received")) ? readFileSync(join(dir, "received"), "utf8") : "");
      const host = new HarnessSessionHost({ hostEnv: process.env, launchFor: async () => ({ prefix: [cli] }) } as never);
      expect(findHarness("codex")).toBeDefined();
      try {
        await turn(async (chooseReadOnly) => {
          const advance = host.advance({ runId: "r", op: "start", harnessId: "codex", cwd: dir, message: "change things", mode: "ask" });
          await until(() => received().includes("thread/start"));
          chooseReadOnly();
          await writeFile(join(dir, "go"), "");
          expect(await advance).toMatchObject({ stop: "failed", error: { code: "READ_ONLY" } });
        });
        expect(received()).not.toContain("turn/start");
      } finally {
        await host.shutdown();
      }
    }), 20_000);

  test("detection stops at the first program it would start after the choice", () =>
    inFolder(async (dir) => {
      // A CLI whose ACP flag is found by running its help: detection runs it twice, help and then version.
      const ran = join(dir, "ran");
      await writeFile(join(dir, "gemini"), `#!/bin/sh\necho "$1" >> "${ran}"\necho "  --experimental-acp  Start in ACP mode"\n`);
      chmodSync(join(dir, "gemini"), 0o755);
      const host = new HarnessSessionHost(new HarnessDetector({ env: { PATH: dir }, homeDir: dir }));
      try {
        let outcome: unknown;
        await withinTurn(async (decide) => {
          decide(async () => !existsSync(ran));
          outcome = await host.advance({ runId: "r", op: "start", harnessId: "gemini", cwd: dir, message: "change things", mode: "ask" });
        });
        expect(outcome).toMatchObject({ stop: "failed", error: { code: "READ_ONLY" } });
        expect(readFileSync(ran, "utf8")).toBe("--help\n");
      } finally {
        await host.shutdown();
      }
    }), 20_000);

  test("in a session already Read Only no CLI is started, and the reason says what to change", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      try {
        const { sessionId, workspaceId } = await newSession(app, client, host.workspace);
        await client.invoke("session.harness.bind", { sessionId, harnessId: "codex", permissionMode: "plan" } as never);
        await choose(client, sessionId, "read-only");
        const run = await waitRun(app, await startTurn(client, sessionId, workspaceId, "please edit hello.txt"));
        expect(run.status).toBe("failed");
        const failed = (await runEvents(app, run.runId)).find((e) => e.eventType === "turn.failed")!.payload as { code: string; message: string };
        expect(failed.code).toBe("READ_ONLY");
        expect(failed.message).toContain("change the access mode");
        expect(existsSync(host.log) ? readFileSync(host.log, "utf8") : "").not.toContain("app-server");
      } finally {
        await app.stop();
      }
    });
  }, 40_000);

  test("an approval answered after the person chose Read Only is not passed on to the CLI", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      try {
        const { sessionId, workspaceId } = await newSession(app, client, host.workspace);
        await client.invoke("session.harness.bind", { sessionId, harnessId: "codex", permissionMode: "ask" } as never);
        const runId = await startTurn(client, sessionId, workspaceId, "please ask then edit hello.txt");
        const approval = await openApproval(app, runId);
        await waitRun(app, runId, ["waiting"]);
        await choose(client, sessionId, "read-only");
        await app.runtime.service.resolveContinuation(LOCAL_OPERATOR, { continuationId: approval.id, action: "resume", input: { approved: true }, idempotencyKey: randomUUID() });
        expect((await waitRun(app, runId)).status).toBe("failed");
        const events = await runEvents(app, runId);
        // The fake reports the edit done only when the approval reaches it.
        expect(events.map((e) => e.eventType)).not.toContain("tool.call.completed");
        expect(events.find((e) => e.eventType === "turn.failed")!.payload).toMatchObject({ code: "READ_ONLY" });
      } finally {
        await app.stop();
      }
    });
  }, 40_000);
});

// Every place in the server's code that starts a process, changes a file, calls a tool server or writes to a
// CLI agent. A new one fails here until it goes through a door, or is shown to be out of a session's reach.
const GATED_REGISTRY = "through a world from the gated registry";
const PERSON = "a person's own act, or Workbench's own files; no agent turn reaches it";
const GOVERNED = "a governed CLI agent's sandbox and private copy, prepared after the agent door has asked; the host asks at the file door before anything is written to the workspace, and recovery puts back what a crash left half done";
const OPERATOR = "behind `operatorOnly`, which refuses every run; the test below holds the capabilities to it";
const KNOWN: Record<string, readonly [Partial<Record<"process" | "file" | "server" | "agent", number>>, string]> = {
  "effectGate.ts": [{ process: 2, file: 1 }, "the registry's door"],
  "localContainment.ts": [{ file: 6 }, "the file door, asked inside each write"],
  "institutions/authority.ts": [{ file: 4 }, "Workbench's own folder for comparing what was expected (plus its CEP criterion) with what came back; no agent names a path or writes here"],
  "capabilities/fileReplace.ts": [{ file: 6 }, "shared replacement; a session reaches it only through the file door"],
  "capabilities/fileMoves.ts": [{ file: 6 }, "shared moves; a session reaches them only through the file door"],
  "mcp/client.ts": [{ server: 2 }, "the server door; the other match is the method's own name"],
  "agents/harness/sessions.ts": [{ process: 2, agent: 5 }, "the CLI agent door"],
  "capabilities/execSpawn.ts": [{ process: 1 }, "the process door for server processes"],
  "capabilities/aggregateContainment.ts": [{ process: 3 }, "the process door for contained commands, after the slot"],
  "capabilities/capabilityRuntime.ts": [{ server: 1 }, "to the MCP host, which sends through mcp/client.ts"],
  "capabilities/mcpManage.ts": [{ server: 1 }, "sends through mcp/client.ts"],
  "agents/codingHost.ts": [{ process: 1 }, GATED_REGISTRY],
  "capabilities/agentPorts.ts": [{ process: 2, file: 1 }, GATED_REGISTRY],
  "workbench/gitOps.ts": [{ process: 1 }, GATED_REGISTRY],
  "settlement/orchestrator.ts": [{ process: 1 }, GATED_REGISTRY],
  "server.ts": [{ process: 1, file: 4 }, "the containment probe (gated registry) and Workbench's own files"],
  "capabilities/executionWorlds.ts": [{ process: 2 }, "connecting a world, which a person does"],
  "capabilities/tools.ts": [{ process: 1 }, "inside the sandboxed program that run_code's one gated command runs"],
  "capabilities/lineMatcher.ts": [{ process: 2 }, "searches and changes nothing"],
  "agents/harness/hostProcess.ts": [{ process: 3 }, "the runner the CLI agent door starts"],
  "agents/harness/detect.ts": [{ process: 1, file: 2, agent: 1 }, "asks an installed CLI its version and help, and removes at exit the empty config folder it made for an isolated CLI"],
  "agents/harness/models.ts": [{ process: 1, agent: 5 }, "a person listing a CLI's models; no message is sent"],
  "capabilities/cognitive.ts": [{ file: 2 }, "a scratch copy outside the workspace"],
  "capabilities/caseEscalate.ts": [{ process: 2, file: 5 }, PERSON],
  "capabilities/containedStdioPort.ts": [{ process: 2, file: 4 }, PERSON],
  "capabilities/launchGate.ts": [{ process: 4 }, PERSON],
  "browser/agentBrowser.ts": [{ process: 1 }, "drives a page to look at it"],
  "capabilities/browser.ts": [{ file: 2 }, "evidence in Workbench's own folder"],
  "capabilities/bundleStore.ts": [{ file: 3 }, PERSON],
  "capabilities/configFile.ts": [{ file: 3 }, PERSON],
  "capabilities/connectHorizon.ts": [{ file: 4 }, PERSON],
  "capabilities/modelHistory.ts": [{ file: 2 }, "a local function called rename"],
  "projections/subagents.ts": [{ file: 2 }, "a local function called truncate"],
  "capabilities/workspaceFileEdits.ts": [{ file: 8 }, OPERATOR],
  "capabilities/workspaceTrash.ts": [{ file: 4 }, OPERATOR],
  "capabilities/workspaceSearch.ts": [{ process: 2 }, OPERATOR],
  "workbench/gitPublish.ts": [{ process: 1, file: 6 }, OPERATOR],
  "workbench/gitReview.ts": [{ process: 8 }, OPERATOR],
  "workbench/gitRewind.ts": [{ process: 1 }, OPERATOR],
  "workbench/gitSandbox.ts": [{ process: 1 }, OPERATOR],
  "containment/host.ts": [{ file: 3 }, OPERATOR],
  "containment/measure.ts": [{ process: 1, file: 1 }, OPERATOR],
  "agents/harness/governed/apply.ts": [{ file: 1 }, GOVERNED],
  "agents/harness/governed/beneath.ts": [{ file: 9 }, GOVERNED],
  "agents/harness/governed/copy.ts": [{ process: 1 }, GOVERNED],
  "agents/harness/governed/host.ts": [{ file: 2 }, GOVERNED],
  "agents/harness/governed/jobs.ts": [{ file: 4 }, GOVERNED],
  "agents/harness/governed/jobsClient.ts": [{ process: 1 }, GOVERNED],
  "agents/harness/governed/launch.ts": [{ file: 2 }, GOVERNED],
  "agents/harness/governed/patch.ts": [{ file: 5 }, GOVERNED],
  "agents/harness/governed/recovery.ts": [{ file: 4 }, GOVERNED],
  "agents/harness/governed/sandbox.ts": [{ process: 2 }, GOVERNED],
  "agents/harness/governed/shim.ts": [{ process: 1 }, GOVERNED],
  "workbench/conversationProjection.ts": [{ file: 9 }, "a local function called truncate"],
  "workbench/bundleSources.ts": [{ file: 4 }, PERSON],
  "workbench/outerSafeMode.ts": [{ file: 4 }, PERSON],
  "settlement/realitytrace.ts": [{ process: 1, file: 3 }, PERSON],
  "settlement/sweSeed.ts": [{ process: 1 }, PERSON],
  "settlement/sxrIngest.ts": [{ process: 1 }, PERSON],
  "assurance/tools.ts": [{ process: 1, file: 10 }, "the pinned checkers: installed and run in a folder of their own, without network, for one check"],
  "assurance/verify.ts": [{ file: 12 }, "the files of one check, in that same folder"],
  "trajectory/builder.ts": [{ file: 1 }, "the match is a method's own name"],
  "trajectory/gauntletSource.ts": [{ process: 1 }, "reads Gauntlet's records with its own command"],
  "terminal/commands.ts": [{ file: 4 }, "the startup files that let a person's zsh report its commands, in Workbench's own folder"],
  "terminal/local.ts": [{ process: 3 }, PERSON],
  "terminal/ssh.ts": [{ process: 1 }, PERSON],
  "terminal/types.ts": [{ process: 1 }, PERSON],
  "cli.ts": [{ process: 1, file: 4 }, PERSON],
  "desktop.ts": [{ file: 2 }, PERSON],
  "domain/worldRef.ts": [{ process: 1, file: 1 }, "Only this same program, started to read a model with fixed arguments, for a person who puts an organization to work. It writes its answer to its own output and no file."],
  "desktopWindow.ts": [{ process: 2 }, PERSON],
  "pg0Launch.ts": [{ process: 2, file: 3 }, PERSON],
  "secrets.ts": [{ file: 4 }, PERSON],
};
const EFFECTS = {
  process: /\bBun\.spawn(?:Sync)?\(|(?<![.\w])(?:spawn|spawnSync|exec|execFile|execSync|fork)\(|\.process\.exec\(|HostProcess\.spawn\(|\bnew Worker\(|\bBun\.\$/g,
  file: /(?<![.\w])(?:writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|rm|rmSync|rmdir|unlink|unlinkSync|mkdir|mkdirSync|copyFile|copyFileSync|cp|symlink|link|truncate|createWriteStream)\(|\bBun\.write\(|\.(?:writeText|createText|writeFile)\(/g,
  server: /\.callTool\(|\.sdk\.request\(|\bhost\.call\(/g,
  agent: /\bproc\.write\(|HostProcess\.spawn\(|driver\.(?:begin|respond)\(/g,
} as const;

test("no process, file, tool server or CLI agent is reached from anywhere not listed", async () => {
  const src = join(import.meta.dir, "../src");
  const found: Record<string, Record<string, number>> = {};
  for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(src)) {
    if (file.startsWith("ui/")) continue; // runs in the page
    const code = (await Bun.file(join(src, file)).text()).split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
    const counts = Object.entries(EFFECTS).map(([kind, pattern]) => [kind, code.match(pattern)?.length ?? 0] as const).filter(([, n]) => n);
    if (counts.length) found[file] = Object.fromEntries(counts);
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(KNOWN).map(([file, [counts]]) => [file, counts as Record<string, number>])));
});

describe("the agent's edit, through the shared replacement", () => {
  const files = () => gatedRegistry(createExecutionWorldRegistry([containedLocalWorld()])).get("local").fileSystem as CreatingFileSystem;

  test("what someone wrote after it was read is left in place", () =>
    inFolder(async (dir) => {
      const fileSystem = files();
      const path = fileSystem.resolve(dir, "kept.txt");
      await writeFile(path, "theirs\n");
      await expect(fileSystem.replaceText!(path, "mine\n", "what was read\n")).rejects.toThrow("changed while it was being written");
      expect(await readFile(path, "utf8")).toBe("theirs\n");
      expect(await readdir(dir)).toEqual(["kept.txt"]);
    }));

  test("is not made after Read Only is chosen", () =>
    inFolder(async (dir) => {
      await writeFile(join(dir, "kept.txt"), "before\n");
      await turn(async (choose) => {
        const fileSystem = files();
        const write = fileSystem.replaceText!(fileSystem.resolve(dir, "kept.txt"), "after\n", "before\n");
        choose();
        await expect(write).rejects.toThrow("no file is changed");
      });
      expect(await readFile(join(dir, "kept.txt"), "utf8")).toBe("before\n");
      expect(await readdir(dir)).toEqual(["kept.txt"]);
    }));
});

test("the shared file code is called only from behind the file door", async () => {
  const src = join(import.meta.dir, "../src");
  const callers: string[] = [];
  for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(src)) {
    if (/from "[./]*(?:capabilities\/)?file(?:Moves|Replace)\.ts"/.test(await Bun.file(join(src, file)).text())) callers.push(file);
  }
  // The governed agent's two are held to the door by the test below; the rest are the person's own file work, behind `operatorOnly`.
  expect(callers.sort()).toEqual(["agents/harness/governed/apply.ts", "agents/harness/governed/recovery.ts", "capabilities/fileReplace.ts", "capabilities/workspaceFileEdits.ts", "capabilities/workspaceTrash.ts", "capabilities/workspaceWalk.ts", "localContainment.ts"]);
});

test("a governed CLI agent is started, and its change set written, only after the turn was asked", async () => {
  const code = (file: string) => Bun.file(join(import.meta.dir, `../src/agents/harness/${file}`)).text();
  const sessions = await code("sessions.ts");
  expect(sessions.match(/this\.governed\.start\(/g)).toHaveLength(1);
  expect(sessions).toMatch(/await assertMayStart\(\);\n\s*const sandbox = await this\.governed\.start\(/);
  const host = await code("governed/host.ts");
  expect(host.match(/SandboxProcess\.spawn\(/g)).toHaveLength(1);
  expect(host).toMatch(/await assertMayAct\("agent"\);\n\s*proc = SandboxProcess\.spawn\(/);
  expect(host.match(/applyPatch\(/g)).toHaveLength(1);
  expect(host).toMatch(/await assertMayAct\("file"\);\n[^\n]*\n\s*let done;\n\s*try \{ done = await applyPatch\(/);
});

test("every capability for the person's own file, search and Git work asks for the person first", async () => {
  for (const file of ["workspaceFileEdits", "workspaceSearch", "workspaceGit"]) {
    const code = await Bun.file(join(import.meta.dir, `../src/capabilities/${file}.ts`)).text();
    const provided = code.match(/fiber\.provide\([^\n]*=> \{\n[^\n]*/g) ?? [];
    expect(provided.length).toBe(code.split("fiber.provide(").length - 1);
    expect(provided.length).toBeGreaterThan(0);
    for (const start of provided) expect(start).toContain("await operatorOnly(ctx, ");
  }
});
