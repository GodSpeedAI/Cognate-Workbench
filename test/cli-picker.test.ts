import { describe, test, expect } from "bun:test";
import { AcpDriver } from "../src/agents/harness/adapters/acp.ts";
import type { DriverIo, TurnConfig } from "../src/agents/harness/types.ts";
import { HarnessDetector } from "../src/agents/harness/detect.ts";
import { mkdirSync, renameSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelId } from "../src/agents/harness/models.ts";
import { groupModels } from "../src/ui/agents/CliModels.tsx";

test("provider names sort independently of the slash in model ids", () => {
  expect([...groupModels("opencode", "OpenCode", ["zai-plan/b", "zai/c", "zai/a"])]).toEqual([
    ["zai", ["zai/a", "zai/c"]],
    ["zai-plan", ["zai-plan/b"]],
  ]);
  expect(modelId("openrouter/openrouter/free")).toBe(true);
  for (const bad of ["--flag", "a b", "sk-example", "a\nb"]) expect(modelId(bad)).toBe(false);
});
test("ACP waits for confirmation of the requested model before sending", () => {
  for (const confirmed of [true, false]) {
    const methods: string[] = [];
    const driver = new AcpDriver(
      { entry: { modelMechanism: "protocol" }, model: "p/m", message: "hello" } as TurnConfig,
      {
        push: () => {},
        write: (f: { method: string }) => methods.push(f.method),
        fail: () => methods.push("failed"),
      } as unknown as DriverIo,
    );
    driver.onFrame({ id: 2, result: { sessionId: "s", configOptions: [{ category: "model", id: "model" }] } });
    expect(methods).toEqual(["session/set_config_option"]);
    driver.onFrame({
      id: 5,
      result: { configOptions: [{ id: "model", currentValue: confirmed ? "p/m" : "p/other" }] },
    });
    expect(methods.at(-1)).toBe(confirmed ? "session/prompt" : "failed");
  }
});
describe.skipIf(process.platform === "win32")("listing the models of a CLI", () => {
  /** An `opencode` that counts its listings and answers each one as `script` says. */
  const withCli = async (script: string, use: (detector: HarnessDetector, listings: () => number) => Promise<void>, name = "opencode", listing = "models") => {
    const dir = mkdtempSync(join(tmpdir(), "cli-models-"));
    try {
      writeFileSync(
        join(dir, name),
        `#!/bin/sh\n[ "$1" = ${listing} ] || { echo 2.2.0; exit 0; }\necho x >> ${dir}/calls\nn=$(wc -l < ${dir}/calls | tr -d ' ')\n${script}\n`,
        { mode: 0o755 },
      );
      await use(new HarnessDetector({ env: { PATH: `${dir}:/usr/bin:/bin` }, homeDir: dir, modelLists: join(dir, "lists.json") }), () => readFileSync(join(dir, "calls"), "utf8").length / 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a program that moved is found again at once", () =>
    withCli("exit 0", async (detector) => {
      const before = (await detector.launchFor("opencode"))!.path;
      const moved = join(detector.hostEnv.homeDir!, ".local", "bin", "opencode");
      mkdirSync(join(moved, ".."), { recursive: true });
      renameSync(before, moved);
      expect((await detector.launchFor("opencode"))?.path).toBe(moved);
    }));

  test("an empty list is asked for again, and a list that came is kept", () =>
    withCli(`[ $n -gt 1 ] && echo p/m-$n; exit 0`, async (detector, listings) => {
      expect(await detector.models("opencode")).toEqual([]);
      expect(await detector.models("opencode")).toEqual(["p/m-2"]);
      expect(await detector.models("opencode")).toEqual(["p/m-2"]);
      expect(listings()).toBe(2);
    }));

  test("a CLI that failed to start is tried again, also when it fails a few times in a row", () =>
    withCli(`[ $n -gt 3 ] || exit 1; echo p/m`, async (detector) => {
      expect(await detector.models("opencode")).toEqual(["p/m"]);
    }));

  test("one that a signal ended is tried again too", () =>
    withCli(`[ $n -gt 1 ] || kill -TERM $$; echo p/m`, async (detector) => {
      expect(await detector.models("opencode")).toEqual(["p/m"]);
    }));

  test("Codex has listed when it answered, and has failed when it ended or refused without an answer", async () => {
    const answer = `read a; echo '{"id":1,"result":{}}'; read b; read c; echo '{"id":2,"result":{"data":[{"id":"gpt-x"}]}}'; sleep 5`;
    await withCli(answer, async (detector) => expect(await detector.models("codex")).toEqual(["gpt-x"]), "codex", "app-server");
    for (const failure of ["exit 1", `read a; echo '{"id":1,"error":{"message":"no"}}'; sleep 5`])
      await withCli(failure, async (detector) => expect(detector.models("codex")).rejects.toThrow("could not list its models"), "codex", "app-server");
  });

  test("after a restart the last list is there at once while a new one is fetched, and a refresh that fails says so", () =>
    withCli(`[ $n = 2 ] && { sleep 1; echo p/new; exit 0; }; [ $n = 1 ] || exit 1; echo p/old`, async (detector, listings) => {
      expect(await detector.models("opencode")).toEqual(["p/old"]);
      const { env, homeDir } = detector.hostEnv;
      const restarted = new HarnessDetector({ env, homeDir, modelLists: join(homeDir!, "lists.json") });
      expect(await restarted.models("opencode")).toEqual(["p/old"]);
      for (const end = Date.now() + 5_000; Date.now() < end && (await restarted.models("opencode"))[0] !== "p/new"; ) await Bun.sleep(50);
      expect(await restarted.models("opencode")).toEqual(["p/new"]);
      expect(listings()).toBe(2);
      await expect(restarted.models("opencode", true)).rejects.toThrow("could not list its models");
      expect(await restarted.models("opencode")).toEqual(["p/new"]);
    }));

  test("a CLI that keeps failing is an error with a reason, and the next look tries again", () =>
    withCli(`[ $n -gt 5 ] || exit 1; echo p/m`, async (detector, listings) => {
      await expect(detector.models("opencode")).rejects.toThrow("could not list its models");
      expect(listings()).toBe(5);
      expect(await detector.models("opencode")).toEqual(["p/m"]);
    }));
});
