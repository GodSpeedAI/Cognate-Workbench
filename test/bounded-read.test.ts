// What is loaded whole is bounded by what is read, not by a size asked for beforehand.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ExecutionWorldProvider, ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import { createCodingHost } from "../src/agents/codingHost.ts";
import { containedLocalWorld } from "../src/localContainment.ts";

async function workspace(run: (root: string, world: ExecutionWorldProvider) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "bounded-")));
  try {
    await run(root, containedLocalWorld());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const hostFor = (world: ExecutionWorldProvider, home: string) =>
  createCodingHost({ registry: { get: () => world } as unknown as ExecutionWorldRegistry, home, model: async () => ({ model: "", window: 1 }), maxToolSteps: async () => 1, defaultAccess: async () => "read-only" });

test("the file port does not load a file over its bound", () =>
  workspace(async (root, world) => {
    await writeFile(join(root, "big.txt"), Buffer.alloc(16 * 1024 * 1024 + 1, "a"));
    await expect(world.fileSystem.readText(world.fileSystem.resolve(root, "big.txt"))).rejects.toThrow("is not loaded");
    await writeFile(join(root, "edge.txt"), Buffer.alloc(16 * 1024 * 1024, "a"));
    expect((await world.fileSystem.readText(world.fileSystem.resolve(root, "edge.txt"))).length).toBe(16 * 1024 * 1024);
  }));

test("an instruction file that grew after its size was asked is still not loaded", () =>
  workspace(async (root, world) => {
    await mkdir(join(root, "home"));
    await writeFile(join(root, "AGENTS.md"), `GREW-MARKER\n${"a\n".repeat(5 * 1024 * 1024)}`);
    // The size is the one of the file before it grew.
    const stale: ExecutionWorldProvider = { ...world, fileSystem: { ...world.fileSystem, stat: async (path) => ({ ...(await world.fileSystem.stat(path))!, size: 1 }) } };
    const [file] = await hostFor(stale, join(root, "home")).instructions({ root, executionWorldId: "local" });
    expect(JSON.stringify(file)).toContain("not loaded: this file is over 8 MB");
    expect(JSON.stringify(file)).not.toContain("GREW-MARKER");
  }));

test("a choice made while the branch is read stops the status command", () =>
  workspace(async (root, world) => {
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    let allowed = true;
    let commands = 0;
    const slow: ExecutionWorldProvider = {
      ...world,
      fileSystem: { ...world.fileSystem, readText: async (path) => { allowed = false; return world.fileSystem.readText(path); } },
      process: { ...world.process, exec: async () => { commands++; return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; } },
    };
    const environment = await hostFor(slow, root).environment({ root, executionWorldId: "local" }, async () => allowed);
    expect(environment.branch).toBe("main");
    expect(commands).toBe(0);
  }));
