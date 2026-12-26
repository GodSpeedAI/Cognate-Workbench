// SEA-Forge#218: gate review on settled evidence.
//
// Plain acceptance requires every required non-human criterion FOLD-SETTLED for the currently
// approved revision (Q25 literal) and every required human criterion closed by a direct human
// close act. Local verdicts (operator evidence passes, worker returns) satisfy submission
// readiness only — submission is not acceptance. An explicit override (reason required, unsettled
// set derived server-side from the outcome fold) accepts honestly as "accepted, not settled",
// frozen for that disposition, never usable as proof, operationalization, or automation seed.
import { describe, expect, test } from "bun:test";
import { settledAcceptanceReady } from "../src/workbench/ledger.ts";
import type { CriterionOutcome, TaskOutcomeRow } from "../src/workbench/outcomeProjection.ts";
import type { TaskRecord } from "../src/workbench/state.ts";
import type { EvidenceEntry, TaskContract } from "../src/workbench/types.ts";
import {
  LOCAL_OPERATOR,
  SYSTEM,
  allEvents,
  approveForTest,
  bootApp,
  createTask,
  fullContract,
  injectSettlement,
  inv,
  rowsWithPrefix,
  seedWorkspaceOnly,
  waitForRow,
  waitUntil,
  withTempHome,
  type AppServer,
} from "./wb-helpers.ts";

const outcomeOf = async (app: AppServer, taskId: string): Promise<TaskOutcomeRow | undefined> => {
  const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "task-outcomes" })).rows;
  return rows.find((r) => r.key === `outcome/task/${taskId}`)?.value as unknown as TaskOutcomeRow | undefined;
};

const decidedPayloads = async (app: AppServer): Promise<Record<string, unknown>[]> =>
  (await allEvents(app))
    .filter((e) => e.eventType === "workbench.review.decided")
    .map((e) => e.payload as Record<string, unknown>);

const TWO_CRITERIA_CONTRACT = (workspaceId: string): Partial<TaskContract> => ({
  ...fullContract(workspaceId),
  acceptance: [
    { id: "ac-1", kind: "test", description: "unit tests pass", required: true },
    { id: "ac-3", kind: "human", description: "reviewer accepts", required: true },
  ],
});

/** Local-verdict path to READY_FOR_REVIEW for a two-criterion task (submission gate only). */
async function readyTwoCriteria(app: AppServer, client: Awaited<ReturnType<typeof bootApp>>["client"], workspaceId: string, title: string): Promise<string> {
  const taskId = await createTask(app, client, workspaceId, title, TWO_CRITERIA_CONTRACT(workspaceId));
  await inv(client, "task.contract.update", { taskId, contract: TWO_CRITERIA_CONTRACT(workspaceId) });
  await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => (t.contract.acceptance?.length ?? 0) === 2);
  const { evidenceId } = (await inv(client, "evidence.record", { taskId, kind: "test", status: "pass", summary: "unit tests pass locally", criterionId: "ac-1" })) as { evidenceId: string };
  await waitUntil("local evidence", async () => (await rowsWithPrefix(app, `evidence/${taskId}/`)).length === 1);
  await inv(client, "worker.return", { taskId, workerReturn: { changed: ["report.html"], tested: ["bun test"], evidence: [evidenceId], remaining: [], risks: [], readyForReview: true } });
  await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => !!t.workerReturn);
  await inv(client, "task.review.request", { taskId });
  await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "READY_FOR_REVIEW");
  return taskId;
}

describe("#218 settledAcceptanceReady (pure derivation over the outcome row)", () => {
  const criterion = (over: Partial<CriterionOutcome>): CriterionOutcome => ({
    criterionId: "ac-1",
    kind: "test",
    required: true,
    settled: false,
    verified: false,
    basis: {},
    assertions: [],
    humanAssertions: [],
    ...over,
  });
  const row = (over: Partial<TaskOutcomeRow>): TaskOutcomeRow => ({
    scope: "task",
    taskId: "T1",
    criteria: [],
    requiredCriteria: [
      { criterionId: "ac-1", kind: "test", required: true },
      { criterionId: "ac-3", kind: "human", required: true },
    ],
    acceptedNotSettled: false,
    dispositions: [],
    assertions: [],
    historical: [],
    localSettlements: [],
    history: [],
    unjoined: [],
    facts: [],
    ...over,
  });
  const approved = {
    criterionId: "crit:ac-1",
    criterionRevision: "rev-1",
    instrumentId: "instrument:json-check",
    instrumentRevision: "rev-1",
    executable: "bun",
    controlledInputs: ["test"],
    materialUnderTest: { identity: "material:report.html", revision: "rev-1" },
    algorithm: "sha256",
    encoding: "jcs-nfc-v1",
    digest: "a".repeat(64),
    approver: "principal:op",
    approvalRef: "approval:1",
    requirementSource: "issue:218",
    requirementKind: "test" as const,
    requiredStatus: "required" as const,
  };

  test("settled non-human + human-closed + material agreement is ready", () => {
    const ready = settledAcceptanceReady(row({
      approvedCriterion: approved,
      criteria: [
        criterion({ settled: true, verified: true, rung: "Settled", basis: { material: { identity: "material:report.html", revision: "rev-1" } } }),
        criterion({ criterionId: "ac-3", kind: "human", humanClosed: true, rung: "Observed" }),
      ],
    }));
    expect(ready.ready).toBe(true);
    expect(ready.blockers).toEqual([]);
    expect(ready.unsettledCriteria).toEqual([]);
  });

  test("a local-looking but unsettled required test criterion blocks, however it closed locally", () => {
    const blocked = settledAcceptanceReady(row({
      criteria: [
        criterion({ rung: "Observed", humanAssertions: ["ev-1"] }),
        criterion({ criterionId: "ac-3", kind: "human", humanClosed: true }),
      ],
    }));
    expect(blocked.ready).toBe(false);
    expect(blocked.unsettledCriteria.map((u) => u.criterionId)).toEqual(["ac-1"]);
    expect(blocked.blockers.join(" ")).toMatch(/ac-1.*not settled/);
  });

  test("a required human criterion blocks until directly human-closed (accept does not auto-close)", () => {
    const blocked = settledAcceptanceReady(row({
      criteria: [
        criterion({ settled: true, verified: true, rung: "Settled", basis: { material: { identity: "material:report.html", revision: "rev-1" } } }),
        criterion({ criterionId: "ac-3", kind: "human", humanClosed: false }),
      ],
    }));
    expect(blocked.ready).toBe(false);
    expect(blocked.unsettledCriteria.map((u) => u.criterionId)).toEqual(["ac-3"]);
    expect(blocked.blockers.join(" ")).toMatch(/ac-3.*human/);
  });

  test("measured material disagreeing with the approved pin blocks even when settled-shaped", () => {
    const blocked = settledAcceptanceReady(row({
      approvedCriterion: approved,
      criteria: [
        criterion({ settled: true, verified: true, basis: { material: { identity: "material:report.html", revision: "rev-2" } } }),
        criterion({ criterionId: "ac-3", kind: "human", humanClosed: true }),
      ],
    }));
    expect(blocked.ready).toBe(false);
    expect(blocked.unsettledCriteria.map((u) => u.criterionId)).toEqual(["ac-1"]);
  });

  test("a missing criteria row and a contradicted criterion both block and are named", () => {
    const missing = settledAcceptanceReady(row({ criteria: [criterion({ criterionId: "ac-3", kind: "human", humanClosed: true })] }));
    expect(missing.ready).toBe(false);
    expect(missing.unsettledCriteria.map((u) => u.criterionId)).toContain("ac-1");

    const contradicted = settledAcceptanceReady(row({
      criteria: [
        criterion({ verified: true, exit: { kind: "Contradicted", reason: "qualified contradiction" } }),
        criterion({ criterionId: "ac-3", kind: "human", humanClosed: true }),
      ],
    }));
    expect(contradicted.ready).toBe(false);
    expect(contradicted.unsettledCriteria[0]?.exit).toMatchObject({ kind: "Contradicted" });
  });
});

describe("#218 review gate (live app)", () => {
  test("AC1/AC2/AC3/AC4: local passes never plain-accept; human closes only human criteria; override freezes and never operationalizes", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const taskId = await readyTwoCriteria(app, client, workspaceId, "Gate me");
        // Approve ac-1 now so a late settlement can arrive after the override (AC4 freeze leg).
        const view = await approveForTest(client, taskId, "ac-1", { approvalRef: "approval:gate-1" });
        await waitUntil("approved in outcome row", async () => ((await outcomeOf(app, taskId))?.approvedCriterion ? true : undefined));

        // Plain acceptance is refused: the local test pass is not a settlement. No event recorded.
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-plain-1", note: "looks right" })).rejects.toThrow(/not settled/);
        expect((await waitForRow<TaskRecord>(app, `task/${taskId}`)).status).toBe("READY_FOR_REVIEW");
        expect((await decidedPayloads(app)).filter((p) => p.taskId === taskId)).toHaveLength(0);

        // AC2: a human cannot close a test criterion directly; an agent cannot close at all.
        await expect(inv(client, "task.criterion.human-close", { taskId, criterionId: "ac-1", note: "i say it passes" })).rejects.toThrow(/human-judgment|human criterion/);
        await expect(app.runtime.service.invoke(SYSTEM, { capability: "task.criterion.human-close", input: { taskId, criterionId: "ac-3" } as never })).rejects.toThrow(/human decision/);
        // The direct close on the human criterion works and changes no task status.
        await inv(client, "task.criterion.human-close", { taskId, criterionId: "ac-3", note: "I reviewed it myself" });
        const closed = await waitUntil("humanClosed in outcome", async () => {
          const c = (await outcomeOf(app, taskId))?.criteria.find((x) => x.criterionId === "ac-3");
          return c?.humanClosed === true ? c : undefined;
        });
        expect(closed.settled).toBe(false);
        expect(closed.rung).toBe("Observed");
        expect((await waitForRow<TaskRecord>(app, `task/${taskId}`)).status).toBe("READY_FOR_REVIEW");

        // Still no plain acceptance (ac-1 unsettled); override without a reason is refused.
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-plain-2" })).rejects.toThrow(/not settled/);
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-ovr-x", override: { reason: "  " } })).rejects.toThrow(/not settled|override/);

        // AC3: override with a reason accepts, recording the server-derived unsettled set.
        const out = (await inv(client, "task.review.decide", {
          taskId,
          decision: "accept",
          decisionId: "dec-ovr-1",
          note: "ship it",
          override: { reason: "SEA-Forge unavailable this week; tests inspected by hand" },
        })) as { status: string; decisionId: string };
        expect(out).toMatchObject({ status: "ACCEPTED", decisionId: "dec-ovr-1" });
        const decided = (await decidedPayloads(app)).filter((p) => p.taskId === taskId);
        expect(decided).toHaveLength(1);
        expect(decided[0]).toMatchObject({ decision: "accept", decisionId: "dec-ovr-1" });
        const override = decided[0]!.override as { reason: string; unsettledCriteria: { criterionId: string }[] };
        expect(override.reason).toContain("SEA-Forge unavailable");
        expect(override.unsettledCriteria.map((u) => u.criterionId)).toEqual(["ac-1"]);

        const task = await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "ACCEPTED");
        expect(task.humanApproved).toBe(false);
        expect(task.reviewOverride?.reason).toContain("SEA-Forge unavailable");
        // No synthetic acceptance evidence: the only human pass is the explicit close of ac-3.
        const humanPasses = (await rowsWithPrefix<EvidenceEntry>(app, `evidence/${taskId}/`)).filter((e) => e.kind === "human" && e.status === "pass");
        expect(humanPasses).toHaveLength(1);
        expect(humanPasses[0]?.criterionId).toBe("ac-3");

        const row = await waitUntil("override disposition folded", async () => {
          const r = await outcomeOf(app, taskId);
          return r?.disposition?.override ? r : undefined;
        });
        expect(row.acceptedNotSettled).toBe(true);
        expect(row.overrideLabel).toBe("accepted, not settled");
        expect(row.disposition?.override?.unsettledCriteria.map((u) => u.criterionId)).toEqual(["ac-1"]);

        // AC4: a late settlement raises the evidence rung but never upgrades the override.
        await injectSettlement(app, taskId, {
          criterionId: "ac-1",
          criterionRevision: view.criterionRevision,
          approvalRef: view.approvalRef,
          material: view.materialUnderTest,
          tag: "gate-late",
        });
        const late = await waitUntil("settled beside frozen override", async () => {
          const r = await outcomeOf(app, taskId);
          const c = r?.criteria.find((x) => x.criterionId === "ac-1");
          return c?.settled === true && r?.disposition?.override ? r : undefined;
        });
        expect(late.evidenceRung).toBe("Settled");
        expect(late.rung).toBe("Disposed");
        expect(late.acceptedNotSettled).toBe(true);
        expect(late.overrideLabel).toBe("accepted, not settled");
        expect(late.disposition?.decision).toBe("accept");

        // AC4 guards: an override acceptance neither operationalizes nor seeds automation.
        await expect(inv(client, "task.status.change", { taskId, to: "OPERATIONALIZED" })).rejects.toThrow(/only an accepted task/);
        await expect(inv(client, "automation.create", {
          name: "nightly",
          schedule: { kind: "daily", hour: 6, minute: 30, timezone: "UTC" },
          substrate: "local-service",
          acceptance: ["ok"],
          sourceTaskId: taskId,
        })).rejects.toThrow(/only an accepted workflow/);
        expect((await waitForRow<TaskRecord>(app, `task/${taskId}`)).status).toBe("ACCEPTED");

        // AC7 (sequential): the same decisionId returns the existing disposition, no second event.
        const dup = (await inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-ovr-1", override: { reason: "again" } })) as { status: string; duplicate?: boolean };
        expect(dup.status).toBe("ACCEPTED");
        expect((await decidedPayloads(app)).filter((p) => p.decisionId === "dec-ovr-1")).toHaveLength(1);
      } finally {
        await app.stop();
      }
    });
  }, 120_000);

  test("AC5: revision A plain-accepts bound to rev-1; approving B reopens unsettled with A history intact; B settles on its own measurement", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const taskId = await readyTwoCriteria(app, client, workspaceId, "Revisioned");
        const viewA = await approveForTest(client, taskId, "ac-1", { approvalRef: "approval:A", materialRevision: "rev-1", criterionRevision: "rev-1" });
        await injectSettlement(app, taskId, { criterionId: "ac-1", criterionRevision: "rev-1", approvalRef: "approval:A", material: viewA.materialUnderTest, tag: "revA" });
        await inv(client, "task.criterion.human-close", { taskId, criterionId: "ac-3", note: "reviewed" });

        const outA = (await inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-A", note: "accept A" })) as { status: string };
        expect(outA.status).toBe("ACCEPTED");
        const taskA = await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "ACCEPTED");
        expect(taskA.humanApproved).toBe(true);
        const rowA = await waitUntil("A disposition bound", async () => {
          const r = await outcomeOf(app, taskId);
          return r?.disposition?.decision === "accept" && r.disposition.material?.revision === "rev-1" ? r : undefined;
        });
        expect(rowA.disposition).toMatchObject({ decision: "accept", unbound: false, material: { revision: "rev-1" } });
        expect(rowA.disposition?.override).toBeUndefined();
        expect(rowA.acceptedNotSettled).toBe(false);
        expect(rowA.dispositions).toHaveLength(1);

        // Editing to revision B: approving B on the ACCEPTED task opens a new review cycle.
        const viewB = await approveForTest(client, taskId, "ac-1", { approvalRef: "approval:B", materialRevision: "rev-2", criterionRevision: "rev-2" });
        expect(viewB.criterionRevision).toBe("rev-2");
        const reopened = await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "READY_FOR_REVIEW");
        expect(reopened.humanApproved).toBe(false);
        const rowB = await waitUntil("B unsettled, A superseded", async () => {
          const r = await outcomeOf(app, taskId);
          const c = r?.criteria.find((x) => x.criterionId === "ac-1");
          return c && c.settled === false && c.superseded === true ? r : undefined;
        });
        // A's history is unchanged: first disposition still bound to rev-1 material.
        expect(rowB.dispositions).toHaveLength(1);
        expect(rowB.dispositions[0]).toMatchObject({ decisionId: "dec-A", decision: "accept", material: { revision: "rev-1" } });

        // B plain-accepts refused until its own measurement settles.
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-B-early" })).rejects.toThrow(/not settled/);
        await injectSettlement(app, taskId, { criterionId: "ac-1", criterionRevision: "rev-2", approvalRef: "approval:B", material: viewB.materialUnderTest, tag: "revB" });
        const outB = (await inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-B", note: "accept B" })) as { status: string };
        expect(outB.status).toBe("ACCEPTED");
        const rowBB = await waitUntil("B accepted", async () => {
          const r = await outcomeOf(app, taskId);
          return r?.dispositions.length === 2 && r.dispositions[1]?.material?.revision === "rev-2" ? r : undefined;
        });
        expect(rowBB.dispositions[0]).toMatchObject({ decisionId: "dec-A", material: { revision: "rev-1" } });
        expect(rowBB.dispositions[1]).toMatchObject({ decisionId: "dec-B", decision: "accept", material: { revision: "rev-2" } });
        expect(rowBB.disposition?.material?.revision).toBe("rev-2");
        expect(rowBB.acceptedNotSettled).toBe(false);
        const taskBB = await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "ACCEPTED");
        expect(taskBB.humanApproved).toBe(true);
      } finally {
        await app.stop();
      }
    });
  }, 120_000);

  test("AC6/AC7: rework is a recorded disposition in history; concurrent duplicate decides fold once", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const taskId = await readyTwoCriteria(app, client, workspaceId, "Cycle me");
        await inv(client, "task.criterion.human-close", { taskId, criterionId: "ac-3", note: "reviewed" });

        await inv(client, "task.review.decide", { taskId, decision: "rework", decisionId: "dec-rework-1", note: "show the net revenue line" });
        const reworked = await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "REWORK");
        expect(reworked.humanApproved).toBe(false);
        const entries = await rowsWithPrefix<EvidenceEntry>(app, `evidence/${taskId}/`);
        expect(entries.some((e) => e.kind === "human" && e.status === "fail" && e.summary.includes("net revenue"))).toBe(true);

        await inv(client, "task.review.request", { taskId });
        await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "READY_FOR_REVIEW");

        // Two concurrent decides with the SAME decisionId: one disposition, both calls succeed.
        const input = { taskId, decision: "accept", decisionId: "dec-cycle-1", override: { reason: "accepted after rework without settlement" } };
        const [first, second] = await Promise.all([
          inv(client, "task.review.decide", input) as Promise<{ status: string }>,
          inv(client, "task.review.decide", input) as Promise<{ status: string }>,
        ]);
        expect(first.status).toBe("ACCEPTED");
        expect(second.status).toBe("ACCEPTED");
        expect((await decidedPayloads(app)).filter((p) => p.decisionId === "dec-cycle-1")).toHaveLength(1);
        expect((await decidedPayloads(app)).filter((p) => p.taskId === taskId)).toHaveLength(2);

        const row = await waitUntil("both dispositions folded", async () => {
          const r = await outcomeOf(app, taskId);
          return r?.dispositions.length === 2 ? r : undefined;
        });
        expect(row.dispositions.map((d) => d.decision)).toEqual(["rework", "accept"]);
        expect(row.dispositions[0]).toMatchObject({ decisionId: "dec-rework-1", decision: "rework" });
        expect(row.dispositions[1]?.override?.reason).toContain("after rework");
        const task = await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "ACCEPTED");
        expect(task.reviewDispositions?.map((d) => d.decision)).toEqual(["rework", "accept"]);
      } finally {
        await app.stop();
      }
    });
  }, 120_000);

  test("gate honesty: a contradicted criterion plain-refuses and headlines the override unsettled set", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const taskId = await readyTwoCriteria(app, client, workspaceId, "Contradict me");
        const view = await approveForTest(client, taskId, "ac-1", { approvalRef: "approval:contra" });
        await injectSettlement(app, taskId, {
          criterionId: "ac-1",
          criterionRevision: view.criterionRevision,
          approvalRef: view.approvalRef,
          material: view.materialUnderTest,
          outcome: "contradicted",
          tag: "contra",
        });
        await inv(client, "task.criterion.human-close", { taskId, criterionId: "ac-3", note: "reviewed" });
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-contra-plain" })).rejects.toThrow(/not settled/);
        await inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-contra-ovr", override: { reason: "contradiction noted; accept anyway" } });
        const row = await waitUntil("contra override folded", async () => {
          const r = await outcomeOf(app, taskId);
          return r?.disposition?.override ? r : undefined;
        });
        const unsettled = row.disposition!.override!.unsettledCriteria;
        expect(unsettled.map((u) => u.criterionId)).toEqual(["ac-1"]);
        expect(unsettled[0]?.exit).toMatchObject({ kind: "Contradicted" });
        // An agent caller still cannot decide at all.
        await expect(app.runtime.service.invoke(SYSTEM, { capability: "task.review.decide", input: { taskId, decision: "rework" } as never })).rejects.toThrow(/human decision/);
      } finally {
        await app.stop();
      }
    });
  }, 120_000);

  test("a decision waits for views that are behind, and refuses rather than accept on what they showed before", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      const service = app.runtime.service;
      const read = service.readProjection.bind(service);
      const now = async () => new Map(await Promise.all(["workbench", "task-outcomes"].map(async (name) => [name, await read(LOCAL_OPERATOR, { name })] as const)));
      /** Views as they were before, for the next `reads` reads of them. */
      const holdBack = (old: Awaited<ReturnType<typeof now>>, reads: number) => {
        (service as { readProjection: typeof read }).readProjection = async (caller, request) => {
          const before = old.get(request.name);
          return before && reads-- > 0 ? before : read(caller, request);
        };
      };
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const taskId = await readyTwoCriteria(app, client, workspaceId, "Behind");
        const view = await approveForTest(client, taskId, "ac-1", { approvalRef: "approval:A", materialRevision: "rev-1", criterionRevision: "rev-1" });
        await injectSettlement(app, taskId, { criterionId: "ac-1", criterionRevision: "rev-1", approvalRef: "approval:A", material: view.materialUnderTest, tag: "behind" });
        await waitUntil("measured", async () => (await outcomeOf(app, taskId))?.criteria.find((c) => c.criterionId === "ac-1")?.settled);

        // Settled for rev-1 and closed by the person, then rev-2 is approved: the old view still reads as ready.
        await inv(client, "task.criterion.human-close", { taskId, criterionId: "ac-3", note: "reviewed" });
        await waitUntil("ready", async () => settledAcceptanceReady((await outcomeOf(app, taskId))!).ready);
        const ready = await now();
        await approveForTest(client, taskId, "ac-1", { approvalRef: "approval:B", materialRevision: "rev-2", criterionRevision: "rev-2" });
        holdBack(ready, Infinity);
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-old" })).rejects.toThrow(/still catching up/);
        // Once the views follow, the decision is made on rev-2, which nothing has measured.
        holdBack(ready, 6);
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "dec-old" })).rejects.toThrow(/ac-1/);
        expect(await decidedPayloads(app)).toHaveLength(0);

        // The other way round: closed a moment ago, and the view does not show it yet.
        const second = await readyTwoCriteria(app, client, workspaceId, "Just closed");
        const own = await approveForTest(client, second, "ac-1", { approvalRef: "approval:C", materialRevision: "rev-1", criterionRevision: "rev-1" });
        await injectSettlement(app, second, { criterionId: "ac-1", criterionRevision: "rev-1", approvalRef: "approval:C", material: own.materialUnderTest, tag: "closed" });
        await waitUntil("measured", async () => (await outcomeOf(app, second))?.criteria.find((c) => c.criterionId === "ac-1")?.settled);
        const open = await now();
        await inv(client, "task.criterion.human-close", { taskId: second, criterionId: "ac-3", note: "reviewed" });
        holdBack(open, 6);
        expect(await inv(client, "task.review.decide", { taskId: second, decision: "accept", decisionId: "dec-now" })).toMatchObject({ status: "ACCEPTED" });

        // Another version is approved while the decision is being made: the acceptance did not see it, and is void.
        const third = await readyTwoCriteria(app, client, workspaceId, "Midway");
        const first = await approveForTest(client, third, "ac-1", { approvalRef: "approval:D", materialRevision: "rev-1", criterionRevision: "rev-1" });
        await injectSettlement(app, third, { criterionId: "ac-1", criterionRevision: "rev-1", approvalRef: "approval:D", material: first.materialUnderTest, tag: "midway" });
        await inv(client, "task.criterion.human-close", { taskId: third, criterionId: "ac-3", note: "reviewed" });
        await waitUntil("ready", async () => settledAcceptanceReady((await outcomeOf(app, third))!).ready);
        const settled = (await now()).get("task-outcomes")!;
        let workbenchReads = 0;
        let shown = 0;
        let approving: Promise<unknown> | undefined;
        // Only what reads after the approval is on record gets the old outcome. Recording it reads the views as well.
        let approved = false;
        (service as { readProjection: typeof read }).readProjection = async (caller, request) => {
          if (request.name === "workbench" && ++workbenchReads === 2) {
            const before = await read(caller, request);
            approving = approveForTest(client, third, "ac-1", { approvalRef: "approval:E", materialRevision: "rev-2", criterionRevision: "rev-2" });
            await approving;
            approved = true;
            return before;
          }
          // The decision reads the outcome as it was before that approval.
          return request.name === "task-outcomes" && approved && !shown++ ? settled : read(caller, request);
        };
        await expect(inv(client, "task.review.decide", { taskId: third, decision: "accept", decisionId: "dec-mid" }))
          // Refused either way: before it is recorded when the approval is already seen, or after.
          .rejects.toThrow(/changed while this was being decided|not for rev-2, which was approved last/);
        await approving;
        (service as { readProjection: typeof read }).readProjection = read;
        expect((await outcomeOf(app, third))?.dispositions).toHaveLength(0);
        const shownDecisions = async () => JSON.stringify((await read(LOCAL_OPERATOR, { name: "conversation" })).rows).split('"dec-mid"').length - 1;
        expect(await shownDecisions()).toBe(0);
        // Nothing is kept of it: the same decision, sent again with a reason, is taken.
        await waitForRow<TaskRecord>(app, `task/${third}`, (t) => t.status === "READY_FOR_REVIEW");
        expect(await inv(client, "task.review.decide", { taskId: third, decision: "accept", decisionId: "dec-mid", override: { reason: "reviewed by hand" } })).toMatchObject({ status: "ACCEPTED" });

        // An earlier approval sent again is not accepted on the results of the later one.
        const fourth = await readyTwoCriteria(app, client, workspaceId, "Back again");
        const older = { approvalRef: "approval:F", materialRevision: "rev-1", criterionRevision: "rev-1" };
        await approveForTest(client, fourth, "ac-1", older);
        const later = await approveForTest(client, fourth, "ac-1", { approvalRef: "approval:G", materialRevision: "rev-2", criterionRevision: "rev-2" });
        await injectSettlement(app, fourth, { criterionId: "ac-1", criterionRevision: "rev-2", approvalRef: "approval:G", material: later.materialUnderTest, tag: "back" });
        await inv(client, "task.criterion.human-close", { taskId: fourth, criterionId: "ac-3", note: "reviewed" });
        await approveForTest(client, fourth, "ac-1", older);
        await expect(inv(client, "task.review.decide", { taskId: fourth, decision: "accept" })).rejects.toThrow(/results shown are for version rev-2, not for rev-1/);
      } finally {
        await app.stop();
      }
    });
  }, 120_000);
});
