// The local world's file port: what a root's paths may reach, however roots are spelled or nested, and
// creation that never replaces a file.
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { localExecutionWorld, type ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import { createExclusive } from "../src/capabilities/agentPorts.ts";
import { containedLocalWorld } from "../src/localContainment.ts";

async function folders(run: (dir: { base: string; work: string; outside: string }) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "containment-")));
  const work = join(base, "work");
  const outside = join(base, "outside");
  try {
    await mkdir(join(work, "sub"), { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, "private.txt"), "PRIVATE");
    await writeFile(join(work, "sub", "a.txt"), "inside");
    await symlink(outside, join(work, "nested"));
    await symlink(work, join(base, "worklink"));
    await run({ base, work, outside });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** Every way the port has of reaching `path`. */
const REACHES: Readonly<Record<string, (world: ExecutionWorldProvider, dir: string) => Promise<unknown>>> = {
  read: (w, dir) => w.fileSystem.readText(`${dir}/private.txt`),
  write: (w, dir) => w.fileSystem.writeText(`${dir}/private.txt`, "CHANGED"),
  list: (w, dir) => w.fileSystem.list(dir),
  stat: (w, dir) => w.fileSystem.stat(`${dir}/private.txt`),
  create: (w, dir) => w.fileSystem.writeText(`${dir}/new/planted.txt`, "x"),
  createExclusive: (w, dir) => createExclusive(w, dir, `${dir}/planted.txt`, "x"),
};

const ROOTS: readonly { readonly name: string; readonly others: readonly string[] }[] = [
  { name: "one root", others: [] },
  { name: "a nested real folder also open", others: ["work/sub"] },
  { name: "a nested link also open", others: ["work/nested"] },
];

describe("containment", () => {
  for (const { name, others } of ROOTS) {
    for (const order of ["first", "last"] as const) {
      for (const typed of ["work", "worklink"]) {
        test(`${name}, ${typed} opened ${order}: nothing outside is reached through it`, () =>
          folders(async ({ base, outside }) => {
            const world = containedLocalWorld();
            const open = [typed, ...others].map((r) => join(base, r));
            if (order === "last") open.reverse();
            for (const root of open) world.fileSystem.resolve(root, ".");
            const root = world.fileSystem.resolve(join(base, typed), ".");
            const through = world.fileSystem.resolve(join(base, typed), "nested");
            expect(through).toBe(join(root, "nested"));
            for (const [how, reach] of Object.entries(REACHES)) {
              await expect(reach(world, through), how).rejects.toThrow();
            }
            expect(await readFile(join(outside, "private.txt"), "utf8")).toBe("PRIVATE");
            expect(await readFile(join(outside, "planted.txt"), "utf8").catch(() => "")).toBe("");
            expect(await readFile(join(outside, "new/planted.txt"), "utf8").catch(() => "")).toBe("");
            // Inside stays reachable.
            expect(await world.fileSystem.readText(world.fileSystem.resolve(join(base, typed), "sub/a.txt"))).toBe("inside");
          }));
      }
    }
  }

  test("a root that is a link issues paths under its real location, however the path is written", () =>
    folders(async ({ base, work }) => {
      const world = containedLocalWorld();
      const link = join(base, "worklink");
      for (const path of ["sub/a.txt", join(link, "sub/a.txt"), join(work, "sub/a.txt")]) {
        expect(world.fileSystem.resolve(link, path)).toBe(join(work, "sub/a.txt"));
      }
      expect(() => world.fileSystem.resolve(link, "../outside/private.txt")).toThrow();
    }));
});

describe("exclusive creation", () => {
  for (const [name, make] of [["local world", () => containedLocalWorld()], ["a world reached by commands", () => localExecutionWorld()]] as const) {
    test(`${name}: what is already there is left as it is and reported`, () =>
      folders(async ({ work }) => {
        const world = make();
        const root = world.fileSystem.resolve(work, ".");
        await createExclusive(world, root, `${root}/made/deep.txt`, "first\n".repeat(40_000));
        expect(await readFile(join(work, "made/deep.txt"), "utf8")).toBe("first\n".repeat(40_000));
        await createExclusive(world, root, `${root}/empty.txt`, "");
        await expect(createExclusive(world, root, `${root}/made/deep.txt`, "second")).rejects.toThrow("already exists");
        expect(await readFile(join(work, "made/deep.txt"), "utf8")).toStartWith("first");
        await symlink(join(work, "nowhere"), join(work, "dangling"));
        await expect(createExclusive(world, root, `${root}/dangling`, "x")).rejects.toThrow("already exists");
        expect(await readFile(join(work, "nowhere"), "utf8").catch(() => undefined)).toBeUndefined();
      }));
  }
});

describe("writing", () => {
  test("another name for the file, outside the workspace, keeps what it had", () =>
    folders(async ({ work, outside }) => {
      await link(join(outside, "private.txt"), join(work, "shared.txt"));
      await chmod(join(work, "shared.txt"), 0o754);
      const world = containedLocalWorld();
      const root = world.fileSystem.resolve(work, ".");
      await world.fileSystem.writeText(`${root}/shared.txt`, "CHANGED");
      expect(await readFile(join(work, "shared.txt"), "utf8")).toBe("CHANGED");
      expect(await readFile(join(outside, "private.txt"), "utf8")).toBe("PRIVATE");
      expect((await stat(join(work, "shared.txt"))).mode & 0o777).toBe(0o754);
      expect((await readdir(work)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    }));

  test("a link inside the workspace stays a link, and a read-only file stays unwritten", () =>
    folders(async ({ work }) => {
      await symlink(join(work, "sub", "a.txt"), join(work, "alias"));
      const world = containedLocalWorld();
      const root = world.fileSystem.resolve(work, ".");
      await world.fileSystem.writeText(`${root}/alias`, "through the link");
      expect((await lstat(join(work, "alias"))).isSymbolicLink()).toBe(true);
      expect(await readFile(join(work, "sub", "a.txt"), "utf8")).toBe("through the link");
      await chmod(join(work, "sub", "a.txt"), 0o444);
      if (process.getuid?.() !== 0) await expect(world.fileSystem.writeText(`${root}/sub/a.txt`, "no")).rejects.toThrow();
      expect(await readFile(join(work, "sub", "a.txt"), "utf8")).toBe("through the link");
    }));
});

test("a folder swapped for a link just before the command runs redirects nothing", () =>
  folders(async ({ work, outside }) => {
    const local = localExecutionWorld();
    const world: ExecutionWorldProvider = {
      ...local,
      process: {
        async exec(spec, options) {
          await rename(join(work, "sub"), join(work, "sub.moved"));
          await symlink(outside, join(work, "sub"));
          return local.process.exec(spec, options);
        },
      },
    };
    const root = world.fileSystem.resolve(work, ".");
    await expect(createExclusive(world, root, `${root}/sub/planted.txt`, "x")).rejects.toThrow("symbolic link");
    expect(await readdir(outside)).toEqual(["private.txt"]);
  }));
