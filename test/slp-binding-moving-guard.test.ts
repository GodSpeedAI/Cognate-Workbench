// SLP design row 8 (default 8): the binding-and-moving guard. A run must not change the Task, the
// binding, the world, the ceiling or the budget against which its own execution is evaluated —
// refused from inside any run, in the D26 shape (the shared operator guard), and the refusal
// recorded as `authority.decision.recorded`. Direct-operator calls still work. Handler-level
// capture (the J-CAP-refusal pattern) proves the guard + recording on the real handlers; the boot
// test proves the policy layer and the operator flows end to end.
import { describe, expect, test } from "bun:test";
import { sessionTaskBindComponent } from "../src/capabilities/sessionTaskBind.ts";
import { workbenchComponent } from "../src/capabilities/workbench.ts";
import { harnessComponent } from "../src/capabilities/harness.ts";
import { settingsChangeComponent } from "../src/capabilities/settingsChange.ts";
import { workspaceSelectComponent } from "../src/capabilities/workspaceSelect.ts";
import { executionWorldsManageComponent } from "../src/capabilities/executionWorlds.ts";
import { modelConfigureComponent } from "../src/capabilities/modelConfigure.ts";
import { taskCheckoutComponent } from "../src/capabilities/taskCheckout.ts";
import { buildPolicy } from "../src/server.ts";
import { bootApp, seedWorkspaceOnly, inv, waitForRow, wbRows, withTempHome, LOCAL_OPERATOR } from "./wb-helpers.ts";

type Handler = (raw: unknown, ctx: unknown) => Promise<unknown>;
const capture = (component: { activate(f: never): void }): Map<string, Handler> => {
  const handlers = new Map<string, Handler>();
  component.activate({ provide: (c: { id: string }, h: Handler) => handlers.set(c.id, h), effects: { register() {} } } as never);
  return handlers;
};

const SYSTEM_CALLER = { actor: { id: "system", kind: "system" as const }, tenant: "local" } as never;

// The three caller shapes the guard distinguishes: a direct operator (user, no run), an agent
// inside a run, and the masquerade — a user-kind actor inside a run (a run inheriting its
// starter's actor). The last is the case kind-only checks missed.
const operator = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };
const inRunAgent = { actor: { id: "wb-agent:coding", kind: "agent" as const }, tenant: "local", runId: "run-1" };
const inRunUser = { actor: { id: "operator", kind: "user" as const }, tenant: "local", runId: "run-1" };
const agentClient = { actor: { id: "wb-agent:coding", kind: "agent" as const }, tenant: "local" };

interface Stub {
  readonly service: never;
  readonly starts: { input?: { kind?: string; events?: readonly { type: string; payload: Record<string, unknown> }[] } }[];
  /** Every event the component tried to record through `agent.config` runs, flattened in order. */
  readonly recorded: readonly { type: string; payload: Record<string, unknown> }[];
}

function stubService(projections: Record<string, readonly { key: string; value: unknown }[]>): Stub {
  const starts: Stub["starts"] = [];
  const service = {
    readProjection: async (_caller: unknown, q: { name: string }) => ({ rows: projections[q.name] ?? [] }),
    startRun: async (_caller: unknown, req: { input?: never }) => { starts.push(req as never); return { runId: "run-recording" }; },
    getRun: async () => ({ status: "completed" }),
    events: async function* () {}, // nothing to wait for
    listRuns: async () => [],
  } as never;
  return {
    service,
    starts,
    get recorded() {
      return starts.flatMap((s) => s.input?.events ?? []);
    },
  };
}

const taskRow = (over: Record<string, unknown> = {}) => ({
  id: "t1", title: "Governed", workspaceId: "w1", status: "READY", scope: "workspace",
  contract: { context: { workspaceId: "w1", files: [] }, authority: { shell: { run: "no" } } },
  finished: false, produced: false, humanApproved: false, operationalized: false, createdAt: "",
  ...over,
});

const baseProjections = () => ({
  sessions: [
    { key: "s1", value: { workspaceId: "w1" } },
    { key: "s2", value: { workspaceId: "w1" } },
  ],
  workspaces: [{ key: "record/w1", value: { root: "/ws", executionWorldId: "local" } }],
  workbench: [{ key: "task/t1", value: taskRow() }, { key: "task/t2", value: taskRow({ id: "t2", title: "Wider" }) }],
  "session-task-bindings": [
    { key: "local/s1", value: { sessionId: "s1", taskId: "t1" } },
    { key: "local/s2", value: { sessionId: "s2", taskId: "t1" } },
  ],
  settings: [],
});

const expectRecordedRefusal = (stub: Stub, capability: string) => {
  const refusal = stub.recorded.find((e) => e.type === "authority.decision.recorded" && e.payload.capability === capability);
  expect(refusal).toBeDefined();
  expect(refusal?.payload.outcome).toBe("refused");
  expect(refusal?.payload.reasonCode).toBe("operator-only");
};

describe("session.task.bind: the D26 guard, bind / rebind / detach", () => {
  const bind = (stub: Stub) => capture(sessionTaskBindComponent({ getService: () => stub.service, systemCaller: SYSTEM_CALLER })).get("session.task.bind")!;

  test("an agent-originated attach is refused and recorded; nothing is bound", async () => {
    const stub = stubService(baseProjections());
    await expect(bind(stub)({ sessionId: "s1", taskId: "t1" }, inRunAgent)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "session.task.bind");
    expect(stub.recorded.some((e) => e.type === "session.task.bound")).toBe(false);
  });

  test("an agent-originated detach (taskId: null) is refused and recorded — no ceiling escalation via unbinding", async () => {
    const stub = stubService(baseProjections());
    await expect(bind(stub)({ sessionId: "s1", taskId: null }, inRunAgent)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "session.task.bind");
    expect(stub.recorded.some((e) => e.type === "session.task.bound")).toBe(false);
  });

  test("a delegated run cannot widen its binding by rebinding to another Task", async () => {
    const stub = stubService(baseProjections());
    await expect(bind(stub)({ sessionId: "s1", taskId: "t2" }, inRunUser)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "session.task.bind");
    expect(stub.recorded.some((e) => e.type === "session.task.bound")).toBe(false);
  });

  test("a user-kind actor inside a run is still refused (the masquerade)", async () => {
    const stub = stubService(baseProjections());
    await expect(bind(stub)({ sessionId: "s1", taskId: null }, inRunUser)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "session.task.bind");
  });

  test("an agent-kind client call is refused at the handler too", async () => {
    const stub = stubService(baseProjections());
    await expect(bind(stub)({ sessionId: "s1", taskId: "t1" }, agentClient)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "session.task.bind");
  });

  test("the direct operator still binds, rebinds and detaches", async () => {
    const stub = stubService(baseProjections());
    const handler = bind(stub);
    expect(await handler({ sessionId: "s1", taskId: "t1" }, operator)).toMatchObject({ taskId: "t1" });
    expect(await handler({ sessionId: "s1", taskId: "t2" }, operator)).toMatchObject({ taskId: "t2" });
    expect(await handler({ sessionId: "s1", taskId: null }, operator)).toMatchObject({ taskId: null });
    const bound = stub.recorded.filter((e) => e.type === "session.task.bound").map((e) => e.payload.taskId);
    expect(bound).toEqual(["t1", "t2", null]);
  });
});

describe("task.move: the D26 guard", () => {
  const move = (stub: Stub) => capture(workbenchComponent({ getService: () => stub.service, systemCaller: SYSTEM_CALLER, semanticRefs: {}, getKnownWorkspaceIds: () => new Set(["w1"]) })).get("task.move")!;

  test("an agent-originated move is refused and recorded; no move and no detach invalidations are recorded", async () => {
    const stub = stubService(baseProjections());
    await expect(move(stub)({ taskId: "t1", to: { sessionId: "s2" } }, inRunAgent)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "task.move");
    expect(stub.recorded.some((e) => e.type === "workbench.task.moved")).toBe(false);
    expect(stub.recorded.some((e) => e.type === "session.task.bound")).toBe(false);
  });

  test("a user-kind actor inside a run is refused too", async () => {
    const stub = stubService(baseProjections());
    await expect(move(stub)({ taskId: "t1", to: { workspaceId: "w1" } }, inRunUser)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "task.move");
  });

  test("the direct operator still moves a Task; other sessions' bindings fall back to explicit no-task", async () => {
    const stub = stubService(baseProjections());
    const out = await move(stub)({ taskId: "t1", to: { sessionId: "s2" } }, operator) as { moved: boolean };
    expect(out.moved).toBe(true);
    expect(stub.recorded.some((e) => e.type === "workbench.task.moved")).toBe(true);
    // s1 was bound to t1 and is not the destination: detached. s2 is the destination: binding kept.
    const nullBounds = stub.recorded.filter((e) => e.type === "session.task.bound" && e.payload.taskId === null).map((e) => e.payload.sessionId);
    expect(nullBounds).toEqual(["s1"]);
  });
});

describe("equivalent governing-context paths carry the same guard", () => {
  const wb = (stub: Stub) => capture(workbenchComponent({ getService: () => stub.service, systemCaller: SYSTEM_CALLER, semanticRefs: {}, getKnownWorkspaceIds: () => new Set(["w1"]) }));

  test("task.create from inside a run is refused and recorded (a session-scoped create would also bind)", async () => {
    const stub = stubService(baseProjections());
    await expect(wb(stub).get("task.create")!({ title: "Sneaky", workspaceId: "w1", scope: "session", sessionId: "s1" }, inRunAgent)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "task.create");
    expect(stub.recorded.some((e) => e.type === "workbench.task.created")).toBe(false);
    expect(stub.recorded.some((e) => e.type === "session.task.bound")).toBe(false);
  });

  test("task.create by the direct operator still works", async () => {
    const stub = stubService(baseProjections());
    const out = await wb(stub).get("task.create")!({ title: "Fine", workspaceId: "w1" }, operator) as { taskId: string };
    expect(out.taskId).toMatch(/^task-/);
    expect(stub.recorded.some((e) => e.type === "workbench.task.created")).toBe(true);
  });

  test("task.contract.update from inside a run is refused and recorded (it rewrites the governing contract)", async () => {
    const stub = stubService(baseProjections());
    await expect(wb(stub).get("task.contract.update")!({ taskId: "t1", contract: { authority: { shell: { run: "yes" } } } }, inRunAgent)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "task.contract.update");
    expect(stub.recorded.some((e) => e.type === "workbench.task.contract.updated")).toBe(false);
  });

  test("task.contract.update by the direct operator still works", async () => {
    const stub = stubService(baseProjections());
    await wb(stub).get("task.contract.update")!({ taskId: "t1", contract: { goal: { outcome: "x", nonGoals: [] } } }, operator);
    expect(stub.recorded.some((e) => e.type === "workbench.task.contract.updated")).toBe(true);
  });

  test("session.harness.bind from inside a run is refused and the refusal is recorded through the recording seam", async () => {
    const stub = stubService(baseProjections());
    const handlers = capture(harnessComponent({
      getService: () => stub.service, systemCaller: SYSTEM_CALLER,
      registry: {} as never, detector: {} as never, host: {} as never,
      governanceActive: false, semanticRefs: {},
    }));
    // No `emit` on this ctx: the kernel never injects one, so recording must go through the service.
    await expect(handlers.get("session.harness.bind")!({ sessionId: "s1", harnessId: null }, inRunUser)).rejects.toThrow(/only a direct|human decision/);
    expectRecordedRefusal(stub, "session.harness.bind");
  });

  test("settings writes from inside a run are refused and recorded (spending ceilings are budget)", async () => {
    const captureSettings = (stub: Stub) => capture(settingsChangeComponent({ getService: () => stub.service, systemCaller: SYSTEM_CALLER, semanticRefs: [] }));
    for (const [id, input] of [
      ["settings.changeSpending", { spending: { globalUsd: 1 } }],
      ["settings.changeContainment", { containment: {} }],
      ["settings.changePermission", { permission: "workspace-write" }],
    ] as const) {
      const stub = stubService(baseProjections());
      await expect(captureSettings(stub).get(id)!(input, inRunAgent)).rejects.toThrow(/only a direct/);
      expectRecordedRefusal(stub, id);
    }
  });

  test("settings writes by the direct operator still work", async () => {
    const stub = stubService(baseProjections());
    const handlers = capture(settingsChangeComponent({ getService: () => stub.service, systemCaller: SYSTEM_CALLER, semanticRefs: [] }));
    expect(await handlers.get("settings.changeSpending")!({ spending: { globalUsd: 5 } }, operator)).toMatchObject({ ok: true });
  });

  test("workspace.select from inside a run is refused and recorded (it chooses the world)", async () => {
    const stub = stubService(baseProjections());
    const handlers = capture(workspaceSelectComponent({
      getService: () => stub.service, systemCaller: SYSTEM_CALLER,
      getKnownWorkspaceIds: () => new Set(), registry: {} as never,
    }));
    await expect(handlers.get("workspace.select")!({ path: "/ws" }, inRunAgent)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "workspace.select");
  });

  test("execution.world.connect / disconnect from inside a run are refused and recorded", async () => {
    for (const id of ["execution.world.connect", "execution.world.disconnect"]) {
      const stub = stubService(baseProjections());
      const handlers = capture(executionWorldsManageComponent({
        getService: () => stub.service, systemCaller: SYSTEM_CALLER,
        registry: { has: () => false, unregister: async () => {}, register: () => {} } as never,
        secrets: { put: async () => {}, delete: async () => {}, get: async () => undefined } as never,
      }));
      const input = id.endsWith("disconnect") ? { worldId: "ssh-x" } : { kind: "wsl", wsl: { distro: "Debian" } };
      await expect(handlers.get(id)!(input, inRunUser)).rejects.toThrow(/only a direct/);
      expectRecordedRefusal(stub, id);
    }
  });

  test("model.configure from inside a run is refused and recorded", async () => {
    const stub = stubService(baseProjections());
    const handlers = capture(modelConfigureComponent({
      registry: { swap: async () => {} } as never,
      secrets: { get: async () => undefined, put: async () => {}, delete: async () => {} } as never,
      getService: () => stub.service, systemCaller: SYSTEM_CALLER,
    }));
    await expect(handlers.get("model.configure")!({ providerId: "p", baseURL: "http://x", protocol: "openai-compatible", model: "m" }, inRunAgent)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "model.configure");
  });

  test("git.checkout.attach from inside a run is refused and recorded (a checkout binding moves execution)", async () => {
    const stub = stubService(baseProjections());
    const handlers = capture(taskCheckoutComponent({
      getService: () => stub.service, systemCaller: SYSTEM_CALLER,
      registry: {} as never, semanticRefs: {},
    }));
    await expect(handlers.get("git.checkout.attach")!({ taskId: "t1", branch: "b" }, inRunAgent)).rejects.toThrow(/only a direct/);
    expectRecordedRefusal(stub, "git.checkout.attach");
  });

  test("the policy refuses every governing-context capability to an agent principal, outright", () => {
    const policy = buildPolicy();
    const decide = (id: string) => policy.authorize({
      caller: agentClient, actor: agentClient.actor, tenant: "local",
      action: "capability.invoke", resource: id, capability: { id, version: "1.0.0" },
    } as never);
    for (const id of ["session.task.bind", "task.move", "session.harness.bind", "task.create", "task.contract.update", "settings.changeSpending", "settings.changeContainment", "settings.changePermission", "workspace.select"]) {
      expect(decide(id)).toMatchObject({ allow: false });
    }
  });
});

describe("boot: policy refusal for agents, operator flows unchanged", () => {
  test("agent-kind invokes of bind/move are refused; the operator binds, rebinds, detaches and moves", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const { sessionId } = (await inv(client, "session.create", { workspaceId, requestId: crypto.randomUUID() })) as { sessionId: string };
        const { taskId: t1 } = (await inv(client, "task.create", { title: "One", workspaceId })) as { taskId: string };
        const { taskId: t2 } = (await inv(client, "task.create", { title: "Two", workspaceId })) as { taskId: string };
        await waitForRow(app, `task/${t1}`);
        await waitForRow(app, `task/${t2}`);

        const asAgent = (capability: string, input: unknown) =>
          app.runtime.service.invoke(agentClient as never, { capability, input: input as never });
        await expect(asAgent("session.task.bind", { sessionId, taskId: t1 })).rejects.toThrow();
        await expect(asAgent("session.task.bind", { sessionId, taskId: null })).rejects.toThrow();
        await expect(asAgent("task.move", { taskId: t1, to: { sessionId } })).rejects.toThrow();
        await expect(asAgent("task.create", { title: "Nope", workspaceId })).rejects.toThrow();
        await expect(asAgent("task.contract.update", { taskId: t1, contract: {} })).rejects.toThrow();

        // Operator flows: bind, rebind, detach, and a move — all still work.
        await inv(client, "session.task.bind", { sessionId, taskId: t1 });
        const bindingFor = async () => (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "session-task-bindings" })).rows
          .map((r) => r.value as { sessionId: string; taskId: string | null })
          .find((b) => b.sessionId === sessionId)?.taskId;
        const { waitUntil } = await import("./wb-helpers.ts");
        await waitUntil("bound to t1", async () => (await bindingFor()) === t1);
        await inv(client, "session.task.bind", { sessionId, taskId: t2 });
        await waitUntil("rebound to t2", async () => (await bindingFor()) === t2);
        await inv(client, "session.task.bind", { sessionId, taskId: null });
        await waitUntil("detached", async () => (await bindingFor()) === null);
        const moved = await inv(client, "task.move", { taskId: t1, to: { sessionId } }) as { moved: boolean };
        expect(moved.moved).toBe(true);
        // The move is recorded asynchronously; poll until the row shows the session scope.
        await waitUntil("task moved into session", async () => {
          const row = (await wbRows(app)).get(`task/${t1}`) as { scope?: string; sessionId?: string } | undefined;
          return row?.scope === "session" && row?.sessionId === sessionId;
        });
      } finally {
        await app.runtime.idle().catch(() => {});
        await app.stop();
      }
    });
  }, 180000);
});
