// Rewinding the files of a workspace to how they were when a message was sent: a copy is kept at
// the start of each turn, and going back to it can itself be undone.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { localExecutionWorld } from "@godspeedai/cognate-execution";
import { randomUUID } from "node:crypto";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { bootApp, bootAimock, withTempHome } from "./helpers.ts";
import { checkpointFiles, rewindFiles, rewindTo, type FilesPoint } from "../src/workbench/gitRewind.ts";
import { gitIn } from "./wb-helpers.ts";

const scratch: string[] = [];
afterEach(async () => { await Promise.all(scratch.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

const world = localExecutionWorld();

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cognate-rewind-"));
  scratch.push(dir);
  await gitIn(dir, ["init", "--initial-branch=main"]);
  await gitIn(dir, ["config", "user.name", "Person"]);
  await gitIn(dir, ["config", "user.email", "person@example.invalid"]);
  await gitIn(dir, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(dir, "a.txt"), "one\n");
  await writeFile(join(dir, "b.txt"), "bee\n");
  await writeFile(join(dir, ".gitignore"), "secret\n");
  await gitIn(dir, ["add", "-A"]);
  await gitIn(dir, ["commit", "-m", "Start"]);
  // A copy is taken unasked, so it must run none of the repository's hooks.
  await writeFile(join(dir, ".git", "hooks", "reference-transaction"), "#!/bin/sh\ncase \"$(cat)\" in *workbench/checkpoints*|*workbench/discarded*) [ -f .git/copying ] && touch .git/ran;; esac\nexit 0\n", { mode: 0o755 });
  return dir;
}

const read = (dir: string, name: string) => readFile(join(dir, name), "utf8");

describe("rewinding files", () => {
  test("puts the files back as they were at the message, and the rewind can be undone", async () => {
    const dir = await repo();
    await writeFile(join(dir, "a.txt"), "mine before the message\n");
    await writeFile(join(dir, "kept.txt"), "new before the message\n");
    await checkpointFiles(world, dir, "run-1");

    await writeFile(join(dir, "a.txt"), "the agent's\n");
    await writeFile(join(dir, "b.txt"), "the agent's too\n");
    await writeFile(join(dir, "made.txt"), "by the agent\n");
    await rm(join(dir, "kept.txt"));
    await writeFile(join(dir, "secret"), "ignored files are left alone\n");

    const { undo } = await rewindFiles(world, dir, "run-1");
    expect(await read(dir, "a.txt")).toBe("mine before the message\n");
    expect(await read(dir, "kept.txt")).toBe("new before the message\n");
    expect(await read(dir, "b.txt")).toBe("bee\n");
    expect(existsSync(join(dir, "made.txt"))).toBe(false);
    expect(await read(dir, "secret")).toBe("ignored files are left alone\n");

    await rewindTo(world, dir, undo);
    expect(await read(dir, "a.txt")).toBe("the agent's\n");
    expect(await read(dir, "b.txt")).toBe("the agent's too\n");
    expect(await read(dir, "made.txt")).toBe("by the agent\n");
    expect(existsSync(join(dir, "kept.txt"))).toBe(false);
  });

  test("a copy of changed files runs no hooks either", async () => {
    const dir = await repo();
    await writeFile(join(dir, ".git", "copying"), "");
    await writeFile(join(dir, "a.txt"), "changed\n");
    await checkpointFiles(world, dir, "run-1");
    expect(existsSync(join(dir, ".git", "ran"))).toBe(false);
  });

  test("a message sent on a clean tree rewinds to the last commit", async () => {
    const dir = await repo();
    await writeFile(join(dir, ".git", "copying"), "");
    await checkpointFiles(world, dir, "run-1");
    expect(existsSync(join(dir, ".git", "ran"))).toBe(false);
    await writeFile(join(dir, "a.txt"), "changed\n");
    await rewindFiles(world, dir, "run-1");
    expect(await read(dir, "a.txt")).toBe("one\n");
  });

  test("a copy taken in one checkout is not applied to another of the same repository", async () => {
    const dir = await repo();
    const other = `${dir}-other`;
    scratch.push(other);
    await gitIn(dir, ["worktree", "add", "-b", "side", other]);
    await writeFile(join(other, "a.txt"), "from the other checkout\n");
    await checkpointFiles(world, other, "run-1");
    await expect(rewindFiles(world, dir, "run-1")).rejects.toThrow(/another folder/);
    expect(await read(dir, "a.txt")).toBe("one\n");
  });

  test("refuses, changing nothing, after a commit or for a message with no copy", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "a.txt"), "committed\n");
    await gitIn(dir, ["commit", "-am", "Later"]);
    await writeFile(join(dir, "b.txt"), "not committed\n");
    await expect(rewindFiles(world, dir, "run-1")).rejects.toThrow(/commit/);
    await expect(rewindFiles(world, dir, "run-2")).rejects.toThrow(/no copy/i);
    await expect(rewindFiles(world, dir, "../../heads/main")).rejects.toThrow(/not a message/);
    expect(await read(dir, "b.txt")).toBe("not committed\n");
  });
});

describe("rewinding files, what it must not lose", () => {
  test("a file removed from the index and ignored is neither copied nor overwritten", async () => {
    const dir = await repo();
    await writeFile(join(dir, ".env"), "placeholder\n");
    await gitIn(dir, ["add", "--force", ".env"]);
    await gitIn(dir, ["commit", "-m", "Env"]);
    await gitIn(dir, ["rm", "--cached", "--quiet", ".env"]);
    await writeFile(join(dir, ".gitignore"), "secret\n.env\n");
    await writeFile(join(dir, ".env"), "API_KEY=hunter2\n");
    await checkpointFiles(world, dir, "run-1");
    const blob = (await gitIn(dir, ["hash-object", "--", ".env"])).trim();
    await expect(gitIn(dir, ["cat-file", "-e", blob])).rejects.toThrow();

    await writeFile(join(dir, ".env"), "API_KEY=newer\n");
    await writeFile(join(dir, "a.txt"), "the agent's\n");
    await rewindFiles(world, dir, "run-1");
    expect(await read(dir, "a.txt")).toBe("one\n");
    expect(await read(dir, ".env")).toBe("API_KEY=newer\n");
  });

  test("a file removed from the index since the message fails the rewind, changing nothing", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await gitIn(dir, ["rm", "--cached", "--quiet", "b.txt"]);
    await writeFile(join(dir, "b.txt"), "changed\n");
    await writeFile(join(dir, "a.txt"), "changed too\n");
    await expect(rewindFiles(world, dir, "run-1")).rejects.toThrow(/b\.txt/);
    expect(await read(dir, "a.txt")).toBe("changed too\n");
    expect(await read(dir, "b.txt")).toBe("changed\n");
  });

  test("undo asks again before it discards work done after the rewind, and can itself be undone", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "a.txt"), "the agent's\n");
    const { undo } = await rewindFiles(world, dir, "run-1");
    await writeFile(join(dir, "later.txt"), "saved after the rewind\n");

    expect(await rewindTo(world, dir, undo!)).toEqual({ confirm: true });
    expect(await read(dir, "later.txt")).toBe("saved after the rewind\n");
    expect(await read(dir, "a.txt")).toBe("one\n");

    const { undo: back } = await rewindTo(world, dir, undo!, true);
    expect(await read(dir, "a.txt")).toBe("the agent's\n");
    expect(existsSync(join(dir, "later.txt"))).toBe(false);
    await rewindTo(world, dir, back!);
    expect(await read(dir, "later.txt")).toBe("saved after the rewind\n");
  });

  /** A world in which `write` happens just before Git or the restore script writes `path`. */
  const racing = (path: string, during: string, write: () => Promise<void>): typeof world => ({
    ...world,
    process: {
      ...world.process,
      exec: async (spec, options) => {
        if (during === "restoring the copy" ? spec.argv[0] === "bash" && spec.argv[5] === path : spec.argv.includes("checkout-index") && spec.argv.includes(path)) await write();
        return world.process.exec(spec, options);
      },
    },
  });

  test.each(["restoring the copy", "going back to the last commit"])("a file written again while %s is reported as a failure", async (when) => {
    const dir = await repo();
    if (when === "restoring the copy") await writeFile(join(dir, "a.txt"), "at the message\n");
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "a.txt"), "the agent's\n");
    const other = racing("a.txt", when, () => writeFile(join(dir, "a.txt"), "someone else's\n", { flag: "wx" }).catch(() => undefined));
    const failure = await rewindFiles(other, dir, "run-1").then(() => undefined, (error: Error & { undo?: FilesPoint }) => error);
    expect(failure?.message).toMatch(/incomplete.*a\.txt.*refs\/workbench\/discarded\//s);
    expect(await read(dir, "a.txt")).toBe("someone else's\n");
    // The failure carries the way back.
    await rewindTo(world, dir, failure!.undo!);
    expect(await read(dir, "a.txt")).toBe("the agent's\n");
  });
});

/** The index and every working file, ignored ones included. */
async function everything(dir: string): Promise<string> {
  const files = [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].filter(name => !name.startsWith(".git/")).sort();
  return JSON.stringify([await gitIn(dir, ["ls-files", "-s"]), await Promise.all(files.map(async name => [name, await read(dir, name)]))]);
}

/** `act` either refuses and changes nothing, or succeeds. */
async function refusedUnchanged(dir: string, act: () => Promise<unknown>): Promise<void> {
  const before = await everything(dir);
  await expect(act()).rejects.toThrow(/nothing was changed/i);
  expect(await everything(dir)).toBe(before);
}

describe("rewinding files, states that differ from the copy", () => {
  test("undo asks before discarding what was only staged since", async () => {
    const dir = await repo();
    await writeFile(join(dir, "a.txt"), "A\n");
    await checkpointFiles(world, dir, "run-1");
    const { undo } = await rewindFiles(world, dir, "run-1");
    await writeFile(join(dir, "a.txt"), "B\n");
    await gitIn(dir, ["add", "a.txt"]);
    await writeFile(join(dir, "a.txt"), "A\n");
    const before = await everything(dir);
    expect(await rewindTo(world, dir, undo)).toEqual({ confirm: true });
    expect(await everything(dir)).toBe(before);
  });

  test("ignore rules changed since the message refuse the rewind", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, ".gitignore"), "secret\nbuild/\n");
    await mkdir(join(dir, "build"));
    await writeFile(join(dir, "build", "report.txt"), "report\n");
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
  });

  test("a rename whose old name is used again refuses, then and now", async () => {
    const dir = await repo();
    await gitIn(dir, ["mv", "a.txt", "c.txt"]);
    await writeFile(join(dir, "a.txt"), "another\n");
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "c.txt"), "changed\n");
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
    await rm(join(dir, "a.txt"));
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
  });

  test("a file put back in the index since the message refuses the rewind", async () => {
    const dir = await repo();
    await gitIn(dir, ["rm", "--cached", "--quiet", "a.txt"]);
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "a.txt"), "edited\n");
    await gitIn(dir, ["add", "a.txt"]);
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
  });

  test("many ignored files whose rule would be removed refuse before any write", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, ".gitignore"), "secret\nbuild/\n");
    await mkdir(join(dir, "build"));
    await Promise.all(Array.from({ length: 1001 }, (_, at) => writeFile(join(dir, "build", `${at}.txt`), "x\n")));
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
  }, 60_000);

  test("an ignored file where the copy has one refuses before any write", async () => {
    const dir = await repo();
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "data.txt"), "at the message\n");
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "sub", ".gitignore"), "*\n");
    await writeFile(join(dir, "a.txt"), "the agent's\n");
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
  });

  test("random steps: a rewind refuses with nothing changed, or goes there and back exactly", async () => {
    let done = 0;
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
      let state = seed;
      const pick = <T>(items: readonly T[]): T => items[(state = (state * 48271) % 2147483647) % items.length]!;
      const dir = await repo();
      const names = ["a.txt", "b.txt", "c.txt", "d/e.txt", "secret"];
      const step = async () => {
        const name = pick(names);
        const kind = pick(["edit", "edit", "edit", "stage", "unstage", "rename", "delete", "uncache", "ignore"]);
        const act = {
          edit: async () => { await mkdir(join(dir, "d"), { recursive: true }); await writeFile(join(dir, name), `${pick([1, 2, 3, 4])}\n`); },
          stage: () => gitIn(dir, ["add", "-A", "--", name]),
          unstage: () => gitIn(dir, ["reset", "-q", "--", name]),
          rename: () => gitIn(dir, ["mv", name, pick(names)]),
          delete: () => rm(join(dir, name)),
          uncache: () => gitIn(dir, ["rm", "--cached", "-q", "--", name]),
          ignore: () => writeFile(join(dir, ".gitignore"), pick(["secret\n", "secret\nc.txt\n"])),
        }[kind]!;
        // A step that does not apply to this state is skipped.
        await act().catch(() => undefined);
      };
      for (let i = 0; i < pick([0, 2, 4]); i++) await step();
      await checkpointFiles(world, dir, "run-1");
      for (let i = 0; i < pick([1, 2, 4]); i++) await step();
      const before = await everything(dir);
      const result = await rewindFiles(world, dir, "run-1").then(value => value, (error: Error) => error);
      if (result instanceof Error) {
        expect([seed, result.message]).toEqual([seed, expect.stringMatching(/nothing was changed/i)]);
        expect([seed, await everything(dir)]).toEqual([seed, before]);
        continue;
      }
      done++;
      expect(await rewindTo(world, dir, result.undo)).toHaveProperty("undo");
      expect([seed, await everything(dir)]).toEqual([seed, before]);
    }
    expect(done).toBeGreaterThan(3);
  }, 30_000);
});

describe("J-WS-files-rewind", () => {
  test("a turn keeps a copy of the files, and the person rewinds to it and back", async () => {
    await withTempHome(async (home) => {
      const dir = await repo();
      const aimock = await bootAimock();
      const { app, client } = await bootApp(home);
      const call = <T>(capability: string, input: unknown) => client.invoke(capability as never, input as never) as unknown as Promise<T>;
      try {
        await call("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });
        const { workspaceId } = await call<{ workspaceId: string }>("workspace.select", { path: dir });
        const sessionId = randomUUID();
        await writeFile(join(dir, "a.txt"), "before the turn\n");
        const run = await client.startRun("agent.coding", { sessionId, workspaceId, message: "[[scenario:plain]] hello" } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` });
        for (let i = 0; i < 600; i++) {
          const { status } = await app.runtime.service.getRun(LOCAL_OPERATOR, { runId: run.runId });
          if (status === "completed" || status === "failed") break;
          await Bun.sleep(25);
        }
        await writeFile(join(dir, "a.txt"), "after the turn\n");

        const { undo } = await call<{ undo: unknown }>("workspace.git.discard", { workspaceId, sessionId, rewind: run.runId });
        expect(await read(dir, "a.txt")).toBe("before the turn\n");
        await call("workspace.git.discard", { workspaceId, sessionId, rewind: undo });
        expect(await read(dir, "a.txt")).toBe("after the turn\n");
      } finally {
        await app.stop();
        await aimock.stop();
      }
    });
  }, 120_000);
});
