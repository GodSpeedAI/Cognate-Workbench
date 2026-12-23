// The packed branch is written by the sandbox, which may swap it for something else before the
// host takes it. A stand-in sandbox does exactly that, right after writing it.
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { localExecutionWorld } from "@godspeedai/cognate-execution";
import { parseRemoteUrl, publishPush, type Publisher } from "../src/workbench/gitPublish.ts";
import { gitStatus } from "../src/workbench/gitReview.ts";
import { sandboxedGitProvider } from "../src/workbench/gitSandbox.ts";
import { gitIn } from "./wb-helpers.ts";

const scratch: string[] = [];
afterAll(async () => { await Promise.all(scratch.map(path => rm(path, { recursive: true, force: true }))); });

async function repository(dir: string, message: string): Promise<void> {
  await mkdir(dir);
  await gitIn(dir, ["init", "--quiet", "--initial-branch=main"]);
  await writeFile(join(dir, "f.txt"), `${message}\n`);
  await gitIn(dir, ["add", "-A"]);
  await gitIn(dir, ["-c", "user.name=P", "-c", "user.email=p@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", message]);
}

const swaps: Readonly<Record<string, (bundle: string, stolen: string) => Promise<unknown>>> = {
  "a link to another repository's bundle": async (bundle, stolen) => { await rm(bundle); await symlink(stolen, bundle); },
  "a named pipe": async (bundle) => { await rm(bundle); Bun.spawnSync(["mkfifo", bundle]); },
  "a folder": async (bundle) => { await rm(bundle); await mkdir(bundle); },
  "a file over the size limit": async (bundle) => truncate(bundle, 2 * 1024 * 1024 * 1024 + 1),
};

describe("the packed branch", () => {
  for (const [name, swap] of Object.entries(swaps)) {
    test(`is not taken when swapped for ${name}`, async () => {
      const fixture = await realpath(await mkdtemp(join(tmpdir(), "cognate-bundle-")));
      scratch.push(fixture);
      const workspace = join(fixture, "project");
      const store = join(fixture, "store");
      await repository(workspace, "Mine");
      await gitIn(workspace, ["remote", "add", "origin", "git@git.test:o/r.git"]);
      await repository(join(fixture, "other"), "Private");
      const stolen = join(fixture, "stolen.bundle");
      await gitIn(join(fixture, "other"), ["bundle", "create", stolen, "refs/heads/main"]);

      const local = localExecutionWorld();
      let swapped = false;
      const sandbox: Publisher["sandbox"] = {
        ...local,
        process: {
          exec: async (spec, options) => {
            const result = await local.process.exec(spec, options);
            const written = spec.argv.find(arg => arg.endsWith(".bundle"));
            if (written && spec.argv.includes("create")) {
              await swap(join(workspace, written), stolen);
              swapped = true;
            }
            return result;
          },
        },
      };
      const publisher: Publisher = { sandbox, directory: workspace, root: workspace, host: local, store };
      const head = (await gitIn(workspace, ["rev-parse", "HEAD"])).trim();
      const asked = await publishPush(publisher, { branch: "main", head });
      const key = !asked.ok ? asked.confirm!.key : "";
      await expect(publishPush(publisher, { branch: "main", head, confirm: key })).rejects.toThrow();
      expect(swapped).toBe(true);
      // Nothing entered the host's copy, and no temporary file stayed behind.
      expect((await gitIn(join(store, "repo.git"), ["for-each-ref"])).trim()).toBe("");
      expect((await readdir(store)).filter(entry => entry.endsWith(".bundle"))).toEqual([]);
    }, 30_000);
  }
});

/** A published-from folder whose `ssh` lands in a bare repository here. */
async function published(nested = false) {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "cognate-publish-")));
  scratch.push(fixture);
  const root = join(fixture, "project");
  const store = join(fixture, "store");
  const bare = join(fixture, "remote.git");
  await repository(root, "Outer");
  const directory = nested ? join(root, "inner") : root;
  if (nested) await repository(directory, "Inner");
  await gitIn(fixture, ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
  await gitIn(directory, ["remote", "add", "origin", "git@git.test:o/r.git"]);
  await writeFile(join(fixture, "ssh"), `#!/bin/sh\n[ "$1" = -G ] && exit 1\nexec git receive-pack ${bare}\n`);
  await chmod(join(fixture, "ssh"), 0o755);
  const commit = async (path: string, text: string) => {
    await writeFile(join(directory, path), text);
    await gitIn(directory, ["add", "-A"]);
    await gitIn(directory, ["-c", "user.name=P", "-c", "user.email=p@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", path]);
    return (await gitIn(directory, ["rev-parse", "HEAD"])).trim();
  };
  const local = localExecutionWorld();
  const publisher: Publisher = { sandbox: local, directory, root, host: local, store };
  const push = async (head: string, confirm?: string, using: Publisher = publisher) => {
    const saved = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = join(fixture, "ssh");
    try {
      return await publishPush(using, { branch: "main", head, ...(confirm === undefined ? {} : { confirm }) });
    } finally {
      if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = saved;
    }
  };
  const head = (await gitIn(directory, ["rev-parse", "HEAD"])).trim();
  const tip = async () => (await gitIn(bare, ["for-each-ref", "--format=%(objectname)", "refs/heads/main"])).trim();
  return { publisher, directory, bare, commit, push, head, tip };
}

const keyOf = (result: Awaited<ReturnType<typeof publishPush>>) => !result.ok ? result.confirm!.key : "";

/** `publisher` whose sandbox lets something happen before one command. */
function before(publisher: Publisher, word: string, act: () => Promise<unknown>, fail = false): Publisher {
  const local = publisher.sandbox;
  return {
    ...publisher,
    sandbox: {
      ...local,
      process: {
        exec: async (spec, options) => {
          if (spec.argv.includes(word)) {
            await act();
            if (fail) return { exitCode: 1, stdout: "", stderr: "no", timedOut: false } as never;
          }
          return local.process.exec(spec, options);
        },
      },
    },
  };
}

describe("publishing the commit shown", () => {
  test("a confirmation names the commit and cannot push another", async () => {
    const at = await published();
    const asked = await at.push(at.head);
    expect(!asked.ok && asked.confirm!.commit).toBe(at.head);
    const next = await at.commit("g.txt", "g\n");
    expect(await at.push(next, keyOf(asked))).toMatchObject({ ok: false, confirm: { commit: next } });
    expect(await at.tip()).toBe("");
    expect(await at.push(at.head, keyOf(asked))).toMatchObject({ ok: false, reason: expect.stringMatching(/changed since you looked/) });
    expect(await at.tip()).toBe("");
  }, 60_000);

  test("a confirmation for one destination never pushes to another, approved or not", async () => {
    const at = await published();
    await at.push(at.head, keyOf(await at.push(at.head)));
    const next = await at.commit("g.txt", "g\n");
    await gitIn(at.directory, ["remote", "set-url", "origin", "git@other.test:o/r.git"]);
    const elsewhere = keyOf(await at.push(next));
    await gitIn(at.directory, ["remote", "set-url", "origin", "git@git.test:o/r.git"]);
    expect(await at.push(next, elsewhere)).toMatchObject({ ok: false });
    expect(await at.tip()).toBe(at.head);
  }, 60_000);

  test("a token in the address is not shown", async () => {
    const at = await published();
    await gitIn(at.directory, ["remote", "set-url", "origin", "https://git.test/o/r.git?x=a'&access_token=SECRET#SECRET"]);
    const asked = await at.push(at.head);
    expect(!asked.ok && asked.confirm).toMatchObject({ host: "git.test", repository: "o/r", url: "https://git.test/o/r.git" });
    expect(JSON.stringify(asked)).not.toContain("SECRET");
  }, 60_000);

  test("a commit made while the branch is packed is not sent", async () => {
    const at = await published();
    const key = keyOf(await at.push(at.head));
    const moving = before(at.publisher, "bundle", () => at.commit("late.txt", "late\n"));
    expect(await at.push(at.head, key, moving)).toMatchObject({ ok: false, reason: expect.stringMatching(/changed since you looked/) });
    expect(await at.tip()).toBe("");
  }, 60_000);

  test("a nested repository publishes its own branch", async () => {
    const at = await published(true);
    expect(await at.push(at.head, keyOf(await at.push(at.head)))).toMatchObject({ ok: true, sha: at.head });
    expect(await at.tip()).toBe(at.head);
  }, 60_000);

  test("LFS pointers in the published commits are reported, whatever is staged now", async () => {
    const at = await published();
    const head = await at.commit("big.bin", `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 3\n`);
    await gitIn(at.directory, ["rm", "--quiet", "--cached", "big.bin"]);
    const result = await at.push(head, keyOf(await at.push(head)));
    expect(result.ok && result.notes?.join(" ")).toContain("git lfs push");
    const after = await at.commit("plain.txt", "p\n");
    const second = await at.push(after);
    expect(second.ok && (second.notes ?? []).join(" ")).not.toContain("LFS");
  }, 60_000);

  test("says so when LFS use cannot be checked", async () => {
    const at = await published();
    const blind = before(at.publisher, "log", async () => undefined, true);
    const result = await at.push(at.head, keyOf(await at.push(at.head)), blind);
    expect(result.ok && result.notes?.join(" ")).toContain("could not be checked");
  }, 60_000);

  test("a failed record of the push is a note, not a failure", async () => {
    const at = await published();
    const locked = before(at.publisher, "update-ref", async () => undefined, true);
    const result = await at.push(at.head, keyOf(await at.push(at.head)), locked);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.notes?.join(" ")).toContain("could not be updated");
    expect(await at.tip()).toBe(at.head);
  }, 60_000);
});

describe("the address shown", () => {
  test("is built from the host and path only", async () => {
    for (const [url, shown] of [
      ["git@git.test:o/r.git", "git.test:o/r.git"],
      ["ssh://git@git.test:22/o/r.git", "ssh://git.test:22/o/r.git"],
      ["https://git.test/o/r'quote.git?t=SECRET", "https://git.test/o/r'quote.git"],
    ]) {
      const at = await published();
      await gitIn(at.directory, ["remote", "set-url", "origin", url!]);
      const asked = await at.push(at.head);
      expect(!asked.ok && asked.confirm!.url).toBe(shown!);
    }
  }, 60_000);
});

describe("sandbox output and addresses", () => {
  test("an IPv6 host is accepted and a transport helper is not", () => {
    expect(parseRemoteUrl("https://[::1]/o/r.git")).toEqual({ host: "[::1]", repository: "o/r", url: "https://[::1]/o/r.git" });
    expect(parseRemoteUrl("ssh://git@[fe80::2]:22/o/r")).toEqual({ host: "[fe80::2]", repository: "o/r", url: "ssh://[fe80::2]:22/o/r" });
    for (const url of ["ext::sh -c x", "fd::3", "evil::https://h/r"]) expect(() => parseRemoteUrl(url)).toThrow();
  });

  test("a status cut by the sandbox's output cap says it is incomplete", async () => {
    const fixture = await realpath(await mkdtemp(join(tmpdir(), "cognate-cut-")));
    scratch.push(fixture);
    const dir = join(fixture, "project");
    await repository(dir, "Mine");
    const local = localExecutionWorld();
    // A long status, as the capped pipe would hand it over.
    const world = sandboxedGitProvider({
      ...local,
      process: {
        exec: async (spec, options) => {
          const result = await local.process.exec(spec, options);
          return spec.argv.includes("status") ? { ...result, stdout: `? f.txt\0? ${"x".repeat(800 * 1024)}` } : result;
        },
      },
    }, undefined);
    const status = await gitStatus(world, dir);
    expect(status.repository && status.truncated).toBe(true);
    expect(status.repository && status.files.map(file => file.path)).toEqual(["f.txt"]);
  }, 60_000);
});
