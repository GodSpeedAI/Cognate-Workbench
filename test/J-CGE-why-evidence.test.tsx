// SEA-Forge#220: Ask "why?" about pinned evidence and open it in the inspector.
//
// AC1 composer attaches the pinned ref; lookup recorded as a governed invocation keyed by
// lookupId + evidence revision · AC2 appended result links criterion, observation, containment
// basis and settlement-or-unsettled reason · AC3 refresh/replay reopen at the same revision ·
// AC4 fresh inspection appends, retry (incl. concurrent) does not duplicate · AC5 denied lookup
// shows authority decision + reason · AC6 summaries/identifiers only (poison allowlist) ·
// AC7 later interpretation boundary: v1 carries no narration (a later interpretation must
// arrive as a communication-class record, never inside this governed result).
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { readSurface } from "@godspeedai/cognate-ui-astryx";
import { jcsNfcSha256 } from "../src/cognitive/canonical.ts";
import { reduceOutcome, type CriterionOutcome, type TaskOutcomeRow } from "../src/workbench/outcomeProjection.ts";
import {
  classifyRecord,
  conversationSurfaceItems,
  criterionSurface,
  criterionPinnedRef,
  materialPinnedRef,
  observationPinnedRef,
  reduceConversation,
  type ConversationRecord,
} from "../src/workbench/conversationProjection.ts";
import { SharedSurface } from "../src/ui/SharedSurface.tsx";
import { ConversationTimeline } from "../src/ui/ConversationTimeline.tsx";
import { Composer, WhyDetailPanel, whyCompletionApplies } from "../src/ui/App.tsx";
import { materialDigestOf } from "../src/workbench/conversationProjection.ts";
import { WORKBENCH_EVENTS } from "../src/workbench/types.ts";
import { buildPolicy } from "../src/server.ts";
import {
  LOCAL_OPERATOR,
  SYSTEM,
  allEvents,
  approveForTest,
  bootApp,
  createTask,
  fullContract,
  inv,
  seedWorkspaceOnly,
  waitUntil,
  withTempHome,
  type AppServer,
} from "./wb-helpers.ts";
import type { TaskContract } from "../src/workbench/types.ts";

const DIGEST_A = "a".repeat(64);
const DIGEST_C = "c".repeat(64);
const SESSION = "s-why-1";
const ATT = "att-why-1";
const INV = "inv-why-1";
const OBS = "obs-why-1";
const OP = "op-why-1";

const approvedView = {
  criterionId: "crit:ac-1",
  criterionRevision: "rev-1",
  instrumentId: "instrument:json-check",
  instrumentRevision: "rev-1",
  executable: "bun",
  controlledInputs: ["test"],
  materialUnderTest: { identity: "material:config.json", revision: "rev-9" },
  algorithm: "sha256",
  encoding: "jcs-nfc-v1",
  digest: DIGEST_A,
  approver: "principal:operator",
  approvalRef: "approval:why-1",
  requirementSource: "issue:220",
  requirementKind: "test" as const,
  requiredStatus: "required" as const,
};

const criterion = (over: Partial<CriterionOutcome> = {}): CriterionOutcome => ({
  criterionId: "ac-1",
  kind: "test",
  required: true,
  rung: "Settled",
  settled: true,
  verified: true,
  basis: {
    attemptId: ATT,
    invocationId: INV,
    observationId: OBS,
    operationIds: [OP],
    material: { identity: "material:config.json", revision: "rev-9" },
    criterionRevision: "rev-1",
    criterionDigest: DIGEST_A,
    observationDigest: DIGEST_C,
    repoId: "repo-why-1",
  },
  assertions: [],
  humanAssertions: [],
  ...over,
});

// ------------------------------------------------------------------ minting (pure)
describe("#220 pinned reference minting (R-220-1/R-220-2)", () => {
  test("builders mint the exact ruled refs", () => {
    const c = criterionPinnedRef({ taskId: "task-1", criterionId: "crit:ac-1", criterionRevision: "rev-1", digest: DIGEST_A });
    expect(c).toMatchObject({
      namespace: "cognate-workbench",
      id: "criterion:task-1:ac-1",
      source: { uri: "workbench://task/task-1/criterion-approved", digest: DIGEST_A },
      selector: { mode: "pinned", revision: "rev-1" },
      materialKind: "criterion",
      materialId: "ac-1",
    });
    expect(c!.projectionVersion).toBe("1.0.0"); // task-outcomes registration version
    const m = materialPinnedRef({ identity: "material:config.json", revision: "rev-9" });
    expect(m).toMatchObject({
      namespace: "cognate-workbench",
      id: "material:material:config.json",
      source: { uri: "workbench://material/material:config.json", digest: jcsNfcSha256({ identity: "material:config.json", revision: "rev-9" }) },
      selector: { mode: "pinned", revision: "rev-9" },
      materialKind: "material",
      materialId: "material:config.json",
    });
    const o = observationPinnedRef({ observationId: OBS, repoId: "repo-why-1", digest: DIGEST_C });
    expect(o).toMatchObject({
      namespace: "cognate-workbench",
      id: `observation:${OBS}`,
      source: { uri: `sxr://repo-why-1/observation/${OBS}`, digest: DIGEST_C },
      selector: { mode: "pinned", digest: DIGEST_C },
      materialKind: "observation",
      materialId: OBS,
    });
    // doubt -> omit (never invent)
    expect(criterionPinnedRef({ taskId: "task-1", criterionId: "ac-1", criterionRevision: "", digest: DIGEST_A })).toBeUndefined();
    expect(criterionPinnedRef({ taskId: "task-1", criterionId: "ac-1", criterionRevision: "rev-1", digest: "" })).toBeUndefined();
    expect(observationPinnedRef({ observationId: OBS, repoId: "", digest: DIGEST_C })).toBeUndefined();
    expect(observationPinnedRef({ observationId: OBS, repoId: "repo-why-1", digest: "" })).toBeUndefined();
    expect(materialPinnedRef(undefined)).toBeUndefined();
  });

  test("PR69: material digest is browser-safe (no Node Buffer global) and byte-identical", () => {
    const golden = "5ff21b4b20e8e0a3e872bcc5d3d5bd6b7dc854db720903d960413fb0a5b932ff";
    expect(materialDigestOf({ identity: "material:config.json", revision: "rev-9" })).toBe(golden);
    const g = globalThis as unknown as { Buffer?: unknown };
    const saved = g.Buffer;
    try {
      g.Buffer = undefined;
      const ref = materialPinnedRef({ identity: "material:config.json", revision: "rev-9" });
      expect(ref?.source.digest).toBe(golden);
      expect(jcsNfcSha256({ identity: "material:config.json", revision: "rev-9" })).toBe(golden);
    } finally {
      g.Buffer = saved;
    }
  });

  test("settled surface carries populated references and passes readSurface; unsettled too", () => {
    const env = criterionSurface({ taskId: "task-1", criterion: criterion(), approvedCriterion: approvedView });
    expect(env.references.map((r) => r.id)).toEqual([
      "criterion:task-1:ac-1",
      "material:material:config.json",
      `observation:${OBS}`,
    ]);
    expect(readSurface(env).status).toBe("ok");
    const open = criterion({ settled: false, verified: false, rung: "Observed", exit: { kind: "Inconclusive", reason: "missing_containment_showing" } });
    const env2 = criterionSurface({ taskId: "task-1", criterion: open, approvedCriterion: approvedView });
    expect(readSurface(env2).status).toBe("ok");
    expect(env2.references).toHaveLength(3);
    expect(env2.operations).toContainEqual({ id: "why", label: "Why?", referentKind: "criterion" });
  });

  test("honest-omission: no approved digest / no observation digest -> those refs omitted, still ok", () => {
    const bare = criterion({ basis: { attemptId: ATT, invocationId: INV, observationId: OBS, material: { identity: "material:config.json", revision: "rev-9" } } });
    const env = criterionSurface({ taskId: "task-1", criterion: bare });
    // only the material ref is honest here
    expect(env.references.map((r) => r.materialKind)).toEqual(["material"]);
    expect(readSurface(env).status).toBe("ok");
  });

  test("legacy observation without a recorded fingerprint is omitted, never hash-the-id", () => {
    const env = criterionSurface({ taskId: "task-1", criterion: criterion({ basis: { observationId: OBS, repoId: "repo-why-1" } }), approvedCriterion: approvedView });
    expect(env.references.some((r) => r.materialKind === "observation")).toBe(false);
    expect(readSurface(env).status).toBe("ok");
  });
});

// ------------------------------------------------------------------ outcome fold extraction
describe("#220 outcome fold carries observationDigest + basis (R-220-2)", () => {
  test("settlement.evidence observationDigest/candidateFingerprint and repoId reach facts and basis", () => {
    const store = new Map<string, unknown>();
    const get = (k: string) => store.get(k);
    const put = (t: string, p: unknown, id: string, pos: number) => {
      for (const w of reduceOutcome(t, p, {}, "decision", { eventId: id, position: pos }, get)) store.set(w.key, w.value);
    };
    put("workbench.task.criterion.approved", { taskId: "T1", ...approvedView }, "ap1", 1);
    put("workbench.settlement.evidence", {
      path: "criterion", taskId: "T1", criterionId: "crit:ac-1", criterionRevision: "rev-1",
      attemptId: ATT, invocationId: INV, observationId: OBS, runId: "run-why-1",
      candidateFingerprint: DIGEST_C, showingEligible: true, showingId: "showing-why-1",
      sxr: { status: "accepted", qualified: true, observationId: OBS, repoId: "repo-why-1" },
      materialUnderTest: { identity: "material:config.json", revision: "rev-9" },
    }, "ev1", 2);
    put("workbench.settlement.recorded", {
      taskId: "T1", criterionId: "crit:ac-1", criterionRevision: "rev-1", approvalRef: "approval:why-1",
      attemptId: ATT, invocationId: INV, observationId: OBS, operationId: OP, capability: "tool.edit",
      status: "settled", final: true, settlementScope: "governed", criterionBasis: "sea-decision",
      materialUnderTest: { identity: "material:config.json", revision: "rev-9" },
      criterionDecision: { outcome: "accepted", reasons: ["ok"], attempt_id: ATT, observation: { identity: OBS } },
    }, "rec1", 3);
    const row = store.get("outcome/task/T1") as TaskOutcomeRow;
    const evFact = row.facts.find((f) => f.eventType === "workbench.settlement.evidence");
    expect(evFact?.observationDigest).toBe(DIGEST_C);
    expect(evFact?.repoId).toBe("repo-why-1");
    const crit = row.criteria.find((c) => c.criterionId === "ac-1")!;
    expect(crit.settled).toBe(true);
    expect(crit.basis.observationDigest).toBe(DIGEST_C);
    expect(crit.basis.repoId).toBe("repo-why-1");
    expect(crit.basis.criterionRevision).toBe("rev-1");
    expect(crit.basis.criterionDigest).toBe(DIGEST_A);
    // and the surface built from this row mints all three refs
    const env = criterionSurface({ taskId: "T1", criterion: crit, approvedCriterion: row.approvedCriterion });
    expect(env.references).toHaveLength(3);
    expect(readSurface(env).status).toBe("ok");
  });

  test("PR69: latest agreeing observation wins over the earlier pending fact for the same observation", () => {
    const store = new Map<string, unknown>();
    const get = (k: string) => store.get(k);
    const put = (t: string, p: unknown, id: string, pos: number) => {
      for (const w of reduceOutcome(t, p, {}, "decision", { eventId: id, position: pos }, get)) store.set(w.key, w.value);
    };
    put("workbench.task.criterion.approved", { taskId: "T1", ...approvedView }, "ap1", 1);
    // pending first (orchestrator records pending before completed, same observation id, no repo/digest)
    put("workbench.settlement.evidence", {
      path: "criterion", taskId: "T1", criterionId: "crit:ac-1", criterionRevision: "rev-1",
      attemptId: ATT, invocationId: INV, observationId: OBS, runId: "run-why-1",
      sxr: { status: "pending", qualified: false, observationId: OBS },
    }, "ev-pending", 2);
    put("workbench.settlement.evidence", {
      path: "criterion", taskId: "T1", criterionId: "crit:ac-1", criterionRevision: "rev-1",
      attemptId: ATT, invocationId: INV, observationId: OBS, runId: "run-why-1",
      candidateFingerprint: DIGEST_C, showingEligible: true,
      sxr: { status: "accepted", qualified: true, observationId: OBS, repoId: "repo-why-1" },
      materialUnderTest: { identity: "material:config.json", revision: "rev-9" },
    }, "ev-done", 3);
    put("workbench.settlement.recorded", {
      taskId: "T1", criterionId: "crit:ac-1", criterionRevision: "rev-1", approvalRef: "approval:why-1",
      attemptId: ATT, invocationId: INV, observationId: OBS, operationId: OP, capability: "tool.edit",
      status: "settled", final: true, settlementScope: "governed", criterionBasis: "sea-decision",
      materialUnderTest: { identity: "material:config.json", revision: "rev-9" },
      criterionDecision: { outcome: "accepted", reasons: ["ok"], attempt_id: ATT, observation: { identity: OBS } },
    }, "rec1", 4);
    const row = store.get("outcome/task/T1") as TaskOutcomeRow;
    const crit = row.criteria.find((c) => c.criterionId === "ac-1")!;
    expect(crit.basis.observationDigest).toBe(DIGEST_C);
    expect(crit.basis.repoId).toBe("repo-why-1");
    const env = criterionSurface({ taskId: "T1", criterion: crit, approvedCriterion: row.approvedCriterion });
    expect(env.references.map((r) => r.materialKind)).toContain("observation");
  });
});

// ------------------------------------------------------------------ conversation fold
describe("#220 conversation classification + retention for lookup records (R-220-6)", () => {
  const lookupPayload = {
    lookupId: "lookup-why-1", sessionId: SESSION, taskId: "task-1", criterionId: "ac-1",
    actorId: "operator", attemptId: ATT, invocationId: INV, observationId: OBS,
    ref: criterionPinnedRef({ taskId: "task-1", criterionId: "ac-1", criterionRevision: "rev-1", digest: DIGEST_A }),
    result: { criterionId: "ac-1", status: "settled", outcome: "accepted", settled: true, revision: "rev-1", showingId: "showing-why-1", evidenceEligible: true, sxrStatus: "accepted", qualified: true, receiptRef: "ledger-why-1" },
  };

  test("lookup record is operation class, attributed, anchor-retained, carries lookupId/session/task", () => {
    expect(WORKBENCH_EVENTS).toContain("workbench.evidence.lookup.recorded");
    const cls = classifyRecord({ eventType: "workbench.evidence.lookup.recorded", payload: lookupPayload, standing: "decision" });
    expect(cls.cls).toBe("operation");
    const store = new Map<string, unknown>();
    const get = (k: string) => store.get(k);
    for (const w of reduceConversation("workbench.evidence.lookup.recorded", lookupPayload, {}, "decision", { eventId: "lk1", position: 50, correlationId: `session:${SESSION}` }, get)) store.set(w.key, w.value);
    const row = store.get(`conversation/session/${SESSION}`) as { records: ConversationRecord[] };
    const rec = row.records.find((r) => r.eventId === "lk1")!;
    expect(rec.cls).toBe("operation");
    expect(rec.lookupId).toBe("lookup-why-1");
    expect(rec.actorId).toBe("operator");
    expect(rec.taskId).toBe("task-1");
    expect(rec.sessionId).toBe(SESSION);
    expect(rec.summary).toContain("why");
    expect(rec.summary).toContain("operator");
    expect(rec.showingId).toBe("showing-why-1");
    // retention anchor: flood past soft cap, lookup survives
    for (let i = 0; i < 400; i++) {
      for (const w of reduceConversation("tool.call.started", { sessionId: SESSION, toolCallId: `t${i}`, tool: "read" }, {}, "decision", { eventId: `f${i}`, position: 100 + i, correlationId: `session:${SESSION}` }, get)) store.set(w.key, w.value);
    }
    const flooded = store.get(`conversation/session/${SESSION}`) as { records: ConversationRecord[] };
    expect(flooded.records.some((r) => r.eventId === "lk1")).toBe(true);
  });

  test("PR69: recorded lookup snapshot preserves result reason/reasons/unsettledReason", () => {
    const payload = {
      ...lookupPayload,
      result: { criterionId: "ac-1", status: "unsettled", settled: false, revision: "rev-1", reason: "missing_containment_showing: no eligible showing", reasons: ["missing_containment_showing"], unsettledReason: "missing_containment_showing: no eligible showing" },
    };
    const store = new Map<string, unknown>();
    const get = (k: string) => store.get(k);
    for (const w of reduceConversation("workbench.evidence.lookup.recorded", payload, {}, "decision", { eventId: "lk2", position: 60, correlationId: `session:${SESSION}` }, get)) store.set(w.key, w.value);
    const row = store.get(`conversation/session/${SESSION}`) as { records: ConversationRecord[] };
    const rec = row.records.find((r) => r.eventId === "lk2")!;
    expect(rec.reason).toContain("missing_containment_showing");
    expect(rec.reasons).toEqual(["missing_containment_showing"]);
    expect(rec.unsettledReason).toContain("missing_containment_showing");
  });

  test("determination: no narration in the lookup record; interpretation boundary (AC7)", () => {
    const keys = Object.keys(lookupPayload);
    expect(keys).not.toContain("narration");
    expect(keys).not.toContain("interpretation");
    // a later model interpretation, if added, is a message.completed-style communication record
    expect(classifyRecord({ eventType: "message.completed", payload: { text: "because…" }, standing: "decision" }).cls).toBe("communication");
  });
});

// ------------------------------------------------------------------ UI gates
describe("#220 UI: Why button gate, composer chip, inspector branch", () => {
  test("SharedSurface renders Why only when the envelope declares it, and click passes ids+refs (no loadDetail)", async () => {
    const { registerDom, releaseDom } = await import("./dom-env.ts");
    registerDom();
    try {
      const { act, cleanup, fireEvent, render } = await import("@testing-library/react/pure");
      const env = criterionSurface({ taskId: "task-1", criterion: criterion(), approvedCriterion: approvedView });
      const calls: unknown[] = [];
      let detailCalls = 0;
      const ui = render(<SharedSurface surface={env} onWhy={(ids, refs) => { calls.push({ ids, refs }); }} loadDetail={async () => { detailCalls += 1; return "x"; }} />);
      const btn = ui.getByRole("button", { name: "Why?" });
      await act(async () => { fireEvent.click(btn); });
      expect(calls).toHaveLength(1);
      const call = calls[0] as { ids: Record<string, string>; refs: readonly { id: string }[] };
      expect(call.ids.criterion).toBe("ac-1");
      expect(call.ids.attempt).toBe(ATT);
      expect(call.ids.observation).toBe(OBS);
      expect(call.refs.map((r) => r.id)).toContain("criterion:task-1:ac-1");
      expect(detailCalls).toBe(0); // Why is its own governed invoke, not the inspect loader
      cleanup();
      // without a declared why operation, no button
      const bare = { ...env, operations: [{ id: "inspect-evidence", label: "Inspect evidence", referentKind: "evidence" }] };
      const ui2 = render(<SharedSurface surface={bare} onWhy={() => undefined} />);
      expect(ui2.queryByRole("button", { name: "Why?" })).toBeNull();
      cleanup();
    } finally { await releaseDom(); }
  });

  test("ConversationTimeline threads onAskWhy to the surface beside the original", async () => {
    const { registerDom, releaseDom } = await import("./dom-env.ts");
    registerDom();
    try {
      const { act, cleanup, fireEvent, render } = await import("@testing-library/react/pure");
      const record: ConversationRecord = {
        id: "s1", eventId: "s1", eventType: "workbench.settlement.recorded", cls: "verification", salience: [], standingClass: "authoritative", position: 10,
        sessionId: SESSION, taskId: "task-1", criterionId: "ac-1", attemptId: ATT, invocationId: INV, observationId: OBS, operationId: OP, summary: "settled",
      };
      const taskRow = {
        scope: "task", taskId: "task-1", criteria: [criterion()], requiredCriteria: [{ criterionId: "ac-1", kind: "test", required: true }],
        approvedCriterion: approvedView, dispositions: [], acceptedNotSettled: false, assertions: [], historical: [], localSettlements: [], history: [], unjoined: [], facts: [],
      } as unknown as TaskOutcomeRow;
      const items = conversationSurfaceItems([record], { taskRow, boundTaskId: "task-1" });
      let asked: Record<string, string> | undefined;
      const ui = render(<ConversationTimeline items={items} taskRow={taskRow} boundTaskId="task-1" onAskWhy={(ids) => { asked = { ...ids }; }} />);
      await act(async () => { fireEvent.click(ui.getByRole("button", { name: "Why?" })); });
      expect(asked?.criterion).toBe("ac-1");
      cleanup();
    } finally { await releaseDom(); }
  });

  test("Composer chip: pending -> recorded/failed states distinct from pasted images, removable, alert role", () => {
    const base = {
      disabled: false, sending: false, modelLabel: "m", planMode: false, onSend: () => undefined, onStop: () => undefined,
      onTogglePlanMode: () => undefined, accessMode: "auto" as never, onAccessModeChange: () => undefined, sendBehavior: "queue" as never, onBusySubmit: () => undefined,
    };
    const pending = renderToStaticMarkup(<Composer {...base} pinnedEvidence={{ lookupId: "lk-1", label: "ac-1@rev-1", status: "pending" }} onRemovePinnedEvidence={() => undefined} />);
    expect(pending).toContain("ac-1@rev-1");
    expect(pending).toContain("pending");
    expect(pending).toContain("composer-pinned-evidence");
    const failed = renderToStaticMarkup(<Composer {...base} pinnedEvidence={{ lookupId: "lk-1", label: "ac-1@rev-1", status: "failed" }} onRemovePinnedEvidence={() => undefined} whyAlert="denied: decision-9 — operator only" />);
    expect(failed).toContain("failed");
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("decision-9");
  });

  test("WhyDetailPanel renders allowlisted linked fields from the lookup record + fact", () => {
    const record = {
      lookupId: "lookup-why-1", actorId: "operator", sessionId: SESSION, taskId: "task-1", criterionId: "ac-1",
      attemptId: ATT, invocationId: INV, observationId: OBS, status: "settled", outcome: "accepted",
      showingId: "showing-why-1", evidenceEligible: true, sxrStatus: "accepted", qualified: true, receiptRef: "ledger-why-1", revision: "rev-1",
      summary: "why ac-1 settled",
    } as never;
    const html = renderToStaticMarkup(<WhyDetailPanel detail={{ lookupId: "lookup-why-1" }} record={record} fact={undefined} />);
    expect(html).toContain("lookup-why-1");
    expect(html).toContain("showing-why-1");
    expect(html).toContain("ledger-why-1");
    expect(html).toContain("rev-1");
  });

  test("PR69: WhyDetailPanel renders the recorded lookup snapshot, not a reason-less evidence fact", () => {
    const record = {
      lookupId: "lookup-unsettled-1", actorId: "operator", sessionId: SESSION, taskId: "task-1", criterionId: "ac-1",
      attemptId: ATT, invocationId: INV, observationId: OBS, status: "unsettled",
      unsettledReason: "missing_containment_showing: no eligible showing",
      reasons: ["missing_containment_showing"],
      summary: "why ac-1 unsettled by operator",
    } as never;
    // an evidence fact sharing the observation id (what pickBasisDetail returns first) carries no reason
    const fact = { observationId: OBS, attemptId: ATT, sxrStatus: "accepted" } as never;
    const html = renderToStaticMarkup(<WhyDetailPanel detail={{ lookupId: "lookup-unsettled-1" }} record={record} fact={fact} />);
    expect(html).toContain("missing_containment_showing");
    expect(html).toContain("no eligible showing");
  });

  test("PR69: why completion applies only to its own lookup in its originating session", () => {
    expect(whyCompletionApplies("lk-1", "lk-1", "s-A", "s-A")).toBe(true);
    expect(whyCompletionApplies("lk-2", "lk-1", "s-A", "s-A")).toBe(false); // older request cannot overwrite newer
    expect(whyCompletionApplies("lk-1", "lk-1", "s-A", "s-B")).toBe(false); // session switched away
    expect(whyCompletionApplies(undefined, "lk-1", "s-A", "s-A")).toBe(false);
    expect(whyCompletionApplies("lk-1", "lk-1", undefined, "s-B")).toBe(true);
  });

  test("PR69: openSession and openSubagent clear Why state (source seams)", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src/ui/App.tsx"), "utf8");
    const openSession = src.slice(src.indexOf("const openSession"), src.indexOf("const openSession") + 2600);
    expect(openSession).toContain("setPinnedEvidence(undefined)");
    expect(openSession).toContain("setWhyDetail(undefined)");
    const openSubagent = src.slice(src.indexOf("const openSubagent"), src.indexOf("const openSubagent") + 600);
    expect(openSubagent).toContain("setWhyDetail(undefined)");
  });
});

// ------------------------------------------------------------------ live governed lookup
const ONE_CRITERION = (workspaceId: string): Partial<TaskContract> => ({
  ...fullContract(workspaceId),
  acceptance: [{ id: "ac-1", kind: "test", description: "unit tests pass", required: true }],
});

async function inject(app: AppServer, taskId: string, approvalRef: string, digest: string, over: {
  readonly settled: boolean;
  readonly poison?: boolean;
  readonly observationDigest?: string;
  readonly tag: string;
}): Promise<void> {
  const { AGENT_CONFIG } = await import("../src/agents/agentConfig.ts");
  const tag = over.tag;
  const attemptId = `att-${tag}`;
  const invocationId = `inv-${tag}`;
  const observationId = `obs-${tag}`;
  const operationId = `op-${tag}`;
  const runId = `run-${tag}`;
  const poison = over.poison ? {
    argv: ["POISON-ARGV-SECRET"],
    stdout: "POISON-STDOUT-TEXT",
    stderr: "POISON-STDERR-TEXT",
    modelContext: "POISON-MODEL-CONTEXT",
    references: [{ line: "POISON-CANDIDATE-LINE" }],
    showing: { id: `showing-${tag}`, evidenceEligible: true, profile: { id: "prof-1" }, facts: "POISON-SHOWING-FACTS" },
  } : {};
  const events = [
    {
      type: "workbench.settlement.evidence",
      payload: {
        path: "criterion", taskId, criterionId: "crit:ac-1", criterionRevision: "rev-1",
        attemptId, invocationId, observationId, runId, sessionId: SESSION,
        exitCode: 0, timedOut: false, showingId: `showing-${tag}`, showingEligible: true,
        ...(over.observationDigest ? { observationDigest: over.observationDigest, candidateFingerprint: over.observationDigest } : {}),
        ...poison,
        sxr: { status: "accepted", qualified: true, observationId, repoId: `repo-${tag}`, ...(over.observationDigest ? { observationDigest: over.observationDigest } : {}) },
        materialUnderTest: { identity: "material:report.html", revision: "rev-1" },
      },
    },
    {
      type: "workbench.settlement.recorded",
      payload: {
        taskId, criterionId: "crit:ac-1", criterionRevision: "rev-1", criterionDigest: digest, approvalRef,
        attemptId, invocationId, observationId, operationId, capability: "tool.edit", runId, sessionId: SESSION,
        ...(over.settled
          ? { status: "settled", final: true, settlementScope: "governed", criterionBasis: "sea-decision", receiptRef: "ledger-why-1", ledgerEntry: "ledger-why-1", criterionDecision: { outcome: "accepted", reasons: ["criterion satisfied on qualified evidence"], attempt_id: attemptId, operation_receipts: [operationId], observation: { identity: observationId } } }
          : { status: "unsettled", final: true, settlementScope: "governed", criterionBasis: "sea-none", reason: "missing_containment_showing: no eligible containment showing was presented" }),
        materialUnderTest: { identity: "material:report.html", revision: "rev-1" },
      },
    },
  ];
  await app.runtime.service.startRun(SYSTEM, {
    agent: AGENT_CONFIG,
    input: { kind: "workbench.recorded", events },
    idempotencyKey: randomUUID(),
  } as never);
  await waitUntil("injected outcome joined", async () => {
    const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "task-outcomes" })).rows;
    const row = rows.find((r) => r.key === `outcome/task/${taskId}`)?.value as TaskOutcomeRow | undefined;
    const crit = row?.criteria?.find((c) => c.criterionId === "ac-1");
    return crit && (over.settled ? crit.settled === true : crit.exit?.kind === "Inconclusive") ? true : undefined;
  });
}

const lookupEvents = async (app: AppServer) =>
  (await allEvents(app)).filter((e) => e.eventType === "workbench.evidence.lookup.recorded");

describe("#220 live governed evidence.why (booted app)", () => {
  test("settled: governed+recorded, linked fields, poison-free, idempotent fresh+retry+concurrent, denied", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const taskId = await createTask(app, client, workspaceId, "why settled", ONE_CRITERION(workspaceId));
        const approved = (await inv(client, "task.criterion.approve", {
          taskId, criterionId: "ac-1", requirementSource: "issue:220",
          instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:report.html", revision: "rev-1" } },
        })) as unknown as { approvalRef: string; digest: string; criterionRevision: string };
        await inject(app, taskId, approved.approvalRef, approved.digest, { settled: true, poison: true, observationDigest: DIGEST_C, tag: "why-1" });

        const whyInput = {
          lookupId: "lookup-why-1", taskId, criterionId: "ac-1",
          attemptId: "att-why-1", invocationId: "inv-why-1", observationId: "obs-why-1", operationId: "op-why-1",
          sessionId: SESSION,
        };
        const out = (await inv(client, "evidence.why", whyInput)) as Record<string, unknown>;
        const result = out.result as Record<string, unknown>;
        expect(result).toBeTruthy();
        expect(result.criterionId).toBe("ac-1");
        expect(result.observationId).toBe("obs-why-1");
        expect(result.attemptId).toBe("att-why-1");
        expect(result.invocationId).toBe("inv-why-1");
        expect(result.showingId).toBe("showing-why-1");
        expect(result.evidenceEligible).toBe(true);
        expect(result.sxrStatus).toBe("accepted");
        expect(result.qualified).toBe(true);
        expect(result.status).toBe("settled");
        expect(result.outcome).toBe("accepted");
        expect(result.settled).toBe(true);
        expect(result.receiptRef).toBe("ledger-why-1");
        expect((out.ref as Record<string, unknown>).id).toBe(`criterion:${taskId}:ac-1`);
        expect(out.revision).toBe("rev-1");
        const refs = out.refs as readonly Record<string, unknown>[];
        expect(refs.map((r) => r.id)).toContain("observation:obs-why-1");
        const obsRef = refs.find((r) => r.materialKind === "observation")!;
        expect(obsRef.source).toEqual({ uri: "sxr://repo-why-1/observation/obs-why-1", digest: DIGEST_C });

        // summaries-only: no poison anywhere in the return or the recorded payload
        const events1 = await lookupEvents(app);
        expect(events1).toHaveLength(1);
        const payload = events1[0]!.payload as Record<string, unknown>;
        expect(payload.lookupId).toBe("lookup-why-1");
        expect(payload.actorId).toBe("operator");
        expect(payload.sessionId).toBe(SESSION);
        expect(payload.taskId).toBe(taskId);
        const blob = JSON.stringify({ out, payload });
        for (const poison of ["POISON-ARGV-SECRET", "POISON-STDOUT-TEXT", "POISON-STDERR-TEXT", "POISON-MODEL-CONTEXT", "POISON-CANDIDATE-LINE", "POISON-SHOWING-FACTS"]) {
          expect(blob).not.toContain(poison);
        }
        const forbiddenKeys = new Set(["argv", "stdout", "stderr", "modelContext", "candidateFingerprint", "outputSha256"]);
        const walk = (v: unknown): void => {
          if (Array.isArray(v)) v.forEach(walk);
          else if (v && typeof v === "object") for (const [k, val] of Object.entries(v)) { expect(forbiddenKeys.has(k)).toBe(false); walk(val); }
        };
        walk({ out, payload });
        // interpretation boundary: no narration keys on the record
        expect(Object.keys(payload)).not.toContain("narration");
        expect(Object.keys(payload)).not.toContain("interpretation");

        // conversation row carries the attributed operation record beside the original
        await waitUntil("conversation lookup row", async () => {
          const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "conversation" })).rows;
          const row = rows.find((r) => r.key === `conversation/session/${SESSION}`)?.value as { records?: ConversationRecord[] } | undefined;
          return row?.records?.some((r) => r.lookupId === "lookup-why-1" && r.cls === "operation") ? true : undefined;
        });

        // refresh/replay: re-read rows + refold events => same refs/revision reopen
        const rowsNow = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "task-outcomes" })).rows;
        const rowNow = rowsNow.find((r) => r.key === `outcome/task/${taskId}`)?.value as unknown as TaskOutcomeRow;
        const envNow = criterionSurface({ taskId, criterion: rowNow.criteria.find((c) => c.criterionId === "ac-1")!, approvedCriterion: rowNow.approvedCriterion });
        expect(envNow.references.map((r) => r.id)).toEqual((out.refs as readonly { id: string }[]).map((r) => r.id));
        expect(readSurface(envNow).status).toBe("ok");

        // fresh inspection appends; first record byte-identical
        const firstJson = JSON.stringify(payload);
        const out2 = (await inv(client, "evidence.why", { ...whyInput, lookupId: "lookup-why-2" })) as Record<string, unknown>;
        expect(out2.lookupId).toBe("lookup-why-2");
        const events2 = await lookupEvents(app);
        expect(events2).toHaveLength(2);
        expect(JSON.stringify(events2[0]!.payload)).toBe(firstJson);

        // retry same lookupId: duplicate, no second record; concurrent duplicates too
        const dup = (await inv(client, "evidence.why", { ...whyInput, lookupId: "lookup-why-2" })) as Record<string, unknown>;
        expect(dup.duplicate).toBe(true);
        expect(await lookupEvents(app)).toHaveLength(2);
        const [c1, c2] = await Promise.all([
          inv(client, "evidence.why", { ...whyInput, lookupId: "lookup-why-3" }),
          inv(client, "evidence.why", { ...whyInput, lookupId: "lookup-why-3" }),
        ]) as Record<string, unknown>[];
        expect([c1!.duplicate === true, c2!.duplicate === true].filter(Boolean)).toHaveLength(1);
        expect(await lookupEvents(app)).toHaveLength(3);

        // mismatch fails closed: wrong observation id -> no record, reason says mismatch
        const bad = (await inv(client, "evidence.why", { ...whyInput, lookupId: "lookup-bad-1", observationId: "obs-nope" })) as Record<string, unknown>;
        expect(bad.matched).toBe(false);
        expect(String(bad.reason)).toMatch(/does not agree|no recorded/i);
        expect(await lookupEvents(app)).toHaveLength(3);

        // PR69: a criterion ref carrying a stale source.digest (criterion refs carry the digest in
        // source, not selector) is rejected and records nothing — never silently re-pinned
        const staleDigest = (await inv(client, "evidence.why", {
          ...whyInput, lookupId: "lookup-stale-digest",
          ref: { namespace: "cognate-workbench", id: `criterion:${taskId}:ac-1`, source: { uri: `workbench://task/${taskId}/criterion-approved`, digest: "b".repeat(64) }, projectionVersion: "1.0.0", materialKind: "criterion", materialId: "ac-1", selector: { mode: "pinned", revision: "rev-1" } },
        })) as Record<string, unknown>;
        expect(staleDigest.matched).toBe(false);
        expect(String(staleDigest.reason)).toMatch(/digest/);
        expect(await lookupEvents(app)).toHaveLength(3);

        // denied: system invoke reaches the handler guard -> structured denied + durable decision w/ session+task
        const denied = (await app.runtime.service.invoke(SYSTEM, {
          capability: "evidence.why",
          input: { lookupId: "lookup-denied-1", taskId, criterionId: "ac-1", sessionId: SESSION } as never,
        })) as unknown as Record<string, unknown>;
        expect(denied.denied).toBe(true);
        expect(typeof denied.decisionId).toBe("string");
        expect(String(denied.reason)).toMatch(/operator/i);
        const decisions = (await allEvents(app)).filter((e) => e.eventType === "authority.decision.recorded" && (e.payload as Record<string, unknown>).lookupId === "lookup-denied-1");
        expect(decisions).toHaveLength(1);
        expect((decisions[0]!.payload as Record<string, unknown>).sessionId).toBe(SESSION);
        expect((decisions[0]!.payload as Record<string, unknown>).taskId).toBe(taskId);
        expect(await lookupEvents(app)).toHaveLength(3); // denied records no lookup result
        // the denial folds as a salient chronology row (never dropped: session+task keys present)
        await waitUntil("conversation denied row", async () => {
          const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "conversation" })).rows;
          const row = rows.find((r) => r.key === `conversation/session/${SESSION}`)?.value as { records?: ConversationRecord[] } | undefined;
          return row?.records?.some((r) => r.eventType === "authority.decision.recorded" && r.lookupId === "lookup-denied-1" && r.salience.includes("refused")) ? true : undefined;
        });

        // agent principals are policy-denied for this operator-only capability (R-220-4)
        const policy = await buildPolicy().authorize({
          caller: { actor: { id: "wb-agent:coding", kind: "agent" }, tenant: "local" },
          actor: { id: "wb-agent:coding", kind: "agent" }, tenant: "local",
          action: "capability.invoke", resource: "evidence.why", capability: { id: "evidence.why", version: "1.0.0" },
        } as never);
        expect(policy.allow).toBe(false);
      } finally {
        await app.stop();
      }
    });
  }, 120000);

  test("unsettled: result links the unsettled reason, no settled claim", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const taskId = await createTask(app, client, workspaceId, "why unsettled", ONE_CRITERION(workspaceId));
        const approved = (await inv(client, "task.criterion.approve", {
          taskId, criterionId: "ac-1", requirementSource: "issue:220",
          instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:report.html", revision: "rev-1" } },
        })) as unknown as { approvalRef: string; digest: string };
        await inject(app, taskId, approved.approvalRef, approved.digest, { settled: false, tag: "why-2" });
        const out = (await inv(client, "evidence.why", {
          lookupId: "lookup-unsettled-1", taskId, criterionId: "ac-1",
          attemptId: "att-why-2", invocationId: "inv-why-2", observationId: "obs-why-2", operationId: "op-why-2", sessionId: SESSION,
        })) as Record<string, unknown>;
        const result = out.result as Record<string, unknown>;
        expect(result.settled).toBe(false);
        expect(result.status).toBe("unsettled");
        expect(String(result.reason ?? result.unsettledReason)).toMatch(/missing_containment_showing/);
        // legacy-shaped observation (no digest injected): observation ref omitted, note says so
        const refs = (out.refs as readonly Record<string, unknown>[]) ?? [];
        expect(refs.some((r) => r.materialKind === "observation")).toBe(false);
        expect(JSON.stringify(result)).toMatch(/digest unavailable/i);
        expect(await lookupEvents(app)).toHaveLength(1);
        // PR69: the recorded snapshot carries the unsettled explanation into the conversation row
        await waitUntil("unsettled lookup conversation row", async () => {
          const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "conversation" })).rows;
          const row = rows.find((r) => r.key === `conversation/session/${SESSION}`)?.value as { records?: ConversationRecord[] } | undefined;
          const rec = row?.records?.find((r) => r.lookupId === "lookup-unsettled-1");
          return rec && String(rec.unsettledReason ?? rec.reason).includes("missing_containment_showing") ? true : undefined;
        });
      } finally {
        await app.stop();
      }
    });
  }, 120000);

  test("PR69: selected attempt state wins — no substitution of another attempt's settlement (either direction)", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const { workspaceId } = await seedWorkspaceOnly(client, home);
        const taskId = await createTask(app, client, workspaceId, "why attempts", ONE_CRITERION(workspaceId));
        const approved = (await inv(client, "task.criterion.approve", {
          taskId, criterionId: "ac-1", requirementSource: "issue:220",
          instrument: { identity: "instrument:json-check", revision: "rev-1", executable: "bun", controlledInputs: ["test"], materialUnderTest: { identity: "material:report.html", revision: "rev-1" } },
        })) as unknown as { approvalRef: string; digest: string };
        // Attempt A settles.
        await inject(app, taskId, approved.approvalRef, approved.digest, { settled: true, tag: "sel-a" });
        // Attempt C records evidence only (no settlement yet) — its lookup must not borrow A's settlement.
        const { AGENT_CONFIG } = await import("../src/agents/agentConfig.ts");
        await app.runtime.service.startRun(SYSTEM, {
          agent: AGENT_CONFIG,
          input: { kind: "workbench.recorded", events: [{
            type: "workbench.settlement.evidence",
            payload: {
              path: "criterion", taskId, criterionId: "crit:ac-1", criterionRevision: "rev-1",
              attemptId: "att-sel-c", invocationId: "inv-sel-c", observationId: "obs-sel-c", runId: "run-sel-c", sessionId: SESSION,
              exitCode: 0, timedOut: false, showingId: "showing-sel-c", showingEligible: true,
              sxr: { status: "pending", qualified: false, observationId: "obs-sel-c", repoId: "repo-sel-c" },
              materialUnderTest: { identity: "material:report.html", revision: "rev-1" },
            },
          }] },
          idempotencyKey: randomUUID(),
        } as never);
        // The capability resolves from the async-folded outcome row; wait for attempt C's
        // evidence fact to fold (PG-backed shards lag the recording commit).
        await waitUntil("attempt C evidence folded", async () => {
          const rows = (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "task-outcomes" })).rows;
          const row = rows.find((r) => r.key === `outcome/task/${taskId}`)?.value as { facts?: readonly { observationId?: string }[] } | undefined;
          return row?.facts?.some((f) => f.observationId === "obs-sel-c") || undefined;
        });
        const outC = (await inv(client, "evidence.why", {
          lookupId: "lookup-sel-c", taskId, criterionId: "ac-1",
          attemptId: "att-sel-c", invocationId: "inv-sel-c", observationId: "obs-sel-c", sessionId: SESSION,
        })) as Record<string, unknown>;
        const resultC = (outC.result ?? {}) as Record<string, unknown>;
        expect(resultC.settled).toBe(false);
        expect(resultC.status).not.toBe("settled");
        expect(resultC.outcome).not.toBe("accepted");
        expect(resultC.receiptRef).toBeUndefined();

        // Attempt B then records an unsettled (sea-none) settlement — the current criterion state.
        await inject(app, taskId, approved.approvalRef, approved.digest, { settled: false, tag: "sel-b" });
        // Lookup for A still reports A's settled measurement, untouched by B's current state.
        const outA = (await inv(client, "evidence.why", {
          lookupId: "lookup-sel-a", taskId, criterionId: "ac-1",
          attemptId: "att-sel-a", invocationId: "inv-sel-a", observationId: "obs-sel-a", operationId: "op-sel-a", sessionId: SESSION,
        })) as Record<string, unknown>;
        const resultA = outA.result as Record<string, unknown>;
        expect(resultA.settled).toBe(true);
        expect(resultA.outcome).toBe("accepted");
        expect(resultA.receiptRef).toBe("ledger-why-1");
        expect(resultA.unsettledReason).toBeUndefined();
        expect(JSON.stringify(resultA)).not.toContain("missing_containment_showing");
        // Lookup for B reports B's unsettled reason, with no A receipt.
        const outB = (await inv(client, "evidence.why", {
          lookupId: "lookup-sel-b", taskId, criterionId: "ac-1",
          attemptId: "att-sel-b", invocationId: "inv-sel-b", observationId: "obs-sel-b", operationId: "op-sel-b", sessionId: SESSION,
        })) as Record<string, unknown>;
        const resultB = outB.result as Record<string, unknown>;
        expect(resultB.settled).toBe(false);
        expect(String(resultB.reason ?? resultB.unsettledReason)).toMatch(/missing_containment_showing/);
        expect(resultB.receiptRef).toBeUndefined();
      } finally {
        await app.stop();
      }
    });
  }, 120000);

  test("PR69: legacy-standing settlement never produces settled=true (operation-only lookup, no outcome row)", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        await seedWorkspaceOnly(client, home);
        const ev = (eventType: string, payload: Record<string, unknown>) => ({
          eventType, schemaVersion: 1, occurredAt: "2026-12-10T00:00:00Z", tenant: "local",
          correlationId: `session:${SESSION}`, causationId: null, runId: "run-legacy-1", scopeId: SESSION,
          payload, metadata: { standing: "legacy" },
        });
        await app.runtime.store.commit({
          appends: [{
            streamId: "seed-why-legacy", expectedVersion: 0,
            events: [
              ev("workbench.settlement.evidence", {
                path: "criterion", taskId: "task-legacy-1", criterionId: "crit:ac-1", criterionRevision: "rev-1",
                attemptId: "att-legacy-1", invocationId: "inv-legacy-1", observationId: "obs-legacy-1", runId: "run-legacy-1", sessionId: SESSION,
                exitCode: 0, sxr: { status: "accepted", qualified: true, observationId: "obs-legacy-1", repoId: "repo-legacy-1" },
                materialUnderTest: { identity: "material:report.html", revision: "rev-1" },
              }),
              ev("workbench.settlement.recorded", {
                taskId: "task-legacy-1", criterionId: "crit:ac-1", criterionRevision: "rev-1",
                attemptId: "att-legacy-1", invocationId: "inv-legacy-1", observationId: "obs-legacy-1", operationId: "op-legacy-1",
                capability: "tool.edit", runId: "run-legacy-1", sessionId: SESSION,
                status: "settled", final: true, settlementScope: "governed", criterionBasis: "sea-decision",
                receiptRef: "ledger-legacy-1", ledgerEntry: "ledger-legacy-1",
                materialUnderTest: { identity: "material:report.html", revision: "rev-1" },
                criterionDecision: { outcome: "accepted", reasons: ["historical accepted"], attempt_id: "att-legacy-1", operation_receipts: ["op-legacy-1"], observation: { identity: "obs-legacy-1" } },
              }),
            ],
          }],
          idempotency: { scope: "seed-why-legacy", key: randomUUID(), fingerprint: randomUUID() },
        } as never);
        const out = (await inv(client, "evidence.why", {
          lookupId: "lookup-legacy-1", operationId: "op-legacy-1", sessionId: SESSION,
        })) as Record<string, unknown>;
        const result = (out.result ?? {}) as Record<string, unknown>;
        expect(result.settled).not.toBe(true);
        expect(result.historical).toBe(true);
      } finally {
        await app.stop();
      }
    });
  }, 120000);
});
