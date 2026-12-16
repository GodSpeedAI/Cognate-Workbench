import { test, expect } from "bun:test";
import { AcpDriver } from "../src/agents/harness/adapters/acp.ts";
import type { DriverIo, TurnConfig } from "../src/agents/harness/types.ts";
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
