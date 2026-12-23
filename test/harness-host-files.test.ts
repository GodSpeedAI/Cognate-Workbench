// The person's files are changed only by moves that cannot replace anything: a folder moved away during an
// apply, a drive without hard links, a removal that was interrupted, and the code itself.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, closeSync, existsSync, readFileSync, readlinkSync, statSync, symlinkSync } from "node:fs";
import { cp, link, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChangedFiles } from "../src/ui/HarnessPatchReview.tsx";
import { systemIo, type MoveIo } from "../src/capabilities/fileMoves.ts";
import { applyPatch, grant, recover } from "../src/agents/harness/governed/apply.ts";
import { Dir, Slice, TooMany, walk } from "../src/agents/harness/governed/beneath.ts";
import { COPY_LIMITS, syncCopy } from "../src/agents/harness/governed/copy.ts";
import { patchEvent, writeJournal } from "../src/agents/harness/governed/patch.ts";
import { settlePatch } from "../src/agents/governedPatch.ts";
import { heldFiles, listRecovery, listStranded, removeRecovery, settleStranded } from "../src/agents/harness/governed/recovery.ts";
import { sandbox } from "./support/sandboxPatch.ts";

const digest = (text: string): string => `f:${createHash("sha256").update(text).digest("hex")}`;
const read = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

describe("a destination folder moved out of the workspace during an apply", () => {
  for (const [op, step] of [["create", "staged"], ["modify", "compared"], ["modify", "staged"], ["delete", "aside"]] as const) {
    test(`${op}, moved at "${step}": nothing new leaves the workspace and it is reported as not applied`, async () => {
      const box = await sandbox({ "d/f": "base\n" });
      try {
        const name = op === "create" ? "new" : "f";
        const change = await box.propose(async (copy) => {
          if (op === "delete") await Bun.file(join(copy, "d/f")).delete();
          else await writeFile(join(copy, "d", name), "agent\n");
        });
        const outside = join(box.top, "outside");
        const done = await applyPatch(change.dir, change.patch, async (at) => { if (at === step) await rename(join(box.root, "d"), outside); });
        expect(done.applied).toEqual([]);
        expect(done.conflict?.path).toBe(`d/${name}`);
        // The folder is as it was when it left, wherever it went.
        expect(await readdir(outside)).toEqual(["f"]);
        expect(read(join(outside, "f"))).toBe("base\n");
      } finally { await box.done(); }
    });
  }
});

/** A drive with hard links but no single-step no-replace rename, on which the program stops at the `call`th
 *  move made once `armed` says so: nothing works after that. */
function stopping(call: number, when: "before" | "after", armed: () => boolean = () => true): MoveIo {
  let calls = 0;
  let dead = false;
  const step = async (paths: string[], run: () => Promise<void>): Promise<void> => {
    if (!armed() || paths.some((p) => p.includes(".wb-probe"))) return run();
    const mine = ++calls === call;
    if (mine && when === "before") dead = true;
    if (dead) throw new Error("stopped");
    await run();
    if (mine) { dead = true; throw new Error("stopped"); }
  };
  return { ...systemIo, noReplace: undefined, link: (a, b) => step([a, b], () => link(a, b)), rename: (a, b) => step([a, b], () => rename(a, b)) };
}
const STEPS = [[1, "before"], [1, "after"], [2, "before"], [2, "after"]] as const;

describe("stopped while a file goes back to its name", () => {
  test("by an apply: every name it can have is listed with the kept versions", async () => {
    for (const [call, when] of STEPS) {
      const box = await sandbox({ "d/f": "base\n" });
      try {
        const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
        let armed = false;
        await applyPatch(change.dir, change.patch, async (step) => {
          if (step !== "aside") return;
          await writeFile(join(change.dir, "recovery/d/f"), "late edit\n");
          armed = true;
        }, stopping(call, when, () => armed)).catch(() => {});
        const found = (await heldFiles(change.dir)).map((h) => read(h.path)).concat(read(join(box.root, "d/f")));
        expect({ call, when, found: found.includes("late edit\n") }).toEqual({ call, when, found: true });
      } finally { await box.done(); }
    }
  });

  test("by a removal: it is listed until it is seen at its name", async () => {
    for (const [call, when] of STEPS) {
      const box = await sandbox({ "d/f": "base\n" });
      try {
        const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
        await applyPatch(change.dir, change.patch);
        const original = join(change.dir, "recovery/d/f");
        await writeFile(original, "changed since\n");
        const [entry] = await listRecovery(box.directory);
        await removeRecovery(box.directory, entry!.id, entry!.items, stopping(call, when));
        const [listed] = await listStranded(box.directory);
        expect({ call, when, found: read(listed?.item ?? original) }).toEqual({ call, when, found: "changed since\n" });
      } finally { await box.done(); }
    }
  });
});

describe("a drive that cannot link", () => {
  test("and cannot rename without replacing: nothing is moved, and the reason is given", async () => {
    const box = await sandbox({ "d/f": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
      const io: MoveIo = { ...systemIo, noReplace: undefined, link: async () => { throw Object.assign(new Error("no links"), { code: "EPERM" }); } };
      await expect(applyPatch(change.dir, change.patch, undefined, io)).rejects.toThrow(/cannot be renamed without risking/);
      expect(await readdir(join(box.root, "d"))).toEqual(["f"]);
      expect(read(join(box.root, "d/f"))).toBe("base\n");
    } finally { await box.done(); }
  });

  test("a save made as the original goes back is not replaced by it", async () => {
    const box = await sandbox({ "d/f": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
      const target = "/f";
      let giving = false;
      const io: MoveIo = {
        ...systemIo, noReplace: undefined,
        link: async (from, to) => {
          if (giving && to.endsWith(target)) await writeFile(to, "the person's save\n");
          await link(from, to);
        },
      };
      // The original changed under the apply, so it has to go back.
      const done = await applyPatch(change.dir, change.patch, async (step) => {
        if (step !== "aside") return;
        await writeFile(join(change.dir, "recovery/d/f"), "late edit\n");
        giving = true;
      }, io);
      expect(read(join(box.root, "d/f"))).toBe("the person's save\n");
      expect(read(done.conflict!.kept!)).toBe("late edit\n");
    } finally { await box.done(); }
  });
});

describe("a removal that was interrupted", () => {
  async function stranded() {
    const box = await sandbox({ "d/keep": "1" });
    const id = "11111111-2222-3333-4444-555555555555";
    const folder = join(box.directory, ".removing", id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "f"), "set aside\n");
    await writeFile(join(box.directory, ".removing", `${id}.json`), JSON.stringify({ from: join(box.root, "d/f"), names: [join(folder, "f")] }));
    return { box, id, folder, from: join(box.root, "d/f") };
  }

  test("is listed, and put back without replacing", async () => {
    const { box, id, folder, from } = await stranded();
    try {
      const item = join(folder, "f");
      expect(await listStranded(box.directory)).toEqual([{ id, from, names: [item], item, bytes: 10, digest: digest("set aside\n") }]);
      await writeFile(from, "newer\n");
      await expect(settleStranded(box.directory, id, { action: "put-back" })).rejects.toThrow(/Something else has that name/);
      expect(read(from)).toBe("newer\n");
      expect(read(join(folder, "f"))).toBe("set aside\n");
      await Bun.file(from).delete();
      await settleStranded(box.directory, id, { action: "put-back" });
      expect(read(from)).toBe("set aside\n");
      expect(await listStranded(box.directory)).toEqual([]);
      expect(await readdir(join(box.directory, ".removing"))).toEqual([]);
    } finally { await box.done(); }
  });

  test("can be deleted, and an unknown id is refused", async () => {
    const { box, id, folder } = await stranded();
    try {
      const shown = { action: "delete", item: join(folder, "f"), digest: digest("set aside\n") } as const;
      await expect(settleStranded(box.directory, "../x", shown)).rejects.toThrow(/unknown file/);
      await writeFile(join(folder, "f"), "edited since it was shown\n");
      await expect(settleStranded(box.directory, id, shown)).rejects.toThrow(/not as it was shown/);
      expect(read(join(folder, "f"))).toBe("edited since it was shown\n");
      await writeFile(join(folder, "f"), "set aside\n");
      await settleStranded(box.directory, id, shown);
      expect(existsSync(folder)).toBe(false);
      expect(await listStranded(box.directory)).toEqual([]);
    } finally { await box.done(); }
  });

  test("stopped after any step of putting a file back, it is never lost sight of", async () => {
    for (const [call, when] of STEPS) {
      const { box, id, folder, from } = await stranded();
      try {
        const io = stopping(call, when);
        await expect(settleStranded(box.directory, id, { action: "put-back" }, io)).rejects.toThrow();
        const [listed] = await listStranded(box.directory);
        expect({ call, when, found: read(listed?.item ?? "") }).toEqual({ call, when, found: "set aside\n" });
        await settleStranded(box.directory, id, { action: "put-back" });
        expect(read(from)).toBe("set aside\n");
        expect(await listStranded(box.directory)).toEqual([]);
        expect(await readdir(folder).catch(() => [])).toEqual([]);
      } finally { await box.done(); }
    }
  });

  test("put back and stopped before its record went, it is seen at its name and the record goes", async () => {
    const { box, folder, from } = await stranded();
    try {
      await rename(join(folder, "f"), from);
      const record = join(box.directory, ".removing", "11111111-2222-3333-4444-555555555555.json");
      await writeFile(record, JSON.stringify({ from, names: [join(folder, "f")], is: digest("set aside\n") }));
      expect(await listStranded(box.directory)).toEqual([]);
      expect(existsSync(record)).toBe(false);
    } finally { await box.done(); }
  });

  test("a file that cannot be found stays listed until the person dismisses it", async () => {
    const { box, id, folder, from } = await stranded();
    try {
      // The drive is away: nothing is at any recorded name.
      await rename(folder, `${folder}-away`);
      expect(await listStranded(box.directory)).toEqual([{ id, from, names: [join(folder, "f")] }]);
      expect(await listStranded(box.directory)).toHaveLength(1);
      await expect(settleStranded(box.directory, id, { action: "put-back" })).rejects.toThrow(/cannot be found/);
      await rename(`${folder}-away`, folder);
      expect((await listStranded(box.directory))[0]?.item).toBe(join(folder, "f"));
      await expect(settleStranded(box.directory, id, { action: "dismiss" })).rejects.toThrow(/can be found again/);
      await rename(folder, `${folder}-away`);
      await settleStranded(box.directory, id, { action: "dismiss" });
      expect(await listStranded(box.directory)).toEqual([]);
      expect(read(join(`${folder}-away`, "f"))).toBe("set aside\n");
    } finally { await box.done(); }
  });
});

describe("a removal deletes what was confirmed", () => {
  test("an apply that is running is not offered, and what is set aside after the listing stays", async () => {
    const box = await sandbox({ "a": "1\n", "b": "2\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "a"), "x\n"); await writeFile(join(copy, "b"), "y\n"); });
      writeJournal(change.dir, "applying");
      let early: readonly { path: string; digest: string | undefined }[] = [];
      await applyPatch(change.dir, change.patch, async (step, path) => {
        if (step !== "aside" || path !== "b") return;
        expect(await listRecovery(box.directory)).toEqual([]);
        early = (await heldFiles(change.dir)).filter((h) => h.path.endsWith("/a")).map((h) => ({ path: h.path, digest: h.was }));
      });
      writeJournal(change.dir, "applied");
      const [entry] = await listRecovery(box.directory);
      expect(entry?.items).toHaveLength(2);
      expect(await removeRecovery(box.directory, entry!.id, early)).toMatchObject({ files: 1, kept: [] });
      expect((await listRecovery(box.directory))[0]?.items.map((i) => i.path)).toEqual([join(change.dir, "recovery/b")]);
      expect(read(join(change.dir, "recovery/b"))).toBe("2\n");
    } finally { await box.done(); }
  });
});

const NOTE = "Workbench does not apply links; create it yourself if you want it, then ask again.";

describe("a change set that makes or retargets a link", () => {
  const cases = [
    { name: "a new link", files: { "z": "base\n" }, edit: (copy: string) => symlink("z", join(copy, "x")), says: "wants to create the link `x -> z`." },
    { name: "another target", files: { "z": "base\n" }, links: { "x": "z" }, edit: async (copy: string) => { await unlink(join(copy, "x")); await symlink("y", join(copy, "x")); }, says: "wants to change the link `x` to `x -> y`." },
    { name: "a file become a link", files: { "z": "base\n", "x": "mine\n" }, edit: async (copy: string) => { await unlink(join(copy, "x")); await symlink("z", join(copy, "x")); }, says: "wants to create the link `x -> z`." },
  ] as const;
  for (const c of cases) {
    test(`${c.name}: refused as a whole, naming it, with nothing to approve`, async () => {
      const box = await sandbox(c.files);
      try {
        for (const [name, target] of Object.entries("links" in c ? c.links : {})) await symlink(target, join(box.root, name));
        const change = await box.propose(async (copy) => { await c.edit(copy); await writeFile(join(copy, "z"), "agent\n"); });
        const before = await readdir(box.root);
        const invoked: string[] = [];
        const ctx = { emit: async () => {}, invoke: async (id: string) => { invoked.push(id); return { outcome: "applied", files: [] }; } };
        const text = await settlePatch(ctx as never, { sessionId: "s1", workspaceId: "w1", agent: "OpenCode" }, patchEvent(change.patch, new Map()) as never);
        expect(invoked).toEqual([]);
        expect(text).toContain(`OpenCode ${c.says} ${NOTE}`);
        // Asked directly, it is refused as well.
        const result = await change.apply();
        expect(result).toMatchObject({ outcome: "refused" });
        expect(result.detail).toContain(c.says);
        expect((await applyPatch(change.dir, change.patch)).conflict?.why).toContain(c.says);
        expect(await readdir(box.root)).toEqual(before);
        expect(read(join(box.root, "z"))).toBe("base\n");
      } finally { await box.done(); }
    });
  }

  test("deleting a link and replacing one by a file are applied to the link, never to what it leads to", async () => {
    const box = await sandbox({ "keep": "1" });
    try {
      const outside = join(box.top, "theirs");
      await writeFile(outside, "theirs\n");
      await symlink(outside, join(box.root, "gone"));
      await symlink("keep", join(box.root, "became"));
      const change = await box.propose(async (copy) => {
        await unlink(join(copy, "gone"));
        await unlink(join(copy, "became"));
        await writeFile(join(copy, "became"), "a file now\n");
      });
      expect(await change.apply()).toMatchObject({ outcome: "applied" });
      expect((await readdir(box.root)).sort()).toEqual(["became", "keep"]);
      expect(read(join(box.root, "became"))).toBe("a file now\n");
      expect(read(outside)).toBe("theirs\n");
      expect(await readlink(join(change.dir, "recovery/became"))).toBe("keep");
      expect(await readlink(join(change.dir, "recovery/gone"))).toBe(outside);
    } finally { await box.done(); }
  });

  test("a file is not written through a link put where its folder was", async () => {
    const box = await sandbox({ "d/f": "base\n" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "d/new"), "agent\n"); });
      const outside = join(box.top, "outside");
      await rename(join(box.root, "d"), outside);
      await symlink(outside, join(box.root, "d"));
      expect((await applyPatch(change.dir, change.patch)).applied).toEqual([]);
      expect(await readdir(outside)).toEqual(["f"]);
    } finally { await box.done(); }
  });

  // Two targets that read the same as text: bytes FF and FE are both shown as the replacement character.
  const bytes = (last: number) => Buffer.from([0x74, last]);

  test("a deleted link put back after a stop has exactly the bytes it had", async () => {
    const box = await sandbox({ "keep": "1" });
    try {
      symlinkSync(bytes(0xff), join(box.root, "odd"));
      const change = await box.propose(async (copy) => { await unlink(join(copy, "odd")); });
      writeJournal(change.dir, "applying");
      await applyPatch(change.dir, change.patch, (step) => { if (step === "aside") throw new Error("stopped"); }).catch(() => {});
      await recover(change.dir, change.patch);
      expect(readlinkSync(join(box.root, "odd"), { encoding: "buffer" })).toEqual(bytes(0xff));
    } finally { await box.done(); }
  });

  test("a kept link whose target changed only in bytes that are not text is not deleted", async () => {
    const box = await sandbox({ "keep": "1" });
    try {
      symlinkSync(bytes(0xff), join(box.root, "odd"));
      const change = await box.propose(async (copy) => { await unlink(join(copy, "odd")); });
      await applyPatch(change.dir, change.patch);
      const kept = join(change.dir, "recovery/odd");
      await unlink(kept);
      symlinkSync(bytes(0xfe), kept);
      const [entry] = await listRecovery(box.directory);
      expect((await removeRecovery(box.directory, entry!.id, entry!.items)).kept).toEqual([kept]);
      expect(readlinkSync(kept, { encoding: "buffer" })).toEqual(bytes(0xfe));
    } finally { await box.done(); }
  });
});

describe("of permissions, only whether a file is executable is changed", () => {
  const mode = (path: string): number => statSync(path).mode & 0o7777;
  const shown = (change: { patch: Parameters<typeof patchEvent>[0] }) => (patchEvent(change.patch, new Map()) as unknown as { files: { path: string; note?: string }[] }).files;

  test("other permission changes beside an edit are not applied", async () => {
    const box = await sandbox({ "secret": "base\n" });
    try {
      chmodSync(join(box.root, "secret"), 0o600);
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "secret"), "agent\n"); chmodSync(join(copy, "secret"), 0o644); });
      expect(shown(change)[0]?.note).toBeUndefined();
      expect(await change.apply()).toMatchObject({ outcome: "applied" });
      expect([read(join(box.root, "secret")), mode(join(box.root, "secret"))]).toEqual(["agent\n", 0o600]);
    } finally { await box.done(); }
  });

  for (const [from, to, note, kept] of [[0o600, 0o755, "becomes executable", 0o700], [0o750, 0o644, "no longer executable", 0o640]] as const) {
    test(`a change of nothing else is said in words: ${note}`, async () => {
      const box = await sandbox({ "tool": "#!/bin/sh\n" });
      try {
        chmodSync(join(box.root, "tool"), from);
        const change = await box.propose(async (copy) => { chmodSync(join(copy, "tool"), to); });
        expect(shown(change)).toMatchObject([{ path: "tool", note }]);
        expect(renderToStaticMarkup(createElement(ChangedFiles, { files: shown(change) as never }))).toContain(note);
        expect(await change.apply()).toMatchObject({ outcome: "applied" });
        expect(mode(join(box.root, "tool"))).toBe(kept);
      } finally { await box.done(); }
    });
  }

  test("a new file gets the default mode, and new content takes over no set-user-id bit", async () => {
    const box = await sandbox({ "suid": "base\n" });
    try {
      chmodSync(join(box.root, "suid"), 0o4755);
      const change = await box.propose(async (copy) => {
        await writeFile(join(copy, "plain"), "p");
        chmodSync(join(copy, "plain"), 0o666);
        await writeFile(join(copy, "tool"), "t");
        chmodSync(join(copy, "tool"), 0o7777);
        await writeFile(join(copy, "suid"), "agent\n");
      });
      expect(await change.apply()).toMatchObject({ outcome: "applied" });
      const mask = process.umask();
      expect(["plain", "tool", "suid"].map((f) => mode(join(box.root, f)))).toEqual([0o666 & ~mask, 0o777 & ~mask, 0o755]);
    } finally { await box.done(); }
  });
});

describe("applying never lets anyone read, run or gain more than before", () => {
  const mode = (path: string): number => statSync(path).mode & 0o7777;
  const note = (change: { patch: Parameters<typeof patchEvent>[0] }) => (patchEvent(change.patch, new Map()) as unknown as { files: { note?: string }[] }).files[0]?.note;
  const masked = async (mask: number, run: () => Promise<void>): Promise<void> => {
    const before = process.umask(mask);
    try { await run(); } finally { process.umask(before); }
  };

  test("originals go into folders nobody else can enter, also one that stood open", () => masked(0o022, async () => {
    const box = await sandbox({ "d/f": "base\n" });
    const store = await mkdtemp("/dev/shm/gov-priv-");
    try {
      const near = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "agent\n"); });
      expect(await near.apply()).toMatchObject({ outcome: "applied" });
      for (const folder of ["recovery", "recovery/d"]) expect(mode(join(near.dir, folder)) & 0o077).toBe(0);
      // The change set on another file system: the original stays in the project, beside an open folder.
      await mkdir(join(box.root, ".wb-recovery"), { mode: 0o755 });
      const far = await box.propose(async (copy) => { await writeFile(join(copy, "d/f"), "again\n"); });
      const at = join(store, "session/patches", far.patch.id);
      await cp(far.dir, at, { recursive: true });
      const done = await applyPatch(at, far.patch);
      const folder = join(box.root, ".wb-recovery", far.patch.id.slice(0, 8));
      expect(done.recovery).toEqual([folder]);
      for (const path of [join(box.root, ".wb-recovery"), folder, join(folder, "d")]) expect(mode(path)).toBe(0o700);
    } finally {
      await box.done();
      await rm(store, { recursive: true, force: true });
    }
  }));

  test("an executable-only change does not keep set-user-id, and the review says so", async () => {
    const box = await sandbox({ "tool": "#!/bin/sh\n" });
    try {
      chmodSync(join(box.root, "tool"), 0o4644);
      const change = await box.propose(async (copy) => { chmodSync(join(copy, "tool"), 0o755); });
      expect(note(change)).toBe("becomes executable, loses set-user-id");
      expect(await change.apply()).toMatchObject({ outcome: "applied" });
      expect(mode(join(box.root, "tool"))).toBe(0o755);
    } finally { await box.done(); }
  });

  const other = process.getgroups!().find((gid) => gid !== process.getgid!());
  test.skipIf(other === undefined)("a replaced file keeps its group", async () => {
    const box = await sandbox({ "f": "base\n" });
    try {
      chownSync(join(box.root, "f"), process.getuid!(), other!);
      chmodSync(join(box.root, "f"), 0o640);
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "f"), "agent\n"); });
      expect(await change.apply()).toMatchObject({ outcome: "applied" });
      expect([statSync(join(box.root, "f")).gid, mode(join(box.root, "f"))]).toEqual([other!, 0o640]);
    } finally { await box.done(); }
  });

  test("a group that cannot be given takes its permissions with it", async () => {
    const box = await sandbox({ "f": "base\n" });
    try {
      // The root group: this account is not in it.
      const dir = Dir.root(box.root);
      const fd = dir.createFile("new", 0o600);
      try { grant(fd, { type: "file", executable: false, sha: "", size: 0 }, dir, { access: { mode: 0o664, uid: process.getuid!(), gid: 0 }, executable: false }); }
      finally { closeSync(fd); dir.close(); }
      expect([statSync(join(box.root, "new")).gid, mode(join(box.root, "new"))]).toEqual([process.getgid!(), 0o600]);
    } finally { await box.done(); }
  });

  for (const step of ["staged", "placed"] as const) {
    test(`a permission the person takes away at "${step}" makes it a conflict and stays taken away`, async () => {
      const box = await sandbox({ "f": "base\n" });
      try {
        chmodSync(join(box.root, "f"), 0o644);
        const change = await box.propose(async (copy) => { await writeFile(join(copy, "f"), "agent\n"); });
        const done = await applyPatch(change.dir, change.patch, (at) => { if (at === step) chmodSync(join(change.dir, "recovery/f"), 0o600); });
        expect(done.applied).toEqual([]);
        expect(done.conflict?.path).toBe("f");
        expect([read(join(box.root, "f")), mode(join(box.root, "f"))]).toEqual(["base\n", 0o600]);
      } finally { await box.done(); }
    });
  }

  test("a umask does not take back an approved executable bit", async () => {
    const box = await sandbox({ "keep": "1" });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "tool"), "t"); chmodSync(join(copy, "tool"), 0o755); });
      await masked(0o122, async () => { expect(await change.apply()).toMatchObject({ outcome: "applied" }); });
      expect(mode(join(box.root, "tool"))).toBe(0o755);
    } finally { await box.done(); }
  });

  test("a renamed private file stays private, and a refilled private folder stays closed", async () => {
    const box = await sandbox({ "secret": "s\n", "d/a": "a\n" });
    try {
      chmodSync(join(box.root, "secret"), 0o600);
      chmodSync(join(box.root, "d"), 0o700);
      const change = await box.propose(async (copy) => {
        await rename(join(copy, "secret"), join(copy, "moved"));
        await unlink(join(copy, "d/a"));
        await writeFile(join(copy, "d/b"), "b\n");
      });
      expect(await change.apply()).toMatchObject({ outcome: "applied" });
      expect([mode(join(box.root, "moved")), mode(join(box.root, "d"))]).toEqual([0o600, 0o700]);
    } finally { await box.done(); }
  });

  test("a file moved out of a folder others cannot enter is not opened to them", async () => {
    const box = await sandbox({ "closed/f": "s\n", "open/g": "g\n" });
    try {
      chmodSync(join(box.root, "closed/f"), 0o644);
      chmodSync(join(box.root, "closed"), 0o700);
      const change = await box.propose(async (copy) => { await rename(join(copy, "closed/f"), join(copy, "open/f")); });
      expect(await change.apply()).toMatchObject({ outcome: "applied" });
      expect(mode(join(box.root, "open/f"))).toBe(0o600);
    } finally { await box.done(); }
  });

  test("a large file that is replaced is not shown as a new one", async () => {
    const box = await sandbox({ "big": "line\n".repeat(60_000) });
    try {
      const change = await box.propose(async (copy) => { await writeFile(join(copy, "big"), "short\n"); });
      expect(read(join(change.dir, "diffs.json"))).toContain("too large to show");
      expect(read(join(change.dir, "diffs.json"))).not.toContain("+short");
    } finally { await box.done(); }
  });
});

describe("a person's link retargeted only in bytes that are not text", () => {
  for (const op of ["deleted", "made a file"] as const) {
    test(`stays when the agent ${op} it`, async () => {
      const box = await sandbox({ "keep": "1" });
      try {
        const link = join(box.root, "odd");
        symlinkSync(Buffer.from([0x74, 0xff]), link);
        const change = await box.propose(async (copy) => { await unlink(join(copy, "odd")); if (op === "made a file") await writeFile(join(copy, "odd"), "agent"); });
        await unlink(link);
        symlinkSync(Buffer.from([0x74, 0xfe]), link);
        expect(await change.apply()).toMatchObject({ outcome: "conflict" });
        expect((await applyPatch(change.dir, change.patch)).applied).toEqual([]);
        expect(readlinkSync(link, { encoding: "buffer" })).toEqual(Buffer.from([0x74, 0xfe]));
      } finally { await box.done(); }
    });
  }
});

describe("recovery after a stop removes nothing it did not publish", () => {
  for (const kind of ["link", "file"] as const) {
    test(`a ${kind} the person made with the same content stays`, async () => {
      const box = await sandbox({ "z": "base\n" });
      try {
        const change = await box.propose(async (copy) => { if (kind === "link") await symlink("b", join(copy, "a")); else await writeFile(join(copy, "a"), "b"); });
        // Stopped before anything was published; then the person makes the same thing.
        writeJournal(change.dir, "applying");
        if (kind === "link") {
          await symlink(tmpdir(), join(box.root, "b"));
          await symlink("b", join(box.root, "a"));
        } else await writeFile(join(box.root, "a"), "b");
        await recover(change.dir, change.patch);
        expect((await readdir(box.root)).sort()).toEqual(kind === "link" ? ["a", "b", "z"] : ["a", "z"]);
      } finally { await box.done(); }
    });
  }
});

describe("a directory an agent filled", () => {
  test("is given up on at the limit, without the list being built", async () => {
    const box = await sandbox({ "f": "1" });
    try {
      for (let i = 0; i < 300; i++) await writeFile(join(box.copy, `n${i}`), "");
      const dir = Dir.root(box.copy);
      try {
        await expect(dir.entries(new Slice(), { left: 10 })).rejects.toThrow(TooMany);
        let seen = 0;
        await expect(walk(dir, new Slice(), { limit: 10, odd: () => {}, file: () => void seen++ })).rejects.toThrow(TooMany);
        expect(seen).toBe(0);
      } finally { dir.close(); }
      const source = await readFile(new URL("../src/agents/harness/governed/beneath.ts", import.meta.url), "utf8");
      expect(source).not.toMatch(/readdir(Sync)?\(/);
    } finally { await box.done(); }
  });

  test("in the copy: it is emptied and made again", async () => {
    const box = await sandbox({ "f": "1" });
    try {
      const first = await syncCopy(box.root, box.copy, {});
      for (let i = 0; i < 300; i++) await writeFile(join(box.copy, `n${i}`), "");
      const again = await syncCopy(box.root, box.copy, first.snapshot, { ...COPY_LIMITS, scanned: 100 });
      expect(again.copied).toBe(1);
      expect(await readdir(box.copy)).toEqual(["f"]);
    } finally { await box.done(); }
  });
});

describe("the governed code that touches a person's files", () => {
  test("has no rename, and removes only by names Workbench made up", async () => {
    const found: string[] = [];
    // Every governed module, so that a new one is looked at too. Left out: beneath defines the calls; copy,
    // jobs, launch and patch write only in Workbench's own storage.
    const directory = new URL("../src/agents/harness/governed/", import.meta.url);
    const modules = (await readdir(directory)).filter((f) => f.endsWith(".ts") && !["beneath.ts", "copy.ts", "jobs.ts", "launch.ts", "patch.ts"].includes(f)).sort();
    expect(modules).toContain("apply.ts");
    for (const file of modules) {
      const module = file.slice(0, -3);
      const source = await readFile(new URL(file, directory), "utf8");
      const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").replace(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
      for (const line of code.split("\n")) if (/\b(rename|renameSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|removeRaw)\b/.test(line)) found.push(`${module}: ${line.trim()}`);
    }
    expect(found).toEqual([
      "recovery: import { lstat, readdir, readFile, rm } from \"\";",
      // Workbench's own record of a removal, once its file is settled.
      "recovery: await rm(join(records, \"\"), { force: true });",
      // In a folder made for this one file, whose name nothing else knows.
      "recovery: private_.unlink(name);",
      // The person's decision about a file already in such a folder: delete, or drop the second name.
      "recovery: holder.unlink(name);",
      "recovery: if (there && here && there.dev === here.dev && there.ino === here.ino && privateFolder(id, item)) holder.unlink(name);",
    ]);
  });
});
