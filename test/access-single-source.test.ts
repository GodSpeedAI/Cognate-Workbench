// Every decision about what a run may do asks `sessionAccess`. The access a run was submitted with is
// only one input to that answer, so a new place that reads it directly would miss a later choice.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";

test("the agent loop acts on the submitted access only where it is listed here", async () => {
  const source = await readFile(join(import.meta.dir, "../src/agents/agentCoding.ts"), "utf8");
  const uses = source.split("\n").map((line) => line.trim()).filter((line) => !line.startsWith("//") && /\bsubmittedMode\b|\)\.mode\b|input\.mode\b/.test(line));
  const allowed = [
    /^const \{ .*mode: submittedMode.* \} = input as unknown as AgentCodingInput;$/,
    /^submitted: submittedMode \?\? /, // the one answer
    /^if \(typeof submittedMode === "string"\) turnPayload\.mode = submittedMode;$/, // the record of the turn
    /\.\.\.\(atStart === undefined \? \(submittedMode \? /, // an Expert's prompt
    /approvalGate\(\{ tool: call\.name, args, mode: expertExecution \? submittedMode : submittedMode === undefined \? undefined : access \}\)/,
    /^if \(expertExecution && submittedMode === "read-only" && /, // an Expert's own gate
  ];
  expect(uses.filter((line) => !allowed.some((pattern) => pattern.test(line)))).toEqual([]);
});
