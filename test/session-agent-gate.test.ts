// A turn that names the agent it was written for starts only while its session still has that agent.
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { describe, expect, test } from "bun:test";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { bootHarnessApp, makeFakeHost, newSession, waitRun } from "./harness-helpers.ts";
import { withTempHome } from "./helpers.ts";

describe("session agent gate", () => {
  test("refuses a turn written for another agent, also one racing the change", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const { app, client } = await bootHarnessApp(home, host);
      try {
        const { sessionId, workspaceId } = await newSession(app, client, host.workspace);
        const bind = (harnessId: string | null) => client.invoke("session.harness.bind", { sessionId, harnessId } as never);
        const start = (writtenFor: string, agent = "agent.harness") =>
          client.startRun(agent, { sessionId, workspaceId, message: "hello there", writtenFor } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` });
        const refused = /does not have the agent it was written for/;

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
