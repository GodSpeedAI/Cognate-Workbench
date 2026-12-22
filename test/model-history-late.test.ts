// A subagent that finishes after the history was summarised must still be heard of.
import { expect, test } from "bun:test";
import type { RuntimeService } from "@godspeedai/cognate-runtime-api";
import { modelHistory } from "../src/capabilities/modelHistory.ts";

test("a result that arrives after a compaction is in the next history", async () => {
  const run = (runId: string, message: string) => ({ runId, agent: "agent.coding", status: "completed", input: { message }, output: { text: `${runId} done` } });
  const events: Record<string, unknown[]> = {
    r1: [{ eventType: "run.started", payload: {}, recordedAt: "2026-01-01T00:00:00.000Z" }],
    r2: [
      { eventType: "run.started", payload: {}, recordedAt: "2026-01-01T00:00:02.000Z" },
      { eventType: "agent.context.compacted", payload: { messages: [{ role: "user", content: "SUMMARY" }] }, recordedAt: "2026-01-01T00:00:03.000Z" },
    ],
    r3: [{ eventType: "run.started", payload: {}, recordedAt: "2026-01-01T00:00:06.000Z" }],
  };
  const service = {
    listRuns: async () => [run("r1", "delegate"), run("r2", "/compact"), run("r3", "again")],
    readProjection: async () => ({ rows: [
      { key: "r1/c1", value: { title: "late", status: "completed", output: "LATE-RESULT", completedAt: "2026-01-01T00:00:05.000Z" } },
      { key: "r1/c0", value: { title: "early", status: "completed", output: "EARLY-RESULT", completedAt: "2026-01-01T00:00:01.000Z" } },
    ] }),
    async *events(_caller: unknown, { runId }: { runId: string }) { yield* events[runId]!; },
  } as unknown as RuntimeService;
  const text = (await modelHistory(service, { actor: { id: "u", kind: "user" }, tenant: "local" }, { sessionId: "s" })).map((m) => m.content).join("\n");
  expect(text).toContain("SUMMARY");
  expect(text.split("LATE-RESULT")).toHaveLength(2);
  // What the summary had already read is not told twice.
  expect(text).not.toContain("EARLY-RESULT");
});
