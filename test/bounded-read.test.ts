// What is loaded whole is bounded by what is read, not by a size asked for beforehand.
import type { FileHandle } from "node:fs/promises";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ExecutionWorldProvider, ExecutionWorldRegistry } from "@godspeedai/cognate-execution";
import { createCodingHost } from "../src/agents/codingHost.ts";
import { readBounded } from "../src/boundedRead.ts";
import { containedLocalWorld } from "../src/localContainment.ts";
import { gatedRegistry, withinTurn } from "../src/processGate.ts";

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
      fileSystem: { ...world.fileSystem, readText: async (path) => { allowed = false; return world.fileSystem.readText(path); }, readTextUpTo: async (path: string) => { allowed = false; return world.fileSystem.readText(path); } } as ExecutionWorldProvider["fileSystem"],
      process: { exec: async () => { commands++; return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; } },
    };
    const registry = gatedRegistry({ get: () => slow } as unknown as ExecutionWorldRegistry);
    const host = createCodingHost({ registry, home: root, model: async () => ({ model: "", window: 1 }), maxToolSteps: async () => 1, defaultAccess: async () => "read-only" });
    const environment = await withinTurn((decide) => {
      decide(async () => allowed);
      return host.environment({ root, executionWorldId: "local" });
    });
    expect(environment.branch).toBe("main");
    expect(commands).toBe(0);
  }));

/** A file that answers one byte at a time, and remembers what it was asked. */
function trickle(length: number) {
  const buffers = new Set<ArrayBufferLike>();
  let furthest = 0;
  let given = 0;
  const handle = {
    stat: async () => ({ isFile: () => true }),
    read: async (buffer: Buffer, offset: number, size: number) => {
      buffers.add(buffer.buffer);
      furthest = Math.max(furthest, offset + size);
      if (given === length) return { bytesRead: 0 };
      buffer[offset] = 97;
      given++;
      return { bytesRead: 1 };
    },
  };
  return { handle: handle as unknown as FileHandle, buffers, asked: () => furthest };
}

test("short reads fill one buffer, and nothing past the caller's limit is asked for", async () => {
  const limit = 150_000;
  const whole = trickle(limit);
  expect((await readBounded(whole.handle, limit)).length).toBe(limit);
  // The buffer it started with and the two it grew into: not one per read.
  expect(whole.buffers.size).toBeLessThanOrEqual(3);
  expect(Math.max(...[...whole.buffers].map((b) => b.byteLength))).toBeLessThanOrEqual(limit + 1);
  const over = trickle(limit * 2);
  await expect(readBounded(over.handle, limit)).rejects.toThrow("is not loaded");
  expect(over.asked()).toBe(limit + 1);
}, 90_000);

test("an instruction file is read no further than the instruction limit", () =>
  workspace(async (root, world) => {
    await writeFile(join(root, "AGENTS.md"), "short");
    const limits: number[] = [];
    const counted = { ...world, fileSystem: { ...world.fileSystem, readTextUpTo: async (_path: string, limit: number) => { limits.push(limit); return "short"; } } } as ExecutionWorldProvider;
    await hostFor(counted, join(root, "home")).instructions({ root, executionWorldId: "local" });
    expect(limits.length).toBeGreaterThan(0);
    expect(new Set(limits)).toEqual(new Set([8 * 1024 * 1024]));
  }));
