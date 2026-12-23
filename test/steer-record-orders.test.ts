// Every order of what can happen around one instruction, against its record: it is carried out at most once, and it never
// goes without a trace.
import { expect, test } from "bun:test";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import type { DurableStore } from "@godspeedai/cognate-events";
import { SteerRecords } from "../src/workbench/steerRecords.ts";

const EVENTS = ["steer", "stop", "end", "lost", "reload", "secondTab", "restart"] as const;
type Event = (typeof EVENTS)[number];

function* orders<T>(items: readonly T[]): Generator<T[]> {
  if (items.length === 0) { yield []; return; }
  for (let i = 0; i < items.length; i++) for (const rest of orders(items.toSpliced(i, 1))) yield [items[i]!, ...rest];
}

/** A run as the agent runs it: at each step it claims, then asks its model, and the answer is in its own events. */
async function append(store: DurableStore, runId: string, capability: string, result: unknown) {
  const streamId = `run:${runId}`;
  await store.commit({ appends: [{ streamId, expectedVersion: await store.streamVersion(streamId), events: [{ eventType: "run.invocation", schemaVersion: 1, occurredAt: new Date().toISOString(), tenant: "local", correlationId: "c", causationId: null, runId, scopeId: "s", payload: { input: {}, result } as never, metadata: { capability } as never }] }] });
}

async function play(order: readonly Event[], slowAnswer: boolean) {
  const store = createMemoryStore();
  const status = new Map<string, string>([["run-1", "running"]]);
  const runStatus = async (runId: string) => status.get(runId);
  let server = new SteerRecords(store, "local", runStatus);
  let answers = 0;
  let asked: { runId: string; carries: boolean } | undefined;
  let sent = false;
  const words = { id: "steer-1", text: "do it" };
  /** One step of a live run. With a slow answer the request stays out until the run's next step. */
  const step = async (runId: string, boundary: string, offered: (typeof words)[]) => {
    if (status.get(runId) !== "running") return;
    if (asked?.runId === runId) {
      await append(store, runId, "model.generate", {});
      if (asked.carries) answers++;
      asked = undefined;
    }
    const won = await server.claim("s", runId, boundary, offered);
    await append(store, runId, "steer.claim", { won });
    // A restart repeats the step: the same answer.
    expect(await new SteerRecords(store, "local", runStatus).claim("s", runId, boundary, offered)).toEqual(won);
    asked = { runId, carries: won.length > 0 };
    if (!slowAnswer) {
      await append(store, runId, "model.generate", {});
      if (asked.carries) answers++;
      asked = undefined;
    }
  };
  let steps = 0;
  let turns = 0;
  const startTurn = async () => {
    const runId = `turn-${++turns}`;
    status.set(runId, "running");
    await step(runId, "turn", [words]);
    await step(runId, "answer", []);
    status.set(runId, "completed");
  };
  for (const event of order) {
    if (event === "steer") { await server.put("s", words, "run-1"); sent = true; }
    else if (event === "lost") { if (sent) await server.put("s", { ...words, text: "do it, said again" }, "run-1"); }
    else if (event === "stop" || event === "end") {
      if (status.get("run-1") === "running") {
        if (event === "end") await step("run-1", `step:${steps++}`, []);
        if (event === "end") await step("run-1", `step:${steps++}`, []);
        status.set("run-1", event === "end" ? "completed" : "cancelled");
        asked = undefined;
      }
    } else if (event === "reload") {
      for (const record of await server.list("s")) if (record.state === "returned") await startTurn();
    } else if (event === "secondTab") {
      // It holds a copy from before and steers it by hand into whatever is running.
      if (sent) { await server.resend("s", words.id, "run-1"); await step("run-1", `step:${steps++}`, []); }
    } else if (event === "restart") server = new SteerRecords(store, "local", runStatus);

    const now = await server.list("s");
    expect(answers).toBeLessThanOrEqual(1);
    if (sent) {
      expect(now.map((r) => r.text)).toEqual(["do it"]);
      if (answers === 1) expect(now[0]!.state).toBe("taken");
      else expect(["waiting", "claimed", "returned", "unknown"]).toContain(now[0]!.state);
    }
  }
}

test("one instruction, every order of steer, Stop, end of run, lost answer, reload, second tab and restart", async () => {
  let played = 0;
  for (const order of orders(EVENTS)) {
    for (const slowAnswer of [false, true]) {
      try {
        await play(order, slowAnswer);
      } catch (error) {
        throw new Error(`${order.join(" > ")}${slowAnswer ? " (answers arrive late)" : ""}: ${String(error)}`);
      }
      played++;
    }
  }
  expect(played).toBe(10_080);
}, 120_000);

test("a steer that came back goes to no other agent than the one it was written for", async () => {
  const records = new SteerRecords(createMemoryStore(), "local", async () => "completed");
  await records.put("s", { id: "x", text: "for codex", writtenFor: "codex" }, "run-0");
  // Sent on into a run of the native agent: a step of that run does not take it either.
  await records.resend("s", "x", "run-9");
  expect(await records.claim("s", "run-9", "step:0", [])).toEqual([]);
  expect(await records.claim("s", "run-1", "turn", [{ id: "x", text: "for codex" }])).toEqual([]);
  expect(await records.claim("s", "run-2", "turn", [{ id: "x", text: "for codex", writtenFor: "codex" }])).toHaveLength(1);
});
