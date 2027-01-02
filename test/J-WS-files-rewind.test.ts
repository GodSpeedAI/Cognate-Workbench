// Rewinding the files of a workspace to how they were when a message was sent: a copy is kept at
// the start of each turn, and going back to it can itself be undone.
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { localExecutionWorld } from "@godspeedai/cognate-execution";
import { randomUUID } from "node:crypto";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { bootApp, bootAimock, withTempHome } from "./helpers.ts";
import { checkpointFiles, RewindError, rewindFiles, rewindTo, type FilesPoint } from "../src/workbench/gitRewind.ts";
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

const git = (dir: string, ...args: string[]): string => { const r = Bun.spawnSync(["git", "-C", dir, ...args]); if (!r.success) throw new Error(r.stderr.toString()); return r.stdout.toString(); };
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
  const racing = (path: string, write: () => Promise<void>): typeof world => ({
    ...world,
    process: {
      ...world.process,
      exec: async (spec, options) => {
        if (spec.argv[0] === "bash" && spec.argv[5] === path && spec.argv[2]!.includes("exec 3>")) await write();
        return world.process.exec(spec, options);
      },
    },
  });

  test.each(["restoring the copy", "going back to the last commit"])("a file written again while %s is reported as a failure", async (when) => {
    const dir = await repo();
    if (when === "restoring the copy") await writeFile(join(dir, "a.txt"), "at the message\n");
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "a.txt"), "the agent's\n");
    const other = racing("a.txt", () => writeFile(join(dir, "a.txt"), "someone else's\n", { flag: "wx" }).catch(() => undefined));
    const failure = await rewindFiles(other, dir, "run-1").then(() => undefined, (error: Error & { undo?: FilesPoint }) => error);
    expect(failure?.message).toMatch(/incomplete.*a\.txt.*refs\/workbench\/discarded\//s);
    expect(await read(dir, "a.txt")).toBe("someone else's\n");
    // The failure carries the way back.
    await rewindTo(world, dir, failure!.undo!);
    expect(await read(dir, "a.txt")).toBe("the agent's\n");
  });
});

/** Fails the first write of `path` (of any file when not named), after what was there is gone. */
function failing(path?: string): typeof world {
  let failed = false;
  return {
    ...world,
    process: {
      ...world.process,
      exec: async (spec, options) => {
        // Both the script that writes a file's bytes and, before the redesign, Git's checkout.
        const writes = (spec.argv[0] === "bash" && spec.argv[2]!.includes("exec 3>") && (path === undefined || spec.argv[5] === path))
          || (spec.argv.includes("checkout-index") && (path === undefined || spec.argv.includes(path)));
        if (writes && !failed) { failed = true; return world.process.exec({ ...spec, argv: ["false"] }, options); }
        return world.process.exec(spec, options);
      },
    },
  };
}

/** Fails the write of the index. */
const noIndex: typeof world = {
  ...world,
  process: { ...world.process, exec: async (spec, options) => world.process.exec(spec.argv.includes("update-index") && spec.argv.includes("--replace") ? { ...spec, argv: ["false"] } : spec, options) },
};

const objects = (dir: string) => gitIn(dir, ["cat-file", "--batch-all-objects", "--batch-check"]);

/** Whether these bytes are in any commit under a Workbench ref. */
async function kept(dir: string, content: string): Promise<boolean> {
  const probe = join(dir, ".git", "probe");
  await writeFile(probe, content);
  const blob = (await gitIn(dir, ["hash-object", "--no-filters", "--", probe])).trim();
  const refs = (await gitIn(dir, ["for-each-ref", "--format=%(refname)", "refs/workbench"])).split("\n").filter(Boolean);
  return refs.length > 0 && (await gitIn(dir, ["rev-list", "--objects", ...refs])).includes(blob);
}

/** The index and every working file, ignored ones included, with links and modes. */
async function everything(dir: string): Promise<string> {
  const files = [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true, onlyFiles: false })].filter(name => name !== ".git" && !name.startsWith(".git/")).sort();
  const seen = await Promise.all(files.map(async name => {
    const stat = await lstat(join(dir, name));
    if (stat.isDirectory()) return [];
    return [name, stat.isSymbolicLink() ? `-> ${await readlink(join(dir, name))}` : await read(dir, name), stat.mode & 0o111];
  }));
  return JSON.stringify([await gitIn(dir, ["ls-files", "-s"]), seen.filter(entry => entry.length)]);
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

  test("an ignore rule added since is rewound, and what it hid stays", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, ".gitignore"), "secret\nbuild/\n");
    await mkdir(join(dir, "build"));
    await writeFile(join(dir, "build", "report.txt"), "report\n");
    const { undo } = await rewindFiles(world, dir, "run-1");
    expect(await read(dir, ".gitignore")).toBe("secret\n");
    expect(await rewindTo(world, dir, undo)).toHaveProperty("undo");
    expect(await read(dir, ".gitignore")).toBe("secret\nbuild/\n");
    expect(await read(dir, "build/report.txt")).toBe("report\n");
    expect(await kept(dir, "report\n")).toBe(false);
  });

  test("with a rename's old name used again, the renamed file is still rewound", async () => {
    const dir = await repo();
    await gitIn(dir, ["mv", "a.txt", "c.txt"]);
    await writeFile(join(dir, "a.txt"), "another\n");
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "c.txt"), "changed\n");
    await rewindFiles(world, dir, "run-1");
    expect(await read(dir, "c.txt")).toBe("one\n");
    expect(await read(dir, "a.txt")).toBe("another\n");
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

  test("many ignored files whose rule is removed stay, and in no copy", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, ".gitignore"), "secret\nbuild/\n");
    await mkdir(join(dir, "build"));
    await Promise.all(Array.from({ length: 2001 }, (_, at) => writeFile(join(dir, "build", `${at}.txt`), "x\n")));
    const { undo } = await rewindFiles(world, dir, "run-1");
    await rewindTo(world, dir, undo);
    expect(await read(dir, "build/2000.txt")).toBe("x\n");
    expect(await kept(dir, "x\n")).toBe(false);
  }, 60_000);

  test("an ignored file where the copy has one refuses before any write", async () => {
    const dir = await repo();
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "data.txt"), "at the message\n");
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "sub", ".gitignore"), "*\n");
    await writeFile(join(dir, "sub", "data.txt"), "private now\n");
    await writeFile(join(dir, "a.txt"), "the agent's\n");
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
  });

  test("undo asks before replacing line endings changed since the rewind", async () => {
    const dir = await repo();
    await writeFile(join(dir, ".gitattributes"), "*.txt text eol=crlf\n");
    await gitIn(dir, ["add", "-A"]);
    await gitIn(dir, ["commit", "-m", "Endings"]);
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "a.txt"), "edited\r\n");
    const { undo } = await rewindFiles(world, dir, "run-1");
    expect(await read(dir, "a.txt")).toBe("one\r\n");
    await writeFile(join(dir, "a.txt"), "one\n");
    expect(await rewindTo(world, dir, undo)).toEqual({ confirm: true });
    expect(await read(dir, "a.txt")).toBe("one\n");
    const { undo: back } = await rewindTo(world, dir, undo, true);
    await rewindTo(world, dir, back!);
    expect(await read(dir, "a.txt")).toBe("one\n");
  });

  test("a write that fails midway returns a way back that restores everything", async () => {
    const dir = await repo();
    await writeFile(join(dir, "a.txt"), "A\n");
    await writeFile(join(dir, "b.txt"), "B\n");
    await checkpointFiles(world, dir, "run-1");
    await gitIn(dir, ["checkout", "-q", "--", "a.txt", "b.txt"]);
    await writeFile(join(dir, "c.txt"), "C\n");
    const before = await everything(dir);
    const error = await rewindFiles(failing("b.txt"), dir, "run-1").then(() => undefined, (e: RewindError) => e);
    expect(error).toBeInstanceOf(RewindError);
    expect(await everything(dir)).not.toBe(before);
    expect(await rewindTo(world, dir, error!.undo)).toHaveProperty("undo");
    expect(await everything(dir)).toBe(before);
  });

  test("a file a self-ignored .gitignore hid stays hidden from copies", async () => {
    const dir = await repo();
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", ".gitignore"), ".gitignore\nreport.txt\n");
    await writeFile(join(dir, "sub", "report.txt"), "private\n");
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "sub", ".gitignore"), ".gitignore\n");
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
    expect(await kept(dir, "private\n")).toBe(false);
  });

  test("a copy of over a thousand files can be restored and undone", async () => {
    const dir = await repo();
    await mkdir(join(dir, "many"));
    await Promise.all(Array.from({ length: 1001 }, (_, at) => writeFile(join(dir, "many", `${at}`), `${at}\n`)));
    await checkpointFiles(world, dir, "run-1");
    await rm(join(dir, "many"), { recursive: true });
    const { undo } = await rewindFiles(world, dir, "run-1");
    expect(await read(dir, "many/1000")).toBe("1000\n");
    await rewindTo(world, dir, undo);
    expect(existsSync(join(dir, "many"))).toBe(false);
  }, 120_000);

  test("in a folder below the top, what was staged since is rewound, and no other repository is touched", async () => {
    // The repository lies in another one, which a path read from the wrong place would reach.
    const outer = await repo(), dir = join(outer, "inner"), below = join(dir, "s");
    await mkdir(below, { recursive: true });
    git(dir, "init", "-q");
    await writeFile(join(below, "a.txt"), "first\n");
    git(dir, "add", "."); git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "first");
    await checkpointFiles(world, below, "run-1");
    await writeFile(join(below, "a.txt"), "second\n");
    git(dir, "add", "s/a.txt");
    await rewindFiles(world, below, "run-1");
    expect(await read(below, "a.txt")).toBe("first\n");
    expect(git(dir, "status", "--porcelain")).toBe("");
    for (const at of [outer, dir]) expect(existsSync(join(at, ".git", "index.lock"))).toBe(false);
  });

  test("too many files are refused by their number, before each is opened", async () => {
    const dir = await repo();
    await mkdir(join(dir, "many"));
    await Promise.all(Array.from({ length: 2_001 }, (_, at) => writeFile(join(dir, "many", `${at}`), "x")));
    const from = performance.now();
    await expect(checkpointFiles(world, dir, "run-1")).rejects.toThrow();
    const many = performance.now() - from;
    expect(many).toBeLessThan(2_000);
  });

  test("a file ignored since the message refuses without its new bytes entering Git", async () => {
    const dir = await repo();
    await writeFile(join(dir, "data.txt"), "at the message\n");
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, ".gitignore"), "secret\ndata.txt\n");
    await writeFile(join(dir, "data.txt"), "private\n");
    const before = await objects(dir);
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
    expect(await objects(dir)).toBe(before);
  });

  test("undo of a failed rewind refuses a file changed and hidden since, reading none of it into Git", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, "a.txt"), "A\n");
    await writeFile(join(dir, "b.txt"), "B\n");
    const error = await rewindFiles(failing("b.txt"), dir, "run-1").then(() => undefined, (e: RewindError) => e);
    await gitIn(dir, ["rm", "--cached", "-q", "a.txt"]);
    await writeFile(join(dir, ".gitignore"), "secret\na.txt\n");
    await writeFile(join(dir, "a.txt"), "private\n");
    const before = await objects(dir);
    for (const confirmed of [false, true]) {
      await refusedUnchanged(dir, async () => rewindTo(world, dir, error!.undo, confirmed));
      await expect(rewindTo(world, dir, error!.undo, confirmed)).rejects.toThrow(/a\.txt/);
    }
    expect(await objects(dir)).toBe(before);
    expect(await read(dir, "a.txt")).toBe("private\n");
  });

  test("a locked index refuses before any write", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await gitIn(dir, ["rm", "-q", "a.txt"]);
    await writeFile(join(dir, "b.txt"), "edited\n");
    await writeFile(join(dir, ".git", "index.lock"), "");
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
    expect(existsSync(join(dir, ".git", "index.lock"))).toBe(true);
  });

  test("the way back from a failed index write restores a file left looking removed", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await gitIn(dir, ["rm", "-q", "a.txt"]);
    await writeFile(join(dir, "b.txt"), "edited\n");
    const before = await everything(dir);
    const error = await rewindFiles(noIndex, dir, "run-1").then(() => undefined, (e: RewindError) => e);
    expect(await read(dir, "b.txt")).toBe("bee\n");
    await rewindTo(world, dir, error!.undo, true);
    expect(await everything(dir)).toBe(before);
    expect(existsSync(join(dir, ".git", "index.lock"))).toBe(false);
  });

  test("twenty thousand files shown by a removed ignore rule do not block the way back", async () => {
    const dir = await repo();
    await checkpointFiles(world, dir, "run-1");
    await writeFile(join(dir, ".gitignore"), "secret\nbuild/\n");
    await mkdir(join(dir, "build"));
    for (let at = 0; at < 20_001; at += 500) await Promise.all(Array.from({ length: Math.min(500, 20_001 - at) }, (_, i) => writeFile(join(dir, "build", `${at + i}`), "x")));
    await writeFile(join(dir, "a.txt"), "edited\n");
    const { undo } = await rewindFiles(world, dir, "run-1");
    await rewindTo(world, dir, undo);
    expect(await read(dir, "a.txt")).toBe("edited\n");
    expect(await read(dir, "build/20000")).toBe("x");
  }, 120_000);

  test.each(["--assume-unchanged", "--skip-worktree"])("a file marked %s takes no copy and refuses a rewind", async (flag) => {
    const dir = await repo();
    await gitIn(dir, ["update-index", flag, "a.txt"]);
    await writeFile(join(dir, "a.txt"), "at the message\n");
    await expect(checkpointFiles(world, dir, "run-1")).rejects.toThrow(/hides edits/);
    await gitIn(dir, ["update-index", flag.replace("--", "--no-"), "a.txt"]);
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-1"));
    await checkpointFiles(world, dir, "run-2");
    await gitIn(dir, ["update-index", flag, "b.txt"]);
    await writeFile(join(dir, "a.txt"), "since\n");
    await refusedUnchanged(dir, () => rewindFiles(world, dir, "run-2"));
  });

  test("random steps: refused with nothing changed, or there and back exactly, through failures too", async () => {
    let done = 0;
    let failed = 0;
    for (let seed = 1; seed <= 24; seed++) {
      let state = seed * 7919;
      const pick = <T>(items: readonly T[]): T => items[(state = (state * 48271) % 2147483647) % items.length]!;
      const dir = await repo();
      await writeFile(join(dir, ".gitattributes"), "*.txt text eol=crlf\n");
      await mkdir(join(dir, "d"));
      await writeFile(join(dir, "d", "e.txt"), "e\r\n");
      await gitIn(dir, ["add", "-A"]);
      await gitIn(dir, ["commit", "-m", "Endings"]);
      const names = ["a.txt", "b.txt", "c.txt", "d/e.txt", "d/f", "secret", "link"];
      const step = async () => {
        const name = pick(names);
        const kind = pick(["edit", "edit", "edit", "endings", "mode", "link", "stage", "unstage", "rename", "delete", "uncache", "ignore", "hide", "flag", "unflag", "flood"]);
        const act = {
          edit: async () => { await mkdir(join(dir, "d"), { recursive: true }); await writeFile(join(dir, name), `${pick([1, 2, 3, 4])}\n`); },
          endings: async () => { await writeFile(join(dir, name), (await read(dir, name)).includes("\r") ? (await read(dir, name)).replaceAll("\r", "") : (await read(dir, name)).replaceAll("\n", "\r\n")); },
          mode: async () => chmod(join(dir, name), pick([0o755, 0o644])),
          link: async () => { await rm(join(dir, "link"), { force: true }); await symlink(pick(["a.txt", "b.txt", "nowhere"]), join(dir, "link")); },
          stage: () => gitIn(dir, ["add", "-A", "--", name]),
          unstage: () => gitIn(dir, ["reset", "-q", "--", name]),
          rename: () => gitIn(dir, ["mv", name, pick(names)]),
          delete: () => rm(join(dir, name)),
          uncache: () => gitIn(dir, ["rm", "--cached", "-q", "--", name]),
          ignore: () => writeFile(join(dir, ".gitignore"), pick(["secret\n", "secret\nc.txt\n"])),
          flag: () => gitIn(dir, ["update-index", pick(["--assume-unchanged", "--skip-worktree"]), name]),
          unflag: () => gitIn(dir, ["update-index", "--no-assume-unchanged", "--no-skip-worktree", name]),
          // Many ignored files, which a later rule change may show.
          flood: async () => {
            await mkdir(join(dir, "build"), { recursive: true });
            await Promise.all(Array.from({ length: 150 }, (_, at) => writeFile(join(dir, "build", `${at}`), "x\n")));
            await writeFile(join(dir, ".gitignore"), "secret\nbuild/\n");
          },
          hide: async () => { await mkdir(join(dir, "d"), { recursive: true }); await writeFile(join(dir, "d", ".gitignore"), pick([".gitignore\nf\n", ".gitignore\n"])); },
        }[kind]!;
        // A step that does not apply to this state is skipped.
        await act().catch(() => undefined);
      };
      for (let i = 0; i < pick([0, 2, 4]); i++) await step();
      // A hidden edit takes no copy; the rewind then says so.
      await checkpointFiles(world, dir, "run-1").catch((error: Error) => expect(error.message).toMatch(/hides edits/));
      for (let i = 0; i < pick([1, 2, 4]); i++) await step();
      const locked = seed % 8 === 0;
      if (locked) await writeFile(join(dir, ".git", "index.lock"), "");
      const before = await everything(dir);
      const result = await rewindFiles([failing(), world, noIndex][seed % 3]!, dir, "run-1").then(value => value, (error: Error & { undo?: FilesPoint }) => error);
      if (result instanceof Error && !result.undo) {
        expect([seed, result.message]).toEqual([seed, expect.stringMatching(/nothing was changed/i)]);
        expect([seed, await everything(dir)]).toEqual([seed, before]);
        continue;
      }
      expect([seed, locked]).toEqual([seed, false]);
      if (result instanceof Error) failed++; else done++;
      // A failed rewind may need the person's agreement to go back; it is never refused.
      expect([seed, await rewindTo(world, dir, result.undo!, result instanceof Error)]).toEqual([seed, expect.objectContaining({ undo: expect.anything() })]);
      expect([seed, await everything(dir)]).toEqual([seed, before]);
    }
    expect(done).toBeGreaterThan(3);
    expect(failed).toBeGreaterThan(0);
  }, 90_000);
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
