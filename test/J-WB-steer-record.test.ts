// One record per steered instruction decides whether it is given: claimed by one run, taken up once that run's model has
// answered, whatever tab, run or route offers it again.
import { LOCAL_OPERATOR } from "../src/server.ts";
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { allEvents, bootApp, bootAimock, inv, seed, waitForCompletion, withTempHome } from "./wb-helpers.ts";
import type { SteerRecord } from "../src/workbench/steerRecords.ts";

/** A model that answers when told to. It counts the requests that carry each instruction. */
function heldModel() {
  const requests: string[] = [];
  let gate = Promise.resolve();
  let open = () => {};
  let script: (call: number) => "tool" | "answer" = () => "answer";
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (request.method !== "POST") return Response.json({ data: [{ id: "scripted" }] });
      const messages = ((await request.json()) as { messages: { role: string; content?: string }[] }).messages;
      requests.push(JSON.stringify(messages.filter((m) => m.role === "user").at(-1)?.content ?? ""));
      const call = requests.length;
      await gate;
      const tool = script(call) === "tool";
      const delta = tool ? { tool_calls: [{ index: 0, id: `t${call}`, type: "function", function: { name: "todo_write", arguments: JSON.stringify({ todos: [{ content: "x", status: "pending" }] }) } }] } : { content: "Done." };
      const chunk = (d: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`;
      return new Response(`${chunk(delta, null)}${chunk({}, tool ? "tool_calls" : "stop")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return {
    port: server.port!,
    requests,
    carrying: (words: string) => requests.filter((content) => content.includes(words)).length,
    hold: () => { gate = new Promise((done) => (open = done)); },
    release: () => open(),
    script: (next: typeof script) => { script = next; },
    stop: () => server.stop(true),
  };
}

const until = async (condition: () => boolean) => {
  for (const end = Date.now() + 20_000; !condition(); await Bun.sleep(20)) if (Date.now() > end) throw new Error("timed out");
};

type Context = { -readonly [K in keyof Awaited<ReturnType<typeof bootApp>>]: Awaited<ReturnType<typeof bootApp>>[K] } & { model: ReturnType<typeof heldModel>; home: string; workspaceId: string };

async function withRecords(run: (context: Context) => Promise<void>) {
  await withTempHome(async (home) => {
    const model = heldModel();
    const booted = await bootApp(home);
    try {
      const { workspaceId } = await seed(booted.client, home, model.port);
      await run({ ...booted, model, home, workspaceId });
    } finally {
      model.release();
      await booted.app.stop();
      model.stop();
    }
  });
}

const turn = ({ client, workspaceId }: Context, sessionId: string, message: string, steerId?: string) =>
  client.startRun("agent.coding", { sessionId, workspaceId, message, ...(steerId ? { steerId } : {}) } as never, { idempotencyKey: randomUUID(), correlationId: `session:${sessionId}` });

const records = async ({ client }: Context, sessionId: string) => ((await inv(client, "steer.list", { sessionId })) as unknown as { records: SteerRecord[] }).records;
const states = async (context: Context, sessionId: string) => (await records(context, sessionId)).map((r) => [r.text, r.state]);

/** A run that is waiting for its first answer. */
async function running(context: Context, sessionId: string, message = "begin") {
  context.model.hold();
  const before = context.model.requests.length;
  const run = await turn(context, sessionId, message);
  await until(() => context.model.requests.length > before);
  return run;
}

describe("J-WB-steer-record", () => {
  test("a steer into a running turn reaches its next step once, and is then recorded as taken up", async () => {
    await withRecords(async (context) => {
      const { client, model, app } = context;
      const sessionId = randomUUID();
      const run = await running(context, sessionId);
      const id = randomUUID();
      await inv(client, "steer.put", { sessionId, id, text: "use Howdy", into: run.runId });
      expect(await states(context, sessionId)).toEqual([["use Howdy", "waiting"]]);
      model.release();
      await waitForCompletion(app, run.runId);
      expect(model.carrying("use Howdy")).toBe(1);
      expect(await states(context, sessionId)).toEqual([["use Howdy", "taken"]]);
      expect((await allEvents(app)).filter((e) => e.eventType === "workbench.steer.consumed")).toHaveLength(1);
    });
  }, 60_000);

  test("sent again the moment its run ends, a taken steer is not given twice", async () => {
    await withRecords(async (context) => {
      const { client, model, app } = context;
      const sessionId = randomUUID();
      const run = await running(context, sessionId);
      const id = randomUUID();
      await inv(client, "steer.put", { sessionId, id, text: "once only", into: run.runId });
      model.release();
      await waitForCompletion(app, run.runId);
      // Nothing is waited for between the run's end and these: the decision reads the record and the run, nothing folded.
      await inv(client, "steer.resend", { sessionId, id });
      const again = await turn(context, sessionId, "once only", id);
      expect((await waitForCompletion(app, again.runId)).output).toMatchObject({ text: expect.stringContaining("was not given to the agent") });
      expect(model.carrying("once only")).toBe(1);
    });
  }, 60_000);

  test("the same id used in another session is another instruction", async () => {
    await withRecords(async (context) => {
      const { client, model, app } = context;
      const [a, b] = [randomUUID(), randomUUID()];
      const run = await running(context, a);
      const id = randomUUID();
      await inv(client, "steer.put", { sessionId: a, id, text: "for A", into: run.runId });
      model.release();
      await waitForCompletion(app, run.runId);
      const other = await turn(context, b, "for B", id);
      await waitForCompletion(app, other.runId);
      expect(model.carrying("for B")).toBe(1);
      expect(await states(context, a)).toEqual([["for A", "taken"]]);
      expect(await states(context, b)).toEqual([["for B", "taken"]]);
    });
  }, 60_000);

  test("steered again by hand after a turn carried it, it loses the claim", async () => {
    await withRecords(async (context) => {
      const { client, model, app } = context;
      const sessionId = randomUUID();
      const id = randomUUID();
      await inv(client, "steer.put", { sessionId, id, text: "carried words" });
      const first = await turn(context, sessionId, "carried words", id);
      await waitForCompletion(app, first.runId);
      const later = await running(context, sessionId, "later turn");
      await inv(client, "steer.resend", { sessionId, id, into: later.runId });
      // The other route an instruction can come by: written into the run's shared state.
      await client.updateState(later.runId, { patch: [{ op: "add", path: "/steer", value: [{ id, text: "carried words" }] }] } as never);
      model.release();
      await waitForCompletion(app, later.runId);
      expect(model.requests.filter((r) => r.includes("[user steering]"))).toEqual([]);
      expect(model.carrying("carried words")).toBe(1);
    });
  }, 60_000);

  test("a workspace is not removed while an agent works in it", async () => {
    await withRecords(async (context) => {
      const { client, model, app } = context;
      model.hold();
      const run = await turn(context, randomUUID(), "work on");
      await until(() => model.requests.length === 1);
      const { workspaceId } = (await app.runtime.service.getRun(LOCAL_OPERATOR, { runId: run.runId })).input as { workspaceId: string };
      await expect(inv(client, "workspace.delete", { workspaceId })).rejects.toThrow("still working or waiting");
      model.release();
      await waitForCompletion(app, run.runId);
      await inv(client, "workspace.delete", { workspaceId });
    });
  }, 60_000);

  test("a steer that arrives while the last step answers in words goes back to the person", async () => {
    await withRecords(async (context) => {
      const { client, model, app } = context;
      const sessionId = randomUUID();
      await inv(client, "settings.changeToolBudget", { maxToolSteps: 2 });
      model.script((call) => (call === 1 ? "tool" : "answer"));
      const run = await turn(context, sessionId, "two steps");
      await until(() => model.requests.length === 1);
      model.hold();
      await until(() => model.requests.length === 2);
      await inv(client, "steer.put", { sessionId, id: randomUUID(), text: "last moment", into: run.runId });
      model.release();
      await waitForCompletion(app, run.runId);
      expect(model.carrying("last moment")).toBe(0);
      expect(await states(context, sessionId)).toEqual([["last moment", "returned"]]);
    });
  }, 60_000);

  test("a steer read at the last step stays with the person, and a later turn gives it once", async () => {
    await withRecords(async (context) => {
      const { client, model, app } = context;
      const sessionId = randomUUID();
      // The turn's budget is two steps, and both are used: its closing request is under way, and no step is left to carry what arrives then.
      await inv(client, "settings.changeToolBudget", { maxToolSteps: 2 });
      model.script((call) => (call < 3 ? "tool" : "answer"));
      const run = await turn(context, sessionId, "loop");
      await until(() => model.requests.length === 2);
      model.hold();
      await until(() => model.requests.length === 3);
      const id = randomUUID();
      await inv(client, "steer.put", { sessionId, id, text: "late words", into: run.runId });
      model.release();
      await waitForCompletion(app, run.runId);
      expect(model.carrying("late words")).toBe(0);
      expect(await states(context, sessionId)).toEqual([["late words", "returned"]]);
      model.script(() => "answer");
      const next = await turn(context, sessionId, "late words", id);
      await waitForCompletion(app, next.runId);
      expect(model.carrying("late words")).toBe(1);
      expect(await states(context, sessionId)).toEqual([["late words", "taken"]]);
    });
  }, 60_000);

  test("after a restart the record still says what happened", async () => {
    await withRecords(async (context) => {
      const { client, model, app, home } = context;
      const sessionId = randomUUID();
      const run = await running(context, sessionId);
      const [kept, gone] = [randomUUID(), randomUUID()];
      await inv(client, "steer.put", { sessionId, id: kept, text: "not yet", into: "" });
      await inv(client, "steer.put", { sessionId, id: gone, text: "into the run", into: run.runId });
      model.release();
      await waitForCompletion(app, run.runId);
      await app.stop();
      const next = await bootApp(home);
      context.app = next.app;
      context.client = next.client;
      expect(await states(context, sessionId)).toEqual([["not yet", "returned"], ["into the run", "taken"]]);
      await next.app.stop();
    });
  }, 60_000);

  test("only the person may send, send again or withdraw", async () => {
    await withRecords(async ({ app }) => {
      const asRun = app.runtime.service.invoke({ actor: { id: "agent", kind: "agent" }, tenant: "local" }, { capability: "steer.put", input: { sessionId: "s", id: "i", text: "x" }, idempotencyKey: randomUUID() });
      await expect(asRun).rejects.toThrow();
    });
  }, 60_000);
});
