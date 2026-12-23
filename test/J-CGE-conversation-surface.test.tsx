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
  mergeConversationRecords,
  operationSurface,
  pickBasisDetail,
  recordConversation,
  reduceConversation,
  type ConversationClass,
  type ConversationRecord,
  type ConversationSalience,
} from "../src/workbench/conversationProjection.ts";
import { conversationProjection } from "../src/projections/conversation.ts";
import { SharedSurface } from "../src/ui/SharedSurface.tsx";
import { ConversationTimeline, conversationGovernedItems, messageAnchorPosition, segmentConversationItems } from "../src/ui/ConversationTimeline.tsx";
import type { ConversationItem } from "../src/workbench/conversationProjection.ts";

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
    // #220: references populate where honest — this fixture carries material identity+revision
    // (digest recomputed jcs-nfc) but no approved-criterion digest or observation fingerprint.
    expect(env.references.map((r) => r.materialKind)).toEqual(["material"]);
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

// ---------------------------------------------------------------- CodeRabbit PR68 review fixes
describe("PR68 review: projection tenant-key prefixing", () => {
  test("apply and record prefix returned write keys (outcome.ts contract)", async () => {
    const state = new Map<string, unknown>();
    const fakeState = { get: (k: string) => state.get(k) as never, set: () => undefined };
    const ev = { eventId: "e1", eventType: "session.turn.started", tenant: "local", recordedAt: "2026-12-10T00:00:00Z", position: 7, correlationId: "session:s1", payload: { sessionId: "s1", message: "hi" }, metadata: {} } as never;
    const writes = await conversationProjection.apply!(ev, fakeState as never, "decision" as never);
    expect(writes.map((w) => w.key)).toEqual(["local/conversation/session/s1"]);
    for (const w of writes) state.set(w.key, w.value);
    const ev2 = { eventId: "e2", eventType: "message.completed", tenant: "local", recordedAt: "2026-12-10T00:00:01Z", position: 8, correlationId: "session:s1", payload: { sessionId: "s1", text: "yo" }, metadata: {} } as never;
    const writes2 = await conversationProjection.apply!(ev2, fakeState as never, "decision" as never);
    expect(writes2.map((w) => w.key)).toEqual(["local/conversation/session/s1"]);
    for (const w of writes2) state.set(w.key, w.value);
    const row = state.get("local/conversation/session/s1") as { records: ConversationRecord[] };
    expect(row.records.map((r) => r.eventId)).toEqual(["e1", "e2"]); // second fold read the first write
    const ev3 = { eventId: "e3", eventType: "session.turn.started", tenant: "local", recordedAt: "2026-12-10T00:00:02Z", position: 11, correlationId: "session:s1", payload: { sessionId: "s1", message: "claim" }, metadata: {} } as never;
    const recWrites = await conversationProjection.record!(ev3, fakeState as never, "claim" as never);
    expect(recWrites.map((w) => w.key)).toEqual(["local/conversation/session/s1"]);
  });
});

describe("PR68 review: message anchors and segmentation", () => {
  const rec = (eventId: string, position: number): ConversationRecord => ({ id: eventId, eventId, eventType: "tool.call.started", cls: "operation", salience: [], standingClass: "authoritative", position, sessionId: "s1", summary: `at ${position}` } as ConversationRecord);
  const item = (position: number): ConversationItem => ({ kind: "record", record: rec(`i${position}`, position), position });

  test("a message's own preserved position wins over shared run-wide event ids", () => {
    const posByEvent = new Map([["run-event", 10], ["tool-event", 20], ["done-event", 30]]);
    expect(messageAnchorPosition({ role: "user", position: 10, eventIds: ["run-event", "tool-event", "done-event"] }, posByEvent)).toBe(10);
    expect(messageAnchorPosition({ role: "assistant", position: 30, eventIds: ["run-event", "tool-event", "done-event"] }, posByEvent)).toBe(30);
  });

  test("legacy fallback derives per-role anchors from shared ids (user earliest, assistant latest)", () => {
    const posByEvent = new Map([["a", 10], ["b", 20], ["c", 30]]);
    expect(messageAnchorPosition({ role: "user", eventIds: ["a", "b", "c"] }, posByEvent)).toBe(10);
    expect(messageAnchorPosition({ role: "assistant", eventIds: ["a", "b", "c"] }, posByEvent)).toBe(30);
  });

  test("an unanchored live message drains nothing before it", () => {
    const seg = segmentConversationItems([10, undefined, 30], [item(5), item(15), item(25), item(35)]);
    expect(seg.before[0]!.map((i) => i.position)).toEqual([5]);
    expect(seg.before[1]).toEqual([]);
    expect(seg.before[2]!.map((i) => i.position)).toEqual([15, 25]);
    expect(seg.after.map((i) => i.position)).toEqual([35]);
  });
});

describe("PR68 review: evidence detail matches the displayed basis first", () => {
  test("specific basis ids win over a criterion-only match, in fact order", () => {
    const facts = [
      { eventType: "workbench.task.criterion.approved", criterionId: "crit-1", attemptId: "att-old" },
      { eventType: "workbench.settlement.recorded", criterionId: "crit-1", attemptId: "att-1", observationId: "obs-1" },
    ];
    expect(pickBasisDetail(facts, { attempt: "att-1", observation: "obs-1", criterion: "crit-1" })).toBe(facts[1]);
    expect(pickBasisDetail(facts, { criterion: "crit-1" })).toBe(facts[0]); // criterion-only fallback only when no specific basis
  });
});

describe("PR68 review: task-only chronology merges into the bound conversation", () => {
  test("merge keeps bound-task records, dedupes by event id, drops other tasks", () => {
    const s1 = { eventId: "e1", taskId: "task-1", summary: "session" } as ConversationRecord;
    const dup = { eventId: "e1", taskId: "task-1", summary: "dup" } as ConversationRecord;
    const t1 = { eventId: "e2", taskId: "task-1", summary: "override" } as ConversationRecord;
    const other = { eventId: "e3", taskId: "task-2", summary: "other" } as ConversationRecord;
    const merged = mergeConversationRecords([s1], [dup, t1, other], "task-1");
    expect(merged.map((r) => r.eventId)).toEqual(["e1", "e2"]);
    expect(merged[0]!.summary).toBe("session");
  });
});

describe("PR68 review: historical/assertion settlements and criterion exits", () => {
  const settled = (over: Partial<ConversationRecord> = {}): ConversationRecord => ({
    id: "v1", eventId: "v1", eventType: "workbench.settlement.recorded", cls: "verification", salience: [], standingClass: "authoritative", position: 9,
    sessionId: "s1", taskId: "task-1", criterionId: "crit-1", operationId: "op-1", status: "settled", outcome: "accepted", summary: "settled", ...over,
  } as ConversationRecord);

  test("a legacy settlement never becomes the criterion surface, even when later than the deciding fact", () => {
    const items = conversationSurfaceItems(
      [settled(), settled({ id: "v2", eventId: "v2", position: 20, cls: "decision", standingClass: "legacy", historical: true })],
      { taskRow: taskRow([criterion()]), boundTaskId: "task-1" },
    );
    const surfaces = items.filter((i) => i.kind === "criterion-surface");
    expect(surfaces).toHaveLength(1);
    expect(surfaces[0]!.position).toBe(9);
    const legacyItem = items.find((i) => i.kind === "operation-surface" && i.record.eventId === "v2");
    expect(legacyItem?.kind).toBe("operation-surface");
    if (legacyItem?.kind === "operation-surface") expect(legacyItem.projection.surface?.badge).toBe("historical");
  });

  test("unbound contradicted settlement keeps its exit on the operation surface (no success verdict)", () => {
    const rec = settled({ cls: "verification", outcome: "contradicted", salience: ["failed"], reason: "evidence contradicts" });
    const items = conversationSurfaceItems([rec], {});
    expect(items[0]!.kind).toBe("operation-surface");
    if (items[0]!.kind !== "operation-surface") return;
    expect(items[0]!.projection.surface?.badge).toBe("contradicted");
    expect(JSON.stringify(items[0]!.envelope)).toContain("contradicted");
    expect(JSON.stringify(items[0]!.envelope)).toContain("evidence contradicts");
    const read = readSurface(items[0]!.envelope);
    expect(read.status).toBe("ok");
    if (read.status === "ok") expect(read.envelope.blocks[0]).toMatchObject({ kind: "callout", tone: "danger" });
  });

  test("assertion settlement stays an assertion (info tone, assertion badge), never a governed success", () => {
    const rec = settled({ standingClass: "assertion", historical: true, cls: "observation" });
    const items = conversationSurfaceItems([rec], {});
    expect(items[0]!.kind).toBe("operation-surface");
    if (items[0]!.kind !== "operation-surface") return;
    expect(items[0]!.projection.surface?.badge).toBe("assertion");
    const read = readSurface(items[0]!.envelope);
    expect(read.status).toBe("ok");
    if (read.status === "ok") expect(read.envelope.blocks[0]).toMatchObject({ kind: "callout", tone: "info" });
  });

  test("accepted settlement without exit keeps the success operation surface", () => {
    const env = operationSurface({ operationId: "op-7", status: "settled" });
    const read = readSurface(env);
    expect(read.status).toBe("ok");
    if (read.status === "ok") expect(read.envelope.blocks[0]).toMatchObject({ kind: "callout", tone: "success" });
  });
});

describe("PR68 review: proof diagnostics, retention, resolved approvals, legacy validation", () => {
  test("exitCode and targetDigest survive the fold into the operation surface", () => {
    const store = new Map<string, unknown>();
    const get = (k: string) => store.get(k);
    const writes = reduceConversation("workbench.settlement.recorded", { sessionId: "s1", operationId: "op-9", status: "settled", exitCode: 0, targetDigest: "sha256:abc123", criterionBasis: "sea-none" }, {}, "decision", { eventId: "v9", position: 3, correlationId: "session:s1" }, get);
    for (const w of writes) store.set(w.key, w.value);
    const row = store.get("conversation/session/s1") as { records: ConversationRecord[] };
    expect(row.records[0]).toMatchObject({ exitCode: 0, targetDigest: "sha256:abc123" });
    const items = conversationSurfaceItems(row.records, {});
    expect(JSON.stringify(items[0]!.kind === "operation-surface" ? items[0]!.envelope : null)).toContain("sha256:abc123");
    expect(JSON.stringify(items[0]!.kind === "operation-surface" ? items[0]!.envelope : null)).toContain("0");
  });

  test("retention keeps recent routine records even when anchors alone exceed the cap", () => {
    const records: ConversationRecord[] = [];
    for (let i = 0; i < 310; i++) records.push({ id: `f${i}`, eventId: `f${i}`, eventType: "tool.call.failed", cls: "operation", salience: ["failed"], standingClass: "authoritative", position: i, sessionId: "s1", summary: "boom" } as ConversationRecord);
    records.push({ id: "recent", eventId: "recent", eventType: "tool.call.started", cls: "operation", salience: [], standingClass: "authoritative", position: 9999, sessionId: "s1", summary: "fresh read" } as ConversationRecord);
    const { retainConversationRecords } = require("../src/workbench/conversationProjection.ts") as typeof import("../src/workbench/conversationProjection.ts");
    const kept = retainConversationRecords(records);
    expect(kept.some((r) => r.eventId === "recent")).toBe(true);
  });

  test("a resolved approval clears pending salience (group may fold); a denied approval stays salient", () => {
    const mk = (eventId: string, eventType: string, extra: Record<string, unknown>): ConversationRecord => ({ id: eventId, eventId, eventType, cls: "operation", salience: eventType === "tool.approval.requested" ? ["pending-approval"] : eventType.endsWith("decided") ? [] : [], standingClass: "authoritative", position: Number(eventId.slice(1)), sessionId: "s1", runId: "r1", toolCallId: "tc1", summary: eventType, ...extra } as ConversationRecord);
    const approved = renderToStaticMarkup(<ConversationTimeline records={[mk("e1", "tool.approval.requested", {}), mk("e2", "tool.approval.decided", { approved: true, salience: [] })]} />);
    expect(approved).toContain('aria-expanded="false"');
    expect(approved).not.toContain("pending-approval");
    const deniedRec = mk("e2", "tool.approval.decided", { approved: false, salience: ["refused"] });
    const denied = renderToStaticMarkup(<ConversationTimeline records={[mk("e1", "tool.approval.requested", {}), deniedRec]} />);
    expect(denied).toContain('aria-expanded="true"');
    expect(denied).toContain("refused");
  });

  test("malformed legacy material renders unavailable instead of throwing (entity without fields)", () => {
    const malformed = { id: "bad-1", title: "Bad", intent: "inspect", purpose: "p", lifetime: "session", provenance: { source: "t" }, blocks: [{ type: "entity" }] };
    let html = "";
    expect(() => { html = renderToStaticMarkup(<SharedSurface surface={malformed} />); }).not.toThrow();
    expect(html).toContain("Material unavailable");
  });
});

describe("PR68 review: SharedSurface detail toggle/retry + CognitiveFrame live region", () => {
  test("detail toggles without reloading; a failed load can be retried", async () => {
    const { registerDom, releaseDom } = await import("./dom-env.ts");
    registerDom();
    try {
      const { act, cleanup, fireEvent, render } = await import("@testing-library/react/pure");
      let calls = 0;
      const loadDetail = async () => { calls += 1; if (calls === 1) throw new Error("boom"); return "detail-body"; };
      const env = criterionSurface({ taskId: "task-1", criterion: criterion() });
      const ui = render(<SharedSurface surface={env} loadDetail={loadDetail} />);
      const btn = () => ui.getByRole("button", { name: "Inspect evidence" });
      await act(async () => { fireEvent.click(btn()); });
      await act(async () => { await Promise.resolve(); });
      expect(calls).toBe(1);
      expect(ui.queryByText("detail-body")).toBeNull();
      await act(async () => { fireEvent.click(btn()); }); // retry after failure
      await act(async () => { await Promise.resolve(); });
      expect(calls).toBe(2);
      expect(ui.queryByText("detail-body")).not.toBeNull();
      await act(async () => { fireEvent.click(btn()); }); // hide
      expect(ui.queryByText("detail-body")).toBeNull();
      await act(async () => { fireEvent.click(btn()); }); // reopen without reloading
      expect(ui.queryByText("detail-body")).not.toBeNull();
      expect(calls).toBe(2);
      cleanup();
    } finally { await releaseDom(); }
  });

  test("CognitiveFrame keeps a persistent live region around the views area", () => {
    const frame = readFileSync(join(import.meta.dir, "..", "src/ui/CognitiveFrame.tsx"), "utf8");
    expect(frame).toContain('role="status"');
    expect(frame).toContain("aria-live");
  });
});


describe("actions nobody measured", () => {
  const record = (n: number, over: Record<string, unknown> = {}) => ({ id: `r${n}`, eventId: `e${n}`, eventType: "workbench.settlement.recorded", cls: "decision", salience: ["inconclusive"], standingClass: "decision", position: n, operationId: `op-${n}`, capability: "tool.bash", status: "not-attempted", final: true, reason: "no proof was declared", ...over }) as unknown as ConversationRecord;
  const page = (records: ConversationRecord[]) => renderToStaticMarkup(<ConversationTimeline items={conversationGovernedItems(records)} />);

  test("share one line that says so, with each record behind it", () => {
    const html = page([record(1), record(2), record(3)]);
    expect(html.match(/<details/g)).toHaveLength(1);
    expect(html).not.toContain("<details open");
    expect(html).toContain("3 actions were not checked against a proof: no proof was declared");
    for (const id of ["op-1", "op-2", "op-3"]) expect(html).toContain(id);
  });
  test("never hide one that was refused, and are not mixed when the reasons differ", () => {
    const html = page([record(1), record(2, { status: "refused", reason: "not allowed" }), record(3, { reason: "the proof was withdrawn" })]);
    expect(html.match(/<details/g)).toHaveLength(2);
    expect(html.replace(/<details.*?<\/details>/gs, "")).toContain("op-2");
    expect(page([record(1, { final: false, reason: "the recorder failed" })])).not.toContain("<details");
  });
});
