// J-HANDOFF-case-context (cognitiveos convergence 9, ticket #119; D-minimal-contracts `caseContext`,
// D0 `worldCorroboration`/`assertedBy` rows, E-acceptance-journeys J8).
//
// The Workbench `expert.converse` accepts an optional CEP `CaseContext` + asserted provenance,
// validates it with the published `caseContextIssues`, freezes it into the Assignment's execution
// snapshot, and forwards it through the bridge into `startRun`. `assertedBy` is a recorded claim,
// never a refusal; `worldCorroboration` is `verified` only when a registry check ran (Workbench runs
// none, so it records `asserted`). With no `caseContext` the path is unchanged.
import { describe, expect, test } from "bun:test";
import type { StoredEvent } from "@godspeedai/cognate-events";
import { ServiceError } from "@godspeedai/cognate-runtime-api";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { configureDefaultRoutes, invoke, waitForAssignment, waitForState, withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";

const HEX = "a".repeat(64);
const worldRef = `world:horizon@sha256:${HEX}`;
const semanticRef = "horizon.interaction::CaseRecord";
const exploratory = { worldRef, semanticRef, caseId: "case_1", planItemId: "step_1", role: "executor", kind: "exploratory" } as const;

const responder = async (route: { model: string }) => ({
  message: { role: "assistant" as const, content: "Explored the case." },
  toolCalls: [], finishReason: "stop" as const, model: route.model,
});

/** #214: a managed expert start (caseContext carried) requires an approved criterion binding,
 *  resolved from the assignment's named Task — so case-context journeys name an approved Task. */
const approvedTaskId = async (app: ExpertTestApp): Promise<string> => {
  const { taskId } = (await invoke(app, "task.create", {
    title: "Handoff task", workspaceId: app.workspaceId,
    contract: { acceptance: [{ id: "ac-1", kind: "test", description: "case explored", required: true }] },
  })) as { taskId: string };
  // task.create's recording run commits before the invoke returns, but the workbench
  // projection fold is async — on the Postgres-backed CI shard the approve below raced
  // it ("unknown task"). Wait for the row, as the SLP vertical does.
  const rowDeadline = Date.now() + 8_000;
  for (;;) {
    const rows = (await app.app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workbench" })).rows;
    if (rows.some((r) => r.key === `task/${taskId}`)) break;
    if (Date.now() > rowDeadline) throw new Error("timed out waiting for the task row fold");
    await Bun.sleep(15);
  }
  await invoke(app, "task.criterion.approve", {
    taskId, requirementSource: "issue:test#119",
    instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:case", revision: "rev-1" } },
  });
  const deadline = Date.now() + 8_000;
  for (;;) {
    const rows = (await app.app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workbench" })).rows;
    const row = rows.find((r) => r.key === `task/${taskId}`)?.value as { approvedCriterion?: { criterionId?: string } } | undefined;
    if (row?.approvedCriterion?.criterionId) return taskId;
    if (Date.now() > deadline) throw new Error("timed out waiting for the approved criterion fold");
    await Bun.sleep(15);
  }
};

const contextOf = async (app: ExpertTestApp, runId: string): Promise<unknown> => {
  const events: StoredEvent[] = [];
  for await (const event of app.app.runtime.service.events(LOCAL_OPERATOR, { runId })) events.push(event);
  const started = events.find((event) => event.eventType === "run.started");
  return (started?.metadata as { caseContext?: unknown } | undefined)?.caseContext;
};

describe("J-HANDOFF-case-context", () => {
  test("an exploratory context is validated, frozen into the execution snapshot, and carried on the run", async () => {
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      const result = (await invoke(app, "expert.converse", {
        expertId: "builder", workspaceId: app.workspaceId, message: "Explore the case.", requestId: "handoff-accepted",
        taskId: await approvedTaskId(app),
        caseContext: exploratory, assertedBy: "horizon:operator:win-1",
      })) as { assignmentId: string };
      const assignment = await waitForAssignment(app, result.assignmentId, (a) => !!a.runId);
      // Frozen into the execution snapshot: stable for the run's life.
      expect(assignment.execution.caseContext).toEqual(exploratory);
      expect(assignment.execution.assertedBy).toBe("horizon:operator:win-1");
      expect(assignment.execution.worldCorroboration).toBe("asserted");
      // Carried onto the run itself (Cognate adds the run principal).
      expect(await contextOf(app, assignment.runId!)).toMatchObject({ ...exploratory, principal: `wb-agent:builder` });
      // #214: the managed expert run also carries the approved criterion binding, resolved from
      // the assignment's named Task.
      const startedEvents: StoredEvent[] = [];
      for await (const event of app.app.runtime.service.events(LOCAL_OPERATOR, { runId: assignment.runId! })) startedEvents.push(event);
      const binding = (startedEvents.find((e) => e.eventType === "run.started")?.metadata as { admissionBinding?: { criterion?: { identity?: string }; governing_context?: string } } | undefined)?.admissionBinding;
      expect(binding?.criterion?.identity).toBe("crit:ac-1");
      expect(binding?.governing_context).toBe(`expert:${result.assignmentId}`);
    });
  });

  test("an evaluated context without episodeRef is refused with the published rule", async () => {
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      await expect(invoke(app, "expert.converse", {
        expertId: "builder", workspaceId: app.workspaceId, message: "Evaluated work.", requestId: "handoff-evaluated",
        caseContext: { ...exploratory, kind: "evaluated" }, assertedBy: "horizon:operator",
      })).rejects.toThrow(/episodeRef/);
    });
  });

  test("a malformed worldRef (a local execution digest presented as a CEP world) is refused", async () => {
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      await expect(invoke(app, "expert.converse", {
        expertId: "builder", workspaceId: app.workspaceId, message: "Malformed world.", requestId: "handoff-malformed",
        caseContext: { ...exploratory, worldRef: `sha256:${HEX}` }, assertedBy: "horizon:operator",
      })).rejects.toThrow(/worldRef/);
    });
  });

  test("assertedBy is recorded verbatim and is never itself a refusal", async () => {
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      const result = (await invoke(app, "expert.converse", {
        expertId: "builder", workspaceId: app.workspaceId, message: "Odd attribution.", requestId: "handoff-asserted-by",
        taskId: await approvedTaskId(app),
        caseContext: exploratory, assertedBy: "  whoever claims this  ",
      })) as { assignmentId: string };
      const assignment = await waitForAssignment(app, result.assignmentId, (a) => !!a.runId);
      expect(assignment.execution.assertedBy).toBe("  whoever claims this  ");
    });
  });

  test("with no caseContext the run carries none and the path is unchanged", async () => {
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      const result = (await invoke(app, "expert.converse", {
        expertId: "builder", workspaceId: app.workspaceId, message: "No case.", requestId: "handoff-none",
      })) as { assignmentId: string };
      const assignment = await waitForAssignment(app, result.assignmentId, (a) => !!a.runId);
      expect("caseContext" in assignment.execution).toBe(false);
      expect("assertedBy" in assignment.execution).toBe(false);
      expect("worldCorroboration" in assignment.execution).toBe(false);
      expect(await contextOf(app, assignment.runId!)).toBeUndefined();
    });
  }, 60_000);

  test("a case hand-off that names no approved Task is refused at once, and nothing is assigned", async () => {
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      const { taskId } = (await invoke(app, "task.create", {
        title: "Not approved", workspaceId: app.workspaceId,
        contract: { acceptance: [{ id: "ac-1", kind: "test", description: "case explored", required: true }] },
      })) as { taskId: string };
      for (let i = 0; i < 400; i += 1) {
        const rows = (await app.app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workbench" })).rows;
        if (rows.some((r) => r.key === `task/${taskId}`)) break;
        await Bun.sleep(15);
      }
      for (const named of [{}, { taskId }])
        await expect(invoke(app, "expert.converse", {
          expertId: "builder", workspaceId: app.workspaceId, message: "Explore the case.", requestId: `handoff-unapproved-${Object.keys(named).length}`,
          ...named, caseContext: exploratory, assertedBy: "horizon:operator:win-1",
        })).rejects.toThrow(/must name a Task whose criterion the operator approved/);
      expect(Object.keys((await waitForState(app, () => true, "state")).assignments)).toEqual([]);
    });
  });

  test("a refused start fails its own Assignment with the reason, and the next one still runs", async () => {
    await withExpertApp(responder, async (app) => {
      await configureDefaultRoutes(app);
      const service = app.app.runtime.service as unknown as { startRun: (caller: unknown, request: { correlationId?: string }) => Promise<unknown> };
      const startRun = service.startRun.bind(service);
      service.startRun = async (caller, request) => {
        if (request.correlationId?.startsWith("expert:refused:")) throw new ServiceError("failed_precondition", "admission_binding_missing: refused here");
        return startRun(caller, request);
      };
      const say = (id: string) => invoke(app, "expert.converse", { id, requestId: id, expertId: "builder", workspaceId: app.workspaceId, message: "Explore.", newConversation: true });
      await say("refused");
      await say("accepted");
      const refused = await waitForAssignment(app, "refused", (a) => a.status === "failed");
      expect(refused.runId).toBeNull();
      expect(refused.handoff?.failures).toEqual(["admission_binding_missing: refused here"]);
      // Its message is no longer waiting, so a later start does not take it along.
      const { messages } = await app.state();
      expect(Object.values(messages).filter((m) => m.assignmentId === refused.id && m.sender.kind === "human").map((m) => m.delivery)).toEqual(["cancelled"]);
      expect((await waitForAssignment(app, "accepted", (a) => !!a.runId)).runId).toBeTruthy();
      // The next request in the refused one's own conversation goes to the model without it.
      const before = app.providerCalls.length;
      await invoke(app, "expert.converse", { id: "again", requestId: "again", expertId: "builder", workspaceId: app.workspaceId, conversationId: refused.conversationId, message: "Look at the harbour." });
      await waitForAssignment(app, "again", (a) => a.status === "reconciliation-required");
      const sent = app.providerCalls.slice(before).map((call) => JSON.stringify(call.messages)).find((messages) => messages.includes("Look at the harbour."));
      expect(sent).toBeString();
      expect(sent).not.toContain("Explore.");
    });
  });
});
