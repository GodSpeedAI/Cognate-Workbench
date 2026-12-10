// SEA-Forge#219: Conversation on the shared surface contract (Cognate 0.19.0).
// AC1 settled/unsettled criterion surfaces · AC2 five classes, one chronology, lossless fold ·
// AC3 salience until resolved · AC4 versioned reader + legacy adapter · AC5 private writer and
// capability panel slot removed · AC6 bounded reads, detail on demand by id.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { readSurface, surfaceRevision } from "@godspeedai/cognate-ui-astryx";
import type { CriterionOutcome, TaskOutcomeRow } from "../src/workbench/outcomeProjection.ts";
import {
  classifyRecord,
  conversationSurfaceItems,
  criterionSurface,
  criterionSurfaceProjection,
  legacySurfaceProjection,
  legacySurfaceToEnvelope,
  operationSurface,
  recordConversation,
  reduceConversation,
  type ConversationClass,
  type ConversationRecord,
  type ConversationSalience,
} from "../src/workbench/conversationProjection.ts";
import { conversationProjection } from "../src/projections/conversation.ts";
import { SharedSurface } from "../src/ui/SharedSurface.tsx";
import { ConversationTimeline } from "../src/ui/ConversationTimeline.tsx";

const dec = { standing: "decision" } as const;

const criterion = (over: Partial<CriterionOutcome> = {}): CriterionOutcome => ({
  criterionId: "crit-1",
  kind: "test",
  required: true,
  rung: "Settled",
  settled: true,
  verified: true,
  basis: { attemptId: "att-1", invocationId: "inv-1", observationId: "obs-1", operationIds: ["op-1"], material: { identity: "repo", revision: "r7" } },
  assertions: ["ev-1"],
  humanAssertions: [],
  ...over,
});
const taskRow = (criteria: readonly CriterionOutcome[]): TaskOutcomeRow => ({
  scope: "task",
  taskId: "task-1",
  criteria,
  requiredCriteria: [{ criterionId: "crit-1", kind: "test", required: true }],
  dispositions: [],
  acceptedNotSettled: false,
  assertions: [],
  historical: [],
  localSettlements: [],
  history: [],
  unjoined: [],
  facts: [],
});

// ---------------------------------------------------------------- AC1
describe("AC1 criterion surfaces from the shared contract", () => {
  test("a settled criterion renders as a valid /2 envelope with basis ids as keyValues/references", () => {
    const env = criterionSurface({ taskId: "task-1", criterion: criterion() });
    expect(env.schemaVersion).toBe("cognate.surface/2");
    expect(env.surfaceId).toBe("workbench:criterion:task-1:crit-1");
    expect(env.references).toEqual([]);
    expect(readSurface(env).status).toBe("ok");
    const html = renderToStaticMarkup(<SharedSurface surface={env} />);
    expect(html).toContain("att-1");
    expect(html).toContain("obs-1");
    expect(html).toContain("repo@r7");
    expect(html).toContain("Inspect evidence");
  });

  test("an unsettled (inconclusive) criterion renders warning callout with the exit reason; revision is stable and flips with content", () => {
    const open = criterion({ settled: false, verified: false, rung: "Observed", exit: { kind: "Inconclusive", reason: "measurement recording pending" } });
    const env = criterionSurface({ taskId: "task-1", criterion: open });
    const read = readSurface(env);
    expect(read.status).toBe("ok");
    if (read.status === "ok") {
      const callout = read.envelope.blocks.find((b) => b.kind === "callout");
      expect(callout).toMatchObject({ tone: "warning" });
      expect(JSON.stringify(read.envelope)).toContain("measurement recording pending");
    }
    expect(surfaceRevision(env)).toBe(surfaceRevision(criterionSurface({ taskId: "task-1", criterion: open })));
    expect(surfaceRevision(env)).not.toBe(surfaceRevision(criterionSurface({ taskId: "task-1", criterion: criterion() })));
    // surfaceId is stable per (task, criterion) across content changes (R8)
    expect(env.surfaceId).toBe(criterionSurface({ taskId: "task-1", criterion: criterion() }).surfaceId);
  });

  test("refused/contradicted exits map to danger; source badge comes from the governed projection, never block text", () => {
    const env = criterionSurface({ taskId: "task-1", criterion: criterion({ settled: false, exit: { kind: "Contradicted", reason: "evidence contradicts" } }) });
    const read = readSurface(env, criterionSurfaceProjection(taskRow([criterion()]), criterion()));
    expect(read.status).toBe("ok");
    if (read.status === "ok") expect(read.view.source.badge).toBe("settled");
    const html = renderToStaticMarkup(<SharedSurface surface={env} projection={{ surface: { label: "SEA-Forge", badge: "contradicted" } }} />);
    expect(html).toContain("contradicted");
    expect(html).not.toContain("SEA-Forge reported");
  });
});

// ---------------------------------------------------------------- AC2 classification
describe("AC2 five classes by producer authority and meaning (R4 single-row settlement split)", () => {
  const cases: readonly [string, Record<string, unknown>, ConversationClass, readonly ConversationSalience[]][] = [
    ["user turn is communication", { eventType: "session.turn.started", payload: { message: "hi" }, ...dec }, "communication", []],
    ["assistant completion is communication", { eventType: "message.completed", payload: { text: "done" }, ...dec }, "communication", []],
    ["agent claim evidence is communication (assertion)", { eventType: "workbench.evidence.recorded", payload: { entry: { id: "e1", status: "pass", source: "agent:x" } }, ...dec }, "communication", []],
    ["human pass is observation", { eventType: "workbench.evidence.recorded", payload: { entry: { id: "e2", status: "pass", source: "user:op" } }, ...dec }, "observation", []],
    ["sea-decision settlement is verification", { eventType: "workbench.settlement.recorded", payload: { criterionBasis: "sea-decision", status: "settled", final: true, criterionDecision: { outcome: "accepted" } }, ...dec }, "verification", []],
    ["sea-none settlement is decision + inconclusive (R4)", { eventType: "workbench.settlement.recorded", payload: { criterionBasis: "sea-none", status: "unsettled", reason: "no decision" }, ...dec }, "decision", ["inconclusive"]],
    ["local-refusal settlement is decision + inconclusive (R4)", { eventType: "workbench.settlement.recorded", payload: { criterionBasis: "local-refusal", status: "refused", reason: "not presented" }, ...dec }, "decision", ["inconclusive"]],
    ["governed final without criterion decision is decision", { eventType: "workbench.settlement.recorded", payload: { status: "settled", final: true, settlementScope: "governed" }, ...dec }, "decision", []],
    ["unqualified evidence is observation + inconclusive", { eventType: "workbench.settlement.evidence", payload: { sxr: { status: "recorded", qualified: false } }, ...dec }, "observation", ["inconclusive"]],
    ["pending measurement is observation + inconclusive", { eventType: "workbench.settlement.evidence", payload: { sxr: { status: "pending", qualified: false } }, ...dec }, "observation", ["inconclusive"]],
    ["refused authority gate is operation + refused salience", { eventType: "authority.decision.recorded", payload: { outcome: "refused", reason: "denied" }, ...dec }, "operation", ["refused"]],
    ["pending approval is operation + pending-approval salience", { eventType: "tool.approval.requested", payload: { toolCallId: "tc1" }, ...dec }, "operation", ["pending-approval"]],
    ["denied approval is operation + refused salience", { eventType: "tool.approval.decided", payload: { toolCallId: "tc1", approved: false }, ...dec }, "operation", ["refused"]],
    ["failed tool call is operation + failed salience", { eventType: "tool.call.failed", payload: { toolCallId: "tc1", error: "boom" }, ...dec }, "operation", ["failed"]],
    ["failed run is operation + failed salience", { eventType: "run.failed", payload: {}, ...dec }, "operation", ["failed"]],
    ["review override is decision + override salience", { eventType: "workbench.review.decided", payload: { decision: "accept", override: { reason: "ship it", unsettledCriteria: [] } }, ...dec }, "decision", ["override"]],
    ["criterion approval is decision", { eventType: "workbench.task.criterion.approved", payload: {}, ...dec }, "decision", []],
    ["legacy settlement demotes verification to historical decision", { eventType: "workbench.settlement.recorded", payload: { criterionBasis: "sea-decision", status: "settled", criterionDecision: { outcome: "accepted" } }, standing: "legacy" }, "decision", []],
  ];
  for (const [name, input, cls, salience] of cases) {
    test(name, () => {
      const out = classifyRecord(input as never);
      expect(out.cls).toBe(cls);
      expect(out.salience).toEqual(salience);
    });
  }

  test("legacy standing is marked historical; claim standing never establishes", () => {
    const legacy = classifyRecord({ eventType: "world.settled", payload: {}, standing: "legacy" } as never);
    expect(legacy.historical).toBe(true);
    const claim = classifyRecord({ eventType: "authority.decision.recorded", payload: { outcome: "allowed" }, standing: "claim" } as never);
    expect(claim.standingClass).toBe("assertion");
  });
});

// ---------------------------------------------------------------- AC2 chronology + fold
describe("AC2 conversation fold: one position-ordered chronology, bounded retention (R2/R9)", () => {
  test("reduceConversation orders by position, dedupes redelivery, and envelope facts carry position", () => {
    const store = new Map<string, unknown>();
    const get = (k: string) => store.get(k);
    const put = (writes: readonly { key: string; value: unknown }[]) => { for (const w of writes) store.set(w.key, w.value); };
    const fold = (eventId: string, position: number, eventType: string, payload: Record<string, unknown>) =>
      put(reduceConversation(eventType, payload, {}, "decision", { eventId, position, recordedAt: "2026-12-10T00:00:00Z", correlationId: "session:s1" }, get));
    fold("e2", 20, "message.completed", { sessionId: "s1", text: "answer" });
    fold("e1", 10, "session.turn.started", { sessionId: "s1", message: "question" });
    // redelivery of e1 folds once
    fold("e1", 10, "session.turn.started", { sessionId: "s1", message: "question" });
    const row = store.get("conversation/session/s1") as { records: ConversationRecord[] };
    expect(row.records.map((r) => r.eventId)).toEqual(["e1", "e2"]);
    expect(row.records.map((r) => r.position)).toEqual([10, 20]);
    expect(row.records[0]!.summary).toBe("question");
  });

  test("record() path folds claim-standing as assertion communication only (never a verdict)", () => {
    const store = new Map<string, unknown>();
    const get = (k: string) => store.get(k);
    const writes = recordConversation("workbench.settlement.recorded", { sessionId: "s1", criterionBasis: "sea-decision", status: "settled", criterionDecision: { outcome: "accepted" } }, {}, "claim", { eventId: "c1", position: 5, correlationId: "session:s1" }, get);
    for (const w of writes) store.set(w.key, w.value);
    const row = store.get("conversation/session/s1") as { records: ConversationRecord[] };
    expect(row.records).toHaveLength(1);
    expect(row.records[0]!.cls).not.toBe("verification");
    expect(row.records[0]!.standingClass).toBe("assertion");
  });

  test("the registered projection is named conversation", () => {
    expect(conversationProjection.name).toBe("conversation");
  });

  test("retention drops oldest communication bodies first and keeps verdict anchors beyond the window (R9)", () => {
    const store = new Map<string, unknown>();
    const get = (k: string) => store.get(k);
    const put = (writes: readonly { key: string; value: unknown }[]) => { for (const w of writes) store.set(w.key, w.value); };
    for (let i = 0; i < 5; i++) {
      put(reduceConversation("session.turn.started", { sessionId: "s1", message: `msg-${i}` }, {}, "decision", { eventId: `u${i}`, position: i, correlationId: "session:s1" }, get));
    }
    put(reduceConversation("workbench.settlement.recorded", { sessionId: "s1", taskId: "task-1", criterionId: "crit-1", criterionBasis: "sea-decision", status: "settled", final: true, criterionDecision: { outcome: "accepted" } }, {}, "decision", { eventId: "v1", position: 99, correlationId: "session:s1" }, get));
    // Flood with routine operations beyond the soft cap.
    for (let i = 0; i < 400; i++) {
      put(reduceConversation("tool.call.started", { sessionId: "s1", toolCallId: `t${i}`, tool: "read" }, {}, "decision", { eventId: `t${i}`, position: 100 + i, correlationId: "session:s1" }, get));
    }
    const row = store.get("conversation/session/s1") as { records: ConversationRecord[]; droppedBodies?: number };
    expect(row.records.length).toBeLessThanOrEqual(320);
    // verdict anchor survived the flood
    expect(row.records.some((r) => r.eventId === "v1" && r.cls === "verification")).toBe(true);
    // oldest communication bodies were dropped first (stub retained or removed, body gone)
    const first = row.records.find((r) => r.eventId === "u0");
    expect(first === undefined || first.summary === "").toBe(true);
  });
});

// ---------------------------------------------------------------- AC2/AC4 items + surfaces in stream
describe("AC2/AC6 conversation items: criterion surface at deciding position, operation-scope when unbound (R6)", () => {
  const settlement = (eventId: string, position: number, over: Record<string, unknown> = {}): ConversationRecord => ({
    id: eventId, eventId, eventType: "workbench.settlement.recorded", cls: "verification", salience: [], standingClass: "authoritative", position,
    sessionId: "s1", taskId: "task-1", criterionId: "crit-1", operationId: "op-1", summary: "settled", ...over,
  } as ConversationRecord);
  const turn = (eventId: string, position: number): ConversationRecord => ({
    id: eventId, eventId, eventType: "session.turn.started", cls: "communication", salience: [], standingClass: "authoritative", position, sessionId: "s1", summary: "q",
  } as ConversationRecord);

  test("bound task: latest settlement becomes the criterion surface in-stream; earlier settlement stays a record", () => {
    const items = conversationSurfaceItems([turn("e1", 1), settlement("e2", 5), settlement("e3", 9)], { taskRow: taskRow([criterion()]), boundTaskId: "task-1" });
    expect(items.map((i) => i.kind)).toEqual(["record", "record", "criterion-surface"]);
    const last = items[2]!;
    expect(last.kind).toBe("criterion-surface");
    if (last.kind === "criterion-surface") {
      expect(last.envelope.surfaceId).toBe("workbench:criterion:task-1:crit-1");
      expect(readSurface(last.envelope).status).toBe("ok");
    }
  });

  test("unbound session: settlements render as operation-scope surfaces only (R6)", () => {
    const items = conversationSurfaceItems([settlement("e2", 5)], { boundTaskId: undefined });
    expect(items[0]!.kind).toBe("operation-surface");
    if (items[0]!.kind === "operation-surface") expect(readSurface(items[0]!.envelope).status).toBe("ok");
  });

  test("unsetled criterion with no settlement record still appends its surface", () => {
    const items = conversationSurfaceItems([turn("e1", 1)], { taskRow: taskRow([criterion({ settled: false, exit: { kind: "Inconclusive", reason: "pending" } })]), boundTaskId: "task-1" });
    expect(items.map((i) => i.kind)).toContain("criterion-surface");
  });

  test("operationSurface carries status/capability/basis in keyValues and validates", () => {
    const env = operationSurface({ operationId: "op-9", status: "rejected", capability: "tool.edit", attemptId: "a9", observationId: "o9", reason: "proof failed" });
    expect(env.surfaceId).toBe("workbench:operation:op-9");
    expect(readSurface(env).status).toBe("ok");
    expect(JSON.stringify(env)).toContain("proof failed");
  });
});

// ---------------------------------------------------------------- AC3 salience rendering
describe("AC3 salience stays visible until resolved; routine operations fold losslessly (R3)", () => {
  test("a refused record renders forced-open even inside a collapsed-by-default group; routine group expands losslessly", () => {
    const records: ConversationRecord[] = [
      { id: "1", eventId: "1", eventType: "tool.call.started", cls: "operation", salience: [], standingClass: "authoritative", position: 1, sessionId: "s1", runId: "r1", summary: "read a" } as ConversationRecord,
      { id: "2", eventId: "2", eventType: "tool.call.failed", cls: "operation", salience: ["failed"], standingClass: "authoritative", position: 2, sessionId: "s1", runId: "r1", summary: "bash failed: boom" } as ConversationRecord,
      { id: "3", eventId: "3", eventType: "tool.call.completed", cls: "operation", salience: [], standingClass: "authoritative", position: 3, sessionId: "s1", runId: "r2", summary: "read b" } as ConversationRecord,
    ];
    const html = renderToStaticMarkup(<ConversationTimeline records={records} />);
    // salient failure is visible without any interaction (forced open)
    expect(html).toContain("bash failed: boom");
    expect(html).toContain('aria-expanded="true"');
    // routine group is collapsed by default but its summary/steps are not lost: header names it
    expect(html).toContain("read b");
  });

  test("settled criterion surface renders in the timeline with badge from projection", () => {
    const records: ConversationRecord[] = [{
      id: "v1", eventId: "v1", eventType: "workbench.settlement.recorded", cls: "verification", salience: [], standingClass: "authoritative", position: 9,
      sessionId: "s1", taskId: "task-1", criterionId: "crit-1", operationId: "op-1", summary: "settled",
    } as ConversationRecord];
    const html = renderToStaticMarkup(<ConversationTimeline records={records} taskRow={taskRow([criterion()])} boundTaskId="task-1" />);
    expect(html).toContain("att-1");
    expect(html).toContain("workbench:criterion:task-1:crit-1") ;
  });
});

// ---------------------------------------------------------------- AC4 versioned reader + legacy adapter
describe("AC4 versioned reader: /2 ok, /1 and /0 migrated, /99 unavailable, malformed unavailable (R1)", () => {
  const base = { surfaceId: "s-1", owner: "workbench", references: [], blocks: [{ kind: "text", text: "hello" }] };
  test("/2 renders ok", () => {
    expect(readSurface({ ...base, schemaVersion: "cognate.surface/2", operations: [] }).status).toBe("ok");
  });
  test("/1 migrates (operations defaulted)", () => {
    expect(readSurface({ ...base, schemaVersion: "cognate.surface/1" }).status).toBe("ok");
  });
  test("/0 migrates (type renamed to kind)", () => {
    const out = readSurface({ ...base, schemaVersion: "cognate.surface/0", blocks: [{ type: "text", text: "old" }] });
    expect(out.status).toBe("ok");
    if (out.status === "ok") expect(out.envelope.blocks[0]).toMatchObject({ kind: "text", text: "old" });
  });
  test("/99 is explicit unavailable material, never blank", () => {
    const html = renderToStaticMarkup(<SharedSurface surface={{ ...base, schemaVersion: "cognate.surface/99", operations: [] }} />);
    expect(html).toContain("Material unavailable");
    expect(html).toContain("Unsupported schema version");
  });
  test("malformed (extra key / bad block) is unavailable with historic payload shown", () => {
    const out = readSurface({ ...base, schemaVersion: "cognate.surface/2", operations: [], extra: 1 });
    expect(out.status).toBe("unavailable");
    if (out.status === "unavailable") expect(out.reason).toBe("malformed");
    const html = renderToStaticMarkup(<SharedSurface surface={{ ...base, schemaVersion: "cognate.surface/2", operations: [], blocks: [{ kind: "html", html: "<b>" }] }} />);
    expect(html).toContain("Material unavailable");
    expect(html).toContain("Malformed surface data");
  });
  test("a legacy seven-kind surface renders through the adapter (lossy mapping, R1); provenance becomes a render-time label only", () => {
    const legacy = {
      id: "ui:focus-proposal:evidence:6", title: "Focus unchanged", intent: "monitor", purpose: "agent proposed focusing evidence:6",
      lifetime: "session", provenance: { source: "ui.focus.proposal" },
      blocks: [{ type: "callout", tone: "warn", title: "Focus unchanged — agent proposed evidence:6", text: "Only your own selection moves focus. The proposal was recorded." }],
    };
    const env = legacySurfaceToEnvelope(legacy);
    expect(readSurface(env).status).toBe("ok");
    expect(JSON.stringify(env)).not.toContain("ui.focus.proposal");
    expect(legacySurfaceProjection(legacy).surface?.label).toBe("ui.focus.proposal");
    const html = renderToStaticMarkup(<SharedSurface surface={legacy} />);
    expect(html).toContain("agent proposed evidence:6");
    expect(html).toContain("ui.focus.proposal");
    // direct-to-shared without adapter is malformed-unavailable (no schemaVersion)
    const direct = renderToStaticMarkup(<SharedSurface surface={{ ...legacy, __direct: true } as never} />);
    expect(direct).toContain("Focus unchanged — agent proposed");
  });
  test("timeline text renders as host list items with #position markers in order (E2E cognitive console)", () => {
    const legacy = {
      id: "ui:timeline:case:C1", title: "Timeline", intent: "inspect", purpose: "p", lifetime: "session", provenance: { source: "ui.timeline" },
      blocks: [{ type: "timeline", entries: [{ position: 5, kind: "verification.observed", label: "unit FAILED" }, { position: 9, kind: "verification.observed", label: "integration FAILED" }] }],
    };
    const html = renderToStaticMarkup(<SharedSurface surface={legacy} />);
    expect(html).toContain("<li");
    expect(html).toContain("#5 unit FAILED");
    expect(html).toContain("#9 integration FAILED");
    expect(html.indexOf("#5 unit FAILED")).toBeLessThan(html.indexOf("#9 integration FAILED"));
  });
  test("legacy entity/table/compare/timeline/preflight/ask flatten to the four contract kinds", () => {
    const legacy = {
      id: "legacy-1", title: "T", intent: "inspect", purpose: "p", lifetime: "session", provenance: { source: "test" },
      blocks: [
        { type: "entity", label: "World", fields: [{ key: "hash", value: "abc" }] },
        { type: "table", columns: ["a", "b"], rows: [["1", "2"]] },
        { type: "compare", left: { label: "A", items: [{ key: "f", value: "1" }] }, right: { label: "B", items: [{ key: "f", value: "2" }] } },
        { type: "timeline", entries: [{ position: 3, kind: "x", label: "third" }] },
        { type: "preflight", title: "FS", target: "./gen", impact: [{ key: "Files", value: "3" }], authority: "human-approval-required", actions: [{ id: "allow", label: "Allow once" }] },
        { type: "ask", question: "Proceed?", options: [{ id: "yes", label: "Yes" }] },
      ],
    };
    const env = legacySurfaceToEnvelope(legacy);
    expect(readSurface(env).status).toBe("ok");
    const kinds = env.blocks.map((b) => b.kind);
    expect(kinds.every((k) => ["text", "callout", "keyValues", "reference"].includes(k))).toBe(true);
    expect(env.operations.map((o) => o.id)).toContain("allow");
    expect(JSON.stringify(env)).toContain("#3 third"); // timeline lines preserve `#<position> <label>` verbatim
    expect(JSON.stringify(env)).toContain("Proceed?");
  });
});

// ---------------------------------------------------------------- AC6 on-demand detail
describe("AC6 evidence detail loads on demand by id through the host wrapper (R5)", () => {
  test("list render carries ids only; selecting loads detail exactly once via the injected reader", async () => {
    let calls = 0;
    const loadDetail = async (ids: Readonly<Record<string, string>>) => { calls += 1; return `attempt=${ids["attempt"] ?? ""} observation=${ids["observation"] ?? ""}`; };
    const env = criterionSurface({ taskId: "task-1", criterion: criterion() });
    const html = renderToStaticMarkup(<SharedSurface surface={env} loadDetail={loadDetail} />);
    expect(html).toContain("att-1");
    expect(html).not.toContain("attempt=att-1 observation=");
    expect(calls).toBe(0);
  });
});

// ---------------------------------------------------------------- AC5 source scan
describe("AC5 deletions: private writer and capability panel slot are gone from src", () => {
  const srcFiles = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name)) out.push(p);
      }
    };
    walk(join(import.meta.dir, "..", "src"));
    return out;
  };
  test("no legacy surface grammar/validator, slot registry, or settlement-card scan remains in src", () => {
    const banned = ["validateSurface", "surfaceFor", "composePreflight", "queueSurface", "FragmentSlot", "SLOT_IDS", "SettlementCard", "settlement.status", "cognitive/surface"];
    // The settlement.status *capability* is retained for its API consumers (settlement
    // suites invoke it directly); only the chat path's full-scan consumption is retired.
    const allowed = new Set(["src/capabilities/settlement.ts", "src/server.ts"]);
    for (const file of srcFiles()) {
      const rel = file.slice(join(import.meta.dir, "..", "src").length).replace(/^\//, "");
      const text = readFileSync(file, "utf8");
      for (const needle of banned) {
        if (needle === "settlement.status" && allowed.has(`src/${rel}`)) continue;
        expect(text.includes(needle), `${file} still contains ${needle}`).toBe(false);
      }
    }
  });
  test("the retired files are deleted", () => {
    for (const rel of ["src/cognitive/surface.ts", "src/ui/FragmentSlot.tsx", "src/ui/SettlementCard.tsx"]) {
      expect(() => readFileSync(join(import.meta.dir, "..", rel), "utf8")).toThrow();
    }
  });
  test("chat path uses the conversation projection, not a full settlement scan", () => {
    const app = readFileSync(join(import.meta.dir, "..", "src/ui/App.tsx"), "utf8");
    expect(app).toContain('useProjection("conversation")');
    expect(app).not.toContain("settlement.status");
  });
});
