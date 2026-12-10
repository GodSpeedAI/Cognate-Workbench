// Journey J-WB-review-gate (V-008, V-009): produced, tested, ready for review and accepted are
// different facts. A worker claiming "done" is not acceptance; only a person accepts.
import { describe, expect, test } from "bun:test";
import { ledgerRows, openRequired, reviewReadiness } from "../src/workbench/ledger.ts";
import type { TaskOutcomeRow } from "../src/workbench/outcomeProjection.ts";
import type { TaskRecord } from "../src/workbench/state.ts";
import type { EvidenceEntry, WorkerReturn } from "../src/workbench/types.ts";
import { LOCAL_OPERATOR, SYSTEM, bootApp, createTask, fullContract, rowsWithPrefix, seedWorkspaceOnly, waitForRow, waitUntil, withTempHome, type AppServer, inv } from "./wb-helpers.ts";

const evidenceOf = (app: AppServer, taskId: string) => rowsWithPrefix<EvidenceEntry>(app, `evidence/${taskId}/`);

/** #217: the outcome-ladder row for a task, read from the `task-outcomes` fold. */
const outcomeOf = async (app: AppServer, taskId: string): Promise<TaskOutcomeRow | undefined> => {
  const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "task-outcomes" })).rows;
  return rows.find((r) => r.key === `outcome/task/${taskId}`)?.value as unknown as TaskOutcomeRow | undefined;
};

describe("J-WB-review-gate", () => {
  test("V-008 and V-009: readiness needs the whole return contract and independent evidence; acceptance is human-only", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const taskId = await createTask(app, client, workspaceId, "Compute totals", fullContract(workspaceId));
        await inv(client, "task.contract.update", { taskId, contract: fullContract(workspaceId) });
        await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => (t.contract.acceptance?.length ?? 0) === 3);

        // The worker says it is done, but reported nothing: not ready, and the blockers say why.
        await inv(client, "worker.return", { taskId, workerReturn: { changed: [], tested: [], evidence: [], remaining: [], risks: [], readyForReview: true } satisfies WorkerReturn });
        await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.finished);
        await expect(inv(client, "task.review.request", { taskId })).rejects.toThrow(/changed files not reported.*tests not reported.*evidence not attached/s);

        // Passing tests recorded, full return contract: STILL blocked, because an independent check is required (V-009).
        const { evidenceId } = (await inv(client, "evidence.record", { taskId, kind: "test", status: "pass", summary: "4 of 4 unit tests pass", criterionId: "ac-1", source: "bun test" })) as { evidenceId: string };
        await waitUntil("test evidence", async () => (await evidenceOf(app, taskId)).length === 1);
        await inv(client, "worker.return", { taskId, workerReturn: { changed: ["report.html"], tested: ["bun test"], evidence: [evidenceId], remaining: [], risks: [], readyForReview: true } });
        await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.workerReturn?.changed.length === 1);
        await expect(inv(client, "task.review.request", { taskId })).rejects.toThrow(/independent check required but tests alone passed/);

        // The done taxonomy stays separated: finished and produced, but not tested-closed, not accepted.
        const task = await waitForRow<TaskRecord>(app, `task/${taskId}`);
        const rows = ledgerRows(task.contract.acceptance ?? [], await evidenceOf(app, taskId));
        expect(openRequired(rows).filter((r) => r.kind !== "human").map((r) => r.criterionId)).toEqual(["ac-2"]);
        // #217 ladder row (rewritten from the old done-taxonomy assertion): the worker
        // finished and produced files, but the only pass is a non-user-sourced assertion,
        // so the authoritative rung is still Proposed and nothing is settled. The retained
        // workflow booleans say finished+produced; the ladder does not upgrade them.
        expect(task.finished).toBe(true);
        expect(task.produced).toBe(true);
        expect(reviewReadiness({ acceptance: task.contract.acceptance ?? [], entries: await evidenceOf(app, taskId), ...(task.workerReturn ? { workerReturn: task.workerReturn } : {}) }).ready).toBe(false);
        const midOutcome = await waitUntil("outcome row Proposed", async () => {
          const row = await outcomeOf(app, taskId);
          return row?.rung === "Proposed" && row.assertions.length > 0 ? row : undefined;
        });
        expect(midOutcome.criteria.find((c) => c.criterionId === "ac-1")?.settled).toBe(false);
        expect(midOutcome.criteria.find((c) => c.criterionId === "ac-1")?.verified).toBe(false);

        // The independent check closes the gap.
        await inv(client, "evidence.record", { taskId, kind: "independent-check", status: "pass", summary: "totals match the independent calculation", criterionId: "ac-2" });
        await waitUntil("independent evidence", async () => (await evidenceOf(app, taskId)).length === 2);
        await inv(client, "task.review.request", { taskId });
        await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "READY_FOR_REVIEW");

        // Ready for review is not accepted, and an agent (non-user principal) cannot accept.
        await expect(app.runtime.service.invoke(SYSTEM, { capability: "task.review.decide", input: { taskId, decision: "accept" } as never })).rejects.toThrow(/human decision/);
        expect((await waitForRow<TaskRecord>(app, `task/${taskId}`)).status).toBe("READY_FOR_REVIEW");

        // A reviewer asks for rework: the task goes back, with the decision recorded as failed human evidence.
        await inv(client, "task.review.decide", { taskId, decision: "rework", decisionId: "wb-rework", note: "show the net revenue line" });
        const reworked = await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "REWORK");
        expect(reworked.humanApproved).toBe(false);
        expect((await evidenceOf(app, taskId)).some((e) => e.kind === "human" && e.status === "fail" && e.summary.includes("net revenue"))).toBe(true);

        // Rework, resubmit. #218: local passes satisfy submission only — plain acceptance is
        // refused because no required non-human criterion is settled by SEA-Forge.
        await inv(client, "task.review.request", { taskId });
        await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "READY_FOR_REVIEW");
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "wb-plain", note: "looks right" })).rejects.toThrow(/not settled/);
        expect((await waitForRow<TaskRecord>(app, `task/${taskId}`)).status).toBe("READY_FOR_REVIEW");

        // The reviewer closes the human-judgment criterion directly, then accepts by explicit
        // override: the unsettled set is derived server-side and frozen on the disposition.
        await inv(client, "task.criterion.human-close", { taskId, criterionId: "ac-3", note: "reviewer accepts" });
        await inv(client, "task.review.decide", {
          taskId,
          decision: "accept",
          decisionId: "wb-ovr",
          note: "looks right",
          override: { reason: "totals inspected by hand; no SEA settlement recorded" },
        });
        const accepted = await waitForRow<TaskRecord>(app, `task/${taskId}`, (t) => t.status === "ACCEPTED");
        // An override never sets humanApproved: the task must not operationalize or seed automation.
        expect(accepted.humanApproved).toBe(false);
        expect(accepted.reviewOverride?.unsettledCriteria.map((u) => u.criterionId)).toEqual(["ac-1", "ac-2"]);
        // The human criterion is closed by the direct close act's observable evidence.
        const finalRows = ledgerRows(accepted.contract.acceptance ?? [], await evidenceOf(app, taskId));
        expect(finalRows.find((r) => r.criterionId === "ac-3")?.state).toBe("closed");
        // #218 ladder row: the disposition is recorded (Disposed) with its frozen override —
        // no required non-human criterion was ever settled, and the label never upgrades.
        const finalOutcome = await waitUntil("outcome row Disposed", async () => {
          const row = await outcomeOf(app, taskId);
          // The earlier rework also folds to Disposed; wait for the accept disposition itself.
          return row?.rung === "Disposed" && row.disposition?.decision === "accept" ? row : undefined;
        });
        expect(finalOutcome.disposition).toMatchObject({ decision: "accept", decisionId: "wb-ovr", unbound: true });
        expect(finalOutcome.disposition?.override?.unsettledCriteria.map((u) => u.criterionId)).toEqual(["ac-1", "ac-2"]);
        expect(finalOutcome.acceptedNotSettled).toBe(true);
        expect(finalOutcome.overrideLabel).toBe("accepted, not settled");
        expect(finalOutcome.criteria.find((c) => c.criterionId === "ac-1")?.settled).toBe(false);
        expect(finalOutcome.dispositions.map((d) => d.decision)).toEqual(["rework", "accept"]);
        // Retrying the same decisionId returns the existing disposition; a new decision is refused.
        const dup = (await inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "wb-ovr" })) as { status: string };
        expect(dup.status).toBe("ACCEPTED");
        await expect(inv(client, "task.review.decide", { taskId, decision: "accept", decisionId: "wb-second" })).rejects.toThrow(/not READY_FOR_REVIEW/);
      } finally {
        await app.stop();
      }
    });
  }, 60_000);
});
