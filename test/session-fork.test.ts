// A fork goes on from a conversation without touching it: the page and the model both read the turns it took over.
import { describe, expect, test } from "bun:test";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { sessionRuns, turnsToFork } from "../src/capabilities/sessionRuns.ts";

const caller = { actor: "a", tenant: "local" } as unknown as Caller;
type Run = { runId: string; agent: string; status: string; correlationId: string; input: unknown };
const turn = (runId: string, session: string, status = "completed", agent = "agent.coding"): Run => ({ runId, agent, status, correlationId: `session:${session}`, input: { message: runId } });
const made = (session: string, forkedFrom?: unknown): Run => ({ runId: `made-${session}`, agent: "agent.config", status: "completed", correlationId: `session:${session}`, input: { kind: "session.created", sessionId: session, ...(forkedFrom ? { forkedFrom } : {}) } });
const over = (runs: Run[]) =>
  ({
    listRuns: async (_: Caller, q: { correlationId: string }) => runs.filter((r) => r.correlationId === q.correlationId),
    getRun: async (_: Caller, q: { runId: string }) => runs.find((r) => r.runId === q.runId)!,
  }) as unknown as RuntimeService;
const ids = async (service: RuntimeService, session: string) => (await sessionRuns(service, caller, session)).filter((r) => r.agent !== "agent.config").map((r) => r.runId);

describe("forking a conversation", () => {
  test("takes the ended turns, or those before one message, whichever agent ran them", async () => {
    const service = over([made("s"), turn("1", "s"), turn("2", "s", "failed", "agent.harness"), turn("3", "s"), turn("4", "s", "running")]);
    expect(await turnsToFork(service, caller, "s")).toEqual({ sessionId: "s", runIds: ["1", "2", "3"] });
    expect((await turnsToFork(service, caller, "s", "3")).runIds).toEqual(["1", "2"]);
    expect((await turnsToFork(service, caller, "s", "1")).runIds).toEqual([]);
    expect(turnsToFork(service, caller, "s", "elsewhere")).rejects.toThrow("not in the conversation");
  });

  test("later turns on either side stay on their side, and a fork can be forked", async () => {
    const service = over([
      turn("1", "s"), turn("2", "s"), turn("later", "s"),
      made("f", { sessionId: "s", runIds: ["1", "2"] }), turn("own", "f"),
      made("g", { sessionId: "f", runIds: ["1", "2", "own"] }),
    ]);
    expect(await ids(service, "s")).toEqual(["1", "2", "later"]);
    expect(await ids(service, "f")).toEqual(["1", "2", "own"]);
    expect((await turnsToFork(service, caller, "f")).runIds).toEqual(["1", "2", "own"]);
    expect((await turnsToFork(service, caller, "f", "2")).runIds).toEqual(["1"]);
    expect(await ids(service, "g")).toEqual(["1", "2", "own"]);
  });
});
