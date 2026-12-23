// Journey J-WS-files-edit: a person saving, creating, renaming, deleting and restoring files.
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { systemIo } from "../src/capabilities/fileMoves.ts";
import { describe, expect, test } from "bun:test";
import { bootApp, gitIn, inv, SYSTEM, withTempHome } from "./wb-helpers.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";

type App = Awaited<ReturnType<typeof bootApp>>["app"];
type Ctx = {
  app: App;
  dir: string;
  outside: string;
  home: string;
  workspaceId: string;
  call: <T = Record<string, unknown>>(capability: string, input?: Record<string, unknown>) => Promise<T>;
  refused: (capability: string, input: Record<string, unknown>, why: RegExp) => Promise<void>;
  read: (path: string) => Promise<{ text?: string; version: string; readOnly: boolean; binary: boolean }>;
};

async function withWorkspace(fn: (ctx: Ctx) => Promise<void>, parent = tmpdir(), extra: Parameters<typeof bootApp>[1] = {}) {
  await withTempHome(async (home) => {
    const { app, client } = await bootApp(home, extra);
    const base = await mkdtemp(join(parent, "cognate-edit-"));
    try {
      const dir = join(base, "ws");
      const outside = join(base, "outside");
      await mkdir(join(dir, "src"), { recursive: true });
      await mkdir(join(dir, ".git", "hooks"), { recursive: true });
      await mkdir(outside);
      await writeFile(join(dir, "src", "a.txt"), "one\ntwo\n");
      await writeFile(join(outside, "secret.txt"), "top secret");
      await symlink(outside, join(dir, "escape-dir"));
      await symlink(join(outside, "secret.txt"), join(dir, "escape-file"));
      await symlink(join(dir, ".git", "hooks"), join(dir, "hooks-link"));
      const { workspaceId } = (await inv(client, "workspace.select", { path: dir })) as { workspaceId: string };
      await app.runtime.idle();
      const call = async <T,>(capability: string, input: Record<string, unknown> = {}) => (await inv(client, capability, { workspaceId, ...input })) as unknown as T;
      await fn({
        app, dir, outside, home, workspaceId, call,
        refused: async (capability, input, why) => {
          const error = await call(capability, input).then(() => undefined, (e: unknown) => e as Error);
          if (!error) throw new Error(`${capability} was allowed`);
          expect(error.message).toMatch(why);
        },
        read: (path) => call("workspace.file.read", { path }),
      });
    } finally {
      await rm(base, { recursive: true, force: true });
      await client.close();
      await app.stop();
    }
  });
}

describe("J-WS-files-edit", () => {
  // The default posture refuses agent writes on this machine; a person's save must still work.
  test("saves under the default posture, keeping mode, BOM and CRLF line endings, through a symlink too", async () => {
    await withWorkspace(async ({ dir, call, read }) => {
      const file = join(dir, "src", "win dows ü.sh");
      await writeFile(file, "\uFEFFa\r\nb\r\n");
      await chmod(file, 0o751);
      await symlink(file, join(dir, "link.sh"));
      const before = await read("link.sh");
      const saved = await call<{ version: string }>("workspace.file.write", { path: "link.sh", text: "a\nchanged\n", expectedVersion: before.version });
      expect(await readFile(file, "utf8")).toBe("\uFEFFa\r\nchanged\r\n");
      expect((await stat(file)).mode & 0o777).toBe(0o751);
      expect(await readlink(join(dir, "link.sh"))).toBe(file);
      expect((await read("src/win dows ü.sh")).version).toBe(saved.version);
      expect((await readdir(join(dir, "src"))).filter((n) => n.startsWith(".wb-"))).toEqual([]);
    }, tmpdir(), { executionPosture: "contained" });
  }, 60_000);

  test("a file changed since it was read is a conflict and stays as the other writer left it", async () => {
    await withWorkspace(async ({ dir, read, refused, call }) => {
      const before = await read("src/a.txt");
      await writeFile(join(dir, "src", "a.txt"), "theirs\n");
      await refused("workspace.file.write", { path: "src/a.txt", text: "mine\n", expectedVersion: before.version }, /changed on disk.*Your text is still here/s);
      expect(await readFile(join(dir, "src", "a.txt"), "utf8")).toBe("theirs\n");
      // Two saves of one version: exactly one wins.
      const current = await read("src/a.txt");
      const results = await Promise.allSettled(["x\n", "y\n"].map((text) => call("workspace.file.write", { path: "src/a.txt", text, expectedVersion: current.version })));
      expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    });
  }, 60_000);

  test("never overwrites binary or non-UTF-8 files, and bounds the size", async () => {
    await withWorkspace(async ({ dir, read, refused }) => {
      await writeFile(join(dir, "blob.bin"), Buffer.from([1, 0, 2]));
      await writeFile(join(dir, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
      expect((await read("blob.bin")).binary).toBe(true);
      const latin = await read("latin1.txt");
      expect(latin.readOnly).toBe(true);
      const { createHash } = await import("node:crypto");
      const blobVersion = createHash("sha256").update(Buffer.from([1, 0, 2])).digest("hex");
      await refused("workspace.file.write", { path: "blob.bin", text: "x", expectedVersion: blobVersion }, /not a UTF-8 text file/);
      const latinVersion = createHash("sha256").update(Buffer.from([0x63, 0x61, 0x66, 0xe9])).digest("hex");
      await refused("workspace.file.write", { path: "latin1.txt", text: "x", expectedVersion: latinVersion }, /not a UTF-8 text file/);
      const a = await read("src/a.txt");
      await refused("workspace.file.write", { path: "src/a.txt", text: "x".repeat(600 * 1024), expectedVersion: a.version }, /larger than/);
      await refused("workspace.file.write", { path: "src/a.txt", text: "a\0b", expectedVersion: a.version }, /binary content/);
      expect(await readFile(join(dir, "src", "a.txt"), "utf8")).toBe("one\ntwo\n");
    });
  }, 60_000);

  test("refuses every way out of the workspace and into .git", async () => {
    await withWorkspace(async ({ dir, outside, refused, call }) => {
      const version = "0".repeat(64);
      await refused("workspace.file.write", { path: "../outside/secret.txt", text: "x", expectedVersion: version }, /leaves the workspace root/);
      await refused("workspace.file.write", { path: "escape-file", text: "x", expectedVersion: version }, /outside the workspace root/);
      await refused("workspace.file.create", { path: "escape-dir/new.txt" }, /outside the workspace root/);
      await refused("workspace.file.create", { path: join(outside, "abs.txt") }, /absolute paths/);
      await refused("workspace.file.create", { path: "src/.git/x" }, /\.git/);
      await refused("workspace.file.create", { path: "hooks-link/pre-commit" }, /\.git/);
      await refused("workspace.file.rename", { path: "src/a.txt", to: "escape-dir/a.txt" }, /outside the workspace root/);
      await refused("workspace.file.delete", { path: "escape-dir/secret.txt" }, /outside the workspace root/);
      await refused("workspace.file.delete", { path: "" }, /file path is required/);
      expect(await readdir(outside)).toEqual(["secret.txt"]);
      expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("top secret");
      // A link that leaves the root is itself a workspace entry: deleting it removes the link only.
      await call("workspace.file.delete", { path: "escape-file" });
      expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("top secret");
      expect(await readdir(dir)).not.toContain("escape-file");
    });
  }, 60_000);

  test("creates, renames and never clobbers", async () => {
    await withWorkspace(async ({ dir, call, refused }) => {
      await call("workspace.file.create", { path: "new folder", kind: "directory" });
      await call("workspace.file.create", { path: "new folder/ñ.md" });
      await refused("workspace.file.create", { path: "new folder/ñ.md" }, /already exists/);
      await refused("workspace.file.rename", { path: "src/a.txt", to: "new folder/ñ.md" }, /already exists/);
      await call("workspace.file.rename", { path: "src/a.txt", to: "new folder/a.txt" });
      expect((await readdir(join(dir, "new folder"))).sort()).toEqual(["a.txt", "ñ.md"].sort());
    });
  }, 60_000);

  test("two renames onto one name: one wins and neither file is lost", async () => {
    await withWorkspace(async ({ dir, call }) => {
      for (let round = 0; round < 5; round++) {
        await writeFile(join(dir, `one${round}`), "one");
        await writeFile(join(dir, `two${round}`), "two");
        await mkdir(join(dir, `left${round}`));
        await mkdir(join(dir, `right${round}`));
        for (const [a, b, to] of [[`one${round}`, `two${round}`, `file${round}`], [`left${round}`, `right${round}`, `folder${round}`]]) {
          const results = await Promise.allSettled([a, b].map((path) => call("workspace.file.rename", { path, to })));
          expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
        }
        const names = await readdir(dir);
        expect(names.filter((n) => n === `one${round}` || n === `two${round}`).length).toBe(1);
        expect(names.filter((n) => n === `left${round}` || n === `right${round}`).length).toBe(1);
        expect(names.filter((n) => n.startsWith(".wb-"))).toEqual([]);
      }
    });
  }, 60_000);

  test("a delete checks the version of a file that has grown past the editing limit", async () => {
    await withWorkspace(async ({ dir, read, refused }) => {
      const before = await read("src/a.txt");
      await writeFile(join(dir, "src", "a.txt"), "x".repeat(700 * 1024));
      await refused("workspace.file.delete", { path: "src/a.txt", expectedVersion: before.version }, /was not deleted/);
      expect((await readdir(join(dir, "src")))).toEqual(["a.txt"]);
    });
  }, 60_000);

  test.skipIf(process.platform === "win32")("a backslash is part of a name, not a folder separator", async () => {
    await withWorkspace(async ({ dir, call, read }) => {
      await writeFile(join(dir, "src\\a.txt"), "flat\n");
      expect((await read("src\\a.txt")).text).toBe("flat\n");
      await call("workspace.file.rename", { path: "src\\a.txt", to: "flat\\b.txt" });
      await call("workspace.file.delete", { path: "flat\\b.txt" });
      expect(await readFile(join(dir, "src", "a.txt"), "utf8")).toBe("one\ntwo\n");
      expect(await readdir(dir)).not.toContain("src\\a.txt");
    });
  }, 60_000);

  // Shared memory is another filesystem than the temporary folder the application home is in.
  const otherDrive = existsSync("/dev/shm") && statSync("/dev/shm").dev !== statSync(tmpdir()).dev;
  test.skipIf(!otherDrive)("on another drive than the trash, deleted files wait at the workspace root and nothing else shows them", async () => {
    await withWorkspace(async ({ dir, call, refused, read }) => {
      await rm(join(dir, ".git"), { recursive: true });
      await gitIn(dir, ["init", "-q"]);
      const version = (await read("src/a.txt")).version;
      const file = await call<{ trashId: string }>("workspace.file.delete", { path: "src/a.txt", expectedVersion: version });
      const [item] = await readdir(join(dir, ".wb-trash", file.trashId));
      expect(await readFile(join(dir, ".wb-trash", file.trashId, item!), "utf8")).toBe("one\ntwo\n");
      const list = await call<{ entries: { name: string }[] }>("workspace.files.list");
      expect(list.entries.map((e) => e.name)).not.toContain(".wb-trash");
      for (const [mode, query] of [["name", "item"], ["content", "two"]]) {
        const found = await call<{ files?: unknown[]; matches?: unknown[] }>("workspace.files.search", { mode, query, refresh: true });
        expect(found.files ?? found.matches).toEqual([]);
      }
      expect(String(await gitIn(dir, ["status", "--porcelain", "--untracked-files=all"]))).not.toContain(".wb-trash");
      await refused("workspace.file.read", { path: `.wb-trash/${file.trashId}/${item}` }, /restored with Undo/);
      await call("workspace.file.restore", { trashId: file.trashId });
      expect((await read("src/a.txt")).text).toBe("one\ntwo\n");

      const folder = await call<{ trashId: string }>("workspace.file.delete", { path: "src" });
      await call("workspace.file.restore", { trashId: folder.trashId });
      expect((await read("src/a.txt")).text).toBe("one\ntwo\n");
      // The folder stays for next time; the entries are gone.
      expect((await readdir(join(dir, ".wb-trash"))).sort()).toEqual([".gitignore", ".workbench-trash"]);

      await writeFile(join(dir, "src", "a.txt"), "newer\n");
      await refused("workspace.file.delete", { path: "src/a.txt", expectedVersion: version }, /was not deleted/);
      expect((await read("src/a.txt")).text).toBe("newer\n");
      expect((await readdir(join(dir, ".wb-trash"))).sort()).toEqual([".gitignore", ".workbench-trash"]);
    }, "/dev/shm");
  }, 90_000);

  for (const theirs of ["a link", "a folder"]) {
    test.skipIf(!otherDrive)(`${theirs} already called .wb-trash is neither used nor removed`, async () => {
      await withWorkspace(async ({ dir, outside, call, read }) => {
        if (theirs === "a link") await symlink(outside, join(dir, ".wb-trash"));
        else {
          await mkdir(join(dir, ".wb-trash"));
          await writeFile(join(dir, ".wb-trash", ".gitignore"), "mine\n");
        }
        const file = await call<{ trashId: string }>("workspace.file.delete", { path: "src/a.txt" });
        await call("workspace.file.restore", { trashId: file.trashId });
        expect((await read("src/a.txt")).text).toBe("one\ntwo\n");
        if (theirs === "a link") expect(await readdir(outside)).toEqual(["secret.txt"]);
        else {
          expect(await readdir(join(dir, ".wb-trash"))).toEqual([".gitignore"]);
          expect(await readFile(join(dir, ".wb-trash", ".gitignore"), "utf8")).toBe("mine\n");
        }
      }, "/dev/shm");
    }, 60_000);
  }

  test("a file that became a folder since it was read is not deleted", async () => {
    await withWorkspace(async ({ dir, read, refused }) => {
      const { version } = await read("src/a.txt");
      await rm(join(dir, "src", "a.txt"));
      await mkdir(join(dir, "src", "a.txt"));
      await refused("workspace.file.delete", { path: "src/a.txt", expectedVersion: version }, /was not deleted/);
      expect(await readdir(join(dir, "src"))).toEqual(["a.txt"]);
    });
  }, 60_000);

  test("bytes that are not UTF-8 open read-only even when decoding keeps their length", async () => {
    await withWorkspace(async ({ dir, call }) => {
      await writeFile(join(dir, "cut.txt"), Buffer.from([0xf0, 0x90, 0x80]));
      expect((await call<{ readOnly: boolean }>("workspace.file.read", { path: "cut.txt" })).readOnly).toBe(true);
    });
  }, 60_000);

  test("delete goes to a private trash folder and can be undone, but not over a new file", async () => {
    await withWorkspace(async ({ dir, home, call, refused, read }) => {
      const before = await read("src/a.txt");
      await writeFile(join(dir, "src", "a.txt"), "newer\n");
      await refused("workspace.file.delete", { path: "src/a.txt", expectedVersion: before.version }, /was not deleted/);
      const { trashId } = await call<{ trashId: string }>("workspace.file.delete", { path: "src" });
      expect(await readdir(dir)).not.toContain("src");
      expect((await stat(join(home, "trash"))).mode & 0o077).toBe(0);
      await writeFile(join(dir, "src"), "in the way");
      await refused("workspace.file.restore", { trashId }, /exists again/);
      await rm(join(dir, "src"));
      await call("workspace.file.restore", { trashId });
      expect(await readFile(join(dir, "src", "a.txt"), "utf8")).toBe("newer\n");
      await refused("workspace.file.restore", { trashId }, /unknown trash entry/);
      await refused("workspace.file.restore", { trashId: "../.." }, /unknown trash entry/);
    });
  }, 60_000);

  test("a workspace around the application's own folder cannot be selected, so no change reaches it", async () => {
    await withTempHome(async (parent) => {
      const home = join(parent, "app-home");
      await mkdir(home);
      const { app, client } = await bootApp(home);
      try {
        await expect(inv(client, "workspace.select", { path: parent })).rejects.toThrow(/overlaps the app data home/);
      } finally {
        await client.close();
        await app.stop();
      }
    });
  }, 60_000);

  /** As on a Windows drive under WSL: the kernel's no-replace rename and swap answer EINVAL. */
  const withoutNoReplace = async (fn: () => Promise<void>) => {
    const real = { ...systemIo };
    Object.assign(systemIo, { noReplace: () => 22, exchange: () => 22 });
    try {
      await fn();
    } finally {
      Object.assign(systemIo, real);
    }
  };

  test.skipIf(process.platform !== "linux")("without a no-replace rename, a folder is renamed, deleted and brought back", async () => {
    await withoutNoReplace(() =>
      withWorkspace(async ({ dir, call, refused }) => {
        await mkdir(join(dir, "taken"));
        await writeFile(join(dir, "taken", "theirs.txt"), "theirs\n");
        await refused("workspace.file.rename", { path: "src", to: "taken" }, /already exists/);
        await call("workspace.file.rename", { path: "src", to: "lib" });
        expect(await readFile(join(dir, "lib", "a.txt"), "utf8")).toBe("one\ntwo\n");
        const gone = await call<{ trashId: string }>("workspace.file.delete", { path: "lib" });
        expect(await readdir(dir)).not.toContain("lib");
        await call("workspace.file.restore", { trashId: gone.trashId });
        expect(await readFile(join(dir, "lib", "a.txt"), "utf8")).toBe("one\ntwo\n");
        expect(await readFile(join(dir, "taken", "theirs.txt"), "utf8")).toBe("theirs\n");
      }));
  }, 60_000);

  test.skipIf(process.platform !== "linux")("Undo finds a deleted file left under its name in between, and moves nothing it cannot write down", async () => {
    await withoutNoReplace(() =>
      withWorkspace(async ({ dir, home, call, refused }) => {
        const gone = await call<{ trashId: string }>("workspace.file.delete", { path: "src/a.txt" });
        const bin = dirname((await readdir(home, { recursive: true })).map((f) => join(home, f)).find((f) => f.endsWith(join(gone.trashId, "meta.json")))!);
        const meta = JSON.parse(await readFile(join(bin, "meta.json"), "utf8")) as { item: string };

        // Nothing can be written beside the record (as on a full disk): nothing may move.
        await chmod(bin, 0o500);
        await refused("workspace.file.restore", { trashId: gone.trashId }, /./);
        await chmod(bin, 0o700);
        expect((await readdir(bin)).sort()).toEqual([meta.item, "meta.json"].sort());
        expect(await readdir(join(dir, "src"))).toEqual([]);

        // Stopped between the two steps: the record names both, and only the second exists.
        const next = `${meta.item} (being moved ${crypto.randomUUID()})`;
        await writeFile(join(bin, "meta.json"), JSON.stringify({ ...meta, next }));
        await rename(join(bin, meta.item), join(bin, next));
        await call("workspace.file.restore", { trashId: gone.trashId });
        expect(await readFile(join(dir, "src", "a.txt"), "utf8")).toBe("one\ntwo\n");
      }));
  }, 60_000);

  test("a second Undo of the same delete waits for the first, then reads what it left", async () => {
    // Without swapping or no-replace renames a file goes back by linking, which can be held here.
    await withoutNoReplace(() =>
      withWorkspace(async ({ dir, call, read }) => {
        const file = join(dir, "src", "a.txt");
        const gone = await call<{ trashId: string }>("workspace.file.delete", { path: "src/a.txt", expectedVersion: (await read("src/a.txt")).version });
        const link = systemIo.link;
        let stop: ((error: Error) => void) | undefined;
        try {
          Object.assign(systemIo, {
            link: (from: string, to: string) => (stop ? link(from, to) : new Promise<void>((_, reject) => { stop = reject; })),
          });
          const first = call("workspace.file.restore", { trashId: gone.trashId }).then(() => "restored", () => "stopped");
          while (!stop) await Bun.sleep(5);
          let settled = false;
          const second = call("workspace.file.restore", { trashId: gone.trashId }).finally(() => { settled = true; });
          await Bun.sleep(300);
          expect(settled).toBe(false);
          stop(Object.assign(new Error("stopped here"), { code: "EIO" }));
          expect(await first).toBe("stopped");
          await second;
          expect(await readFile(file, "utf8")).toBe("one\ntwo\n");
        } finally {
          Object.assign(systemIo, { link });
        }
      }),
    );
  }, 60_000);

  test("an agent and the system actor are refused every change", async () => {
    await withWorkspace(async ({ app, dir, workspaceId }) => {
      const agent = { actor: { id: "agent:expert", kind: "agent" as const }, tenant: LOCAL_OPERATOR.tenant };
      const inputs: Record<string, object> = {
        "workspace.file.write": { path: "src/a.txt", text: "x", expectedVersion: "v" },
        "workspace.file.create": { path: "agent.txt" },
        "workspace.file.rename": { path: "src/a.txt", to: "b.txt" },
        "workspace.file.delete": { path: "src/a.txt" },
        "workspace.file.restore": { trashId: crypto.randomUUID() },
        "workspace.files.search": { mode: "name", query: "a" },
      };
      for (const caller of [agent, SYSTEM]) {
        for (const [capability, input] of Object.entries(inputs)) {
          const error = await app.runtime.service.invoke(caller, { capability, input: { workspaceId, ...input } } as never).then(() => undefined, (e: unknown) => e as Error);
          expect(error?.message ?? `${capability} was allowed for ${caller.actor.kind}`).toMatch(/denied|not allowed|may not|only a direct|no policy/i);
        }
      }
      expect((await readdir(dir)).sort()).not.toContain("agent.txt");
      expect(await readFile(join(dir, "src", "a.txt"), "utf8")).toBe("one\ntwo\n");
    });
  }, 60_000);
});
