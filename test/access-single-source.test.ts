// Every decision about what a run may do asks `sessionAccess` when it is made. The mode a run was
// submitted with is only one input to that answer, and an answer kept in a variable is out of date.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";

const lines = async (file: string) => (await readFile(join(import.meta.dir, "../src/agents", file), "utf8")).split("\n").map((line) => line.trim()).filter((line) => !line.startsWith("//") && !line.startsWith("*") && !line.startsWith("/**"));

test("the agent loop acts on the submitted access only where it is listed here", async () => {
  const uses = (await lines("agentCoding.ts")).filter((line) => /\bsubmittedMode\b|\brequestedMode\b|input\.mode\b/.test(line));
  const allowed = [
    /^const \{ .*mode: requestedMode, accessChoice.* \} = input as unknown as AgentCodingInput;$/,
    /^mode: requestedMode,$/, // into the one answer
    /^fallback: host && accessChoice === undefined && requestedMode === undefined \? /, // the default stands in only where none was sent
    /^const submittedMode = accessChoice === undefined \? requestedMode : await access\.submitted\(\);$/,
    /^if \(typeof submittedMode === "string"\) turnPayload\.mode = submittedMode;$/, // the record of the turn
    /\.\.\.\(atStart === undefined \? \(submittedMode \? /, // an Expert's prompt
    /approvalGate\(\{ tool: call\.name, args, mode: expertExecution \? submittedMode : submittedMode === undefined \? undefined : await access\.now\(\) \}\)/,
    /^if \(expertExecution && submittedMode === "read-only" && /, // an Expert's own gate
  ];
  expect(uses.filter((line) => !allowed.some((pattern) => pattern.test(line)))).toEqual([]);
});

test("no answer about access is kept, apart from the one the model is told at the start", async () => {
  const kept = /\b(const|let|var)\b[^=]*=(?!>).*\b(await access\.now\(\)|await mayRun\(\))|host\.environment\([^)]*await/;
  const found = [...(await lines("agentCoding.ts")), ...(await lines("codingHost.ts"))]
    // A function that asks keeps nothing, and whether to stop for approval is decided before the tool starts (where it is asked again).
    .filter((line) => kept.test(line) && !/= async \(/.test(line) && !line.startsWith("let approvalDecision = approvalGate("));
  expect(found).toEqual(["const atStart = expertExecution ? undefined : await access.now();"]);
});

test("a tool of the turn starts in one place", async () => {
  expect((await lines("agentCoding.ts")).filter((line) => /\bawait invokeTool\(|return invokeTool\(/.test(line))).toHaveLength(1);
});
