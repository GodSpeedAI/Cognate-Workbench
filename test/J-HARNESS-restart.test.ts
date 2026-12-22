// Journey J-HARNESS-restart: Workbench stops while an external CLI works or waits for an answer.
// The CLI is gone afterwards; Workbench says so, runs nothing twice, and the session can go on.
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { bootHarnessApp, makeFakeHost, newSession, openApproval, runEvents, startTurn, waitFor, waitRun } from "./harness-helpers.ts";
import { withTempHome } from "./helpers.ts";

const launches = async (log: string): Promise<number> => (await readFile(log, "utf8")).split("\n").filter((l) => l.includes("acp")).length;

describe("J-HARNESS-restart", () => {
  test("an answer given after a restart reports that the step did not run, and the session goes on", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const first = await bootHarnessApp(home, host);
      const { sessionId, workspaceId } = await newSession(first.app, first.client, host.workspace);
      await first.client.invoke("session.harness.bind", { sessionId, harnessId: "opencode", permissionMode: "ask" } as never);
      const runId = await startTurn(first.client, sessionId, workspaceId, "please ask then edit hello.txt");
      const approval = await openApproval(first.app, runId);
      await waitRun(first.app, runId, ["waiting"]);
      const before = await launches(host.log);
      await first.app.stop();

      const { app, client } = await bootHarnessApp(home, host);
      try {
        expect((await waitRun(app, runId, ["waiting"])).status).toBe("waiting");
        await app.runtime.service.resolveContinuation(LOCAL_OPERATOR, { continuationId: approval.id, action: "resume", input: { approved: true }, idempotencyKey: randomUUID() });
        expect((await waitRun(app, runId)).status).toBe("failed");
        const events = await runEvents(app, runId);
        const failed = events.find((e) => e.eventType === "turn.failed")!.payload as { code: string; message: string };
        expect(failed.code).toBe("SESSION_LOST");
        expect(failed.message).toContain("did not run");
        expect(events.filter((e) => e.eventType === "tool.call.failed")).toHaveLength(1);
        expect(events.some((e) => e.eventType === "tool.call.completed")).toBe(false);
        expect(await launches(host.log)).toBe(before);

        const next = await startTurn(client, sessionId, workspaceId, "edit hello.txt");
        expect((await waitRun(app, next)).status).toBe("completed");
      } finally {
        await app.stop();
      }
    });
  }, 40000);

  test("a restart while the CLI works does not start the turn a second time", async () => {
    const host = await makeFakeHost();
    await withTempHome(async (home) => {
      const first = await bootHarnessApp(home, host);
      const { sessionId, workspaceId } = await newSession(first.app, first.client, host.workspace);
      await first.client.invoke("session.harness.bind", { sessionId, harnessId: "opencode", permissionMode: "ask" } as never);
      const runId = await startTurn(first.client, sessionId, workspaceId, "hang");
      await waitFor(async () => { try { return (await readFile(join(host.workspace, "hang.pids"), "utf8")) || undefined; } catch { return undefined; } });
      const before = await launches(host.log);
      await first.app.stop();

      const { app } = await bootHarnessApp(home, host);
      try {
        const run = await waitRun(app, runId, ["failed", "cancelled", "waiting", "completed"]);

        expect(await launches(host.log)).toBe(before);
        expect(run.status).not.toBe("completed");
      } finally {
        await app.stop();
      }
    });
  }, 40000);
});
