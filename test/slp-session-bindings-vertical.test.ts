// SLP vertical behavioural proof for `session-task-bindings` (both-checks):
//
//   1. A persisted agent claim (`agent.coding` emitting `session.task.bound` through the runtime's append seam)
//      is recorded as a claim and establishes NO binding row.
//   2. The legitimate writer (`agent.config`, the recording run every validated capability uses) still folds.
//   3. A direct store commit outside `append` carries no standing and establishes nothing.
//   4. Live fold, catch-up, retry, replay and rebuild agree on the same final rows.
//   5. Ungoverned behaviour is unchanged at the raw projection surface: `apply(event, state)` with no standing
//      argument folds exactly as before (Cognate slice 1 arity contract). The governed Workbench host never
//      runs ungoverned — admission refuses to start unless the runtime enforces (see slp-authority.test.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { AgentDefinition, Caller } from "@godspeedai/cognate-runtime-api";
import type { Json, NewEvent, StoredEvent } from "@godspeedai/cognate-events";
import { createRuntime, type Runtime } from "@godspeedai/cognate-runtime-bun";
import { ProjectionRunner } from "@godspeedai/cognate-projections";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import { buildActionPolicy, PROJECTION_REGISTRY, LOCAL_OPERATOR } from "../src/server.ts";
import { sessionTaskBindingsProjection } from "../src/projections/sessionTaskBindings.ts";

const operator: Caller = LOCAL_OPERATOR as Caller;
const registered = PROJECTION_REGISTRY.find((e) => e.projection.name === "session-task-bindings")!.projection;

interface BindingPayload { readonly sessionId: string; readonly workspaceId: string; readonly taskId: string | null }
const binder = (id: string): AgentDefinition => ({
  id,
  version: "1.0.0",
  async run(input, ctx) {
    const p = input as unknown as BindingPayload;
    await ctx.emit("session.task.bound", { sessionId: p.sessionId, workspaceId: p.workspaceId, taskId: p.taskId } as unknown as Json);
    return { ok: true };
  },
});

let runtime: Runtime | undefined;
afterEach(async () => { await runtime?.close(); runtime = undefined; });

const boot = async (enforce: boolean) => {
  runtime = await createRuntime({
    store: ":memory:",
    agents: [binder("agent.config"), binder("agent.coding")],
    policy: { authorize: () => ({ allow: true, policyId: "t", reason: "ok" }) } as never,
    actions: buildActionPolicy(),
    ...(enforce ? { eventAuthority: "enforce" as const } : {}),
    projections: [{ projection: registered, public: true }],
  });
  return runtime;
};

const waitUntil = async <T>(what: string, probe: () => Promise<T | undefined | false>): Promise<T> => {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

const rows = async (rt: Runtime): Promise<readonly { key: string; value: Json }[]> =>
  (await rt.service.readProjection(operator, { name: "session-task-bindings" })).rows as { key: string; value: Json }[];
const bindingFor = async (rt: Runtime, sessionId: string) =>
  (await rows(rt)).find((r) => (r.value as { sessionId?: string }).sessionId === sessionId)?.value as unknown as BindingPayload | undefined;
// Refusal counters are read from the store directly: their key does not start with `<tenant>/`, so the
// tenant-partitioned service read filters them out (by design — they are evidence, not tenant rows).
const refusalCount = async (rt: Runtime): Promise<number> =>
  ((await rt.store.listProjection("session-task-bindings")).find((r) => r.key === "provenance:refuse:local:session.task.bound")?.value as { count?: number } | undefined)?.count ?? 0;

async function runBinder(rt: Runtime, agent: string, payload: BindingPayload): Promise<void> {
  const { runId } = await rt.service.startRun(operator, {
    agent, input: payload as unknown as Json, idempotencyKey: randomUUID(),
    correlationId: `session:${payload.sessionId}`, scopeId: payload.sessionId,
  });
  await waitUntil(`run ${runId} completion`, async () => {
    const run = await rt.service.getRun(operator, { runId });
    return run.status === "completed" || run.status === "failed" || run.status === "cancelled" ? run : undefined;
  });
}

async function directCommit(rt: Runtime, payload: BindingPayload): Promise<void> {
  const batch: NewEvent[] = [{
    eventType: "session.task.bound", schemaVersion: 1, occurredAt: new Date().toISOString(), tenant: "local",
    correlationId: `session:${payload.sessionId}`, causationId: null, runId: null, scopeId: payload.sessionId,
    payload: payload as unknown as Json, metadata: {},
  }];
  await rt.store.commit({
    appends: [{ streamId: "direct-slp-vertical", expectedVersion: 0, events: batch }],
    idempotency: { scope: "direct-slp-vertical", key: randomUUID(), fingerprint: createHash("sha256").update(JSON.stringify(batch)).digest("hex") },
  });
}

const boundEvents = async (rt: Runtime): Promise<StoredEvent[]> =>
  (await rt.store.readAll({ afterPosition: 0, limit: 1000 })).filter((e) => e.eventType === "session.task.bound");

describe("SLP vertical: session-task-bindings both-checks over the real append seam", () => {
  test("a persisted agent claim establishes nothing; the recording agent still binds; a direct commit establishes nothing", async () => {
    const rt = await boot(true);

    // Outside append: no standing is recorded, so no establishment decision exists to consume.
    // Under the enforced runner (0.17) the event is refused at the fold before the wrapper runs, so
    // the wrapper counter does not bump; the durable evidence is the absence of a row after the fold
    // has advanced past the commit. Wait until the event is folded (position advanced), then assert.
    await directCommit(rt, { sessionId: "s-direct", workspaceId: "w1", taskId: "t-direct" });
    await waitUntil("direct commit folded", async () =>
      (await boundEvents(rt)).some((e) => (e.payload as { sessionId?: string }).sessionId === "s-direct") || undefined);
    // Give the fold a beat to process, then assert nothing was established.
    await new Promise((r) => setTimeout(r, 250));
    expect(await bindingFor(rt, "s-direct")).toBeUndefined();

    // Agent claim: emitted by agent.coding through append, recorded as a claim (producer not granted).
    await runBinder(rt, "agent.coding", { sessionId: "s-claim", workspaceId: "w1", taskId: "t-claim" });
    const claim = (await boundEvents(rt)).find((e) => (e.payload as { sessionId?: string }).sessionId === "s-claim");
    expect(claim).toBeDefined();
    expect((claim!.metadata as { standing?: string } | undefined)?.standing).toBe("claim");
    // Under the enforced runner a claim goes to `record` only (the wrapper implements none), so no
    // wrapper counter bumps; wait for the fold to pass the claim, then assert nothing established.
    await new Promise((r) => setTimeout(r, 250));
    expect(await bindingFor(rt, "s-claim")).toBeUndefined();

    // Legitimate establishment: agent.config is the granted producer for session.task.bound.
    await runBinder(rt, "agent.config", { sessionId: "s-legit", workspaceId: "w1", taskId: "t-legit" });
    const legit = (await boundEvents(rt)).find((e) => (e.payload as { sessionId?: string }).sessionId === "s-legit");
    expect((legit!.metadata as { standing?: string } | undefined)?.standing).toBe("decision");
    expect(await waitUntil("legit binding row", () => bindingFor(rt, "s-legit"))).toEqual({
      sessionId: "s-legit", workspaceId: "w1", taskId: "t-legit",
    });
    // The earlier claim/direct rows were not resurrected by the later fold.
    expect(await bindingFor(rt, "s-claim")).toBeUndefined();
    expect(await bindingFor(rt, "s-direct")).toBeUndefined();
  }, 30_000);

  test("ungoverned recording stamps legacy, which the strict registered projection refuses — while the raw projection folds unchanged", async () => {
    const rt = await boot(false);
    expect(rt.eventAuthority).toBe("off");
    await runBinder(rt, "agent.config", { sessionId: "s-ungoverned", workspaceId: "w1", taskId: "t1" });
    const event = (await boundEvents(rt))[0]!;
    expect((event.metadata as { standing?: string } | undefined)?.standing).toBe("legacy");
    await waitUntil("legacy refusal counted", async () => (await refusalCount(rt)) >= 1 || undefined);
    expect(await bindingFor(rt, "s-ungoverned")).toBeUndefined();

    // Ungoverned consumer surface: the raw projection called with no standing folds as it always has.
    const state = { get: (_k: string) => undefined as Json | undefined };
    expect(await sessionTaskBindingsProjection.apply(event, state)).toEqual([
      { key: "local/s-ungoverned", value: { sessionId: "s-ungoverned", workspaceId: "w1", taskId: "t1" } },
    ]);
  }, 30_000);
});

describe("SLP vertical: every session.task.bound writer goes through append, none through a direct store commit", () => {
  test("only the known append-path files name the event type; a new writer fails here", () => {
    const dir = join(import.meta.dir, "..", "src");
    const files: string[] = [];
    const walk = (d: string): void => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const path = join(d, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name)) files.push(path);
      }
    };
    walk(dir);
    const naming = files
      .filter((f) => readFileSync(f, "utf8").includes("session.task.bound"))
      .map((f) => f.slice(dir.length + 1).split(/[\\/]/).join("/"))
      .sort();
    expect(naming).toEqual([
      "agents/agentConfig.ts",
      "capabilities/sessionTaskBind.ts",
      "capabilities/workbench.ts",
      // #226: the assignment fold names session.task.bound only as the recording-seam analogy for its
      // session.assignment.bound admission event; it folds admission rows and never writes a task binding.
      "projections/sessionAssignmentBindings.ts",
      "projections/sessionTaskBindings.ts",
      "server.ts",
      // #219: the conversation fold reads the binding to attach a Task to the session row; it never writes one.
      "workbench/conversationProjection.ts",
      // #217: the outcome fold reads the binding as a run->Task join index; it never writes one.
      "workbench/outcomeProjection.ts",
    ]);
    // The one direct-commit writer in src/ never names the type: legitimate bindings are minted only by
    // agent.config runs (ctx.emit → append), so they always carry a standing and an establishment decision.
    expect(readFileSync(join(dir, "workbench/lifecycleRecorder.ts"), "utf8")).not.toContain("session.task.bound");
  });
});

describe("SLP vertical: live fold, catch-up, retry, replay and rebuild agree", () => {
  const sequence: readonly { payload: BindingPayload; standing?: string }[] = [
    { payload: { sessionId: "s1", workspaceId: "w1", taskId: "t1" }, standing: "decision" },
    { payload: { sessionId: "s1", workspaceId: "w1", taskId: "t2" }, standing: "claim" },
    { payload: { sessionId: "s1", workspaceId: "w1", taskId: "t2" }, standing: "legacy" },
    { payload: { sessionId: "s1", workspaceId: "w1", taskId: null }, standing: "decision" },
    { payload: { sessionId: "s1", workspaceId: "w1", taskId: "t3" } },
  ];

  async function seededStore() {
    const store = createMemoryStore();
    const events: NewEvent[] = sequence.map(({ payload, standing }) => ({
      eventType: "session.task.bound", schemaVersion: 1, occurredAt: new Date().toISOString(), tenant: "local",
      correlationId: "session:s1", causationId: null, runId: null, scopeId: "s1",
      payload: payload as unknown as Json,
      metadata: (standing ? { standing } : {}) as { readonly [key: string]: Json },
    }));
    await store.commit({
      appends: [{ streamId: "seed", expectedVersion: 0, events }],
      idempotency: { scope: "seed", key: randomUUID(), fingerprint: createHash("sha256").update(JSON.stringify(events)).digest("hex") },
    });
    return store;
  }

  const finalRows = async (store: ReturnType<typeof createMemoryStore>) => store.listProjection("session-task-bindings");

  test("every fold path reaches the same rows: detach wins, claim/legacy/no-standing establish nothing", async () => {
    const expected = [
      { key: "local/s1", value: { sessionId: "s1", workspaceId: "w1", taskId: null } as unknown as Json },
      { key: "provenance:refuse:local:session.task.bound", value: { count: 3, standing: "none" } as unknown as Json },
    ];

    // Catch-up, then retry (no-op from checkpoint), then rebuild on the same store.
    const storeA = await seededStore();
    const runnerA = new ProjectionRunner(storeA, registered);
    expect((await runnerA.catchUp()).status).toBe("ok");
    expect(await finalRows(storeA)).toEqual(expected);
    expect((await runnerA.retry()).status).toBe("ok");
    expect(await finalRows(storeA)).toEqual(expected);
    expect((await runnerA.rebuild()).status).toBe("ok");
    expect(await finalRows(storeA)).toEqual(expected);

    // Live fold on a fresh store.
    const storeB = await seededStore();
    const runnerB = new ProjectionRunner(storeB, registered);
    runnerB.start();
    try {
      const all = await storeB.readAll();
      await runnerB.waitFor(all[all.length - 1]!.position, 8_000);
      expect(await finalRows(storeB)).toEqual(expected);
    } finally {
      await runnerB.stop();
    }

    // Replay: a second fresh store rebuilt from position 0.
    const storeC = await seededStore();
    const runnerC = new ProjectionRunner(storeC, registered);
    expect((await runnerC.rebuild()).status).toBe("ok");
    expect(await finalRows(storeC)).toEqual(expected);
  }, 30_000);
});
