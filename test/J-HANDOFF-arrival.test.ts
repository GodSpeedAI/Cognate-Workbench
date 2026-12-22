// A handed-over step is recorded when it arrives, whatever it then waits for; and an ended run is tried again only
// by naming it.
import { describe, expect, test } from "bun:test";
import { createRuntime } from "@godspeedai/cognate-runtime-bun";
import { buildActionPolicy, buildPolicy, LOCAL_OPERATOR, startServer, type AppServer } from "../src/server.ts";
import { ServiceError } from "@godspeedai/cognate-runtime-api";
import { ExpertsService } from "../src/experts/service.ts";
import { mutateExperts } from "../src/experts/state.ts";
import { caseHandoffStatusComponent } from "../src/capabilities/caseHandoffStatus.ts";
import { collaborationResponder, configureDefaultRoutes, invoke, waitForAssignment, withExpertApp } from "./expert-helpers.ts";

const SYSTEM = { actor: { id: "system", kind: "system" }, tenant: "local" } as never;
const PERSON = { actor: { id: "local-user", kind: "user" }, tenant: "local" };
const runtime = () => createRuntime({ store: ":memory:", agents: [], policy: { authorize: () => ({ allow: true, policyId: "t", reason: "ok" }) } as never, actions: buildActionPolicy() });

function reader(service: unknown, arriving: (step: string) => boolean) {
  let handler: ((input: unknown, ctx: unknown) => Promise<unknown>) | undefined;
  caseHandoffStatusComponent({
    getService: () => ({ ...(service as object), readSharedState: (service as any).readSharedState.bind(service), readProjection: async () => ({ rows: [] }) }) as never,
    systemCaller: SYSTEM,
    getExperts: async () => ({ assignments: {}, messages: {}, experts: {} }) as never,
    arriving,
    operator: { tenant: "local", actorId: "local-user" },
  }).activate({ provide: (_contract: unknown, provided: never) => { handler = provided; } } as never);
  return async () => ((await handler!({ handoffs: [{ caseId: "c", planItemId: "s" }] }, PERSON)) as { handoffs: Record<string, any>[] }).handoffs[0]!;
}

describe("a hand off on arrival", () => {
  test("many writers at once all get recorded", async () => {
    const rt = await runtime();
    const done = await Promise.allSettled(Array.from({ length: 40 }, (_, n) => mutateExperts(rt.service, SYSTEM, `writer-${n}`, { n }, () => ({ ok: true }))));
    expect(done.filter((result) => result.status === "rejected")).toEqual([]);
  }, 60_000);

  test("it is written down before it is admitted, answered quickly, and read back as waiting", async () => {
    const rt = await runtime();
    const experts = new ExpertsService(rt.service, SYSTEM);
    experts.arrivalPatienceMs = 20;
    let release!: () => void;
    (experts as any).perform = () => new Promise<void>((resolve) => { release = resolve; });
    const read = reader(rt.service, (step) => experts.isArriving(step));
    const answer = await experts.command("expert.converse", { id: "assign:c:s" }, PERSON as never);
    expect(answer).toEqual({ assignmentId: "assign:c:s", accepted: true });
    expect(await read()).toMatchObject({ state: "queued", needs: "Waiting for Workbench to record it." });
    // Had Workbench stopped here, nothing was admitted: it reads as never started, so it can be sent again.
    expect(await reader(rt.service, () => false)()).toMatchObject({ state: "not-found" });
    release();
  }, 60_000);

  test("a refused one is read back with why, and one that never came is not found", async () => {
    const rt = await runtime();
    const experts = new ExpertsService(rt.service, SYSTEM);
    const read = reader(rt.service, () => false);
    expect(await read()).toMatchObject({ state: "not-found" });
    (experts as any).perform = async () => { throw new Error("That folder is gone."); };
    await expect(experts.command("expert.converse", { id: "assign:c:s" }, PERSON as never)).rejects.toThrow("folder is gone");
    expect(await read()).toMatchObject({ state: "failed", reason: expect.stringContaining("folder is gone") });
  }, 60_000);
});

describe("trying a failed step again", () => {
  test("names the attempt it follows, refuses any other, and replaying starts nothing more", async () => {
    let fail = true;
    await withExpertApp(async (route, request) => {
      if (fail) throw new Error("the model is away");
      return collaborationResponder(route, request);
    }, async (app) => {
      await configureDefaultRoutes(app);
      const first = { id: "assign:c:s", requestId: "assign:c:s", expertId: "builder", workspaceId: app.workspaceId, message: "Add the report." };
      await invoke(app, "expert.converse", first);
      const failed = await waitForAssignment(app, "assign:c:s", (a) => a.status === "failed" && a.runId !== null);
      fail = false;
      await expect(invoke(app, "team.retry", { assignmentId: "assign:c:s", attempt: 2, requestId: "retry-wrong" })).rejects.toThrow(/tried again/);
      const again = { assignmentId: "assign:c:s", attempt: 1, requestId: "retry-1" };
      await invoke(app, "team.retry", again);
      const second = await waitForAssignment(app, "assign:c:s", (a) => a.status === "reconciliation-required");
      expect(second).toMatchObject({ attempt: 2, follows: failed.runId });
      expect(second.runId).not.toBe(failed.runId);
      await invoke(app, "team.retry", again);
      await invoke(app, "expert.converse", first);
      const after = await waitForAssignment(app, "assign:c:s", () => true);
      expect(after).toMatchObject({ attempt: 2, runId: second.runId });
      const [status] = ((await invoke(app, "case.handoff.status", { handoffs: [{ caseId: "c", planItemId: "s" }] })) as { handoffs: Record<string, unknown>[] }).handoffs;
      expect(status).toMatchObject({ state: "answered", runId: second.runId, follows: failed.runId, attempt: 2, access: "Can change files and run commands" });
    });
  }, 60_000);
});

describe("a retry whose start is refused", () => {
  test("each confirmation is its own attempt, a repeated one is not, and the step starts once the cause is gone", async () => {
    await withExpertApp(collaborationResponder, async (app) => {
      await configureDefaultRoutes(app);
      const service = app.app.runtime.service;
      const real = service.startRun.bind(service);
      let refuse = true, started = 0;
      (service as any).startRun = async (caller: never, request: { agent: string }) => {
        if (request.agent !== "agent.expert") return real(caller, request as never);
        if (refuse) throw new ServiceError("failed_precondition", "the folder is not available");
        started += 1;
        return real(caller, request as never);
      };
      await invoke(app, "expert.converse", { id: "assign:c:s", requestId: "assign:c:s", expertId: "builder", workspaceId: app.workspaceId, message: "Add the report." });
      const first = await waitForAssignment(app, "assign:c:s", (a) => a.status === "failed");
      expect(first.runId).toBeNull();
      const retry = (requestId: string, attempt: number) => invoke(app, "team.retry", { assignmentId: "assign:c:s", attempt, requestId });
      await expect(invoke(app, "team.retry", { assignmentId: "assign:c:s", attempt: 1, requestId: "other", expectedDefinition: "not-what-was-frozen" })).rejects.toThrow(/not the one you were shown/);
      expect(await retry("confirm-1", 1)).toMatchObject({ attempt: 2 });
      await waitForAssignment(app, "assign:c:s", (a) => a.status === "failed" && a.attempt === 2);
      // Made from the first failure, arriving after the second: the step has no run either time, and it is refused.
      await expect(retry("other-tab", 1)).rejects.toThrow(/tried again/);
      refuse = false;
      expect(await retry("confirm-2", 2)).toMatchObject({ attempt: 3 });
      expect(await retry("confirm-2", 2)).toMatchObject({ attempt: 3 });
      await waitForAssignment(app, "assign:c:s", (a) => a.status === "reconciliation-required");
      expect(await retry("confirm-2", 2)).toMatchObject({ attempt: 3 });
      expect(started).toBe(1);
    });
  }, 90_000);
});
