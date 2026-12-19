import { test, expect } from "bun:test";
import { AcpDriver } from "../src/agents/harness/adapters/acp.ts";
import type { DriverIo, TurnConfig } from "../src/agents/harness/types.ts";
import { HarnessDetector } from "../src/agents/harness/detect.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
test.skipIf(process.platform === "win32")("a CLI that listed nothing is asked again; a list it gave is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-models-"));
  try {
    // Counts its model listings, and has no answer for the first one.
    writeFileSync(
      join(dir, "opencode"),
      `#!/bin/sh\n[ "$1" = models ] || { echo 2.2.0; exit 0; }\necho x >> ${dir}/calls\n[ "$(wc -l < ${dir}/calls)" -gt 1 ] && echo p/m-$(wc -l < ${dir}/calls | tr -d ' ')\nexit 0\n`,
      { mode: 0o755 },
    );
    const detector = new HarnessDetector({ env: { PATH: `${dir}:/usr/bin:/bin` }, homeDir: dir });
    expect(await detector.models("opencode")).toEqual([]);
    expect(await detector.models("opencode")).toEqual(["p/m-2"]);
    expect(await detector.models("opencode")).toEqual(["p/m-2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
