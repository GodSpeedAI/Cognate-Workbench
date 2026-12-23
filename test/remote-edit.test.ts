// The agent's edit where the file lives on another machine, and Read Only chosen while that machine is
// still being reached. Real SSH provider against its fixture server on this machine.
import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExecutionWorldRegistry, type ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { sshExecutionWorld } from "@godspeedai/cognate-execution-ssh";
import { startSshFixture } from "@godspeedai/cognate-execution-ssh/fixture";
import { agentPortsComponent } from "../src/capabilities/agentPorts.ts";
import { gatedRegistry, withinTurn } from "../src/effectGate.ts";
import { containedLocalWorld } from "../src/localContainment.ts";

type Handler = (input: unknown, ctx: unknown) => Promise<unknown>;

/** The `filesystem.replaceText` capability over one world. */
function replaceIn(world: ExecutionWorldProvider): Handler {
  const handlers = new Map<string, Handler>();
  const component = agentPortsComponent({ registry: createExecutionWorldRegistry([world]), getService: () => undefined as never, systemCaller: {} as never });
  void component.activate({ provide: (contract: { id: string }, handler: Handler) => handlers.set(contract.id, handler) } as never);
  return handlers.get("filesystem.replaceText")!;
}

async function overSsh(work: (remote: { root: string; world: ExecutionWorldProvider; edit: (name: string, read: string, content: string) => Promise<unknown> }) => Promise<void>): Promise<void> {
  const fixture = await startSshFixture({ users: { dev: { password: "fixture-only" } } });
  const root = await mkdtemp(join(tmpdir(), "remote-edit-"));
  const world = sshExecutionWorld({ worldId: "box", host: "127.0.0.1", port: fixture.port, username: "dev", auth: { kind: "password", password: "fixture-only" }, hostKeys: { fingerprints: [fixture.fingerprint] } });
  const replace = replaceIn(world);
  try {
    await work({ root, world, edit: (name, read, content) => replace({ worldId: "box", root, path: join(root, name), content, read }, {}) });
  } finally {
    await world.dispose();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
}

describe("an edit over SSH", () => {
  test("replaces what was read, keeping the file's mode and leaving nothing beside it", () =>
    overSsh(async ({ root, edit }) => {
      await writeFile(join(root, "a file's name"), "one é\n");
      await chmod(join(root, "a file's name"), 0o751);
      await edit("a file's name", "one é\n", "two é\n");
      expect(await readFile(join(root, "a file's name"), "utf8")).toBe("two é\n");
      expect((await stat(join(root, "a file's name"))).mode & 0o777).toBe(0o751);
      expect(await readdir(root)).toEqual(["a file's name"]);
    }));

  test("leaves what someone saved after it was read", () =>
    overSsh(async ({ root, edit }) => {
      await writeFile(join(root, "kept.txt"), "theirs\n");
      await expect(edit("kept.txt", "what was read\n", "mine\n")).rejects.toThrow("changed after it was read");
      expect(await readFile(join(root, "kept.txt"), "utf8")).toBe("theirs\n");
      expect(await readdir(root)).toEqual(["kept.txt"]);
    }));

  test("is refused through a link, with the reason", () =>
    overSsh(async ({ root, edit }) => {
      await writeFile(join(root, "real.txt"), "one\n");
      await symlink("real.txt", join(root, "link.txt"));
      await expect(edit("link.txt", "one\n", "two\n")).rejects.toThrow("symbolic link");
      expect(await readFile(join(root, "real.txt"), "utf8")).toBe("one\n");
    }));
});

test("a world that waits before it sends a command is told not to, once Read Only is chosen", async () => {
  const local = containedLocalWorld();
  const sent: string[] = [];
  let allowed = true;
  // Behaves as a provider that asks once its connection is there.
  const world: ExecutionWorldProvider = {
    ...local,
    worldId: "slow",
    kind: "ssh",
    process: {
      async exec(spec, options) {
        allowed = false; // chosen while the connection was being made
        await (options as { beforeSend?: () => Promise<void> } | undefined)?.beforeSend?.();
        sent.push(spec.argv.join(" "));
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
      },
    },
  };
  await withinTurn(async (decide) => {
    decide(async () => allowed);
    await expect(gatedRegistry(createExecutionWorldRegistry([world])).get("slow").process.exec({ argv: ["touch", "made"], cwd: "/" })).rejects.toThrow("no process is started");
  });
  expect(sent).toEqual([]);
});

/** A remote world whose connection takes long enough for the person to choose Read Only. */
function slowWorld(over: Partial<ExecutionWorldProvider>): ExecutionWorldProvider {
  return { ...containedLocalWorld(), worldId: "slow", kind: "ssh", ...over };
}

test("Read Only chosen while a write is being connected leaves the remote file unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "remote-write-"));
  const file = join(root, "kept.txt");
  await writeFile(file, "theirs\n");
  let allowed = true;
  const world = slowWorld({
    fileSystem: {
      ...containedLocalWorld().fileSystem,
      async writeText(path: string, content: string, options?: { beforeSend?: () => Promise<void> }) {
        allowed = false;
        await options?.beforeSend?.();
        await writeFile(path, content);
      },
    },
  });
  try {
    await withinTurn(async (decide) => {
      decide(async () => allowed);
      await expect(gatedRegistry(createExecutionWorldRegistry([world])).get("slow").fileSystem.writeText(file, "mine\n")).rejects.toThrow("no file is changed");
    });
    expect(await readFile(file, "utf8")).toBe("theirs\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a command stopped before it was sent is stopped, not one that ran and failed", async () => {
  const stop = new AbortController();
  const world = slowWorld({
    process: {
      async exec() {
        stop.abort(new Error("the run was cancelled"));
        return { stdout: "", stderr: "", exitCode: -1, timedOut: false };
      },
    },
  });
  await expect(gatedRegistry(createExecutionWorldRegistry([world])).get("slow").process.exec({ argv: ["true"], cwd: "/" }, { signal: stop.signal })).rejects.toThrow("the run was cancelled");
});
