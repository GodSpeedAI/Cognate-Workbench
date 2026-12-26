import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { toolbox } from "../src/assurance/tools.ts";

// A checker reads models that other people wrote. Whatever one of those makes it do, it must not reach the network or a
// file outside its own folder. This runs the real wall of this system, bubblewrap or sandbox-exec, around a program that tries.
const walled = process.platform === "darwin" || (process.platform === "linux" && Bun.which("bwrap") !== null);
if (process.env.REQUIRE_ASSURANCE_WALL && !walled) throw new Error("The wall is required here, and this system has none.");

test.skipIf(!walled)("a program that tries to get out of the wall does not", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "wall-test-"))), own = join(dir, "own"), outside = join(dir, "outside"), kept = join(homedir(), `.wall-test-${process.pid}`);
  let reached = 0; const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(s) { reached++; s.end("hello"); }, data() {} } });
  process.env.WALL_TEST_SECRET = "not for a checker";
  try {
    const { tools } = JSON.parse(await readFile(new URL("../assurance/tools.json", import.meta.url), "utf8")) as { tools: { id: string; version: string; from: Record<string, { sha256: string }> }[] };
    const cedar = tools.find((t) => t.id === "cedar")!, home = join(dir, `cedar-${cedar.version}`), probe = join(home, "probe.sh");
    for (const d of [own, outside, home]) await mkdir(d, { recursive: true });
    await writeFile(join(home, ".installed.json"), JSON.stringify({ sha256: cedar.from.any!.sha256 }));
    await writeFile(probe, `#!/bin/bash
echo in > here.txt && echo "own folder: yes"
(echo out > "${outside}/there.txt") 2>/dev/null && echo "other folder: yes"
(echo out > "${kept}") 2>/dev/null && echo "home: yes"
(exec 3<>/dev/tcp/127.0.0.1/${server.port}) 2>/dev/null && echo "network: yes"
[ -n "$WALL_TEST_SECRET" ] && echo "secret: yes"
echo done
`);
    await chmod(probe, 0o755);
    // Without the wall every one of these works, so a "no" below is the wall's.
    const free = Bun.spawnSync([probe], { cwd: own, env: process.env });
    expect(free.stdout.toString().trim().split("\n")).toEqual(["own folder: yes", "other folder: yes", "home: yes", "network: yes", "secret: yes", "done"]);
    for (let i = 0; i < 100 && !reached; i++) await Bun.sleep(10);
    expect(reached).toBe(1);
    await rm(join(outside, "there.txt")); await rm(kept); await rm(join(own, "here.txt"));

    const ran = await toolbox({ dir }).run("cedar", [], { cwd: own, seconds: 20, program: "probe.sh" });
    expect(ran.output.trim().split("\n")).toEqual(["own folder: yes", "done"]); expect(ran.code).toBe(0);
    expect((await readFile(join(own, "here.txt"), "utf8")).trim()).toBe("in");
    for (const path of [join(outside, "there.txt"), kept]) expect(await stat(path).catch(() => undefined)).toBeUndefined();
    await Bun.sleep(100); expect(reached).toBe(1);
  } finally { delete process.env.WALL_TEST_SECRET; server.stop(true); await rm(kept, { force: true }); await rm(dir, { recursive: true, force: true }); }
}, 40_000);
