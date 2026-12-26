// #211 through the Workbench seam: the operator adopts a Task criterion and pins its instrument;
// the Task row folds the approved-criterion view (digest + approver); an agent cannot adopt one; and
// an agent-written pass records as an assertion that never closes a criterion. The reducer and the
// ledger stay pure, so the durable event is the only truth.
import { describe, expect, test } from "bun:test";
import { workbenchComponent } from "../src/capabilities/workbench.ts";
import { reduceWorkbench } from "../src/workbench/reducer.ts";
import { ledgerRows, reviewReadiness } from "../src/workbench/ledger.ts";
import { readApprovedCriterionView } from "../src/workbench/criterion.ts";
import type { TaskRecord } from "../src/workbench/state.ts";
import type { AcceptanceCriterion, EvidenceEntry } from "../src/workbench/types.ts";

const USER = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };
const AGENT = { actor: { id: "wb-agent:coding", kind: "agent" as const }, tenant: "local" };

const ACCEPTANCE: readonly AcceptanceCriterion[] = [
  { id: "ac-1", kind: "test", description: "config.json parses as JSON", required: true },
  { id: "ac-human", kind: "human", description: "reviewer accepts", required: true },
];

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "T1",
    title: "Migrate config",
    workspaceId: "ws-1",
    status: "BRIEFING",
    contract: { acceptance: ACCEPTANCE },
    finished: false,
    produced: false,
    humanApproved: false,
    operationalized: false,
    createdAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  };
}

function harness(t: TaskRecord, recorded: "completed" | "failed" = "completed") {
  const log: { type: string; payload: any }[] = [];
  // The board follows the record a few reads later, as the real one can.
  let behind = 3;
  const board = () => {
    const approved = log.find((e) => e.type === "workbench.task.criterion.approved");
    return approved && --behind < 0 ? { ...t, approvedCriterion: approved.payload } : t;
  };
  const service = {
    readProjection: async () => ({ rows: [{ key: `task/${t.id}`, value: board() }] }),
    startRun: async (_caller: unknown, req: { input: { events: readonly { type: string; payload: any }[] } }) => {
      for (const e of req.input.events) log.push({ type: e.type, payload: e.payload });
      return { runId: `r${log.length}` };
    },
    getRun: async () => ({ status: recorded }),
    events: async function* () {}, // nothing to wait for
  };
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<any>>();
  workbenchComponent({ getService: () => service as never, systemCaller: USER as never, semanticRefs: {} }).activate({
    provide: (c: { id: string }, h: (input: unknown, ctx: unknown) => Promise<any>) => handlers.set(c.id, h),
  } as never);
  const call = (id: string, input: unknown, ctx: unknown) => handlers.get(id)!(input, ctx);
  return { call, log, shown: () => behind < 0 };
}

const INSTRUMENT = {
  identity: "instrument:json-check",
  revision: "rev-1",
  executable: "bun",
  controlledInputs: ["test/config-parse.test.ts"],
  materialUnderTest: { identity: "material:config.json", revision: "rev-1" },
};

describe("task.criterion.approve", () => {
  test("an approval that could not be recorded is not reported as given", async () => {
    const h = harness(task(), "failed");
    await expect(h.call("task.criterion.approve", { taskId: "T1", requirementSource: "issue:211", instrument: INSTRUMENT }, USER)).rejects.toThrow(/recording failed/);
  });

  test("the operator adopts the first required criterion and the recorded snapshot carries its digest and approver", async () => {
    const h = harness(task());
    const view = await h.call(
      "task.criterion.approve",
      {
        taskId: "T1",
        contractRevision: "rev-2",
        requirementSource: "issue:GodSpeedAI/Cognate-Workbench#211",
        instrument: INSTRUMENT,
        declaration: { expectedProperty: "schemaVersion === 2 with name preserved", units: "boolean", measurementInputs: ["config.json"], effectiveInvocation: "bun test", containmentScope: "linux-bubblewrap", unobservedLimits: ["network egress"] },
      },
      USER,
    );
    expect(view.criterionId).toBe("crit:ac-1");
    expect(view.criterionRevision).toBe("rev-1");
    expect(view.instrumentId).toBe("instrument:json-check");
    expect(view.encoding).toBe("jcs-nfc-v1");
    expect(view.digest).toHaveLength(64);
    expect(view.approver).toBe("operator");
    expect(view.requirementSource).toBe("issue:GodSpeedAI/Cognate-Workbench#211");
    expect(view.requiredStatus).toBe("required");

    expect(h.shown()).toBe(true);
    const recorded = h.log.find((e) => e.type === "workbench.task.criterion.approved");
    expect(recorded?.payload).toMatchObject({ taskId: "T1", criterionId: "crit:ac-1", digest: view.digest, approver: "operator" });

    // The recorded event folds onto the Task row as the surfaced view.
    const wrote = reduceWorkbench(recorded!.type, recorded!.payload, "2026-12-09T00:00:00.000Z", "e1", (k) => (k === "task/T1" ? task() : undefined));
    const row = wrote[0]!.value as unknown as TaskRecord;
    expect(row.approvedCriterion).toMatchObject({ criterionId: "crit:ac-1", digest: view.digest, approver: "operator" });
  });

  test("an agent cannot adopt a criterion, and a nonsensical adoption (no requirement source) is refused", async () => {
    const h = harness(task());
    const approvedEvents = () => h.log.filter((e) => e.type === "workbench.task.criterion.approved");
    await expect(
      h.call("task.criterion.approve", { taskId: "T1", requirementSource: "issue:211", instrument: INSTRUMENT }, AGENT),
    ).rejects.toThrow(/direct operator/);
    expect(approvedEvents()).toHaveLength(0);
    await expect(
      h.call("task.criterion.approve", { taskId: "T1", instrument: INSTRUMENT }, USER),
    ).rejects.toThrow(/requirement source/);
    expect(approvedEvents()).toHaveLength(0);
  });
});

describe("agent evidence is an assertion", () => {
  test("an agent's pass records as an assertion that does not close the criterion; an operator's pass closes it", async () => {
    const h = harness(task());
    const agentPass = await h.call("evidence.record", { taskId: "T1", kind: "test", status: "pass", summary: "agent says it passes", criterionId: "ac-1" }, AGENT);
    expect(agentPass.assertion).toBe(true);
    const assertionEntry = h.log[0]!.payload.entry as EvidenceEntry;
    expect(assertionEntry.assertion).toBe(true);

    const rows = ledgerRows(ACCEPTANCE, [assertionEntry]);
    const row = rows.find((r) => r.criterionId === "ac-1")!;
    expect(row.state).toBe("open");
    expect(row.assertions).toEqual([assertionEntry.id]);

    // Readiness with an assertion-only required criterion stays blocked.
    const readiness = reviewReadiness({
      acceptance: ACCEPTANCE,
      entries: [assertionEntry],
      workerReturn: { changed: ["config.json"], tested: ["bun test"], evidence: [assertionEntry.id], remaining: [], risks: [], readyForReview: true },
    });
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers.join("; ")).toMatch(/criterion ac-1 \(test\) not closed/);

    // A direct operator's pass is not an assertion and closes the criterion.
    const operatorPass = await h.call("evidence.record", { taskId: "T1", kind: "test", status: "pass", summary: "operator-observed pass", criterionId: "ac-1" }, USER);
    expect(operatorPass.assertion).toBeUndefined();
    const operatorEntry = h.log[1]!.payload.entry as EvidenceEntry;
    expect(operatorEntry.assertion).toBeUndefined();
    expect(ledgerRows(ACCEPTANCE, [operatorEntry]).find((r) => r.criterionId === "ac-1")!.state).toBe("closed");
  });

  test("legacy evidence rows (no assertion field) keep their historical closing attribution", () => {
    const legacy: EvidenceEntry = { id: "ev-legacy", taskId: "T1", kind: "test", status: "pass", summary: "recorded before the field existed", criterionId: "ac-1" };
    const row = ledgerRows(ACCEPTANCE, [legacy]).find((r) => r.criterionId === "ac-1")!;
    expect(row.state).toBe("closed");
    expect(row.assertions).toEqual([]);
  });
});

describe("legacy readability", () => {
  test("a row without the approved-criterion fields reads as no approval rather than throwing", () => {
    expect(readApprovedCriterionView(undefined)).toBeUndefined();
    expect(readApprovedCriterionView({ taskId: "T1" })).toBeUndefined();
    expect(readApprovedCriterionView({ criterionId: "crit:ac-1", digest: "too-short" })).toBeUndefined();
    // A recorded row with a digest is read; absent optional fields fall back to safe defaults.
    const view = readApprovedCriterionView({ criterionId: "crit:ac-1", digest: "a".repeat(64), approver: "operator" });
    expect(view).toMatchObject({ criterionId: "crit:ac-1", encoding: "jcs-nfc-v1", algorithm: "sha256", approver: "operator", requiredStatus: "required" });
  });
});
