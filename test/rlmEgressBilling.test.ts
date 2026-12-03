import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ServiceError, type Caller, type RuntimeService } from "@godspeedai/cognate-runtime-api";
import { reserveEgressCall, runInvocationInspector } from "../src/experts/billing.ts";

const caller = { actor: { id: "system", kind: "system" }, tenant: "test" } as Caller;
function service() {
  let version = 0;
  let state: unknown;
  return {
    async readSharedState() { return { version, state: structuredClone(state) }; },
    async updateSharedState(_caller: unknown, input: { expectedVersion: number; update: { snapshot: unknown } }) {
      if (input.expectedVersion !== version) throw new ServiceError("failed_precondition", "version moved");
      state = structuredClone(input.update.snapshot); version++;
    },
    async getRun() { return { status: "completed" }; },
    async *events() { yield { eventType: "run.invocation", metadata: { capability: "expert.model.generate" }, payload: { result: { usage: { inputTokens: 0, outputTokens: 0 } } } }; },
  } as unknown as RuntimeService;
}
const prices = { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 1_000_000 };
const request = (id: string, operation = "operation-a", lineage = "root") => ({
  id: `rlm-egress:${operation}:${id}`, operation, lineage, root: { key: `sha256:${createHash("sha256").update(operation).digest("hex")}`, limitUsd: 100, maxRequests: 100, maxTotalBytes: 10000 }, profileDigest: `sha256:${"a".repeat(64)}`, decisionRef: "01ARZ3NDEKTSV4RRFFQ69G5FAV", destination: "https://model.example/v1/chat/completions", bodyDigest: `sha256:${"b".repeat(64)}`, requestBytes: 10, maxRequests: 10, maxTotalBytes: 100, limitUsd: 3, runId: `run-${lineage}`, model: "approved", inputTokens: 1, reservedOutputTokens: 1, prices,
});

test("concurrent descendant requests share the admitted operation cap atomically", async () => {
  const s = service();
  const outcomes = await Promise.allSettled([
    reserveEgressCall(s, caller, request("one", "operation-a", "root")),
    reserveEgressCall(s, caller, request("two", "operation-a", "root/child")),
  ]);
  expect(outcomes.filter(x => x.status === "fulfilled")).toHaveLength(1);
  expect(outcomes.filter(x => x.status === "rejected")).toHaveLength(1);
  await expect(reserveEgressCall(s, caller, request("three", "operation-b"))).resolves.toBeDefined();
});

test("an interrupted call remains booked and cannot be reconciled from an unrelated model event", async () => {
  const s = service();
  const booked = await reserveEgressCall(s, caller, request("one"));
  expect((await runInvocationInspector(s, caller)(booked)).outcome).toBe("in-flight");
  await expect(reserveEgressCall(s, caller, request("two"))).rejects.toThrow();
});

test("a request cannot reset an operation's frozen prices or release uncertain spend", async () => {
  const s = service();
  await reserveEgressCall(s, caller, request("one"));
  await expect(reserveEgressCall(s, caller, { ...request("two"), prices: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } })).rejects.toThrow();
  const { releaseModelCall } = await import("../src/experts/billing.ts");
  await expect(releaseModelCall(s, caller, "rlm-egress:operation-a:one", "unproved")).rejects.toThrow();
});

test("rounding books fractional nanodollars conservatively and rejects unrepresentable limits", async () => {
  const s = service();
  const tiny = { ...request("tiny"), limitUsd: 0.000000001, inputTokens: 0, prices: { inputUsdPerMillion: 0, outputUsdPerMillion: 0.0001 } };
  const first = await reserveEgressCall(s, caller, tiny);
  expect(first.egress?.bookedNanodollars).toBe("1");
  await expect(reserveEgressCall(s, caller, { ...tiny, id: "rlm-egress:operation-a:tiny-2" })).rejects.toThrow();
  await expect(reserveEgressCall(s, caller, { ...request("overflow", "other"), limitUsd: Number.MAX_VALUE })).rejects.toThrow();
});

test("the existing global ceiling includes the rounded egress reservation", async () => {
  const s = service();
  await expect(reserveEgressCall(s, caller, request("one"), { globalUsd: 1 })).rejects.toThrow();
});


test("a reservation requires profile decision evidence and a namespaced host call identity", async () => {
  const s = service();
  await expect(reserveEgressCall(s, caller, { ...request("one"), decisionRef: "" })).rejects.toThrow();
  await expect(reserveEgressCall(s, caller, { ...request("one"), profileDigest: "bad" })).rejects.toThrow();
  await expect(reserveEgressCall(s, caller, { ...request("one"), id: "one" })).rejects.toThrow();
});


test("request and byte ceilings accumulate across concurrent descendants", async () => {
  const s = service();
  const req = { ...request("one"), limitUsd: 100, maxRequests: 2, maxTotalBytes: 15 };
  await reserveEgressCall(s, caller, req);
  await expect(reserveEgressCall(s, caller, { ...req, id: "rlm-egress:operation-a:two", lineage: "root/child" })).rejects.toThrow();
});


test("records a sanitized destination and digest while refusing route substitution", async () => {
  const s = service();
  const booked = await reserveEgressCall(s, caller, request("one"));
  expect(booked.egress).toMatchObject({ destination: "https://model.example/v1/chat/completions", bodyDigest: `sha256:${"b".repeat(64)}`, requestBytes: 10 });
  await expect(reserveEgressCall(s, caller, { ...request("two"), destination: "https://other.example/v1/chat/completions" })).rejects.toThrow();
  await expect(reserveEgressCall(s, caller, { ...request("three", "operation-b"), destination: "https://name:secret@example.com/" })).rejects.toThrow();
  await expect(reserveEgressCall(s, caller, { ...request("four", "operation-b"), destination: "http://remote.example/" })).rejects.toThrow();
});

test("ordinary billing remains available when conservative egress spend fits the global ceiling", async () => {
  const { reserveModelCall } = await import("../src/experts/billing.ts");
  const s = service();
  await reserveEgressCall(s, caller, request("uncertain"));
  const ordinary = await reserveModelCall(s, caller, { id: "ordinary", kind: "session-model", runId: "ordinary-run", assignmentId: null, attempt: null, sessionId: "session", model: "other", inputTokens: 1, reservedOutputTokens: 1, prices }, { globalUsd: 5 });
  expect(ordinary.status).toBe("reserved");
});

test("separately admitted descendant operations share the root spending fence", async () => {
  const s = service();
  const root = { key: `sha256:${"c".repeat(64)}`, limitUsd: 3, maxRequests: 10, maxTotalBytes: 100 };
  const first = { ...request("one", "op-root", "assignment-root:1"), root };
  const second = { ...request("two", "op-child", "assignment-child:1"), root };
  const results = await Promise.allSettled([reserveEgressCall(s, caller, first), reserveEgressCall(s, caller, second)]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
});

test("root request and byte caps are shared across operations and immutable", async () => {
  const base = { key: `sha256:${"d".repeat(64)}`, limitUsd: 100, maxRequests: 1, maxTotalBytes: 100 };
  const count = service();
  await reserveEgressCall(count, caller, { ...request("one", "op-one"), root: base });
  await expect(reserveEgressCall(count, caller, { ...request("two", "op-two"), root: base })).rejects.toThrow("root reservation exhausted");
  const bytes = service();
  const byteRoot = { ...base, maxRequests: 5, maxTotalBytes: 15 };
  await reserveEgressCall(bytes, caller, { ...request("one", "op-one"), root: byteRoot });
  await expect(reserveEgressCall(bytes, caller, { ...request("two", "op-two"), root: byteRoot })).rejects.toThrow("root reservation exhausted");
  await expect(reserveEgressCall(bytes, caller, { ...request("three", "op-three"), root: { ...byteRoot, maxTotalBytes: 100 } })).rejects.toThrow("root limits changed");
});

test("per-invocation cap still applies within a larger root cap", async () => {
  const s = service();
  const root = { key: `sha256:${"e".repeat(64)}`, limitUsd: 100, maxRequests: 10, maxTotalBytes: 1000 };
  await reserveEgressCall(s, caller, { ...request("one"), root });
  await expect(reserveEgressCall(s, caller, { ...request("two"), root })).rejects.toThrow("operation reservation exhausted");
});

test("egress settlement retries return the same conservative settlement", async () => {
  const { settleEgressCall } = await import("../src/experts/billing.ts");
  const s = service();
  const reserved = await reserveEgressCall(s, caller, request("settle"));
  const first = await settleEgressCall(s, caller, reserved.id);
  const retry = await settleEgressCall(s, caller, reserved.id);
  expect(retry).toEqual(first);
});

test("both reservation paths enforce one conservative nanodollar global ceiling", async () => {
  const { reserveModelCall } = await import("../src/experts/billing.ts");
  const tinyPrices = { inputUsdPerMillion: 0, outputUsdPerMillion: 0.0001 };
  const s = service();
  await reserveEgressCall(s, caller, { ...request("tiny"), inputTokens: 0, reservedOutputTokens: 1, prices: tinyPrices }, { globalUsd: 0.0000000015 });
  await expect(reserveModelCall(s, caller, { id: "ordinary-tiny", kind: "session-model", runId: "r", assignmentId: null, attempt: null, sessionId: "s", model: "m", inputTokens: 0, reservedOutputTokens: 1, prices: tinyPrices }, { globalUsd: 0.0000000015 })).rejects.toThrow();
});

test("billing readiness refuses null or malformed reservations", async () => {
  const { isBillingState } = await import("../src/experts/billing.ts");
  expect(isBillingState({ schema: 1, reservations: null })).toBe(false);
  expect(isBillingState({ schema: 1, reservations: { broken: null } })).toBe(false);
  expect(isBillingState({ schema: 1, reservations: {} })).toBe(true);
  const { reserveModelCall } = await import("../src/experts/billing.ts");
  const s = service();
  const ordinary = await reserveModelCall(s, caller, { id: "legacy", kind: "expert-model", runId: "r", assignmentId: "a", attempt: 1, sessionId: null, model: "m", inputTokens: 1, reservedOutputTokens: 1, prices }, undefined);
  expect(isBillingState({ schema: 1, reservations: { legacy: ordinary } })).toBe(true);
  expect(isBillingState({ schema: 1, reservations: { legacy: { ...ordinary, status: "settled", usage: { inputTokens: -1, outputTokens: 1, source: "provider" } } } })).toBe(false);
});

test("egress reservations carry sessionId and enforce sessionUsd with ordinary session spend", async () => {
  const { reserveModelCall } = await import("../src/experts/billing.ts");
  const s = service();
  await reserveModelCall(s, caller, { id: "sess-1", kind: "session-model", runId: "r", assignmentId: null, attempt: null, sessionId: "sess-a", model: "m", inputTokens: 1, reservedOutputTokens: 1, prices }, { sessionUsd: 2.5 });
  await expect(reserveEgressCall(s, caller, { ...request("egress-in-sess"), sessionId: "sess-a" }, { sessionUsd: 2.5 })).rejects.toThrow(/Session spending ceiling/);
  const other = await reserveEgressCall(s, caller, { ...request("egress-other-sess", "op-b"), sessionId: "sess-b" }, { sessionUsd: 2.5 });
  expect(other.sessionId).toBe("sess-b");
  await expect(reserveModelCall(s, caller, { id: "sess-b-2", kind: "session-model", runId: "r2", assignmentId: null, attempt: null, sessionId: "sess-b", model: "m", inputTokens: 1, reservedOutputTokens: 1, prices }, { sessionUsd: 2.5 })).rejects.toThrow(/Session spending ceiling/);
});
