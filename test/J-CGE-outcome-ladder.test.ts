// SEA-Forge#217: the outcome ladder fold (`task-outcomes` projection).
//
// One pure fold turns attributed records into per-Task / per-attempt / per-operation
// rung+exit rows. The rules under test are the coordinator rulings on the exploration:
// non-strict fold-and-mark wrapper with fold-internal demotion (legacy = historical
// labels only, claim/undefined refused by the wrapper, claim assertions reach the fold
// only through `record()` under an enforcing runner), the Q2 agent-pass rule, the Q3
// local-settlement label, Q4 operation-scope legacy settlements, Q5 material binding on
// settlement records + unbound dispositions, and Q6 latest-approved-revision closure.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { ProjectionRunner } from "@godspeedai/cognate-projections";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import { establishingPolicyDigest, PROJECTION_REGISTRY } from "../src/server.ts";
import { withEstablishmentAuthority } from "../src/workbench/establishment.ts";
import type { AttemptOutcomeRow, CriterionOutcome, OperationOutcomeRow, TaskOutcomeRow } from "../src/workbench/outcomeProjection.ts";
import { DoneLadder } from "../src/ui/workbench/DoneLadder.tsx";
import { LedgerPanel } from "../src/ui/workbench/LedgerPanel.tsx";
import { ReviewCard } from "../src/ui/workbench/ReviewCard.tsx";
import type { LedgerRow } from "../src/workbench/ledger.ts";

const registered = PROJECTION_REGISTRY.find((e) => e.projection.name === "task-outcomes")!.projection;
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

interface FoldEvent {
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  readonly standing?: string;
  readonly eventId?: string;
  readonly runId?: string;
  readonly correlationId?: string;
  readonly metadata?: Record<string, unknown>;
}

class FoldState {
  readonly rows = new Map<string, Json>();
  readonly state = { get: (key: string): Json | undefined => this.rows.get(key) };
  applyWrites(writes: readonly { readonly key: string; readonly value: Json | null }[]): void {
    for (const w of writes) {
      if (w.value === null) this.rows.delete(w.key);
      else this.rows.set(w.key, w.value);
    }
  }
  row<T>(suffix: string): T | undefined {
    return this.rows.get(`local/outcome/${suffix}`) as T | undefined;
  }
  task(taskId = "T1"): TaskOutcomeRow | undefined { return this.row<TaskOutcomeRow>(`task/${taskId}`); }
  attempt(attemptId: string): AttemptOutcomeRow | undefined { return this.row<AttemptOutcomeRow>(`attempt/${attemptId}`); }
  operation(operationId: string): OperationOutcomeRow | undefined { return this.row<OperationOutcomeRow>(`operation/${operationId}`); }
}

let seq = 0;
async function fold(state: FoldState, events: readonly FoldEvent[]): Promise<FoldState> {
  for (const e of events) {
    seq += 1;
    const event = {
      eventId: e.eventId ?? `ev-${seq}`,
      eventType: e.eventType,
      tenant: "local",
      payload: e.payload,
      metadata: e.metadata ?? {},
      runId: e.runId ?? null,
      correlationId: e.correlationId ?? null,
      position: seq,
      recordedAt: "2026-12-10T00:00:00Z",
    } as unknown as StoredEvent;
    const writes = await registered.apply(event, state.state, e.standing as never);
    state.applyWrites(writes);
  }
  return state;
}

const acceptance = [
  { id: "ac-1", kind: "test", description: "tests pass", required: true },
  { id: "ac-3", kind: "human", description: "reviewer accepts", required: true },
];

const taskCreated = (taskId = "T1", acc: readonly unknown[] = acceptance): FoldEvent => ({
  eventType: "workbench.task.created",
  standing: "decision",
  payload: { task: { id: taskId, title: "Task", workspaceId: "w1", status: "READY", contract: { acceptance: acc } } },
});

const approval = (taskId = "T1", over: Record<string, unknown> = {}): FoldEvent => ({
  eventType: "workbench.task.criterion.approved",
  standing: "decision",
  payload: {
    taskId,
    criterionId: "crit:ac-1",
    criterionRevision: "rev-1",
    instrumentId: "instrument:json-check",
    instrumentRevision: "rev-1",
    executable: "bun",
    controlledInputs: ["test"],
    materialUnderTest: { identity: "material:config.json", revision: "rev-1" },
    algorithm: "sha256",
    encoding: "jcs-nfc-v1",
    digest: DIGEST_A,
    approver: "principal:operator",
    approvalRef: "approval:1",
    requirementSource: "issue:1",
    requirementKind: "test",
    requiredStatus: "required",
    ...over,
  },
});

const authorityAllowed = (taskId = "T1"): FoldEvent => ({
  eventType: "authority.decision.recorded",
  standing: "decision",
  payload: { decisionId: "dec-allow-1", point: "tool-loop", actorId: "agent-1", actorKind: "agent", capability: "tool.edit", outcome: "allowed", reasonCode: "ok", reason: "allowed", taskId },
});

const runStarted = (over: { taskId?: string; runId?: string; attemptId?: string; revision?: string; digest?: string; approvalRef?: string } = {}): FoldEvent => {
  const taskId = over.taskId ?? "T1";
  const runId = over.runId ?? "run-1";
  const attemptId = over.attemptId ?? "att-1";
  return {
    eventType: "run.started",
    standing: "enforcement",
    eventId: `run-started-${runId}`,
    runId,
    correlationId: "session:s1",
    payload: { input: { workspaceId: "w1", sessionId: "s1", taskId } },
    metadata: {
      agent: "agent.coding",
      admissionBinding: {
        version: "cge.admission-binding.v1",
        workspace: { owner: "cognate-workbench", kind: "workspace", identity: "workspace:w1", revision: over.revision ?? "rev-1" },
        task: { owner: "cognate-workbench", kind: "task", identity: `task:${taskId}`, revision: over.revision ?? "rev-1" },
        criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:ac-1", revision: over.revision ?? "rev-1" },
        criterion_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: over.digest ?? DIGEST_A, source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:ac-1", revision: over.revision ?? "rev-1" } },
        instrument_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: DIGEST_B, source: { owner: "cognate-workbench", kind: "instrument", identity: "instrument:json-check", revision: "rev-1" } },
        approval_ref: over.approvalRef ?? "approval:1",
        invocation_id: runId,
        attempt_id: attemptId,
        governing_context: "session:s1",
      },
    },
  };
};

const evidence = (over: Record<string, unknown> = {}): FoldEvent => ({
  eventType: "workbench.settlement.evidence",
  standing: "decision",
  runId: "run-1",
  payload: {
    runId: "run-1",
    workspaceId: "w1",
    path: "criterion",
    taskId: "T1",
    criterionId: "crit:ac-1",
    criterionRevision: "rev-1",
    attemptId: "att-1",
    invocationId: "run-1",
    observationId: "obs-1",
    exitCode: 0,
    timedOut: false,
    showingEligible: true,
    sxr: { status: "accepted", qualified: true, observationId: "obs-1" },
    ...over,
  },
});

const settlement = (over: Record<string, unknown> = {}, decisionOver: Record<string, unknown> = {}): FoldEvent => ({
  eventType: "workbench.settlement.recorded",
  standing: "decision",
  runId: "run-1",
  payload: {
    runId: "run-1",
    workspaceId: "w1",
    path: "criterion",
    taskId: "T1",
    criterionId: "crit:ac-1",
    criterionRevision: "rev-1",
    approvalRef: "approval:1",
    operationId: "op-1",
    capability: "tool.edit",
    status: "settled",
    final: true,
    settlementScope: "governed",
    receiptRef: "ledger-op-1",
    attemptId: "att-1",
    invocationId: "run-1",
    observationId: "obs-1",
    materialUnderTest: { identity: "material:config.json", revision: "rev-1" },
    criterionBasis: "sea-decision",
    criterionDecision: {
      outcome: "accepted",
      reasons: ["criterion satisfied on qualified evidence"],
      attempt_id: "att-1",
      operation_receipts: ["op-1"],
      observation: { identity: "obs-1" },
      ...decisionOver,
    },
    ...over,
  },
});

// #117: a governed settlement counts for the operation only with the relay path's verified receipt projection.
const receiptFor = (op = "op-1"): Record<string, unknown> => {
  const world = `world:workbench@sha256:${"a".repeat(64)}`;
  return {
    operationId: op, worldRef: world, decisionEnvelopeId: `env-authority_decision-${op}`, ledgerEntry: "ledger-receipt", receiptRef: "ledger-receipt",
    receiptProjection: { representation: "verified_projection", operation_id: op, subject_refs: ["cognate", op], world_ref: world, authority_decision_ref: `env-authority_decision-${op}`, issuer: "sea-forge-authority", status: "settled", final: true, ledger_id: "cognate-authority", ledger_entry: "ledger-receipt", payload_hash: `sha256:${"b".repeat(64)}`, envelope_id: `env-settlement_packet-${op}-1` },
  };
};

const criterionOf = (row: TaskOutcomeRow, id = "ac-1"): CriterionOutcome =>
  row.criteria.find((c) => c.criterionId === id) ?? (() => { throw new Error(`no criterion ${id} in ${JSON.stringify(row.criteria)}`); })();

describe("#217 rung walk: each rung from its required record, no-action task stays put", () => {
  test("Proposed -> Authorised -> Attempted -> Observed -> Verified+Settled -> Disposed", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated()]);
    expect(s.task()!.rung).toBe("Proposed");
    expect(criterionOf(s.task()!).rung).toBe("Proposed");

    await fold(s, [approval()]);
    expect(s.task()!.rung).toBe("Proposed");
    expect(s.task()!.approvedCriterion).toMatchObject({ criterionRevision: "rev-1", approvalRef: "approval:1" });

    await fold(s, [authorityAllowed()]);
    expect(s.task()!.rung).toBe("Authorised");

    await fold(s, [runStarted()]);
    expect(s.task()!.rung).toBe("Attempted");
    expect(s.attempt("att-1")).toMatchObject({ attemptId: "att-1", taskId: "T1", rung: "Attempted" });

    await fold(s, [evidence()]);
    expect(s.task()!.rung).toBe("Observed");
    expect(criterionOf(s.task()!).rung).toBe("Observed");

    await fold(s, [settlement(receiptFor())]);
    const settled = s.task()!;
    expect(settled.rung).toBe("Settled");
    expect(settled.exit).toBeUndefined();
    expect(criterionOf(settled)).toMatchObject({ rung: "Settled", settled: true, verified: true });
    expect(criterionOf(settled).basis).toMatchObject({ attemptId: "att-1", observationId: "obs-1" });
    expect(s.operation("op-1")).toMatchObject({ operationId: "op-1", rung: "Settled" });
    expect(s.attempt("att-1")!.rung).toBe("Settled");

    await fold(s, [{ eventType: "workbench.review.decided", standing: "decision", payload: { taskId: "T1", decision: "accept", note: "ok" } }]);
    const disposed = s.task()!;
    expect(disposed.rung).toBe("Disposed");
    expect(disposed.disposition).toMatchObject({ decision: "accept", unbound: true });
    expect(disposed.acceptedNotSettled).toBe(false);
  });

  test("a Task with no action stays at its last established rung (Proposed)", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated("T-quiet")]);
    const row = s.task("T-quiet")!;
    expect(row.rung).toBe("Proposed");
    expect(row.exit).toBeUndefined();
  });

  test("#203 vector shape: crit:/task: prefixed identities normalise and join", async () => {
    const vectors = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/convergent-governed-execution/criterion-decision.v1.vectors.json"), "utf8")) as {
      vectors: { name: string; input: Record<string, any> }[];
    };
    const accepted = vectors.vectors.find((v) => v.name === "accepted-with-showing")!;
    const taskIdentity = accepted.input.task.identity as string; // task:config-migrate
    const taskId = taskIdentity.replace(/^task:/, "");
    const s = new FoldState();
    await fold(s, [
      taskCreated(taskId, [{ id: "config-parses", kind: "test", description: "parse", required: true }]),
      approval(taskId, { criterionId: accepted.input.criterion.identity, criterionRevision: accepted.input.criterion.revision, approvalRef: "approval:vec-1", materialUnderTest: { identity: accepted.input.measured_material.identity, revision: accepted.input.measured_material.revision } }),
      runStarted({ taskId, runId: "run-vec", attemptId: accepted.input.attempt_id, revision: accepted.input.criterion.revision, approvalRef: "approval:vec-1" }),
      evidence({ taskId, runId: "run-vec", criterionId: accepted.input.criterion.identity, invocationId: "run-vec", attemptId: accepted.input.attempt_id, observationId: "obs:1" }),
      settlement(
        { taskId, runId: "run-vec", criterionId: accepted.input.criterion.identity, criterionRevision: accepted.input.criterion.revision, approvalRef: "approval:vec-1", invocationId: "run-vec", attemptId: accepted.input.attempt_id, observationId: "obs:1", materialUnderTest: accepted.input.measured_material },
        { outcome: accepted.input.outcome, reasons: accepted.input.reasons, attempt_id: accepted.input.attempt_id, observation: accepted.input.observation },
      ),
    ]);
    const row = s.task(taskId)!;
    expect(row.rung).toBe("Settled");
    expect(criterionOf(row, "config-parses")).toMatchObject({ settled: true, verified: true });
  });
});

describe("#217 exits: Refused / Failed / Contradicted / Inconclusive alongside the rung", () => {
  test("an authority refusal stays operation-scoped and does not move the Task rung", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(),
      { eventType: "authority.decision.recorded", standing: "decision", payload: { decisionId: "dec-refused-1", point: "tool-loop", actorId: "agent-1", actorKind: "agent", capability: "tool.edit", outcome: "refused", reasonCode: "scope", reason: "outside workspace", taskId: "T1" } },
    ]);
    expect(s.task()!.rung).toBe("Proposed");
    expect(s.operation("dec-refused-1")).toMatchObject({ exit: { kind: "Refused" } });
    expect(s.operation("dec-refused-1")!.exit?.reason).toContain("outside workspace");
  });

  test("a pending tool approval is visible on its operation row until decided", async () => {
    const s = new FoldState();
    await fold(s, [
      { eventType: "tool.approval.requested", standing: "decision", payload: { sessionId: "s1", toolCallId: "call-1", tool: "tool.bash" } },
    ]);
    expect(s.operation("call-1")).toMatchObject({ pendingApproval: true });
    await fold(s, [{ eventType: "tool.approval.decided", standing: "decision", payload: { sessionId: "s1", toolCallId: "call-1", approved: false } }]);
    expect(s.operation("call-1")).toMatchObject({ pendingApproval: false, exit: { kind: "Refused" } });
  });

  test("run.failed mid-attempt is a Failed exit; the rung stays Attempted", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(),
      approval(),
      runStarted(),
      { eventType: "run.failed", standing: "enforcement", runId: "run-1", payload: { error: "boom" } },
    ]);
    expect(s.task()!.rung).toBe("Attempted");
    expect(s.task()!.exit).toMatchObject({ kind: "Failed" });
    expect(s.attempt("att-1")!.exit).toMatchObject({ kind: "Failed" });
  });

  test("a qualified contradiction coexists with Verified and never settles", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(),
      approval(),
      runStarted(),
      evidence(),
      settlement({}, { outcome: "contradicted", reasons: ["qualified contradiction"] }),
    ]);
    const row = s.task()!;
    expect(row.rung).toBe("Verified");
    expect(row.exit).toMatchObject({ kind: "Contradicted" });
    expect(criterionOf(row)).toMatchObject({ rung: "Verified", verified: true, settled: false });
    expect(criterionOf(row).exit).toMatchObject({ kind: "Contradicted" });
  });

  test("a failed check (timeout) is Failed, not Inconclusive, and rung stays Observed", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(), evidence(),
      settlement({ timedOut: true }, { outcome: "failed", reasons: ["execution_failure"] }),
    ]);
    expect(s.task()!.rung).toBe("Observed");
    expect(s.task()!.exit).toMatchObject({ kind: "Failed" });
    expect(criterionOf(s.task()!).settled).toBe(false);
  });

  test.each([
    ["missing_containment_showing", { outcome: "inconclusive", reasons: ["missing_containment_showing"] }],
    ["unqualified_evidence", { outcome: "inconclusive", reasons: ["unqualified_evidence"] }],
    ["check_incomplete", { outcome: "inconclusive", reasons: ["check_incomplete"] }],
  ] as const)("inconclusive reason %s keeps the last established rung and names its reason", async (_label, decisionOver) => {
    const s = new FoldState();
    await fold(s, [taskCreated(), approval(), runStarted(), evidence(), settlement({}, decisionOver)]);
    expect(s.task()!.rung).toBe("Observed");
    expect(s.task()!.exit).toMatchObject({ kind: "Inconclusive" });
    expect(JSON.stringify(s.task()!.exit)).toContain((decisionOver.reasons as unknown as string[])[0]!);
  });

  test("sea-none and a non-final local refusal are Inconclusive at the last established rung", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(), evidence(),
      settlement({ criterionBasis: "sea-none", criterionDecision: undefined, status: "unsettled", final: true, reason: "SEA-Forge reported no criterion decision" }),
    ]);
    expect(s.task()!.rung).toBe("Observed");
    expect(s.task()!.exit).toMatchObject({ kind: "Inconclusive" });

    const s2 = new FoldState();
    await fold(s2, [
      taskCreated(), approval(), runStarted(), evidence(),
      settlement({ criterionBasis: "local-refusal", criterionDecision: undefined, status: "refused", final: false, reason: "no contained execution world" }),
    ]);
    expect(s2.task()!.rung).toBe("Observed");
    expect(s2.task()!.exit).toMatchObject({ kind: "Inconclusive" });
    expect(JSON.stringify(s2.task()!.exit)).toContain("no contained execution world");
    expect(criterionOf(s2.task()!).settled).toBe(false);
  });
});

describe("#217 agent passes are assertions (Q2)", () => {
  const passEntry = (entryOver: Record<string, unknown> = {}): FoldEvent => ({
    eventType: "workbench.evidence.recorded",
    standing: "decision",
    payload: { entry: { id: "ev-pass-1", taskId: "T1", kind: "test", status: "pass", summary: "tests pass", criterionId: "ac-1", ...entryOver } },
  });

  test("a live agent pass (assertion:true) is listed and never advances the ladder", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), passEntry({ assertion: true })]);
    const row = s.task()!;
    expect(row.rung).toBe("Proposed");
    expect(row.assertions.map((a) => a.entryId)).toEqual(["ev-pass-1"]);
    expect(criterionOf(row).rung).toBe("Proposed");
    expect(criterionOf(row).settled).toBe(false);
  });

  test("a historical pass (no assertion field, legacy standing, no user source) is an assertion", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), { ...passEntry(), standing: "legacy" }]);
    const row = s.task()!;
    expect(row.rung).toBe("Proposed");
    expect(row.assertions.map((a) => a.entryId)).toEqual(["ev-pass-1"]);
    expect(row.historical.map((h) => h.label).join(" ")).toContain("historical");
  });

  test("an operator pass with a user:* source is a human assertion supporting Observed at most", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), passEntry({ source: "user:operator-1" })]);
    const row = s.task()!;
    expect(row.rung).toBe("Observed");
    expect(criterionOf(row)).toMatchObject({ rung: "Observed", verified: false, settled: false });
    expect(criterionOf(row).humanAssertions).toEqual(["ev-pass-1"]);
  });

  test("a pass-shaped entry without a user:* source is an assertion even at decision standing (Q2 source rule)", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), passEntry({ source: "bun test" })]);
    expect(s.task()!.rung).toBe("Proposed");
    expect(s.task()!.assertions.map((a) => a.entryId)).toEqual(["ev-pass-1"]);
  });

  test("an agent fail assertion never closes or fails the criterion", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), passEntry({ id: "ev-fail-1", status: "fail", assertion: true, summary: "agent says fail" })]);
    expect(s.task()!.rung).toBe("Proposed");
    expect(s.task()!.exit).toBeUndefined();
    expect(s.task()!.assertions.map((a) => a.entryId)).toEqual(["ev-fail-1"]);
  });
});

describe("#217 historical local settlements keep their label (Q3/Q4)", () => {
  test("world.settled (local, case scope) is labelled and never joins a Task", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(),
      { eventType: "world.settled", standing: "decision", payload: { caseId: "case-1", worldHash: "hash-1", settlementScope: "local", receiptRef: null } },
    ]);
    expect(s.operation("hash-1")?.localLabel).toBe("settled locally (before convergence)");
    expect(s.task()!.rung).toBe("Proposed");
    expect(criterionOf(s.task()!).settled).toBe(false);
  });

  test("a settlement.recorded with absent scope keeps the local label and does not settle a criterion", async () => {
    const s = new FoldState();
    const noScope = settlement({ settlementScope: undefined, receiptRef: undefined });
    delete (noScope.payload as Record<string, unknown>).settlementScope;
    await fold(s, [taskCreated(), approval(), runStarted(), evidence(), noScope]);
    const row = s.task()!;
    expect(criterionOf(row).settled).toBe(false);
    expect(row.localSettlements.map((l) => l.label)).toContain("settled locally (before convergence)");
    expect(s.operation("op-1")?.localLabel).toBe("settled locally (before convergence)");
  });

  test("a legacy-standing governed settlement is historical-local, never authoritative Settled", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), approval(), runStarted(), evidence(), { ...settlement(), standing: "legacy" }]);
    const row = s.task()!;
    expect(row.rung).toBe("Observed");
    expect(criterionOf(row).settled).toBe(false);
    expect(row.localSettlements.length).toBeGreaterThan(0);
    const legacyCounter = s.rows.get("provenance:legacy:local:workbench.settlement.recorded") as { count: number } | undefined;
    expect(legacyCounter?.count).toBe(1);
  });

  test("a legacy workspace-proof settlement (no task/criterion keys) is operation-scope only (Q4)", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(),
      approval(),
      runStarted(),
      {
        eventType: "workbench.settlement.recorded",
        standing: "decision",
        runId: "run-1",
        payload: {
          runId: "run-1", workspaceId: "w1", operationId: "op-legacy-proof", capability: "tool.edit",
          status: "settled", final: true, settlementScope: "governed", receiptRef: "ledger-legacy",
          exitCode: 0, evidenceQualified: true,
        },
      },
    ]);
    // #117: a direct-socket governed record has no relay receipt: an attempt, never an operation Settled.
    expect(s.operation("op-legacy-proof")).toMatchObject({ scope: "operation", receiptStanding: "attempt" });
    expect(s.operation("op-legacy-proof")!.rung).not.toBe("Settled");
    expect(s.operation("op-legacy-proof")!.settled).not.toBe(true);
    expect(criterionOf(s.task()!).settled).toBe(false);
    expect(s.task()!.rung).toBe("Attempted");
  });
});

describe("#217 standing: claim/legacy/undefined never advance the authoritative view", () => {
  test("registration carries the policy digest and the +slp rule marker (mirror of session-task-bindings)", () => {
    expect(registered.version).toContain("+slp");
    expect(registered.version).toContain(`+pol-${establishingPolicyDigest()}`);
  });

  test("a claim settlement at the wrapper is refused and counted, establishing nothing", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), approval(), runStarted(), evidence(), { ...settlement(), standing: "claim" }]);
    expect(criterionOf(s.task()!).settled).toBe(false);
    expect(s.task()!.rung).toBe("Observed");
    const refusal = s.rows.get("provenance:refuse:local:workbench.settlement.recorded") as { count: number } | undefined;
    expect(refusal?.count).toBe(1);
  });

  test("no standing at all is refused by the wrapper", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), { ...passEntry(), standing: undefined }]);
    // taskCreated used decision, so the row exists; the standing-less pass established nothing.
    expect(s.task()!.assertions).toEqual([]);
    expect(s.task()!.rung).toBe("Proposed");
  });

  const passEntry = (): FoldEvent => ({
    eventType: "workbench.evidence.recorded",
    standing: "decision",
    payload: { entry: { id: "ev-pass-x", taskId: "T1", kind: "test", status: "pass", summary: "x", criterionId: "ac-1" } },
  });

  test("a recorded establishment refusal demotes even a decision-standing fact in the fold", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(), evidence(),
      { ...settlement(), metadata: { establish: { allow: false } } },
    ]);
    expect(criterionOf(s.task()!).settled).toBe(false);
  });

  test("wrapper record() forwards to the inner projection when present; claim still cannot establish via apply", async () => {
    const inner = {
      name: "inner-test",
      version: "1.0.0",
      async apply() { return [{ key: "local/auth", value: { from: "apply" } as Json }]; },
      async record() { return [{ key: "local/assertion", value: { from: "record" } as Json }]; },
    };
    const governed = withEstablishmentAuthority(inner as never, ["x.asserted"], { policyDigest: "deadbeef" });
    const ev = { eventId: "e1", eventType: "x.asserted", tenant: "local", payload: {}, metadata: {} } as unknown as StoredEvent;
    const state = { get: (_k: string) => undefined as Json | undefined };
    // claim via apply: refused counter only, inner apply never runs.
    const applied = await governed.apply(ev, state, "claim");
    expect(applied.map((w) => w.key)).toEqual(["provenance:refuse:local:x.asserted"]);
    // claim via record (the enforcing runner's path): forwarded, writes evidence rows only.
    const recorded = await governed.record!(ev, state, "claim");
    expect(recorded).toEqual([{ key: "local/assertion", value: { from: "record" } }]);
    // A projection without record keeps no record surface.
    const bare = withEstablishmentAuthority({ name: "bare", version: "1.0.0", async apply() { return []; } } as never, ["x.asserted"]);
    expect(bare.record).toBeUndefined();
  });

  test("under an enforcing runner a claim pass reaches record() as an assertion row and never advances", async () => {
    const store = createMemoryStore();
    const events = [
      { eventType: "workbench.task.created", payload: taskCreated().payload, standing: "decision" },
      {
        eventType: "workbench.evidence.recorded",
        payload: { entry: { id: "ev-claim-1", taskId: "T1", kind: "test", status: "pass", summary: "claimed pass", criterionId: "ac-1" } },
        standing: "claim",
      },
    ];
    await store.commit({
      appends: [{
        streamId: "seed-claim", expectedVersion: 0,
        events: events.map((e) => ({
          eventType: e.eventType, schemaVersion: 1, occurredAt: "2026-12-10T00:00:00Z", tenant: "local",
          correlationId: "session:s1", causationId: null, runId: null, scopeId: "s1",
          payload: e.payload as unknown as Json, metadata: { standing: e.standing } as { readonly [k: string]: Json },
        })),
      }],
      idempotency: { scope: "seed-claim", key: randomUUID(), fingerprint: randomUUID() },
    });
    const runner = new ProjectionRunner(store, registered, { enforcement: "enforce" });
    const result = await runner.catchUp();
    expect(result.status).toBe("ok");
    const rows = await store.listProjection("task-outcomes");
    const taskRow = rows.find((r) => r.key === "local/outcome/task/T1")?.value as unknown as TaskOutcomeRow;
    expect(taskRow.rung).toBe("Proposed");
    expect(taskRow.assertions.map((a) => a.entryId)).toContain("ev-claim-1");
    // Rebuild reaches the same rows.
    expect((await runner.rebuild()).status).toBe("ok");
    const rebuilt = (await store.listProjection("task-outcomes")).find((r) => r.key === "local/outcome/task/T1")?.value as unknown as TaskOutcomeRow;
    expect(rebuilt).toEqual(taskRow);
  });

  test("under an enforcing runner legacy rows are refused at the fold (counted), never advanced", async () => {
    const store = createMemoryStore();
    const created = taskCreated();
    await store.commit({
      appends: [{
        streamId: "seed-legacy", expectedVersion: 0,
        events: [
          { eventType: created.eventType, schemaVersion: 1, occurredAt: "2026-12-10T00:00:00Z", tenant: "local", correlationId: "session:s1", causationId: null, runId: null, scopeId: "s1", payload: created.payload as unknown as Json, metadata: { standing: "decision" } as { readonly [k: string]: Json } },
          { eventType: "workbench.settlement.recorded", schemaVersion: 1, occurredAt: "2026-12-10T00:00:00Z", tenant: "local", correlationId: "session:s1", causationId: null, runId: "run-1", scopeId: "s1", payload: settlement().payload as unknown as Json, metadata: { standing: "legacy" } as { readonly [k: string]: Json } },
        ],
      }],
      idempotency: { scope: "seed-legacy", key: randomUUID(), fingerprint: randomUUID() },
    });
    const runner = new ProjectionRunner(store, registered, { enforcement: "enforce" });
    expect((await runner.catchUp()).status).toBe("ok");
    expect(runner.refusedCount).toBeGreaterThan(0);
    const rows = await store.listProjection("task-outcomes");
    const taskRow = rows.find((r) => r.key === "local/outcome/task/T1")?.value as unknown as TaskOutcomeRow | undefined;
    // The legacy settlement established no criterion state; only the decision-standing creation folded.
    expect(taskRow?.criteria.find((c) => c.criterionId === "ac-1")?.settled ?? false).toBe(false);
  });
});

describe("#217 late/duplicate facts, reclassification and join discipline", () => {
  const walkEvents = (): FoldEvent[] => [taskCreated(), approval(), runStarted(), evidence(), settlement()];

  test("duplicate delivery of every event is idempotent (same natural ids, same rows)", async () => {
    const s = new FoldState();
    await fold(s, walkEvents());
    const before = JSON.stringify(s.task());
    await fold(s, walkEvents());
    expect(JSON.stringify(s.task())).toBe(before);
  });

  test("a late failing settlement reopens a settled criterion, preserving the older record with an explanation", async () => {
    const s = new FoldState();
    await fold(s, [...walkEvents(), { eventType: "workbench.review.decided", standing: "decision", payload: { taskId: "T1", decision: "accept" } }]);
    expect(s.task()!.rung).toBe("Disposed");
    await fold(s, [settlement({ operationId: "op-2", presentedOperationId: "op-2" }, { outcome: "failed", reasons: ["execution_failure"] })]);
    const row = s.task()!;
    expect(row.rung).toBe("Disposed"); // disposition preserved
    expect(criterionOf(row).settled).toBe(false);
    expect(row.acceptedNotSettled).toBe(true);
    expect(criterionOf(row).exit).toMatchObject({ kind: "Failed" });
    // The older accepted record is retained in facts and the change is explained in history.
    expect((row.facts ?? []).some((f) => f.eventType === "workbench.settlement.recorded")).toBe(true);
    expect(row.history.map((h) => h.reason).join(" ")).toMatch(/reopen|Failed|failed/);
  });

  test("a settlement arriving after an accept disposition recomputes the override away, keeping the disposition", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), approval(), runStarted(), evidence(), { eventType: "workbench.review.decided", standing: "decision", payload: { taskId: "T1", decision: "accept" } }]);
    expect(s.task()!.acceptedNotSettled).toBe(true);
    await fold(s, [settlement()]);
    const row = s.task()!;
    expect(row.rung).toBe("Disposed");
    expect(row.acceptedNotSettled).toBe(false);
    expect(row.disposition).toMatchObject({ decision: "accept" });
  });

  test("Q6: superseding the approved criterion revision un-counts the old closure, retained with explanation", async () => {
    const s = new FoldState();
    await fold(s, walkEvents());
    expect(criterionOf(s.task()!).settled).toBe(true);
    await fold(s, [approval("T1", { criterionRevision: "rev-2", digest: DIGEST_B, approvalRef: "approval:2", materialUnderTest: { identity: "material:config.json", revision: "rev-2" } })]);
    const row = s.task()!;
    expect(row.approvedCriterion).toMatchObject({ criterionRevision: "rev-2", approvalRef: "approval:2" });
    expect(criterionOf(row).settled).toBe(false);
    expect(criterionOf(row).superseded).toBe(true);
    expect(row.history.map((h) => h.reason).join(" ")).toMatch(/supersed/);
    // The superseded settlement fact is retained (unjoined/superseded list + facts), not erased.
    expect((row.unjoined ?? []).length).toBeGreaterThan(0);
    // A fresh attempt+evidence+settlement under rev-2 settles again.
    await fold(s, [
      runStarted({ runId: "run-2", attemptId: "att-2", revision: "rev-2", digest: DIGEST_B, approvalRef: "approval:2" }),
      evidence({ runId: "run-2", attemptId: "att-2", invocationId: "run-2", observationId: "obs-2", criterionRevision: "rev-2" }),
      settlement({ runId: "run-2", operationId: "op-2", attemptId: "att-2", invocationId: "run-2", observationId: "obs-2", criterionRevision: "rev-2", approvalRef: "approval:2", materialUnderTest: { identity: "material:config.json", revision: "rev-2" } }, { attempt_id: "att-2", observation: { identity: "obs-2" } }),
    ]);
    expect(criterionOf(s.task()!)).toMatchObject({ settled: true, rung: "Settled" });
    expect(s.task()!.rung).toBe("Settled");
  });

  test("join mismatch: a settlement for attempt B does not close the criterion measured under attempt A", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(), evidence(),
      settlement({ attemptId: "att-B", invocationId: "run-B", observationId: "obs-B" }, { attempt_id: "att-B", observation: { identity: "obs-B" } }),
    ]);
    const row = s.task()!;
    expect(criterionOf(row).settled).toBe(false);
    expect(row.unjoined.map((u) => u.reason).join(" ")).toMatch(/join/);
    expect(criterionOf(row).exit).toMatchObject({ kind: "Inconclusive" });
  });

  test("join mismatch: wrong criterion revision or material revision refuses closure, facts retained", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(), evidence(),
      settlement({ criterionRevision: "rev-999" }),
      settlement({ operationId: "op-mat", materialUnderTest: { identity: "material:config.json", revision: "rev-999" } }),
    ]);
    const row = s.task()!;
    expect(criterionOf(row).settled).toBe(false);
    expect(row.unjoined.length).toBeGreaterThanOrEqual(2);
  });

  test("a settlement naming Task B never closes Task A's criterion", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated("TA"), taskCreated("TB"),
      approval("TA"), approval("TB"),
      runStarted({ taskId: "TA", runId: "run-A", attemptId: "att-A" }),
      evidence({ taskId: "TA", runId: "run-A", attemptId: "att-A", invocationId: "run-A", observationId: "obs-A" }),
      settlement({ taskId: "TB", runId: "run-B", attemptId: "att-B", invocationId: "run-B", observationId: "obs-B", operationId: "op-B" }, { attempt_id: "att-B", observation: { identity: "obs-B" } }),
    ]);
    expect(criterionOf(s.task("TA")!).settled).toBe(false);
    // Task B has no attempt/evidence for att-B: the settlement is self-contained there, but A's row is untouched.
    expect(s.task("TA")!.rung).toBe("Observed");
  });
});

describe("#217 replay fixture: old verdicts, late duplicates, provenance preserved", () => {
  test("the fixture folds to Disposed+Settled with the historical labels intact (enforcing runner, rebuild-stable)", async () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/convergent-governed-execution/outcome-ladder.replay.v1.json"), "utf8")) as {
      taskId: string;
      events: (FoldEvent & { payload: Record<string, unknown> })[];
    };
    const store = createMemoryStore();
    await store.commit({
      appends: [{
        streamId: "seed-ladder-fixture", expectedVersion: 0,
        events: fixture.events.map((e) => ({
          eventType: e.eventType, schemaVersion: 1, occurredAt: "2026-12-10T00:00:00Z", tenant: "local",
          correlationId: e.correlationId ?? "session:s-hist", causationId: null, runId: e.runId ?? null, scopeId: "s-hist",
          payload: e.payload as unknown as Json,
          metadata: { standing: e.standing, ...(e.metadata ?? {}) } as { readonly [k: string]: Json },
        })),
      }],
      idempotency: { scope: "seed-ladder-fixture", key: randomUUID(), fingerprint: randomUUID() },
    });
    const runner = new ProjectionRunner(store, registered, { enforcement: "enforce" });
    expect((await runner.catchUp()).status).toBe("ok");
    const rowOf = async () =>
      (await store.listProjection("task-outcomes")).find((r) => r.key === `local/outcome/task/${fixture.taskId}`)?.value as unknown as TaskOutcomeRow;
    const row = await rowOf();
    expect(row.rung).toBe("Disposed");
    expect(criterionOf(row)).toMatchObject({ settled: true, verified: true });
    // Historical agent pass (legacy standing is refused under enforcement, so it surfaces
    // through the fold-and-mark path in the direct-fold test below; here the absent-scope
    // local settlement + world.settled labels must survive the later governed settlement).
    expect(row.localSettlements.map((l) => l.label)).toContain("settled locally (before convergence)");
    const opRow = (await store.listProjection("task-outcomes")).find((r) => r.key === "local/outcome/operation/op-hist-old")?.value as unknown as OperationOutcomeRow;
    expect(opRow.localLabel).toBe("settled locally (before convergence)");
    const worldRow = (await store.listProjection("task-outcomes")).find((r) => r.key === "local/outcome/operation/world-hash-9")?.value as unknown as OperationOutcomeRow;
    expect(worldRow.localLabel).toBe("settled locally (before convergence)");
    expect(row.disposition).toMatchObject({ decision: "accept", unbound: true });
    expect(row.acceptedNotSettled).toBe(false);
    // Rebuild after the producer-table digest is in the version: identical rows.
    expect((await runner.rebuild()).status).toBe("ok");
    expect(await rowOf()).toEqual(row);
  });

  test("the same fixture through the fold-and-mark wrapper keeps the legacy pass as a historical assertion", async () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/convergent-governed-execution/outcome-ladder.replay.v1.json"), "utf8")) as {
      taskId: string;
      events: FoldEvent[];
    };
    const s = new FoldState();
    await fold(s, fixture.events);
    const row = s.task(fixture.taskId)!;
    expect(row.rung).toBe("Disposed");
    expect(row.assertions.map((a) => a.entryId)).toContain("ev-hist-pass");
    expect(row.historical.length).toBeGreaterThan(0);
    expect(row.localSettlements.length).toBeGreaterThan(0);
  });
});

describe("#217 surfaces read from the one fold", () => {
  const settledRow = async (): Promise<TaskOutcomeRow> => {
    const s = new FoldState();
    await fold(s, [taskCreated(), approval(), runStarted(), evidence(), settlement({}, { outcome: "contradicted", reasons: ["qualified contradiction"] })]);
    return s.task()!;
  };

  test("DoneLadder renders rung + exit + basis, and the override label beside a disposition", () => {
    const html = renderToStaticMarkup(createElement(DoneLadder, { rung: "Verified", exit: { kind: "Contradicted", reason: "qualified contradiction" }, basis: "attempt att-1 · observation obs-1", acceptedNotSettled: true }));
    expect(html).toContain("How done is this task");
    expect(html).toContain("Proposed");
    expect(html).toContain("Verified");
    expect(html).toContain("Settled");
    expect(html).toContain("Contradicted");
    expect(html).toContain("attempt att-1");
    expect(html).toContain("accepted, not settled");
  });

  test("DoneLadder with no rung reached renders every stage open without aria-current", () => {
    const html = renderToStaticMarkup(createElement(DoneLadder, {}));
    expect(html).toContain("Proposed");
    expect(html).not.toContain('aria-current="step"');
  });

  test("LedgerPanel criterion rows come from the fold (settled/verified/assertions)", async () => {
    const row = await settledRow();
    const rows: LedgerRow[] = [{ criterionId: "ac-1", kind: "test", description: "tests pass", required: true, state: "open", entryIds: [] }];
    const html = renderToStaticMarkup(createElement(LedgerPanel, { rows, groups: [], outcomeCriteria: row.criteria, onRecord: () => {} }));
    expect(html).toContain("Verified");
    expect(html).toContain("Contradicted");
  });

  test("ReviewCard evidence block comes from the fold and flags accepted-not-settled", async () => {
    const row = await settledRow();
    const html = renderToStaticMarkup(createElement(Fragment, null, createElement(ReviewCard, {
      status: "READY_FOR_REVIEW",
      intent: "ship it",
      invariants: [],
      changed: ["a.ts"],
      evidence: { closed: 0, total: 1, failed: 0 },
      economics: "n/a",
      remaining: [],
      blockers: [],
      canDecide: true,
      criteria: row.criteria,
      acceptedNotSettled: true,
      onRequestReview: () => {},
      onAccept: () => {},
      onRework: () => {},
    })));
    expect(html).toContain("ac-1");
    expect(html).toContain("Verified");
    expect(html).toContain("accepted, not settled");
  });

  test("the DoneLevel surface is gone from src code", () => {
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
    const naming = files.filter((f) => /doneLevel|DoneLevel/.test(readFileSync(f, "utf8")));
    expect(naming).toEqual([]);
  });
});

describe("#217 CodeRabbit fixes: producer policy (threads server.ts:529/753)", () => {
  test("agent.expert is admitted for approval requested+decided; agent.harness for tool.call.failed", async () => {
    const { buildActionPolicy } = await import("../src/server.ts");
    const policy = buildActionPolicy();
    const caller = { actor: { id: "operator", kind: "user" as const }, tenant: "local" };
    const grant = (resource: string, agent: string) =>
      policy.authorize({ caller, action: "event.establish", resource, agent } as never).allow;
    expect(grant("tool.approval.requested", "agent.expert")).toBe(true);
    expect(grant("tool.approval.decided", "agent.expert")).toBe(true);
    expect(grant("tool.call.failed", "agent.harness")).toBe(true);
    // Neighbours stay refused: admission is per (type, producer), never wholesale.
    expect(grant("tool.call.failed", "agent.config")).toBe(false);
    expect(grant("tool.approval.decided", "agent.config")).toBe(false);
  });
});

describe("#217 CodeRabbit fixes: exit precedence (589/592)", () => {
  test("a pending measurement surfaces its Inconclusive exit on the Task row, cleared when the completed observation lands", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(),
      evidence({ sxr: { status: "pending", qualified: false, observationId: "obs-1" }, showingEligible: false }),
    ]);
    expect(criterionOf(s.task()!).exit).toMatchObject({ kind: "Inconclusive" });
    expect(s.task()!.exit).toMatchObject({ kind: "Inconclusive" });
    expect(JSON.stringify(s.task()!.exit)).toContain("measurement recording pending");
    await fold(s, [evidence()]);
    expect(s.task()!.exit).toBeUndefined();
    expect(s.task()!.rung).toBe("Observed");
  });

  test("run A failing does not resurrect as a Task exit after run B settles; attempt A keeps its Failed exit", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(),
      runStarted({ runId: "run-A", attemptId: "att-A" }),
      { eventType: "run.failed", standing: "enforcement", runId: "run-A", payload: { error: "boom A" } },
      runStarted({ runId: "run-B", attemptId: "att-B" }),
      evidence({ runId: "run-B", attemptId: "att-B", invocationId: "run-B", observationId: "obs-B" }),
      settlement({ runId: "run-B", operationId: "op-B", attemptId: "att-B", invocationId: "run-B", observationId: "obs-B" }, { attempt_id: "att-B", observation: { identity: "obs-B" } }),
    ]);
    const row = s.task()!;
    expect(row.rung).toBe("Settled");
    expect(row.exit).toBeUndefined();
    expect(s.attempt("att-A")!.exit).toMatchObject({ kind: "Failed" });
  });

  test("a run failure after settlement still surfaces as the Task Failed exit", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(), evidence(), settlement(),
      { eventType: "run.failed", standing: "enforcement", runId: "run-1", payload: { error: "late boom" } },
    ]);
    expect(s.task()!.exit).toMatchObject({ kind: "Failed" });
  });
});

describe("#217 CodeRabbit fixes: settlement dedupe + operation exits (302/669/674)", () => {
  test("distinct settlement retries with different reasons are both retained; redelivery of the same record still dedupes", async () => {
    const s = new FoldState();
    const refused = (reason: string): FoldEvent => settlement({ status: "refused", final: false, criterionBasis: "local-refusal", criterionDecision: undefined, reason });
    await fold(s, [taskCreated(), approval(), runStarted(), evidence(), refused("transport error one")]);
    await fold(s, [refused("transport error two")]);
    const op = s.operation("op-1")!;
    expect(op.facts.filter((f) => f.eventType === "workbench.settlement.recorded")).toHaveLength(2);
    expect(JSON.stringify(op.exit)).toContain("transport error two");
    await fold(s, [refused("transport error two")]);
    expect(s.operation("op-1")!.facts.filter((f) => f.eventType === "workbench.settlement.recorded")).toHaveLength(2);
  });

  test("a successful settlement retry clears the operation's prior Inconclusive exit", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(), evidence(),
      settlement({ status: "refused", final: false, criterionBasis: "local-refusal", criterionDecision: undefined, reason: "transport down" }),
    ]);
    expect(s.operation("op-1")!.exit).toMatchObject({ kind: "Inconclusive" });
    await fold(s, [settlement(receiptFor())]);
    const op = s.operation("op-1")!;
    expect(op.exit).toBeUndefined();
    expect(op).toMatchObject({ settled: true, rung: "Settled" });
    expect(op.history.length).toBeGreaterThan(0);
  });

  test("a denied tool that never ran keeps Refused after its tool.call.failed; an approved-then-failed tool reports Failed", async () => {
    const s = new FoldState();
    const approvalEv = (call: string, approved: boolean): FoldEvent[] => [
      { eventType: "tool.approval.requested", standing: "decision", runId: "run-1", payload: { sessionId: "s1", toolCallId: call, tool: "tool.bash" } },
      { eventType: "tool.approval.decided", standing: "decision", runId: "run-1", payload: { sessionId: "s1", toolCallId: call, approved } },
    ];
    await fold(s, [
      ...approvalEv("call-denied", false),
      { eventType: "tool.call.failed", standing: "decision", runId: "run-1", payload: { sessionId: "s1", toolCallId: "call-denied", tool: "tool.bash", error: "denied" } },
      ...approvalEv("call-ran", true),
      { eventType: "tool.call.failed", standing: "decision", runId: "run-1", payload: { sessionId: "s1", toolCallId: "call-ran", tool: "tool.bash", error: "exit 3" } },
    ]);
    expect(s.operation("run-1:call-denied")!.exit).toMatchObject({ kind: "Refused" });
    expect(s.operation("run-1:call-ran")!.exit).toMatchObject({ kind: "Failed" });
  });
});

describe("#217 CodeRabbit fixes: assertion-only local label (649)", () => {
  test("a claim-standing world.settled via record() gets no local-settlement label; a legacy one still does", async () => {
    const s = new FoldState();
    const ev = (eventId: string) => ({
      eventId, eventType: "world.settled", tenant: "local",
      payload: { caseId: "case-c", worldHash: "hash-claim", settlementScope: "local", receiptRef: null },
      metadata: {}, runId: null, correlationId: "session:s1", position: 1, recordedAt: "2026-12-10T00:00:00Z",
    }) as unknown as StoredEvent;
    const writes = await registered.record!(ev("w-claim-1"), s.state, "claim");
    s.applyWrites(writes);
    expect(s.operation("hash-claim")?.localLabel).toBeUndefined();

    const s2 = new FoldState();
    await fold(s2, [{ eventType: "world.settled", standing: "legacy", payload: { caseId: "case-c", worldHash: "hash-claim", settlementScope: "local", receiptRef: null } }]);
    expect(s2.operation("hash-claim")?.localLabel).toBe("settled locally (before convergence)");
  });
});

describe("#217 CodeRabbit fixes: join indexes require authority (829/916)", () => {
  test("legacy/claim session binds never write or delete the session index; authoritative attach+detach still work", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), { eventType: "session.task.bound", standing: "legacy", payload: { sessionId: "s1", workspaceId: "w1", taskId: "T1" } }]);
    expect(s.rows.get("local/outcome/session/s1")).toBeUndefined();

    await fold(s, [{ eventType: "session.task.bound", standing: "decision", payload: { sessionId: "s1", workspaceId: "w1", taskId: "T1" } }]);
    expect(s.rows.get("local/outcome/session/s1")).toMatchObject({ taskId: "T1" });

    // A claim detach via record() must not delete the authoritative binding.
    const ev = {
      eventId: "bind-claim-detach", eventType: "session.task.bound", tenant: "local",
      payload: { sessionId: "s1", workspaceId: "w1", taskId: null }, metadata: {},
      runId: null, correlationId: "session:s1", position: 9, recordedAt: "2026-12-10T00:00:00Z",
    } as unknown as StoredEvent;
    s.applyWrites(await registered.record!(ev, s.state, "claim"));
    expect(s.rows.get("local/outcome/session/s1")).toMatchObject({ taskId: "T1" });

    await fold(s, [{ eventType: "session.task.bound", standing: "decision", payload: { sessionId: "s1", workspaceId: "w1", taskId: null } }]);
    expect(s.rows.get("local/outcome/session/s1")).toBeUndefined();
  });

  test("a legacy run.started never writes the run index", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), { ...runStarted({ runId: "run-leg", attemptId: "att-leg" }), standing: "legacy" }]);
    expect(s.rows.get("local/outcome/run/run-leg")).toBeUndefined();
    expect(s.task()!.rung).toBe("Proposed");
  });

  test("an agent.config recording run (even session-correlated, even binding-carrying) is not a Task attempt", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(),
      { eventType: "session.task.bound", standing: "decision", payload: { sessionId: "s1", workspaceId: "w1", taskId: "T1" } },
      approval(),
    ]);
    const recording = runStarted({ runId: "run-rec", attemptId: "att-rec" });
    await fold(s, [{ ...recording, metadata: { ...(recording.metadata ?? {}), agent: "agent.config" }, payload: { input: { sessionId: "s1" } } }]);
    const row = s.task()!;
    expect(row.rung).toBe("Proposed");
    expect((row.facts ?? []).filter((f) => f.eventType === "run.started")).toHaveLength(0);
    expect(s.attempt("att-rec")).toBeUndefined();
    expect(s.rows.get("local/outcome/run/run-rec")).toBeUndefined();
  });
});

describe("#217 CodeRabbit fixes: run-scoped tool operations (903)", () => {
  test("the same toolCallId in two runs keeps two pending states; a decision in one run clears only its own", async () => {
    const s = new FoldState();
    const req = (runId: string): FoldEvent => ({ eventType: "tool.approval.requested", standing: "decision", runId, payload: { sessionId: "s1", toolCallId: "fc1", tool: "tool.bash" } });
    await fold(s, [req("run-A"), req("run-B")]);
    expect(s.operation("run-A:fc1")).toMatchObject({ pendingApproval: true });
    expect(s.operation("run-B:fc1")).toMatchObject({ pendingApproval: true });
    await fold(s, [{ eventType: "tool.approval.decided", standing: "decision", runId: "run-B", payload: { sessionId: "s1", toolCallId: "fc1", approved: true } }]);
    expect(s.operation("run-B:fc1")).toMatchObject({ pendingApproval: false });
    expect(s.operation("run-A:fc1")).toMatchObject({ pendingApproval: true });
  });
});

describe("#217 CodeRabbit fixes: bounded fact retention (1166)", () => {
  test("a Task row's stored facts stay bounded while verdict anchors (approval, settlement) survive", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), approval(), runStarted(), evidence(), settlement()]);
    expect(criterionOf(s.task()!).settled).toBe(true);
    const bulk: FoldEvent[] = Array.from({ length: 250 }, (_, i) => ({
      eventType: "workbench.evidence.recorded",
      standing: "decision",
      eventId: `bulk-${i}`,
      payload: { entry: { id: `ev-bulk-${i}`, taskId: "T1", kind: "test", status: "pass", summary: `bulk ${i}`, criterionId: "ac-1", assertion: true } },
    }));
    await fold(s, bulk);
    const row = s.task()!;
    expect((row.facts ?? []).length).toBeLessThan(200);
    expect(criterionOf(row).settled).toBe(true);
    expect(row.approvedCriterion).toMatchObject({ criterionRevision: "rev-1" });
    expect((row.facts ?? []).some((f) => f.eventType === "workbench.settlement.recorded")).toBe(true);
  });
});

describe("#217 CodeRabbit fixes: surfaces (DoneLadder evidence rung + unavailable, 21/369)", () => {
  test("the fold exposes evidenceRung separately from the Disposed rung", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(), evidence(), settlement(),
      { eventType: "workbench.review.decided", standing: "decision", payload: { taskId: "T1", decision: "accept" } },
      settlement({ operationId: "op-2" }, { outcome: "failed", reasons: ["execution_failure"] }),
    ]);
    const row = s.task()!;
    expect(row.rung).toBe("Disposed");
    expect(row.evidenceRung).toBe("Observed");
  });

  test("DoneLadder marks Settled only from the evidence rung, Disposed from the disposition", () => {
    const html = renderToStaticMarkup(createElement(DoneLadder, { rung: "Disposed", evidenceRung: "Observed", exit: { kind: "Failed", reason: "execution_failure" }, acceptedNotSettled: true }));
    expect(html).toContain("✓ Observed");
    expect(html).toContain("○ Verified");
    expect(html).toContain("○ Settled");
    expect(html).toContain("✓ Disposed");
    expect(html).toContain("accepted, not settled");
  });

  test("DoneLadder unavailable state is distinct from a loaded row with no rung", () => {
    const unavailable = renderToStaticMarkup(createElement(DoneLadder, { unavailable: true }));
    expect(unavailable).toContain("Outcome unavailable");
    expect(unavailable).not.toContain("○ Proposed");
    const empty = renderToStaticMarkup(createElement(DoneLadder, {}));
    expect(empty).toContain("○ Proposed");
  });
});

describe("#218 review gate fold: frozen override, dispositions history, humanClosed", () => {
  const humanEntry = (id: string, status: "pass" | "fail"): FoldEvent => ({
    eventType: "workbench.evidence.recorded",
    standing: "decision",
    payload: { entry: { id, taskId: "T1", kind: "human", status, summary: "reviewer judgment", criterionId: "ac-3", source: "user:op-1" } },
  });

  test("override-flagged accept: late settlement raises evidenceRung but the label never clears (inverts the legacy case for override dispositions only)", async () => {
    const s = new FoldState();
    await fold(s, [
      taskCreated(), approval(), runStarted(), evidence(),
      {
        eventType: "workbench.review.decided", standing: "decision",
        payload: {
          taskId: "T1", decision: "accept", decisionId: "d-ovr-1", criterionRevision: "rev-1",
          materialUnderTest: { identity: "material:config.json", revision: "rev-1" },
          override: { reason: "settled late; accepted by hand", unsettledCriteria: [{ criterionId: "ac-1", kind: "test", required: true, rung: "Observed" }] },
        },
      },
    ]);
    let row = s.task()!;
    expect(row.acceptedNotSettled).toBe(true);
    expect(row.disposition).toMatchObject({ decision: "accept", decisionId: "d-ovr-1", unbound: false });
    expect(row.disposition?.override?.reason).toBe("settled late; accepted by hand");
    await fold(s, [settlement()]);
    row = s.task()!;
    expect(criterionOf(row).settled).toBe(true);
    expect(row.evidenceRung).toBe("Settled");
    expect(row.rung).toBe("Disposed");
    // Frozen: the disposition stays an override beside the raised evidence stage.
    expect(row.acceptedNotSettled).toBe(true);
    expect(row.overrideLabel).toBe("accepted, not settled");
    expect(row.disposition?.override?.unsettledCriteria.map((u) => u.criterionId)).toEqual(["ac-1"]);
  });

  test("dispositions[] keeps every decision in order; a replayed decisionId folds once", async () => {
    const s = new FoldState();
    const rework: FoldEvent = { eventType: "workbench.review.decided", standing: "decision", payload: { taskId: "T1", decision: "rework", decisionId: "d-rw", note: "fix it" } };
    const accept: FoldEvent = {
      eventType: "workbench.review.decided", standing: "decision",
      payload: { taskId: "T1", decision: "accept", decisionId: "d-acc", materialUnderTest: { identity: "material:config.json", revision: "rev-1" } },
    };
    await fold(s, [taskCreated(), rework, accept]);
    let row = s.task()!;
    expect(row.dispositions.map((d) => d.decision)).toEqual(["rework", "accept"]);
    expect(row.dispositions[0]).toMatchObject({ decisionId: "d-rw", decision: "rework", note: "fix it" });
    // A new event carrying the same decisionId is the same disposition (natural fact id dedupe).
    await fold(s, [{ ...accept, eventId: "ev-replayed-accept" }]);
    row = s.task()!;
    expect(row.dispositions).toHaveLength(2);
    expect(row.facts.filter((f) => f.id === "review-decided:d-acc")).toHaveLength(1);
    expect(row.disposition).toMatchObject({ decision: "accept", decisionId: "d-acc", unbound: false });
  });

  test("humanClosed is last-wins over human pass/fail and never settles the criterion", async () => {
    const s = new FoldState();
    await fold(s, [taskCreated(), humanEntry("ev-h-pass", "pass")]);
    let ac3 = criterionOf(s.task()!, "ac-3");
    expect(ac3.humanClosed).toBe(true);
    expect(ac3.settled).toBe(false);
    expect(ac3.rung).toBe("Observed");
    await fold(s, [humanEntry("ev-h-fail", "fail")]);
    ac3 = criterionOf(s.task()!, "ac-3");
    expect(ac3.humanClosed).toBe(false);
    await fold(s, [humanEntry("ev-h-pass-2", "pass")]);
    expect(criterionOf(s.task()!, "ac-3").humanClosed).toBe(true);
  });
});
