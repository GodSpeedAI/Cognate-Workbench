// In a sandbox the workspace is mounted at /workspace: the agent is told so, and the access check knows it as the same folder.
import { expect, test } from "bun:test";
import { codingPrompt } from "../src/agents/codingPrompt.ts";
import { missingInput, plainToolError } from "../src/agents/toolResults.ts";
import { matchesProtected, normalizeRelative } from "../src/workbench/authority.ts";
import { insideWorkspace } from "../src/workbench/workspacePath.ts";

const prompt = (mountedAt?: string) => codingPrompt({ root: "/home/p/repo", environment: { platform: "linux", date: "2026-01-01", effectsRefused: false, ...(mountedAt ? { mountedAt } : {}) }, tools: ["bash"], instructions: [] });

test("the agent is told where its commands find the workspace", () => {
  expect(prompt("/workspace")).toContain("Workspace root: /workspace, the folder commands start in");
  expect(prompt("/workspace")).toContain("/home/p/repo: that path does not exist in your commands");
  expect(prompt()).toContain("Workspace root: /home/p/repo (file paths are relative to it)");
});

test("a path is judged as the same file however it is spelled", () => {
  const contained = { root: "/home/p/repo/", executionWorldId: "contained-1" };
  for (const path of ["/home/p/repo/.git/config", "/workspace/.git/config", ".git/config"]) expect(insideWorkspace(contained, path)).toBe(".git/config");
  expect(normalizeRelative(insideWorkspace(contained, "/workspace/../etc/passwd")).escapes).toBe(true);
  expect(insideWorkspace(contained, "/workspace//x/../../workspace/.git/config")).toBe(".git/config");
  for (const path of ["evidence/result.json", "evidence/result.json/", "./evidence//result.json//"]) expect(matchesProtected(["evidence/result.json"], path)).toBe("evidence/result.json");
  // Elsewhere /workspace is an ordinary folder outside the workspace.
  for (const world of [{}, { executionWorldId: "ssh-1" }]) expect(insideWorkspace({ root: "/home/p/repo", ...world }, "/workspace/x")).toBe("/workspace/x");
});

test("a call the model got wrong is answered in words it can act on", () => {
  const schema = { type: "object", properties: { file_path: {}, offset: {} }, required: ["file_path"] };
  expect(missingInput("read", schema, { filePath: "a.ts" })).toBe('read needs "file_path". It was given "filePath". Its inputs are: file_path, offset.');
  expect(missingInput("read", schema, {})).toBe('read needs "file_path". It was given nothing. Its inputs are: file_path, offset.');
  expect(missingInput("read", schema, { file_path: "" })).toBeUndefined();
  expect(plainToolError('Invocation of tool.read failed: {"kind":"failed","message":"base64: read error: Is a \\"directory\\"","name":"Error"}')).toBe('base64: read error: Is a "directory"');
  expect(plainToolError("Invocation of tool.read failed: {broken")).toBe("Invocation of tool.read failed: {broken");
});
