// A person's Stop acts first: the run is told before anything that can wait, and the step's status is read from
// the run's own record.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { ServiceError } from "@godspeedai/cognate-runtime-api";
import { ExpertsService } from "../src/experts/service.ts";
import { ExpertCompletionBridge } from "../src/experts/bridge.ts";
import { mutateExperts } from "../src/experts/state.ts";
import type { ExpertState } from "../src/experts/types.ts";
import { deriveHandoff } from "../src/assignments/handoffState.ts";
import { configureDefaultRoutes, invoke, waitForAssignment, withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";

const STEP = "assign:c:s";
/** A model that never answers, so the run stays running until it is stopped. */
const hang = (_route: unknown, _request: unknown, signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
  signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
});

let spy: { mockRestore(): void } | undefined;
afterEach(() => { spy?.mockRestore(); spy = undefined; });

type Write = (id: string) => Promise<void> | void;
/** The service the capabilities act through, and a place to act just before one of its Expert writes. */
function watch() {
  const real = ExpertsService.prototype.mutate;
  const seen: { service?: any; before?: Write } = {};
  spy = spyOn(ExpertsService.prototype, "mutate").mockImplementation(async function (this: any, tenant: string, id: string, command: unknown, fn: never) {
    seen.service = this.service;
    await seen.before?.(id);
    return real.call(this, tenant, id, command, fn) as never;
  });
  return seen;
}

const until = async (what: string, check: () => Promise<boolean> | boolean, ms = 30_000) => {
  for (const end = Date.now() + ms; !(await check()); await Bun.sleep(25)) if (Date.now() > end) throw new Error(`never: ${what}`);
};
const runsOf = (app: ExpertTestApp) => app.app.runtime.service.listRuns(LOCAL_OPERATOR, { agent: "agent.expert" });
const runStatus = async (app: ExpertTestApp, runId: string) => (await app.app.runtime.service.getRun(LOCAL_OPERATOR, { runId })).status;
const stop = (app: ExpertTestApp, requestId: string, attempt = 1) => invoke(app, "team.cancel", { assignmentId: STEP, attempt, requestId });
const handOff = (app: ExpertTestApp) => invoke(app, "expert.converse", { id: STEP, requestId: STEP, expertId: "builder", workspaceId: app.workspaceId, message: "Add the report." });
const running = async (app: ExpertTestApp) => {
  await configureDefaultRoutes(app);
  await handOff(app);
  return (await waitForAssignment(app, STEP, (a) => a.status === "running" && a.runId !== null)).runId!;
};
const status = async (app: ExpertTestApp) => ((await invoke(app, "case.handoff.status", { handoffs: [{ caseId: "c", planItemId: "s" }] })) as any).handoffs[0];

describe("Stop acts first", () => {
  test("the run is told at once while another write holds the Experts for seconds", async () => {
    const seen = watch();
    await withExpertApp(hang, async (app) => {
      const runId = await running(app);
      const write = seen.service.updateSharedState.bind(seen.service);
      let release!: () => void, held = false;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      seen.service.updateSharedState = async (caller: never, request: never) => { if (!held) { held = true; await gate; } return write(caller, request); };
      const builder = (await app.state()).experts.builder!;
      const slow = invoke(app, "expert.save", { expertId: "builder", name: "Slow", specialization: builder.definition.specialization, instructions: builder.definition.instructions, route: builder.definition.route, tools: builder.definition.tools });
      await until("the write is held", () => held);
      let answered = false;
      const stopped = stop(app, "stop").then((value) => { answered = true; return value; });
      await until("the run is cancelled", async () => (await runStatus(app, runId)) === "cancelled", 5_000);
      expect(answered).toBe(false);
      release();
      await slow;
      expect(await stopped).toEqual({ ok: true });
      expect((await app.state()).assignments[STEP]!.status).toBe("cancelled");
    });
  }, 90_000);

  test("a save that fails says the run was told to stop, and stopping again is safe", async () => {
    const seen = watch();
    await withExpertApp(hang, async (app) => {
      const runId = await running(app);
      seen.before = (id) => { if (id.includes(":team.cancel:")) throw new Error("disk is full"); };
      await expect(stop(app, "stop")).rejects.toThrow(/told to stop.*disk is full.*safe/);
      expect(await runStatus(app, runId)).toBe("cancelled");
      seen.before = undefined;
      expect(await stop(app, "stop")).toEqual({ ok: true });
      expect(await stop(app, "stop")).toEqual({ ok: true });
      expect((await app.state()).assignments[STEP]!.status).toBe("cancelled");
    });
  }, 90_000);

  for (const when of ["between the signal and the save", "after the save"] as const) {
    test(`a run that starts ${when} is stopped too`, async () => {
      const seen = watch();
      await withExpertApp(hang, async (app) => {
        await configureDefaultRoutes(app);
        await app.state();
        let release!: () => void, asked = false;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        await until("the service is seen", () => seen.service !== undefined);
        const start = seen.service.startRun.bind(seen.service);
        seen.service.startRun = async (caller: never, request: { agent: string }) => { if (request.agent === "agent.expert") { asked = true; await gate; } return start(caller, request); };
        await handOff(app);
        await until("the start is under way", () => asked);
        if (when === "between the signal and the save") seen.before = async (id) => {
          if (!id.includes(":team.cancel:")) return;
          release();
          await until("the run is bound", async () => (await app.state()).assignments[STEP]!.runId !== null);
        };
        await stop(app, "stop");
        release();
        // A run that began after the save is refused by admission ("failed"); either way none is left going, and it is recorded.
        await until("the run is recorded and ended", async () => {
          const bound = (await app.state()).assignments[STEP]!.runId;
          const runs = await runsOf(app);
          return bound !== null && runs.length === 1 && runs[0]!.runId === bound && ["cancelled", "failed"].includes(runs[0]!.status);
        });
        expect((await app.state()).assignments[STEP]!.status).toBe("cancelled");
        await until("the status follows the run", async () => (await status(app)).state === "cancelled");
      });
    }, 90_000);
  }

  test("a Stop that lands after the queued step was read, and before its run is bound, stays final", async () => {
    const seen = watch();
    await withExpertApp(hang, async (app) => {
      await configureDefaultRoutes(app);
      let stopped = false, release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      await until("the service is seen", () => seen.service !== undefined);
      // The start answers only after the Stop, so the first to bind is the run itself, from the queued step it read.
      const start = seen.service.startRun.bind(seen.service);
      seen.service.startRun = async (caller: never, request: { agent: string }) => { const run = await start(caller, request); if (request.agent === "agent.expert") await gate; return run; };
      seen.before = async (id) => {
        if (!id.startsWith("bind:") || stopped) return;
        stopped = true;
        await stop(app, "stop");
        release();
      };
      await handOff(app);
      await until("the run has ended", async () => { const runs = await runsOf(app); return stopped && runs.length === 1 && ["cancelled", "failed"].includes(runs[0]!.status); });
      await Bun.sleep(500);
      const step = (await app.state()).assignments[STEP]!;
      expect({ status: step.status, runId: step.runId }).toEqual({ status: "cancelled", runId: (await runsOf(app))[0]!.runId });
      expect((await status(app)).state).toBe("cancelled");
    });
  }, 90_000);

  test("two Stops at once both answer, and the run is cancelled once", async () => {
    await withExpertApp(hang, async (app) => {
      const runId = await running(app);
      expect(await Promise.all([stop(app, "one"), stop(app, "two")])).toEqual([{ ok: true }, { ok: true }]);
      let cancelled = 0;
      for await (const event of app.app.runtime.service.events(LOCAL_OPERATOR, { runId })) if (event.eventType === "run.cancelled") cancelled += 1;
      expect(cancelled).toBe(1);
    });
  }, 90_000);

  test("stopped, then Workbench ends before saving: after a restart no second run starts", async () => {
    const seen = watch();
    await withExpertApp(hang, async (app) => {
      const runId = await running(app);
      seen.before = () => { throw new Error("the process ended here"); };
      await expect(stop(app, "stop")).rejects.toThrow(/told to stop/);
      seen.before = undefined;
      await app.restart();
      await waitForAssignment(app, STEP, (a) => a.status === "cancelled");
      await Bun.sleep(1_000);
      expect(await runsOf(app)).toEqual([expect.objectContaining({ runId, status: "cancelled" })]);
    });
  }, 90_000);

  test("a Stop made for another attempt changes nothing", async () => {
    await withExpertApp(hang, async (app) => {
      const runId = await running(app);
      await expect(stop(app, "old", 2)).rejects.toThrow(/tried again/);
      await expect(invoke(app, "team.cancel", { assignmentId: STEP, requestId: "unnamed" })).rejects.toThrow(/tried again/);
      expect(await runStatus(app, runId)).toBe("running");
      await stop(app, "now");
    });
  }, 90_000);

  test("until the run's record ends the step is stopping, and a retry stops the run it replaces first", async () => {
    const seen = watch();
    await withExpertApp(hang, async (app) => {
      const runId = await running(app);
      const cancel = seen.service.cancelRun.bind(seen.service);
      let deaf = true;
      seen.service.cancelRun = async (caller: never, request: never) => { if (deaf) throw new Error("the run did not answer"); return cancel(caller, request); };
      await expect(stop(app, "stop")).rejects.toThrow(/saved as cancelled, but its run has not confirmed/);
      expect((await app.state()).assignments[STEP]!.status).toBe("cancelled");
      expect(await status(app)).toMatchObject({ state: "stopping", runId });
      expect((await status(app)).retry).toBeUndefined();
      let atSave: string | undefined;
      seen.before = async (id) => { if (id.includes(":team.retry:")) atSave = await runStatus(app, runId); };
      deaf = false;
      await invoke(app, "team.retry", { assignmentId: STEP, attempt: 1, requestId: "again" });
      expect(atSave).toBe("cancelled");
      await waitForAssignment(app, STEP, (a) => a.attempt === 2 && a.status === "running");
      await stop(app, "stop-2", 2);
    });
  }, 90_000);

  test("what a retry would run is named as it was frozen, and says the Expert changed since", async () => {
    await withExpertApp(hang, async (app) => {
      await running(app);
      await stop(app, "stop");
      const before = await status(app);
      expect(before).toMatchObject({ retry: true, attempt: 1, agent: "Builder", definition: { changed: false, name: "Builder" } });
      const builder = (await app.state()).experts.builder!;
      await invoke(app, "expert.save", { expertId: "builder", name: "Renamed", specialization: builder.definition.specialization, instructions: "Do something else.", route: builder.definition.route, tools: builder.definition.tools });
      const after = await status(app);
      expect(after).toMatchObject({ agent: "Builder", definition: { changed: true, name: "Builder", digest: before.definition.digest } });
      expect(after.definition.instructions).not.toContain("Do something else.");
    });
  }, 90_000);

  test("a cancelled step whose run has not ended reads as stopping", () => {
    expect(deriveHandoff({ assignment: { status: "cancelled" }, run: { status: "running", error: null } }).state).toBe("stopping");
    expect(deriveHandoff({ assignment: { status: "cancelled" }, run: { status: "cancelled", error: null } }).state).toBe("cancelled");
    expect(deriveHandoff({ assignment: { status: "cancelled" } }).state).toBe("cancelled");
    expect(deriveHandoff({ assignment: { status: "running" }, run: { status: "cancelled", error: null } }).state).toBe("cancelled");
  });
});

describe("what was admitted is complete, and one bad step stops nothing else", () => {
  /** Keeps the bridge from starting anything while a test arranges the queued state. */
  const heldBridge = () => spyOn(ExpertCompletionBridge.prototype, "reconcile").mockImplementation(async () => {});
  const converse = (app: ExpertTestApp, id: string, message: string) => invoke(app, "expert.converse", { id, requestId: id, expertId: "builder", workspaceId: app.workspaceId, message });
  const corrupt = (app: ExpertTestApp, name: string, change: (state: ExpertState) => void) =>
    mutateExperts(app.app.runtime.service, { actor: { id: "system", kind: "system" }, tenant: LOCAL_OPERATOR.tenant }, `test:${name}`, {}, (state) => { change(state); return {}; });

  test("a budget lowered after admission changes nothing for the admitted step", async () => {
    await withExpertApp(hang, async (app) => {
      await configureDefaultRoutes(app);
      const held = heldBridge();
      const objective = `Add the report. ${"x".repeat(3_000)}`;
      await converse(app, STEP, objective);
      await corrupt(app, "budget", (s) => { s.experts.builder!.definition.contextBudget = 2_000; });
      held.mockRestore();
      await app.restart();
      const a = await waitForAssignment(app, STEP, (now) => now.runId !== null);
      expect(a.status).toBe("running");
      expect(JSON.stringify(a.execution.context)).toContain("Add the report.");
      await stop(app, "stop");
    });
  }, 90_000);

  test("the server starts with a step that cannot be bound: it fails with its reason and the rest goes on", async () => {
    await withExpertApp(hang, async (app) => {
      await configureDefaultRoutes(app);
      const held = heldBridge();
      await converse(app, STEP, "Add the report.");
      await converse(app, "assign:c:t", "Add the other report.");
      await corrupt(app, "gone", (s) => { s.assignments[STEP]!.conversationId = "conversation:gone"; });
      held.mockRestore();
      await app.restart();
      const bad = await waitForAssignment(app, STEP, (now) => now.status === "failed");
      expect(bad.handoff?.failures.join(" ")).toContain("undefined is not an object");
      const good = await waitForAssignment(app, "assign:c:t", (now) => now.status === "running");
      for (const run of await runsOf(app)) if (run.runId !== good.runId) expect(["cancelled", "failed", "completed"]).toContain(run.status);
      await invoke(app, "team.cancel", { assignmentId: "assign:c:t", attempt: 1, requestId: "stop" });
    });
  }, 90_000);

  test("an authority that does not answer fails no step", async () => {
    const real = (ExpertCompletionBridge.prototype as any).advance;
    let thrown = false;
    const flaky = spyOn(ExpertCompletionBridge.prototype as any, "advance").mockImplementation(async function (this: unknown, ...args: unknown[]) {
      if (!thrown) { thrown = true; throw new ServiceError("permission_denied", "sea-forge unreachable: Failed to connect"); }
      return real.apply(this, args);
    });
    try {
      await withExpertApp(hang, async (app) => {
        await configureDefaultRoutes(app);
        await converse(app, STEP, "Add the report.");
        await until("the bridge met the refusal", () => thrown);
        await app.restart();
        const a = await waitForAssignment(app, STEP, (now) => now.status !== "queued");
        expect({ status: a.status, handoff: a.handoff }).toEqual({ status: "running", handoff: null });
        await stop(app, "stop");
      });
    } finally { flaky.mockRestore(); }
  }, 90_000);

  test("another product's retry must say what the person was shown; Workbench's own page may leave it out", async () => {
    await withExpertApp(hang, async (app) => {
      await configureDefaultRoutes(app);
      const { agent } = (await invoke(app, "case.handoff.status", { handoffs: [], agent: { expertId: "builder", workspaceId: app.workspaceId } })) as { agent: { digest: string } };
      await invoke(app, "expert.converse", { id: STEP, requestId: STEP, expertId: "builder", workspaceId: app.workspaceId, message: "Add the report.", origin: { caseTitle: "Case", stepTitle: "Step" }, expectedDefinition: agent.digest });
      await waitForAssignment(app, STEP, (now) => now.status === "running");
      await stop(app, "stop");
      await expect(invoke(app, "team.retry", { assignmentId: STEP, attempt: 1, requestId: "no-digest" })).rejects.toThrow(/must say which agent definition/);
      expect((await app.state()).assignments[STEP]!.attempt).toBe(1);
      await invoke(app, "team.retry", { assignmentId: STEP, attempt: 1, requestId: "page", surface: "workbench" });
      await waitForAssignment(app, STEP, (now) => now.status === "running" && now.attempt === 2);
      await stop(app, "stop-2", 2);
    });
  }, 90_000);
});
