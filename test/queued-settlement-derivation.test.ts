import { expect, test } from "bun:test";
import { deriveQueuedSettlements } from "../src/capabilities/workspaceSettlement.ts";
import { computeCutoverPreflight } from "../src/workbench/cutoverPreflight.ts";

let position = 0;
const event = (eventType: string, runId: string, payload: unknown, metadata?: unknown, correlationId?: string) =>
  ({ position: position++, eventType, runId, payload, metadata, ...(correlationId ? { correlationId } : {}) }) as never;
const run = (runId: string, agent: string, capability: string, input: unknown, correlationId?: string) => [
  event("run.started", runId, { input }, { agent }, correlationId),
  event("run.invocation", runId, {}, { ok: true, capability, decision: { authority: { operationId: `op-${runId}`, worldRef: "w", decisionEnvelopeId: "e" } } }),
  event("run.completed", runId, {}),
];
const base = { workspaceId: "ws-1", worldKind: "linux-bubblewrap", dedicatedReceiptMode: false, writer: { mode: "legacy", epoch: 0 } } as const;

test("a queued Expert rlm.invoke operation blocks cutover until it has a final settlement", () => {
  const events = run("r-exp", "agent.expert", "rlm.invoke", { workspaceId: "ws-1" });
  const queued = deriveQueuedSettlements(events, new Map());
  expect(queued).toEqual([{ runId: "r-exp", operationId: "op-r-exp", workspaceId: "ws-1" }]);
  const out = computeCutoverPreflight({ ...base, queuedSettlements: queued });
  expect(out.hardBlockers).toContainEqual(expect.objectContaining({ kind: "queued_settlement", id: "op-r-exp" }));
  expect(out.eligible).toBe(false);
  // a final settlement record clears it; a non-final one does not
  const nonFinal = event("workbench.settlement.recorded", "sys", { operationId: "op-r-exp", final: false });
  expect(deriveQueuedSettlements([...events, nonFinal], new Map())).toHaveLength(1);
  const final = event("workbench.settlement.recorded", "sys", { operationId: "op-r-exp", final: true });
  expect(deriveQueuedSettlements([...events, final], new Map())).toEqual([]);
});

test("an Expert run's workspace resolves through its session correlation or input session, like the runs inventory", () => {
  const sessions = new Map([["s1", "ws-1"]]);
  expect(deriveQueuedSettlements(run("r-corr", "agent.expert", "rlm.invoke", {}, "session:s1"), sessions)[0]).toMatchObject({ workspaceId: "ws-1" });
  expect(deriveQueuedSettlements(run("r-sess", "agent.expert", "rlm.invoke", { sessionId: "s1" }), sessions)[0]).toMatchObject({ workspaceId: "ws-1" });
});

test("selection matches the orchestrator: other capabilities of an Expert run and other agents queue nothing", () => {
  for (const [agent, capability] of [["agent.expert", "tool.edit"], ["agent.cognitive", "rlm.invoke"], ["agent.coding", "model.generate"]] as const) {
    expect(deriveQueuedSettlements(run("r", agent, capability, { workspaceId: "ws-1" }), new Map()), `${agent} ${capability}`).toEqual([]);
  }
  expect(deriveQueuedSettlements(run("r", "agent.coding", "tool.edit", { workspaceId: "ws-1" }), new Map())).toHaveLength(1);
});
