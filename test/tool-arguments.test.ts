import { expect, test } from "bun:test";
import { toolArguments } from "../src/agents/agentCoding.ts";

test("a list sent as its JSON text is read as the list, and nothing else is changed", () => {
  const sent = { disposition: "result", output: "[]", artifacts: "[]", evidence: '["run:1"]', failures: "none", followUp: ["later"], uncertainties: '{"a":1}' };
  expect(toolArguments({ name: "expert_return", arguments: sent })).toEqual({ ...sent, artifacts: [], evidence: ["run:1"] });
  // A tool this host does not define has no shape to read by.
  expect(toolArguments({ name: "other", arguments: { artifacts: "[]" } })).toEqual({ artifacts: "[]" });
  expect(toolArguments({ name: "edit", arguments: undefined as never })).toEqual({});
});
