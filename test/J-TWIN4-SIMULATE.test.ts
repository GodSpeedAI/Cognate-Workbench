// TWIN-4: a person, and a Team's model orchestrator through its own tool, simulate the same change. Everything the organization
// has on record is read whole immediately before and after each simulation, and so is every event the store took in between.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { progress } from "../src/experts/arrangement.ts";
import { stepsGiven } from "../src/experts/service.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { withExpertApp, waitForState, type ExpertTestApp, type FakeResponder } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { give, go, hear, loop, machine, machineHeld, start, terms, type Any } from "./standing-helpers.ts";

const call = (name: string, args: Any) => ({ message: { role: "assistant" as const, content: "" }, toolCalls: [{ id: crypto.randomUUID(), name, arguments: args as never }], finishReason: "tool_calls" as const, model: "m" });
const say = (content: string) => ({ message: { role: "assistant" as const, content }, toolCalls: [], finishReason: "stop" as const, model: "m" });

async function stored(app: ExpertTestApp) {
  const file = [...new Bun.Glob("**/*.{db,sqlite,sqlite3}").scanSync({ cwd: app.home, absolute: true, dot: true })];
  let events: { position: number; stream_id: string; event_type: string; run_id: string | null; correlation_id: string }[] = [];
  for (const path of file) {
    const db = new Database(path, { readonly: true });
    try {
      if (db.query("SELECT 1 FROM sqlite_master WHERE name = 'events'").get()) events = db.query("SELECT position, stream_id, event_type, run_id, correlation_id FROM events ORDER BY position").all() as typeof events;
    } finally { db.close(); }
  }
  // Every organization record there is: each institutions: thread the store has ever taken an event for, read whole.
  const threads = [...new Set(events.map((e) => e.correlation_id).filter((id) => id.startsWith("institutions:")))].sort();
  const records: Any = {};
  for (const threadId of threads) records[threadId] = (await app.app.runtime.service.readSharedState(LOCAL_OPERATOR, { threadId })) as Any;
  const experts = await app.state();
  return { events, records, experts };
}

test("TWIN-4: a person's and an orchestrator's simulation follow the model and the observed state, and change nothing live", async () => {
  let app!: ExpertTestApp, supposed!: Any;
  const agent: { before: Awaited<ReturnType<typeof stored>>; after: Awaited<ReturnType<typeof stored>>; result: Any; assignmentId: string; runId: string }[] = [];
  let pending: Omit<(typeof agent)[number], "after" | "result"> | undefined;
  const asked = new Set<string>();
  const responder: FakeResponder = async (_route, request) => {
    const names = (request.tools ?? []).map((t) => t.name), told = request.messages.filter((m: Any) => m.role === "tool");
    if (names.includes("team_delegate")) {
      const state = await app.state(), root = Object.values(state.assignments).find((a) => a.arrangement && ["queued", "running", "waiting"].includes(a.status))!;
      if (!asked.has(root.id) && names.includes("organization_overview")) {
        asked.add(root.id);
        pending = { before: await stored(app), assignmentId: root.id, runId: root.runId! };
        return call("organization_overview", { suppose: supposed });
      }
      if (pending) { agent.push({ ...pending, after: await stored(app), result: JSON.parse(String(told.at(-1)!.content)) }); pending = undefined; }
      const open = progress(root.arrangement!.plan, stepsGiven(state, root)).open[0];
      return open ? call("team_delegate", { expertId: open.expertId, purpose: "Do your step", acceptance: ["Done"] }) : say("The stage is finished.");
    }
    if (String(told.at(-1)?.content ?? "").includes('"ok":true')) return say("Returned.");
    return call("expert_return", { disposition: "result", output: "Looked at it.", ...(JSON.stringify(request).includes("You check that work") ? { verdict: "holds" } : {}) });
  };

  await withExpertApp(responder, async (testApp) => {
    app = testApp;
    await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
    const a = await start(app, "Askers", manifest([
      step("work", "Worker"), step("check", "Checker", { kind: "settlement", reviews: "work", after: ["work"], requires_person: false }),
    ], { namespace: "askers", world_ref: "world:askers@sha256:1", roles: [{ name: "Worker" }, { name: "Checker" }, { name: "Manager" }], policies: [{ name: "Keep the shelves full", modality: "Obligation" }] }),
    [holds("Worker", "expert", "Lin"), holds("Checker", "expert", "Lou"), holds("Manager", "person", "Mara", "", "operator")]);
    const b = await start(app, "Bay", machine("bay"), machineHeld), l = loop(app);
    await give(app, a, { title: "Ask", owner: "Manager", allows: ["organization.overview"], watches: [{ kind: "event", source: "shop", type: "ask.now" }] });
    await give(app, b, { title: "Bay duty", facts: {}, limits: { open: 5, perDay: 5, tokens: 100_000, payment: 0 } }, true);
    supposed = { institutionId: b, ...terms(app, { title: "What if", watches: [{ kind: "event", source: "what", type: "if" }] }) };

    const person = async () => {
      const before = await stored(app);
      const result = await go(app, "organization.overview", { suppose: supposed });
      return { before, after: await stored(app), result };
    };
    const orchestrate = async (eventId: string) => {
      const had = agent.length;
      await go(app, "mandate.observe", { source: "shop", type: "ask.now", eventId, facts: { shelf: "A" } });
      for (let i = 0; i < 20 && (await go(app, "institution.read", { institutionId: a })).cases.filter((c: Any) => c.status === "done").length <= had; i++) {
        await l.turn();
        await waitForState(app, (s) => Object.values(s.assignments).every((x) => !["queued", "running", "waiting"].includes(x.status)), "the stage to end", 30_000);
      }
      expect(agent.length).toBe(had + 1);
      return agent[had]!;
    };

    const person1 = await person(), agent1 = await orchestrate("ask-1");
    // The observed state of the team spoken of changes: one of its cases stops.
    await hear(app, "bay-1", { shelf: "B", stock: -1 });
    for (let i = 0; i < 10 && (await go(app, "institution.read", { institutionId: b })).cases[0]?.status !== "stopped"; i++) await l.turn();
    expect((await go(app, "institution.read", { institutionId: b })).cases[0].status).toBe("stopped");
    const person2 = await person(), agent2 = await orchestrate("ask-2");

    for (const [who, first, second] of [["person", person1, person2], ["orchestrator", agent1, agent2]] as const) {
      // Computed from the current model and observed state, and different when that state differs.
      for (const s of [first, second]) expect({ who, standing: s.result.supposed.standing }).toEqual({ who, standing: "hypothetical" });
      expect({ who, ...first.result.supposed.observedContext }).toMatchObject({ who, totalCases: 0, stoppedCases: 0 });
      expect({ who, ...second.result.supposed.observedContext }).toMatchObject({ who, totalCases: 1, stoppedCases: 1 });
      expect([who, first.result.supposed.consequences.elevatedStopRisk, second.result.supposed.consequences.elevatedStopRisk]).toEqual([who, false, true]);
    }

    // The live organization is unchanged: teams, duties, cases, positions and changes, each record compared whole.
    for (const sim of [person1, person2, agent1, agent2]) {
      const kinds = Object.keys(sim.before.records);
      for (const kind of ["institutions:record:", "institutions:mandate:", "institutions:duties:", "institutions:work"]) expect({ kind, read: kinds.some((k) => k.startsWith(kind)) }).toEqual({ kind, read: true });
      expect(sim.after.records).toEqual(sim.before.records);
      expect(sim.after.experts.teams).toEqual(sim.before.experts.teams);
      expect(sim.after.experts.experts).toEqual(sim.before.experts.experts);
    }
    // A person's simulation writes nothing at all.
    for (const sim of [person1, person2]) {
      expect(sim.after.experts).toEqual(sim.before.experts);
      expect(sim.after.events).toEqual(sim.before.events);
    }
    // The one thing that may change for an orchestrator is its own execution record: its run's events, its own assignment, and the
    // Experts' bookkeeping of that run (spend, receipts, audit). No organization record takes a write.
    for (const sim of [agent1, agent2]) {
      const added = sim.after.events.slice(sim.before.events.length);
      expect(added.length).toBeGreaterThan(0);
      expect(added.filter((e) => e.correlation_id.startsWith("institutions:"))).toEqual([]);
      expect(added.filter((e) => e.run_id !== sim.runId && !e.stream_id.includes(sim.runId) && !e.correlation_id.startsWith("experts:"))).toEqual([]);
      const others = (s: typeof sim.before) => Object.fromEntries(Object.entries(s.experts.assignments).filter(([id]) => id !== sim.assignmentId));
      expect(others(sim.after)).toEqual(others(sim.before));
    }
  }, { rawCoordinator: true });
}, 110_000);
