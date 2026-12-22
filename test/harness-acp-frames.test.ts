// Replays the frame order recorded from OpenCode's ACP server on 2026-12-22: a call opens with a
// placeholder, and its real arguments, exit code and context use arrive in later frames.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffLines } from "../src/agents/agentHarness.ts";
import { AcpDriver } from "../src/agents/harness/adapters/acp.ts";
import { CodexDriver } from "../src/agents/harness/adapters/codex.ts";
import { simpleDiff, type HarnessEvent } from "../src/agents/harness/types.ts";
import { lineDiff } from "../src/lineDiff.ts";

function drive(mode = "ask", cwd = "/w") {
  const events: HarnessEvent[] = [];
  const io = { write() {}, push: (e: HarnessEvent) => events.push(e), fail: (m: string) => { throw new Error(m); }, finish() {} };
  const driver = new AcpDriver({ cwd, mode, message: "go", entry: { label: "OpenCode" } } as never, io as never);
  driver.onFrame({ id: 1, result: { protocolVersion: 1, agentCapabilities: {} } });
  driver.onFrame({ id: 2, result: { sessionId: "s" } });
  events.length = 0;
  const update = (u: Record<string, unknown>) => driver.onFrame({ method: "session/update", params: { sessionId: "s", update: u } });
  return { events, driver, update };
}

describe("ACP tool calls", () => {
  test("a command is announced with its real arguments and its real exit code", () => {
    const { events, update } = drive();
    update({ sessionUpdate: "tool_call", toolCallId: "t", title: "shell", kind: "execute", status: "pending", locations: [{ path: "/w" }], rawInput: { cwd: "/w" } });
    expect(events).toEqual([]);
    update({ sessionUpdate: "tool_call_update", toolCallId: "t", title: "bun test", kind: "execute", status: "in_progress", rawInput: { command: "bun test", workdir: "/w" } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", content: [{ type: "content", content: { type: "text", text: "1 fail" } }], rawOutput: { metadata: { exit: 1 } } });
    expect(events[0]).toMatchObject({ kind: "tool.started", args: { command: "bun test" }, category: "bash" });
    expect((events[0] as { args: object }).args).not.toHaveProperty("file_path");
    expect(events[1]).toMatchObject({ kind: "tool.completed", exitCode: 1 });
    expect(events).toHaveLength(2);
  });

  test("an approval carries the command even when only the permission request states it", () => {
    const { events, driver, update } = drive();
    update({ sessionUpdate: "tool_call", toolCallId: "t", title: "shell", kind: "execute", status: "pending", rawInput: { cwd: "/w" } });
    driver.onFrame({ id: 9, method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: "t", rawInput: { command: "git push" } }, options: [{ kind: "allow_once", optionId: "y" }] } });
    expect(events.map((e) => e.kind)).toEqual(["tool.started", "approval"]);
    expect(events[1]).toMatchObject({ args: { command: "git push" }, permission: "shell", category: "bash" });
  });

  test("a command sent as plain text is shown, and an exit code sent early is kept", () => {
    const { events, update } = drive();
    update({ sessionUpdate: "tool_call", toolCallId: "t", title: "shell", kind: "execute", status: "pending", rawInput: "rm -r build" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t", rawOutput: { exitCode: 0 } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
    expect(events[0]).toMatchObject({ kind: "tool.started", args: { value: "rm -r build" } });
    expect(events[1]).toMatchObject({ kind: "tool.completed", exitCode: 0 });
  });

  test("a file written by its whole content is shown as a change, before and after", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "acp-write-"));
    writeFileSync(join(cwd, "a.txt"), "one\ntwo");
    for (const [path, content, diff] of [["new.txt", "x", ["+x"]], ["a.txt", "one\n2", [" one", "-two", "+2"]]] as const) {
      const { events, driver, update } = drive("ask", cwd);
      update({ sessionUpdate: "tool_call", toolCallId: "t", title: "write", kind: "edit", status: "pending", rawInput: {} });
      await driver.onFrame({ id: 9, method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: "t", rawInput: { path, content } }, options: [{ kind: "allow_once", optionId: "y" }] } });
      expect(diffLines((events[1] as { diff: string }).diff).filter((l) => l.trim())).toEqual([...diff]);
      writeFileSync(join(cwd, path), content);
      update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
      expect((events[2] as { diff: string }).diff).toBe((events[1] as { diff: string }).diff);
    }
  });

  test("an unreported exit code stays unknown", () => {
    const { events, update } = drive();
    update({ sessionUpdate: "tool_call", toolCallId: "t", title: "ls", kind: "execute", status: "completed", rawInput: { command: "ls" } });
    expect(events[1]).not.toHaveProperty("exitCode");
  });

  test("context use is reported", () => {
    const { events, update } = drive();
    update({ sessionUpdate: "usage_update", used: 20646, size: 200000 });
    expect(events).toEqual([{ kind: "context", used: 20646, size: 200000 }]);
  });
});

test("a one-line change in a long file counts as one line", () => {
  const old = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  const diff = lineDiff(old, old.replace("line 20", "changed"), 3);
  expect([diff.additions, diff.deletions, diff.diffLines.length]).toEqual([1, 1, 8]);
  expect(lineDiff("", "a\nb")).toMatchObject({ additions: 2, deletions: 0 });
});

test("changes at both ends of a file stay two small changes", () => {
  const old = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
  const diff = lineDiff(old, `first\n${old.replace("line 38", "last")}`, 1);
  expect([diff.additions, diff.deletions]).toEqual([2, 1]);
  expect(diff.diffLines).toEqual(["+first", " line 0", " ⋮", " line 37", "-line 38", "+last", " line 39"]);
});

test("Codex reports a command's exit code", () => {
  const events: HarnessEvent[] = [];
  const driver = new CodexDriver({ cwd: "/w", mode: "ask", message: "go", entry: { label: "Codex" } } as never, { write() {}, push: (e: HarnessEvent) => events.push(e), fail() {}, finish() {} } as never);
  driver.onFrame({ method: "item/completed", params: { item: { id: "c", type: "commandExecution", command: "ls", status: "completed", exitCode: 0, aggregatedOutput: "a" } } });
  expect(events.at(-1)).toMatchObject({ kind: "tool.completed", exitCode: 0 });
});

test("a diff keeps changed lines that look like file headers", () => {
  expect(diffLines(simpleDiff("q.sql", "-- old", "++ new"))).toEqual(["--- old", "+++ new"]);
});

test("an approval shows the lines around a change, the finished edit keeps the whole file", async () => {
  const { events, driver, update } = drive();
  const oldText = Array.from({ length: 50 }, (_, i) => `l${i + 1}`).join("\n");
  const content = [{ type: "diff", path: "a.txt", oldText, newText: oldText.replace("l21", "new") }];
  await driver.onFrame({ id: 9, method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: "t", kind: "edit", title: "edit", content }, options: [{ kind: "allow_once", optionId: "y" }] } });
  update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", content });
  const rows = (kind: string) => diffLines((events.find((e) => e.kind === kind) as { diff: string }).diff);
  expect(rows("approval").length).toBeLessThan(12);
  expect(rows("tool.completed")).toHaveLength(51);
});
