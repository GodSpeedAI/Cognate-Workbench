// The packed branch is written by the sandbox, which may swap it for something else before the
// host takes it. A stand-in sandbox does exactly that, right after writing it.
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { localExecutionWorld } from "@godspeedai/cognate-execution";
import { publishPush, type Publisher } from "../src/workbench/gitPublish.ts";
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
      const asked = await publishPush(publisher, undefined);
      const key = !asked.ok ? asked.confirm!.key : "";
      await expect(publishPush(publisher, key)).rejects.toThrow();
      expect(swapped).toBe(true);
      // Nothing entered the host's copy, and no temporary file stayed behind.
      expect((await gitIn(join(store, "repo.git"), ["for-each-ref"])).trim()).toBe("");
      expect((await readdir(store)).filter(entry => entry.endsWith(".bundle"))).toEqual([]);
    }, 30_000);
  }
});
