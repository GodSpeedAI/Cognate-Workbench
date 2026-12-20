import { expect, test } from "bun:test";
import { todoList, toolArguments } from "../src/agents/agentCoding.ts";

test("a list sent as its JSON text is read as the list, and nothing else is changed", () => {
  const sent = { disposition: "result", output: "[]", artifacts: "[]", evidence: '["run:1"]', failures: "none", followUp: ["later"], uncertainties: '{"a":1}' };
  expect(toolArguments({ name: "expert_return", arguments: sent })).toEqual({ ...sent, artifacts: [], evidence: ["run:1"] });
  // A tool this host does not define has no shape to read by.
  expect(toolArguments({ name: "other", arguments: { artifacts: "[]" } })).toEqual({ artifacts: "[]" });
  expect(toolArguments({ name: "edit", arguments: undefined as never })).toEqual({});
});

test("a list with something in it that is not a todo is refused whole", () => {
  const todos = (text: string) => todoList(toolArguments({ name: "todo_write", arguments: { todos: text } }));
  expect(todos('[{"content":"Walk","status":"pending"}]')).toEqual([{ content: "Walk", status: "pending" }]);
  expect(todos("not a list")).toEqual([]);
  for (const bad of ["[null]", '["Walk"]', '[{"content":"Walk"}]']) expect(todos(bad)).toBeUndefined();
});
