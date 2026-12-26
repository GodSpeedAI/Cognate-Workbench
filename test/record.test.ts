import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { createRuntime } from "@godspeedai/cognate-runtime-bun";
import type { AgentDefinition } from "@godspeedai/cognate-runtime-api";
import { expect, test } from "bun:test";
import { COGNITIVE_EVENT_TYPES } from "../src/agents/agentCognitive.ts";
import { agentConfigAgent, SESSION_EVENTS } from "../src/agents/agentConfig.ts";
import { configurationEffectKeys } from "../src/experts/admission.ts";
import { PROJECTION_REGISTRY } from "../src/server.ts";
import { WORKBENCH_EVENTS } from "../src/workbench/types.ts";
import { recordFact, VIEWS, viewsOf } from "../src/workbench/record.ts";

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
    execution: { maxConcurrentRuns: 1, resourceKeys: async (run) => run.agent === "agent.worker" ? ["workbench:workspace:w"] : configurationEffectKeys(runtime.service, run.tenant, run.input) },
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
