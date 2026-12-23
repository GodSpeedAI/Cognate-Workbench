// A turn that names the agent it was written for starts only while its session still has that agent.
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { describe, expect, test } from "bun:test";
import { createAgentHarness } from "../src/agents/agentHarness.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { bootHarnessApp, makeFakeHost, newSession, waitRun } from "./harness-helpers.ts";
import { withTempHome } from "./helpers.ts";

describe("session agent gate", () => {
  // The binding can change after a turn was accepted, when the record of a change is slow to be written.
  test("a turn that runs after its session changed agent reaches no CLI", async () => {
    const asked: string[] = [];
    const events: { type: string; payload: unknown }[] = [];
    const ctx = {
      invoke: async (capability: string) => {
        asked.push(capability);
        if (capability === "session.access.chosen") return { choices: [] };
        if (capability === "session.harness.resolve") return { harnessId: "codex", label: "Codex" };
        return { events: [{ kind: "completed" }], done: true };
      },
      step: async (_name: string, f: () => Promise<unknown>) => f(),
      emit: async (type: string, payload: unknown) => void events.push({ type, payload }),
    };
    const input = { sessionId: "s", workspaceId: "w", message: "for claude", writtenFor: "claude" };
    await expect(createAgentHarness({ defaultAccess: async () => "ask", accessChoices: async () => [] }).run(input as never, ctx as never)).rejects.toThrow(/this session now uses Codex/);
    expect(asked).toEqual(["session.access.chosen", "session.harness.resolve"]);
    expect(events.map((e) => e.type)).toEqual(["turn.failed"]);
  });

  test("a start that arrives after its page was told that nothing started is refused", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      try {
        const { sessionId, workspaceId } = await newSession(app, client, host.workspace);
        await client.invoke("session.harness.bind", { sessionId, harnessId: "claude" } as never);
        const find = (messageId: string) => client.invoke("session.turn.find", { sessionId, messageId } as never) as Promise<unknown>;
        const start = (messageId: string) =>
          client.startRun("agent.harness", { sessionId, workspaceId, message: "hello there", writtenFor: "claude", messageId } as never, { idempotencyKey: messageId, correlationId: `session:${sessionId}` });
        const [late, again] = [randomUUID(), randomUUID()];
        expect(await find(late)).toEqual({ runId: null });
        await expect(start(late)).rejects.toThrow(/Your message was not sent/);
        const { runId } = await start(again);
        expect(await find(again)).toEqual({ runId });
        await waitRun(app, runId);
      } finally {
        await app.stop();
        await rm(host.dir, { recursive: true, force: true });
      }
    });
  });

  test("refuses a turn written for another agent, also one racing the change", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      try {
        const { sessionId, workspaceId } = await newSession(app, client, host.workspace);
        const bind = (harnessId: string | null) => client.invoke("session.harness.bind", { sessionId, harnessId } as never);
        const start = (writtenFor: string, agent = "agent.harness") =>
          client.startRun(agent, { sessionId, workspaceId, message: "hello there", writtenFor } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` });
        const refused = /this session now uses /;

        // No pause between the change and the turn: the change is in the record when `bind` returns.
        await bind("claude");
        await expect(start("native", "agent.coding")).rejects.toThrow(refused);
        await bind("codex");
        await expect(start("claude")).rejects.toThrow(refused);
        await expect(start("codex", "agent.coding")).rejects.toThrow(refused);
        await bind(null);
        await expect(start("codex")).rejects.toThrow(refused);
        expect(await app.runtime.service.listRuns(LOCAL_OPERATOR, { agent: "agent.harness" })).toEqual([]);

        for (let i = 0; i < 5; i += 1) {
          await bind("claude");
          const [turn, change] = await Promise.allSettled([start("claude"), bind("codex")]);
          // Either the turn started on Claude and the change was refused, or the other way round.
          expect([turn.status, change.status].sort()).toEqual(["fulfilled", "rejected"]);
          if (turn.status === "fulfilled") await waitRun(app, turn.value.runId);
        }
      } finally {
        await app.stop();
        await rm(host.dir, { recursive: true, force: true });
      }
    });
  }, 120_000);
});
