// In a sandbox the workspace is mounted at /workspace: the agent is told so, and the access check knows it as the same folder.
import { expect, test } from "bun:test";
import { codingPrompt } from "../src/agents/codingPrompt.ts";
import { insideWorkspace } from "../src/capabilities/workbench.ts";

const prompt = (mountedAt?: string) => codingPrompt({ root: "/home/p/repo", environment: { platform: "linux", date: "2026-01-01", effectsRefused: false, ...(mountedAt ? { mountedAt } : {}) }, tools: ["bash"], instructions: [] });

test("the agent is told where its commands find the workspace", () => {
  expect(prompt("/workspace")).toContain("Workspace root: /workspace, the folder commands start in");
  expect(prompt("/workspace")).toContain("/home/p/repo: that path does not exist in your commands");
  expect(prompt()).toContain("Workspace root: /home/p/repo (file paths are relative to it)");
});

test("a path is judged as the same file however it is spelled", () => {
  const contained = { root: "/home/p/repo/", executionWorldId: "contained-1" };
  for (const path of ["/home/p/repo/.git/config", "/workspace/.git/config", ".git/config"]) expect(insideWorkspace(contained, path)).toBe(".git/config");
  expect(insideWorkspace(contained, "/workspace/../etc/passwd")).toBe("../etc/passwd");
  // Elsewhere /workspace is an ordinary folder outside the workspace.
  for (const world of [{}, { executionWorldId: "ssh-1" }]) expect(insideWorkspace({ root: "/home/p/repo", ...world }, "/workspace/x")).toBe("/workspace/x");
});
