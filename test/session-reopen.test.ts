import { describe, expect, test } from "bun:test";
import { lastAgentChoice } from "../src/ui/agents/useHarness.ts";
import { conversationHighlights } from "../src/ui/ConversationTimeline.tsx";
import { applyToolEvent, settledSteps, editsOf, type ToolEntry } from "../src/toolTimeline.ts";
import { bootHarnessApp, makeFakeHost, newSession, startTurn, waitRun } from "./harness-helpers.ts";
import { withTempHome } from "./helpers.ts";

interface Turn { role: string; content: string; at?: string; tookMs?: number; status?: string; error?: { code?: string; message?: string }; steps?: ToolEntry[] }

describe("a reopened session", () => {
  test("shows the recorded time, steps, edits and the failure of each turn", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      try {
        const { sessionId, workspaceId } = await newSession(app, client, host.workspace);
        await client.invoke("session.harness.bind", { sessionId, harnessId: "opencode", permissionMode: "ask" } as never);
        await waitRun(app, await startTurn(client, sessionId, workspaceId, "please edit hello.txt"));
        await waitRun(app, await startTurn(client, sessionId, workspaceId, "crash now"));
        const turns = (await client.invoke("session.history", { sessionId, includeEventIds: true } as never)) as unknown as Turn[];
        expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
        const [asked, edited, , failed] = turns as [Turn, Turn, Turn, Turn];
        expect(Math.abs(Date.now() - Date.parse(asked.at!))).toBeLessThan(60_000);
        expect(edited.tookMs).toBe(Date.parse(edited.at!) - Date.parse(asked.at!));
        expect(edited.status).toBe("completed");
        expect(editsOf<{ file_path: string; additions: number; deletions: number }>(edited.steps!)).toMatchObject([{ file_path: "hello.txt", additions: 1, deletions: 1 }]);
        expect(failed.status).toBe("failed");
        expect(failed.error?.message).toBeTruthy();
        // The model's own history is unchanged by what the person is shown.
        const model = (await client.invoke("session.history", { sessionId } as never)) as unknown as Turn[];
        expect(model.every((m) => m.steps === undefined && m.at === undefined)).toBe(true);
      } finally { await app.stop(); }
    });
  }, 60_000);
});

test("an approval's arguments replace the placeholder ones", () => {
  const steps = new Map<string, ToolEntry>();
  applyToolEvent(steps, { eventType: "tool.call.started", payload: { toolCallId: "a", tool: "bash", args: {} } });
  applyToolEvent(steps, { eventType: "tool.approval.requested", payload: { toolCallId: "a", permission: "shell", args: { command: "ls" } } });
  expect(steps.get("a")).toMatchObject({ args: { command: "ls" }, approval: { status: "pending" } });
  expect(applyToolEvent(steps, { eventType: "tool.call.completed", payload: { toolCallId: "other" } })).toBe(false);
});

test("a step cut short by the end of its run is not still running", () => {
  const steps = [{ toolCallId: "a", tool: "bash", args: {}, status: "success" }, { toolCallId: "b", tool: "edit", args: {}, status: "running" }] as const;
  expect(settledSteps(steps).map((s) => s.status)).toEqual(["success", "failed"]);
  expect(settledSteps(steps)[1]!.error).toContain("Stopped");
});

test("the conversation leaves out routine records and keeps refusals", () => {
  const rec = (eventId: string, eventType: string, salience: string[], cls = "operation") => ({ kind: "record", record: { eventId, eventType, cls, salience, summary: eventId } });
  const items = [rec("start", "run.started", []), rec("wait", "tool.approval.requested", ["pending-approval"]), rec("bad", "tool.call.failed", ["failed"]), rec("turn", "turn.failed", ["failed"]), rec("run", "run.failed", ["failed"]), rec("no", "authority.decision.recorded", ["refused"]), rec("verdict", "x", [], "decision")];
  expect(conversationHighlights(items as never, new Set()).map((i) => i.record!.eventId)).toEqual(["no", "verdict"]);
});

describe("the agent for the next session", () => {
  const sessions = [{ id: "old", workspaceId: "w", updatedAt: "2026-01-01" }, { id: "new", workspaceId: "w", updatedAt: "2026-02-01" }, { id: "draft", workspaceId: "w", updatedAt: "2026-03-01", lastStatus: "draft" }];
  const harness = [{ id: "opencode", installed: true, permissionModes: [{ id: "ask" }, { id: "full" }] }];
  const row = (permissionMode: string) => new Map([["new", { sessionId: "new", workspaceId: "w", harnessId: "opencode", model: "m", permissionMode }]]);
  test("is the last one used in the workspace", () => {
    expect(lastAgentChoice(sessions, row("ask") as never, "w", harness as never)).toEqual({ harnessId: "opencode", permissionMode: "ask", model: "m" });
    expect(lastAgentChoice(sessions, row("ask") as never, "elsewhere", harness as never)).toEqual({ harnessId: null });
  });
  test("never inherits a mode that skips approvals", () => {
    expect(lastAgentChoice(sessions, row("full") as never, "w", harness as never).permissionMode).toBe("ask");
  });
  test("is the one this page just used while the server's lists are behind", () => {
    const used = (permissionMode: string) => ({ sessionId: "now", choice: { harnessId: "opencode", permissionMode } }) as never;
    const behind = [...sessions, { id: "now", workspaceId: "w", updatedAt: "2099", lastStatus: "draft" }];
    expect(lastAgentChoice(behind, new Map(), "w", harness as never, used("ask")).harnessId).toBe("opencode");
    expect(lastAgentChoice(behind, new Map(), "w", harness as never, used("full")).permissionMode).toBe("ask");
    expect(lastAgentChoice(behind, new Map(), "w", [{ ...harness[0], installed: false }] as never, used("ask"))).toEqual({ harnessId: null });
    // Once they show it, what they say counts again.
    const shown = [...sessions, { id: "now", workspaceId: "w", updatedAt: "2099", lastStatus: "completed" }];
    const changed = new Map([["now", { sessionId: "now", workspaceId: "w", harnessId: "opencode", model: "other", permissionMode: "ask" }]]);
    expect(lastAgentChoice(shown, changed as never, "w", harness as never, used("ask")).model).toBe("other");
  });
  test("falls back when the CLI is gone", () => {
    expect(lastAgentChoice(sessions, row("ask") as never, "w", [{ ...harness[0], installed: false }] as never)).toEqual({ harnessId: null });
  });
});
