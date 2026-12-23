// A step another product handed over can be read back by whoever sent it: what happened, the agent's
// words or why it failed, and nothing about anyone else's steps.
import { describe, expect, test } from "bun:test";
import type { ModelRequest } from "@godspeedai/cognate-capabilities";
import type { ModelConfig } from "../src/components/providerRegistry.ts";
import { deriveHandoff, type HandoffFacts, type HandoffState } from "../src/assignments/handoffState.ts";
import { caseHandoffStatusComponent } from "../src/capabilities/caseHandoffStatus.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HandoffOriginBanner } from "../src/ui/handoffs/Handoffs.tsx";
import { handoffOrigin } from "../src/assignments/handoffOrigin.ts";
import { sessionsProjection } from "../src/projections/sessions.ts";
import { parseHandoffHash, stepOfAssignment } from "../src/ui/handoffLink.ts";
import { collaborationResponder, configureDefaultRoutes, invoke, waitForAssignment, withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";

const run = (status: string, error: string | null = null) => ({ status, error });
const expert = (status: string, rest: Partial<NonNullable<HandoffFacts["assignment"]>> = {}) => ({ status, ...rest });
const open = (type: string) => [{ type, status: "OPEN" }];

const table: readonly [string, HandoffFacts, HandoffState][] = [
  ["expert, accepted and not started", { assignment: expert("queued") }, "queued"],
  ["expert, run going", { assignment: expert("running"), run: run("running") }, "working"],
  ["expert, waiting on its own helper", { assignment: expert("waiting"), run: run("waiting"), waits: open("expert-assignment") }, "working"],
  ["expert, waiting on an approval", { assignment: expert("waiting"), run: run("waiting"), waits: open("governance-approval") }, "waiting"],
  ["expert, resumed after the approval", { assignment: expert("waiting"), run: run("running"), waits: [{ type: "governance-approval", status: "RESUMED" }] }, "working"],
  ["expert, run over and not yet written back", { assignment: expert("running"), run: run("completed") }, "working"],
  ["expert, answer back and awaiting review", { assignment: expert("reconciliation-required", { disposition: "result", output: "Done." }), run: run("completed") }, "answered"],
  ["expert, review accepted", { assignment: expert("completed", { disposition: "result", output: "Done." }) }, "answered"],
  ["expert, run failed", { assignment: expert("failed", { disposition: "failed", failures: ["model not found"] }), run: run("failed", "model not found") }, "failed"],
  ["expert, start refused", { assignment: expert("failed", { disposition: "failed", failures: ["refused"] }) }, "failed"],
  ["expert, cancelled", { assignment: expert("cancelled"), run: run("cancelled") }, "cancelled"],
  ["expert, interrupted by a restart", { assignment: expert("waiting"), run: run("waiting"), waits: open("ambiguous-invocation") }, "uncertain"],
  ["expert, stopped with the interrupted action unreconciled", { assignment: expert("failed", { disposition: "failed" }), run: run("failed"), waits: [{ type: "ambiguous-invocation", status: "CANCELLED" }] }, "uncertain"],
  ["expert, an effect nobody can confirm", { assignment: expert("failed", { unknownEffects: 1 }) }, "uncertain"],
  ["delegated, admitted and not started", {}, "queued"],
  ["delegated, run going", { run: run("running") }, "working"],
  ["delegated, waiting on an approval", { run: run("waiting"), waits: open("governance-approval") }, "waiting"],
  ["delegated, waiting on an answer", { run: run("waiting"), waits: open("human-input") }, "waiting"],
  ["delegated, answered", { run: run("completed"), lastMessage: "Done." }, "answered"],
  ["delegated, failed", { run: run("failed", "boom") }, "failed"],
  ["delegated, cancelled", { run: run("cancelled") }, "cancelled"],
  ["delegated, interrupted by a restart", { run: run("waiting"), waits: open("ambiguous-invocation") }, "uncertain"],
  ["delegated, the interruption reconciled", { run: run("running"), waits: [{ type: "ambiguous-invocation", status: "RESUMED" }] }, "working"],
];

describe("handoff state", () => {
  for (const [name, facts, state] of table) {
    test(`${name} reads as ${state}`, () => expect(deriveHandoff(facts).state).toBe(state));
  }

  test("a long answer is cut and says so; a reason loses keys and private paths", () => {
    const long = deriveHandoff({ run: run("completed"), lastMessage: "a".repeat(5000) });
    expect(long.answer).toHaveLength(4000);
    expect(long.answerTruncated).toBe(true);
    const failed = deriveHandoff({ run: run("failed", "401 for /home/pat/work: api_key=sk-abcdefgh12345678 Bearer abc.def") });
    expect(failed.reason).not.toContain("pat");
    expect(failed.reason).not.toContain("sk-abc");
    expect(failed.reason).not.toContain("abc.def");
    expect(failed.reason).toContain("401");
  });

  test("an origin is plain bounded text and only an ordinary web address leads back", () => {
    expect(handoffOrigin({ caseTitle: "A\n\u202ecase", stepTitle: "s".repeat(500), returnUrl: "javascript:alert(1)" }))
      .toEqual({ caseTitle: "A case", stepTitle: "s".repeat(200) });
    expect(handoffOrigin({ caseTitle: "C", stepTitle: "S", returnUrl: "http://user:pw@example.test/" })?.returnUrl).toBeUndefined();
    expect(handoffOrigin({ caseTitle: "C", stepTitle: "S", returnUrl: "http://127.0.0.1:4419/desk" })?.returnUrl).toBe("http://127.0.0.1:4419/desk");
    expect(handoffOrigin({ caseTitle: "C" })).toBeUndefined();
  });
});

const failOnRequest = async (route: ModelConfig, request: ModelRequest) => {
  if (JSON.stringify(request).includes("FAIL-THIS")) throw new Error("the model refused: api_key=sk-abcdefgh12345678");
  return collaborationResponder(route, request);
};

const shownBuilder = async (app: ExpertTestApp) => ((await invoke(app, "case.handoff.status", { handoffs: [], agent: { expertId: "builder", workspaceId: app.workspaceId } })) as { agent: { digest: string } }).agent.digest;
const handOff = async (app: ExpertTestApp, stepId: string, message: string) => invoke(app, "expert.converse", {
  expectedDefinition: await shownBuilder(app),
  id: `assign:case-1:${stepId}`, requestId: `assign:case-1:${stepId}`, expertId: "builder", workspaceId: app.workspaceId, message,
  origin: { caseTitle: "Totals", stepTitle: "Report totals", returnUrl: "http://127.0.0.1:4419/desk" },
}) as Promise<{ assignmentId: string }>;

const read = async (app: ExpertTestApp, ...steps: string[]) =>
  ((await invoke(app, "case.handoff.status", { handoffs: steps.map((planItemId) => ({ caseId: "case-1", planItemId })) })) as { handoffs: Record<string, unknown>[] }).handoffs;

describe("case.handoff.status", () => {
  test("reads the sender's own steps back, and says not-found for any other", async () => {
    await withExpertApp(failOnRequest, async (app) => {
      await configureDefaultRoutes(app);
      await handOff(app, "ok", "Add the report.");
      await handOff(app, "bad", "FAIL-THIS");
      await waitForAssignment(app, "assign:case-1:ok", (a) => a.status === "reconciliation-required");
      await waitForAssignment(app, "assign:case-1:bad", (a) => a.status === "failed");
      const [ok, bad, unknown] = await read(app, "ok", "bad", "never");
      expect(ok).toMatchObject({ state: "answered", agent: expect.any(String), model: expect.any(String), link: "#handoffs/case-1/ok",
        origin: { stepTitle: "Report totals", returnUrl: "http://127.0.0.1:4419/desk" } });
      expect(ok!.answer).toEqual(expect.any(String));
      expect(ok!.startedAt).toEqual(expect.any(String));
      expect(ok!.endedAt).toEqual(expect.any(String));
      expect(bad).toMatchObject({ state: "failed" });
      expect(bad!.reason).toEqual(expect.any(String));
      expect(JSON.stringify(bad)).not.toContain("sk-abcdefgh12345678");
      expect(unknown).toEqual({ caseId: "case-1", planItemId: "never", state: "not-found", link: "#handoffs/case-1/never" });
    });
  }, 60_000);

  test("is refused to an agent and to another person, and refuses a malformed or oversized ask", async () => {
    await withExpertApp(collaborationResponder, async (app) => {
      await configureDefaultRoutes(app);
      await handOff(app, "mine", "Add the report.");
      const service = app.app.runtime.service;
      const ask = { capability: "case.handoff.status", input: { handoffs: [{ caseId: "case-1", planItemId: "mine" }] } };
      await expect(service.invoke({ tenant: "local", actor: { id: "wb-delegate-1", kind: "agent" } }, ask)).rejects.toThrow();
      const other = await service.invoke({ tenant: "local", actor: { id: "someone-else", kind: "user" } }, ask).catch((error: Error) => error);
      // Another person is refused outright or learns nothing.
      if (!(other instanceof Error)) expect(JSON.stringify(other)).toContain("not-found");
      await expect(invoke(app, "case.handoff.status", { handoffs: [] })).rejects.toThrow(/1 to 50/);
      await expect(invoke(app, "case.handoff.status", { handoffs: Array.from({ length: 51 }, () => ({ caseId: "c", planItemId: "p" })) })).rejects.toThrow(/1 to 50/);
      await expect(invoke(app, "case.handoff.status", { handoffs: [{ caseId: "c:1", planItemId: "p" }] })).rejects.toThrow();
    });
  }, 60_000);
});

describe("one execution per case step", () => {
  test("an Expert hand off is refused when the Expert is not the one that was shown", async () => {
    await withExpertApp(failOnRequest, async (app) => {
      await configureDefaultRoutes(app);
      await handOff(app, "first", "Add the report.");
      const done = await waitForAssignment(app, "assign:case-1:first", (a) => a.status === "reconciliation-required");
      expect(done.status).toBe("reconciliation-required");
      const shown = async () => ((await invoke(app, "case.handoff.status", { handoffs: [], agent: { expertId: "builder", workspaceId: app.workspaceId } })) as { agent: { digest: string; name: string; instructions: string } }).agent;
      const ask = (stepId: string, expectedDefinition: string) => invoke(app, "expert.converse", {
        id: `assign:case-1:${stepId}`, requestId: `assign:case-1:${stepId}`, expertId: "builder", workspaceId: app.workspaceId, message: "Add it.", expectedDefinition,
      });
      const before = await shown();
      // Another product's request says what the person was shown, or nothing starts.
      await expect(invoke(app, "expert.converse", { id: "assign:case-1:unsaid", requestId: "assign:case-1:unsaid", expertId: "builder", workspaceId: app.workspaceId, message: "Add it.", origin: { caseTitle: "Totals", stepTitle: "Report" } })).rejects.toThrow(/must say which agent definition/);
      // The person looked; then the Expert was rewritten under the same id and model.
      const builder = (await app.state()).experts.builder!;
      await invoke(app, "expert.save", { expertId: "builder", name: builder.name, specialization: builder.definition.specialization, instructions: "Do something else entirely.", route: builder.definition.route, tools: builder.definition.tools });
      await expect(ask("changed", before.digest)).rejects.toThrow(/not the one you were shown/);
      expect((await read(app, "changed"))[0]).toMatchObject({ state: "failed", reason: expect.stringMatching(/^the agent is not the one you were shown/i), retry: true });
      // The same refusal after a restart: what was shown is compared with what is recorded.
      await app.restart();
      await expect(ask("changed", before.digest)).rejects.toThrow(/not the one you were shown/);
      const now = await shown();
      expect(now.instructions).toContain("Do something else entirely.");
      await ask("same", now.digest);
      // Replayed after another change: there is a receipt, so it is the same answer and no second run.
      await invoke(app, "expert.save", { expertId: "builder", name: "Renamed", specialization: builder.definition.specialization, instructions: "A third thing.", route: builder.definition.route, tools: builder.definition.tools });
      await ask("same", now.digest);
      await waitForAssignment(app, "assign:case-1:same", (a) => a.status === "reconciliation-required");
    });
  }, 60_000);

  test("status lists every run of a step, and the one still going speaks for it", async () => {
    const binding = (assignmentId: string, sessionId: string) => ({ key: sessionId, value: { sessionId, assignmentId, admittedBy: "local-user" } });
    const service = {
      readProjection: async (_c: unknown, { name }: { name: string }) => ({
        rows: name === "session-assignment-bindings" ? [binding("assign:case-1:s:1:1", "s-old"), binding("assign:case-1:s:2:1", "s-new")] : [],
      }),
      readSharedState: async () => ({ version: 0, state: undefined }),
    };
    let handler: ((input: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    caseHandoffStatusComponent({
      getService: () => service as never,
      systemCaller: { actor: { id: "system", kind: "system" }, tenant: "local" } as never,
      getExperts: async () => ({ assignments: {}, messages: {}, experts: {} }) as never,
      operator: { tenant: "local", actorId: "local-user" },
    }).activate({ provide: (_contract: unknown, provided: never) => { handler = provided; } } as never);
    const answer = await handler!({ handoffs: [{ caseId: "case-1", planItemId: "s" }] }, { actor: { id: "local-user", kind: "user" }, tenant: "local" }) as { handoffs: Record<string, any>[] };
    expect(answer.handoffs[0]).toMatchObject({ state: "queued", place: { sessionId: "s-new" }, others: [{ state: "queued" }] });
  });
});

describe("the way to a handed-over step", () => {
  test("the way back names the case it goes to", () => {
    const markup = renderToStaticMarkup(createElement(HandoffOriginBanner, { origin: { caseTitle: "Totals", stepTitle: "Report", returnUrl: "http://127.0.0.1:4419/desk?case=c1" } }));
    expect(markup).toContain("Back to the case “Totals”");
    expect(markup).toContain("case=c1");
  });

  test("its link is read back, and nothing else is taken for one", () => {
    expect(parseHandoffHash("#handoffs/case%201/item-03")).toEqual({ caseId: "case 1", planItemId: "item-03" });
    for (const hash of ["#handoffs/only", "#sessions/a/b", "#handoffs/%E0%A4%A/x", ""]) expect(parseHandoffHash(hash)).toBeUndefined();
    expect(stepOfAssignment("assign:c:p")).toEqual({ caseId: "c", planItemId: "p" });
    expect(stepOfAssignment("assignment-1")).toBeUndefined();
  });

  test("a session admitted for a step is listed under the step's name, unless someone renamed it", () => {
    const event = { eventType: "session.assignment.bound", tenant: "local", correlationId: "session:s1", payload: { sessionId: "s1", origin: { caseTitle: "Totals", stepTitle: "Report totals" } } };
    const fold = (row: Record<string, unknown>) => sessionsProjection.apply(event as never, new Map([["local/s1", row]]) as never);
    expect(fold({ id: "s1", title: "New Session" })).toEqual([{ key: "local/s1", value: { id: "s1", title: "Report totals" } }]);
    expect(fold({ id: "s1", title: "Mine", renamed: true })).toEqual([]);
  });
});
