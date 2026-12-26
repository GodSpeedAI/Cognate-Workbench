import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { createRuntime } from "@godspeedai/cognate-runtime-bun";
import { ServiceError, type AgentDefinition } from "@godspeedai/cognate-runtime-api";
import { expect, test } from "bun:test";
import { agentCognitiveAgent, COGNITIVE_EVENT_TYPES } from "../src/agents/agentCognitive.ts";
import { agentConfigAgent, SESSION_EVENTS } from "../src/agents/agentConfig.ts";
import { configurationEffectKeys } from "../src/experts/admission.ts";
import { PROJECTION_REGISTRY } from "../src/server.ts";
import { WORKBENCH_EVENTS } from "../src/workbench/types.ts";
import { NotSaved, NotShownYet, recordFact, SavedInDoubt, VIEWS, viewsOf } from "../src/workbench/record.ts";

const SYSTEM_CALLER = { tenant: "local", actor: { id: "system", kind: "system" } } as const;

test("every kind of event says which views show it, and every one of them exists", async () => {
  const source = await Bun.file(new URL("../src/agents/agentConfig.ts", import.meta.url)).text(), kinds = [...source.matchAll(/case "([a-z.]+)"/gi)].map((m) => m[1]!).filter((k) => !k.endsWith(".recorded"));
  expect(kinds.length).toBeGreaterThan(10);
  for (const type of [...WORKBENCH_EVENTS, ...SESSION_EVENTS, ...COGNITIVE_EVENT_TYPES, ...kinds]) expect([type, VIEWS.some(([start]) => type.startsWith(start))]).toEqual([type, true]);
  const there = new Set(PROJECTION_REGISTRY.map((p) => p.projection.name));
  for (const view of viewsOf(VIEWS.map(([start]) => start))) expect([view, there.has(view)]).toEqual([view, true]);
});

test("with an agent at work in the only slot, what is written down can be read back at once, also by the agent's own run", async () => {
  let free!: () => void; const gate = new Promise<void>((go) => { free = go; }), took: number[] = [];
  const views: unknown[] = [];
  const write = async () => {
    const id = randomUUID(), at = performance.now();
    await recordFact(runtime.service, SYSTEM_CALLER, { kind: "session.created", sessionId: id, workspaceId: "w", title: "One" }, { correlationId: `session:${id}` });
    await recordFact(runtime.service, SYSTEM_CALLER, { kind: "session.renamed", sessionId: id, title: "Two" }, { correlationId: `session:${id}` });
    took.push(performance.now() - at);
    views.push(((await runtime.service.readProjection(SYSTEM_CALLER, { name: "sessions" })).rows.find((r) => r.key === id)?.value as { title?: string } | undefined)?.title);
  };
  const worker: AgentDefinition = { id: "agent.worker", version: "1.0.0", async run(input, ctx) { return ctx.step("work", async () => { await write(); await gate; return input; }); } };
  const runtime = await createRuntime({
    store: ":memory:", agents: [agentConfigAgent, worker], policy: { authorize: () => ({ allow: true, policyId: "t", reason: "ok" }) } as never,
    actions: { authorize: () => ({ allow: true }) } as never, projections: [...PROJECTION_REGISTRY],
    execution: { maxConcurrentRuns: 1, recorders: ["agent.config"], resourceKeys: async (run) => run.agent === "agent.worker" ? ["workbench:workspace:w"] : configurationEffectKeys(runtime.service, run.tenant, run.input) },
  });
  try {
    const { runId } = await runtime.service.startRun(SYSTEM_CALLER, { agent: "agent.worker", input: {}, idempotencyKey: "w" });
    for (let i = 0; i < 200 && !views.length; i++) await Bun.sleep(10);
    for (let i = 0; i < 5; i++) await write();
    expect(views).toEqual(Array(6).fill("Two")); expect((await runtime.service.getRun(SYSTEM_CALLER, { runId })).status).toBe("running");
    expect(Math.max(...took)).toBeLessThan(2_000);
    // What cannot be written down says so, and does not count as done.
    await expect(recordFact(runtime.service, SYSTEM_CALLER, { kind: "workbench.recorded", events: [{ type: "workbench.nonsense", payload: {} }] })).rejects.toThrow("This was not saved");
    // What someone at work really holds is called off, says so, and is not written later either, when it is free again.
    const added = () => recordFact(runtime.service, SYSTEM_CALLER, { kind: "workspace.added", workspaceId: "w", title: "W", root: tmpdir(), executionWorldId: "world.local" });
    const shown = async () => (await runtime.service.readProjection(SYSTEM_CALLER, { name: "workspaces" })).rows.some((r) => r.key.endsWith("record/w"));
    await expect(added()).rejects.toThrow("This was not saved, because something at work still holds it");
    free(); for (let i = 0; i < 500 && (await runtime.service.getRun(SYSTEM_CALLER, { runId })).status === "running"; i++) await Bun.sleep(10);
    await Bun.sleep(300);
    const tries = (await runtime.service.listRuns(SYSTEM_CALLER, { agent: "agent.config" })).filter((r) => (r.input as { kind?: string }).kind === "workspace.added");
    expect(tries.map((r) => r.status)).toEqual(["cancelled"]); expect(await shown()).toBe(false);
    for (const { runId: id } of tries) for await (const e of runtime.service.events(SYSTEM_CALLER, { runId: id })) expect(e.eventType).not.toStartWith("workspace.");
    await added(); expect(await shown()).toBe(true);
  } finally { free(); await runtime.close(); }
}, 30_000);

test("only what writes things down may run outside the limit", async () => {
  const server = await Bun.file(new URL("../src/server.ts", import.meta.url)).text();
  expect(server.match(/recorders: \[(.*?)\]/)?.[1]).toBe("AGENT_CONFIG, AGENT_COGNITIVE");
  // The runtime refuses them steps, capabilities, remote offers and waiting. What is left is to write down what they are given.
  for (const agent of [agentConfigAgent, agentCognitiveAgent]) {
    expect(agent.records).toBe(true);
    expect([...new Set([...agent.run.toString().matchAll(/\bctx\.(\w+)/g)].map((m) => m[1]))].filter((what) => what !== "actor")).toEqual(["emit"]);
    expect(agent.run.toString()).not.toMatch(/\b(fetch|spawn|writeFile|readFile|import)\s*\(/);
  }
});

test("what is said about a recording is never more than is certain", async () => {
  type Way = { status: string; wrote?: boolean; unread?: boolean; stuck?: boolean; quicker?: boolean; view?: { position: number; status: string }; lost?: number; refused?: boolean; dead?: number; key?: string };
  const say = async (way: Way) => {
    const asked: unknown[] = []; let status = way.status;
    const service = {
      startRun: async (_caller: unknown, request: { idempotencyKey: string }) => { asked.push(request.idempotencyKey); if (asked.length <= (way.lost ?? 0)) throw way.refused ? new ServiceError("invalid_argument", "no") : new Error("the answer got lost"); return { runId: "r" }; }, getRun: async () => ({ status: asked.length <= (way.dead ?? 0) ? "failed" : status }),
      cancelRun: async () => { if (way.stuck) throw new Error("the store is busy"); status = way.quicker ? "completed" : "cancelled"; },
      events: async function* () { if (way.unread) throw new Error("no answer"); yield { position: 1, eventType: "run.started", occurredAt: new Date(Date.now() - (asked.length <= (way.dead ?? 0) ? 60_000 : 0)).toISOString() }; if (way.wrote && asked.length > (way.dead ?? 0)) yield { position: 2, eventType: "workspace.selected" }; },
      readProjection: async () => ({ rows: [], checkpoint: way.view ?? { position: 2, status: "active" } }),
    };
    const error = await recordFact(service as never, SYSTEM_CALLER, { kind: "workspace.selected", workspaceId: "w" }, way.key ? { key: way.key } : {}).then(() => undefined, (e: Error) => e);
    return [error?.constructor, asked.length, new Set(asked).size] as const;
  };
  expect(await say({ status: "completed", wrote: true })).toEqual([undefined, 1, 1]);
  expect(await say({ status: "failed" })).toEqual([NotSaved, 1, 1]);
  // It stopped halfway, or nobody can tell.
  expect(await say({ status: "failed", wrote: true })).toEqual([SavedInDoubt, 1, 1]);
  expect(await say({ status: "failed", unread: true })).toEqual([SavedInDoubt, 1, 1]);
  // A view that has stopped still answers with what it had before.
  expect(await say({ status: "completed", wrote: true, view: { position: 1, status: "error" } })).toEqual([NotShownYet, 1, 1]);
  expect(await say({ status: "completed", wrote: true, view: { position: 2, status: "error" } })).toEqual([undefined, 1, 1]);
  // Calling it off did not work either.
  expect(await say({ status: "running", stuck: true })).toEqual([SavedInDoubt, 1, 1]);
  // It was called off, before it wrote anything, after it did, or too late.
  expect(await say({ status: "running" })).toEqual([NotSaved, 1, 1]);
  expect(await say({ status: "running", wrote: true })).toEqual([SavedInDoubt, 1, 1]);
  expect(await say({ status: "running", wrote: true, quicker: true })).toEqual([undefined, 1, 1]);
  // Under a key of its own, a try that came to nothing is passed over. One that may have written something is not.
  expect(await say({ status: "completed", wrote: true, dead: 2, key: "k" })).toEqual([undefined, 3, 3]);
  expect(await say({ status: "failed", wrote: true, key: "k" })).toEqual([SavedInDoubt, 1, 1]);
  // However many came to nothing before, one more is made, and only one.
  expect(await say({ status: "completed", wrote: true, dead: 40, key: "k" })).toEqual([undefined, 41, 41]);
  expect(await say({ status: "failed", dead: 40, key: "k" })).toEqual([NotSaved, 41, 41]);
  // The answer to the request got lost. The same request is sent once more, and never a second one.
  expect(await say({ status: "completed", wrote: true, lost: 1 })).toEqual([undefined, 2, 1]);
  expect(await say({ status: "completed", wrote: true, lost: 2 })).toEqual([SavedInDoubt, 2, 1]);
  expect(await say({ status: "completed", lost: 1, refused: true })).toEqual([ServiceError, 1, 1]);
}, 40_000);
