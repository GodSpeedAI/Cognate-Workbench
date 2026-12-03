import { expect, test } from "bun:test";
import { RLM_CAPABILITIES } from "@godspeedai/cognate-runtime-api";
import { createRlmRegistry } from "@godspeedai/cognate-runtime-bun";
import { EGRESS_PROTOCOL_VERSION, governedRlmComponent } from "../src/capabilities/rlmGoverned.ts";
import { reserveEgressCall } from "../src/experts/billing.ts";

const prices = { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 1_000_000 };
const route = { providerId: "p", baseURL: "https://example.test/v1", protocol: "openai-compatible", model: "m" };
const budget = { maxCostUsd: 3, prices, contextTokens: 1000, maxOutputTokens: 10 };
const root = { id: "root", attempt: 1, parentId: null, parentAttempt: null, conversationId: "conversation", depth: 0, teamId: null, execution: { assignmentId: "root", conversationId: "conversation", tools: ["read"], rlm: { providerId: "p" }, budget, route } };
const child = { ...root, id: "child", parentId: "root", parentAttempt: 1, depth: 1, execution: { ...root.execution, assignmentId: "child" } };

test("different governed assignment runs bind admissions to one durable root cap", async () => {
  let state: unknown; let version = 0;
  const service = {
    async *events() {},
    async getRun() { return { startedBy: "agent" }; },
    async readSharedState() { return { version, state: structuredClone(state) }; },
    async updateSharedState(_c: unknown, input: { update: { snapshot: unknown } }) { state = structuredClone(input.update.snapshot); version++; },
  };
  const assignments: Record<string, any> = { root, child };
  const experts = { service, caller: () => ({ tenant: "tenant", actor: { id: "host", kind: "system" } }), invocation: async (ctx: { runId: string }) => ctx.runId === "run-root" ? root : child, state: async () => ({ assignments, teams: {} }) };
  const registry = createRlmRegistry();
  registry.register({ provider: { id: "p", probe: async () => ({}) } as never, label: "p", portGovernance: { world: "contained-streaming", reach: { network: "host-mediated" }, egress: { via: "unix-socket" } } as never, egressProtocol: EGRESS_PROTOCOL_VERSION } as never);
  const admissions: any[] = [];
  const handlers = new Map<string, any>();
  const base = { id: "rlm", provides: [{ id: RLM_CAPABILITIES.invoke, version: "1" }], activate(fiber: any) { fiber.provide(this.provides[0], async () => ({ invocationId: "child", runId: "child", status: "running" })); } };
  await governedRlmComponent({ base: base as never, registry, containedPort: true, getExperts: () => experts as never, operator: { id: "operator", kind: "user" }, operatorTenant: "tenant", onAdmit: admission => { admissions.push(admission); return () => {}; } }).activate({ provide: (c: any, h: any) => handlers.set(c.id, h) } as never);
  const invoke = handlers.get(RLM_CAPABILITIES.invoke);
  for (const runId of ["run-root", "run-child"]) await invoke({ requestId: "one", task: { purpose: "test" }, budget: { limit: 3 } }, { runId, tenant: "tenant", actor: { id: "agent", kind: "agent" } });
  expect(admissions[0].egress.operation).not.toBe(admissions[1].egress.operation);
  expect(admissions[0].egress.root.key).toBe(admissions[1].egress.root.key);
  expect(admissions[0].egress.root.lineage).not.toBe(admissions[1].egress.root.lineage);
  const caller = { tenant: "tenant", actor: { id: "host", kind: "system" } } as never;
  const requests = admissions.map((a, index) => ({ id: `rlm-egress:${a.egress.operation}:one`, operation: a.egress.operation, lineage: a.egress.root.lineage, root: { key: a.egress.root.key, limitUsd: a.egress.root.limitUsd, maxRequests: 4, maxTotalBytes: 1000 }, runId: `child-run-${index}`, limitUsd: a.egress.limitUsd, profileDigest: `sha256:${"a".repeat(64)}`, decisionRef: "01ARZ3NDEKTSV4RRFFQ69G5FAV", destination: "https://example.test/v1/chat/completions", bodyDigest: `sha256:${"b".repeat(64)}`, model: "m", prices, inputTokens: 1, reservedOutputTokens: 1, requestBytes: 10, maxRequests: 4, maxTotalBytes: 1000 }));
  await reserveEgressCall(service as never, caller, requests[0]!);
  await expect(reserveEgressCall(service as never, caller, requests[1]!)).rejects.toThrow("root reservation exhausted");
  for (const corrupt of [
    { ...child, parentAttempt: 2 },
    { ...child, parentId: "missing" },
    { ...child, parentId: "child", parentAttempt: 1 },
    { ...child, conversationId: "other" },
  ]) {
    assignments.child = corrupt;
    await expect(invoke({ requestId: "bad", task: { purpose: "test" }, budget: { limit: 1 } }, { runId: "run-child", tenant: "tenant", actor: { id: "agent", kind: "agent" } })).rejects.toThrow();
  }
});

test("host-mediated egress providers require explicit compatible egressProtocol before launch", async () => {
  const { EGRESS_PROTOCOL_VERSION, providerRefusal } = await import("../src/capabilities/rlmGoverned.ts");
  const probe = { capabilities: { maxDepth: 2, contextDecomposition: true, providerInternalSubagents: false, streaming: true, isolation: "process", resultDelivery: "return", cancellation: "process", paymentMetering: "unreported" }, toolPolicy: "contained", executable: { version: "1", sha256: "a".repeat(64) } } as const;
  const legacy = { provider: { id: "legacy", probe: async () => probe } as never, label: "legacy", portGovernance: { world: "contained-streaming", reach: { filesystem: "workspace-ro", network: "host-mediated", process: "group-kill", lifetime: "parent-death" }, evidence: "process-ledger", egress: { via: "unix-socket", destinations: ["https://example.test/v1"] } } as const };
  expect(providerRefusal(legacy, probe, true)?.code).toBe("rlm-egress-uncontrolled");
  expect(providerRefusal({ ...legacy, egressProtocol: "socket-path-v0" } as never, probe, true)?.code).toBe("rlm-egress-uncontrolled");
  expect(providerRefusal({ ...legacy, egressProtocol: EGRESS_PROTOCOL_VERSION } as never, probe, true)).toBeUndefined();
});
