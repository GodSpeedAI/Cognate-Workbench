/** @jsxImportSource react */
// Service-free deterministic tests for #325 (NERV-1, NERV-2, NERV-3, NERV-4, NERV-5).
// Uses pure exported functions, in-memory store, and static React rendering.
// Zero HTTP servers, zero databases, zero external processes.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import { mandateBookedTokens, type BillingState } from "../src/experts/billing.ts";
import { isAgentToAgentMessage, partitionConversationMessages } from "../src/experts/service.ts";
import type { ExpertMessage } from "../src/experts/types.ts";
import {
  matchEventWatch,
  senseEventKey,
  signalDedupKey,
  StandingWork,
  type Watch,
} from "../src/institutions/mandates.ts";
import {
  chainDecision,
  InstitutionsService,
  MAX_CHAIN,
  reconstructInterTeamState,
} from "../src/institutions/service.ts";
import { caseSettlementState } from "../src/domain/workStates.ts";
import type { Institution, InstitutionCase } from "../src/institutions/types.ts";
import type { ExpertTestApp } from "./expert-helpers.ts";
import { DAY, makeInMemoryInstitutions } from "./in-memory-institutions.ts";
import { holds, step } from "./institution-fixtures.ts";
import { give, go, machine, machineHeld, office, start } from "./standing-helpers.ts";
import { ConversationTranscriptView } from "../src/ui/experts/ExpertsTeamsPanel.tsx";

function memoryHarness(clockStart = Date.parse("2026-12-28T10:00:00.000Z")) {
  let nowMs = clockStart;
  const threads = new Map<string, { state: Record<string, unknown>; version: number }>();
  const service = {
    async readSharedState(_caller: unknown, { threadId }: { threadId: string }) {
      const hit = threads.get(threadId);
      return hit ? { state: structuredClone(hit.state), version: hit.version } : { state: {}, version: 0 };
    },
    async updateSharedState(_caller: unknown, { threadId, update, expectedVersion }: { threadId: string; update: Record<string, unknown>; expectedVersion: number }) {
      const cur = threads.get(threadId);
      const version = cur?.version ?? 0;
      if (version !== expectedVersion) throw new Error(`version mismatch on ${threadId}: expected ${expectedVersion}, got ${version}`);
      const next = (update.snapshot as Record<string, unknown>) ?? update;
      threads.set(threadId, { state: structuredClone(next), version: version + 1 });
      return { version: version + 1 };
    },
    async readProjection(_caller: unknown, { name }: { name: string }) {
      if (name === "workspaces") return { rows: [{ key: "ws-1", value: { id: "ws-1", root: "/tmp/ws-1" } }] };
      return { rows: [] };
    },
  };
  const experts = {
    service,
    caller: (tenant: string) => ({ actor: { id: "system", kind: "system" }, tenant }),
    state: async () => ({ experts: {}, teams: {}, conversations: {}, assignments: {}, messages: {}, memory: {} }),
  };
  const institutions = new InstitutionsService(experts as never);
  const standing = new StandingWork(institutions, () => nowMs, async () => null);
  institutions.standing = standing;
  const ctx = (actorId = "alice"): HandlerContext => ({ actor: { id: actorId, kind: "user" }, tenant: "local" } as never);
  const go = (capability: string, input: unknown, actorId = "alice") => institutions.command(capability, input, ctx(actorId)) as Promise<any>;
  const advance = (ms: number) => { nowMs += ms; };
  return { institutions, standing, ctx, go, advance, threads, now: () => nowMs };
}

const simpleManifest = (ns: string, policy = "duty") => ({
  schema_version: "domainforge-institution/v1",
  namespace: ns,
  world_ref: `world:${ns}@sha256:0`,
  roles: [{ name: "Owner" }, { name: "Doer" }, { name: "Settler" }],
  gaps: [],
  policies: [{ name: policy }],
  interactions: [
    { id: "do-work", semantic_ref: `${ns}::do`, performed_by: "Doer", kind: "work", after: [], reviews: null, when: null, requires_person: false, evidence: null },
    { id: "settle", semantic_ref: `${ns}::settle`, performed_by: "Settler", kind: "settlement", after: ["do-work"], reviews: null, when: null, requires_person: false, evidence: null },
  ],
});

const simpleBindings = [
  { role: "Owner", substrate: "person", participant: "Alice", actorId: "alice" },
  { role: "Doer", substrate: "program", participant: "facts.present", instructions: "ok" },
  { role: "Settler", substrate: "program", participant: "facts.compare", instructions: "ok = yes" },
];

describe("NERV-1 deterministic: event matching and deduplication", () => {
  test("matches source, type, and condition predicates and produces stable deduplication keys", () => {
    const watches: readonly Watch[] = [
      { kind: "event", source: "support", type: "request", when: null },
      { kind: "event", source: "sensor", type: "reading", when: "heat > 90" },
      { kind: "event", source: "npm", type: "release", when: "pkg = core" },
    ];
    expect(matchEventWatch(watches, { source: "support", type: "request", facts: {} })?.source).toBe("support");
    expect(matchEventWatch(watches, { source: "sensor", type: "reading", facts: { heat: 80 } })).toBeUndefined();
    expect(matchEventWatch(watches, { source: "sensor", type: "reading", facts: { heat: 95 } })?.when).toBe("heat > 90");
    expect(matchEventWatch(watches, { source: "npm", type: "release", facts: { pkg: "core" } })?.source).toBe("npm");
    expect(matchEventWatch(watches, { source: "npm", type: "release", facts: { pkg: "other" } })).toBeUndefined();
    expect(matchEventWatch(watches, { source: "unknown", type: "request", facts: {} })).toBeUndefined();

    // Deduplication keys: identical (source, eventId) collides; distinct pairs stay separate.
    const k1 = signalDedupKey("support", "req-42");
    const k2 = signalDedupKey("support", "req-42");
    const k3 = signalDedupKey("support", "req-43");
    const k4 = signalDedupKey("other", "req-42");
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).not.toBe(k4);
  });
});

describe("NERV-2 deterministic: chain depth boundary, spending ceiling accounting, and recorded dispositions", () => {
  test("chainDecision enforces exact MAX_CHAIN = 8 boundary and cycle prevention", () => {
    expect(MAX_CHAIN).toBe(8);
    expect(chainDecision(["t0", "t1", "t2", "t3", "t4", "t5", "t6"], "t7")).toEqual({ ok: true });
    expect(chainDecision(["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7"], "t8")).toEqual({ ok: false, reason: "depth" });
    expect(chainDecision(["t0", "t1", "t2"], "t1")).toEqual({ ok: false, reason: "cycle" });
  });

  test("mandateBookedTokens counts reserved and settled tokens across delegated/concurrent assignments without double-counting closed cases", () => {
    const billing: BillingState = {
      schema: 1,
      reservations: {
        // Closed episode's settled row -> excluded (already in m.used)
        "r-closed": {
          id: "r-closed", kind: "expert-model", runId: "run-1", assignmentId: "a-1", attempt: 1, sessionId: null, model: "m",
          inputTokens: 100, reservedOutputTokens: 200, prices: null,
          mandate: { mandateId: "mandate-1", caseId: "case-closed" },
          status: "settled", usage: { inputTokens: 100, outputTokens: 150, source: "provider" }, costUsd: null, cause: null, createdAt: "2026-12-28T00:00:00Z",
        },
        // Open root assignment's settled call -> counted (350)
        "r-open-root": {
          id: "r-open-root", kind: "expert-model", runId: "run-2", assignmentId: "a-2", attempt: 1, sessionId: null, model: "m",
          inputTokens: 150, reservedOutputTokens: 400, prices: null,
          mandate: { mandateId: "mandate-1", caseId: "case-open-1" },
          status: "settled", usage: { inputTokens: 150, outputTokens: 200, source: "provider" }, costUsd: null, cause: null, createdAt: "2026-12-28T00:01:00Z",
        },
        // Delegated child assignment currently in-flight (reserved) -> counted conservatively (600)
        "r-delegated-inflight": {
          id: "r-delegated-inflight", kind: "expert-model", runId: "run-3", assignmentId: "a-child", attempt: 1, sessionId: null, model: "m",
          inputTokens: 200, reservedOutputTokens: 400, prices: null,
          mandate: { mandateId: "mandate-1", caseId: "case-open-1" },
          status: "reserved", costUsd: null, cause: null, createdAt: "2026-12-28T00:02:00Z",
        },
        // Concurrent second open case under the same mandate -> counted (300)
        "r-concurrent": {
          id: "r-concurrent", kind: "expert-model", runId: "run-4", assignmentId: "a-concurrent", attempt: 1, sessionId: null, model: "m",
          inputTokens: 100, reservedOutputTokens: 200, prices: null,
          mandate: { mandateId: "mandate-1", caseId: "case-open-2" },
          status: "reserved", costUsd: null, cause: null, createdAt: "2026-12-28T00:02:00Z",
        },
        // Released row -> 0
        "r-released": {
          id: "r-released", kind: "expert-model", runId: "run-5", assignmentId: "a-5", attempt: 1, sessionId: null, model: "m",
          inputTokens: 500, reservedOutputTokens: 500, prices: null,
          mandate: { mandateId: "mandate-1", caseId: "case-open-2" },
          status: "released", costUsd: null, cause: null, createdAt: "2026-12-28T00:02:00Z",
        },
        // Different mandate -> excluded
        "r-other": {
          id: "r-other", kind: "expert-model", runId: "run-6", assignmentId: "a-6", attempt: 1, sessionId: null, model: "m",
          inputTokens: 900, reservedOutputTokens: 900, prices: null,
          mandate: { mandateId: "mandate-2", caseId: "case-other" },
          status: "reserved", costUsd: null, cause: null, createdAt: "2026-12-28T00:02:00Z",
        },
      },
    };
    const closed = new Set(["case-closed"]);
    expect(mandateBookedTokens(billing, "mandate-1", closed)).toBe(350 + 600 + 300);
    // Excluding own reservation ID for admission check
    expect(mandateBookedTokens(billing, "mandate-1", closed, "r-concurrent")).toBe(350 + 600);
  });

  test("every accepted event records a durable individual disposition when skipped, opened, or cleared on mandate end", async () => {
    const h = memoryHarness();
    const p = await h.go("institution.propose", { title: "Ops", manifest: simpleManifest("ops"), bindings: simpleBindings });
    await h.go("institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest });
    const m = await h.go("mandate.propose", {
      institutionId: p.institutionId,
      title: "Ops Duty",
      direction: "Handle",
      serves: { kind: "policy", name: "duty" },
      owner: "Owner",
      watches: [{ kind: "event", source: "sensor", type: "alert", when: "level > 5" }],
      doneWhen: ["ok"],
      facts: { ok: "yes" },
      workspaceId: "ws-1",
      limits: { open: 1, perDay: 10, tokens: 10_000, payment: 0 },
      intervene: "risk = high",
      endWhen: "settled >= 100",
      evidence: "evidence_recorded = true",
      expiresAt: new Date(h.now() + 86_400_000).toISOString(),
    });
    await h.go("mandate.activate", { mandateId: m.mandateId, expectedDigest: m.digest });

    // 1. Accepted event that does not match condition -> explicit skipped_no_match disposition
    await h.go("mandate.observe", { source: "sensor", type: "alert", eventId: "ev-low", facts: { level: 2 } });
    const recLow = await h.standing.signalRecord("local", signalDedupKey("sensor", "ev-low"));
    expect(recLow?.dispositions).toEqual([
      expect.objectContaining({ mandateId: m.mandateId, outcome: "skipped_no_match" }),
    ]);

    // 2. Accepted event matching condition -> queued disposition on signal
    await h.go("mandate.observe", { source: "sensor", type: "alert", eventId: "ev-high", facts: { level: 9 } });
    const recHigh = await h.standing.signalRecord("local", signalDedupKey("sensor", "ev-high"));
    expect(recHigh?.dispositions).toEqual([
      expect.objectContaining({ mandateId: m.mandateId, outcome: "queued" }),
    ]);

    // 3. Pause mandate, then observe another event -> caller is explicitly told heardBy: 0 (no silent loss)
    await h.go("mandate.manage", { mandateId: m.mandateId, action: "pause" });
    const pausedRes = await h.go("mandate.observe", { source: "sensor", type: "alert", eventId: "ev-paused", facts: { level: 10 } });
    expect(pausedRes).toEqual({ heardBy: 0, repeated: false });

    // 4. End the mandate while ev-high is still pending -> pending entry gets explicit cancelled_mandate_ended disposition!
    await h.go("mandate.manage", { mandateId: m.mandateId, action: "end" });
    const listed = (await h.go("mandate.list", { includeEnded: true })).mandates.find((x: any) => x.mandateId === m.mandateId);
    expect(listed.waiting).toBe(0);
    expect(listed.dispositions).toEqual([
      expect.objectContaining({ key: signalDedupKey("sensor", "ev-high"), outcome: "cancelled_mandate_ended" }),
    ]);
  });
});

describe("NERV-3 deterministic: a missed commitment, a permission that ran out and a resource used up are noticed once each", () => {
  const world = async () => {
    const h = makeInMemoryInstitutions(), app = { workspaceId: "ws-1", client: { invoke: (c: string, i: Record<string, unknown>) => h.cmd(c, i) } } as unknown as ExpertTestApp;
    const told = async (type: string) => [...h.threads.values()].map((t) => t.state).flatMap((s) => Object.values(s)).concat([...h.threads.values()].map((t) => t.state)).filter((v) => (v as { type?: string } | null)?.type === type && typeof (v as { key?: unknown }).key === "string").length;
    const looks = async (times: number) => { for (let n = 0; n < times; n++) await h.turn(); };
    return { h, app, told, looks };
  };
  test("a step not done in its time: not before, then once, however often anybody looks", async () => {
    const { h, app, told, looks } = await world();
    const id = await start(app, "Late", { ...office("late"), interactions: [step("ship", "Manager", { within_minutes: 30 })], roles: [{ name: "Manager" }] }, [holds("Manager", "person", "Mara", "", "operator")]);
    await go(app, "institution.open_case", { institutionId: id, text: "Ship it", facts: {} });
    h.now += 29 * 60_000; await looks(2); expect(await told("commitment.missed")).toBe(0);
    h.now += 2 * 60_000; await looks(3); expect(await told("commitment.missed")).toBe(1);
    h.now += DAY; await looks(2); expect(await told("commitment.missed")).toBe(1);
  });
  test("a duty whose permission ran out: not before, then once", async () => {
    const { h, app, told, looks } = await world(), id = await start(app, "Ends", machine("ends"), machineHeld);
    await give(app, id, { expiresAt: new Date(h.now + DAY).toISOString() });
    h.now += DAY - 60_000; await looks(2); expect(await told("authority.expired")).toBe(0);
    h.now += 2 * 60_000; await looks(3); expect(await told("authority.expired")).toBe(1);
  });
  test("a resource with nothing left: not while it suffices, then once", async () => {
    const { app, told, looks } = await world(), id = await start(app, "Uses", machine("uses"), machineHeld);
    await go(app, "resource.set", { resource: "bench", amount: 2, why: "Two" });
    await give(app, id, { claims: [{ resource: "bench", amount: 2 }], limits: { open: 3, perDay: 9 } });
    const event = (eventId: string) => go(app, "mandate.observe", { source: "shop", type: "shelf.empty", eventId, facts: { shelf: "A", stock: 1 } });
    await looks(2); expect(await told("resource.exhausted")).toBe(0);
    await go(app, "resource.set", { resource: "bench", amount: 1, why: "One broke" });
    await event("e-1"); await looks(3); expect(await told("resource.exhausted")).toBe(1);
  });
});

describe("NERV-4 deterministic: inter-team requests, commitments, and settlements reconstructed solely from case records", () => {
  test("reconstructs open commitment and settled handback purely from InstitutionCase records with zero messages", () => {
    const parentInst: Pick<Institution, "institutionId" | "manifest"> = {
      institutionId: "inst-parent",
      manifest: {
        schema_version: "domainforge-institution/v1",
        namespace: "parent",
        world_ref: "world:parent@sha256:0",
        roles: [{ name: "Supplier" }, { name: "QA" }],
        gaps: [],
        policies: [],
        interactions: [
          { id: "build", semantic_ref: "p::build", performed_by: "Supplier", kind: "work", after: [], reviews: null, when: null, requires_person: false, within_minutes: 45, evidence: null },
          { id: "inspect", semantic_ref: "p::inspect", performed_by: "QA", kind: "settlement", after: ["build"], reviews: null, when: null, requires_person: false, within_minutes: 30, evidence: null },
        ],
      },
    };
    const childInst: Pick<Institution, "institutionId" | "manifest"> = {
      institutionId: "inst-supplier",
      manifest: {
        schema_version: "domainforge-institution/v1",
        namespace: "supplier",
        world_ref: "world:supplier@sha256:0",
        roles: [{ name: "Maker" }],
        gaps: [],
        policies: [],
        interactions: [
          { id: "fabricate", semantic_ref: "s::fabricate", performed_by: "Maker", kind: "settlement", after: [], reviews: null, when: null, requires_person: false, evidence: null },
        ],
      },
    };
    const institutions = new Map([
      [parentInst.institutionId, parentInst],
      [childInst.institutionId, childInst],
    ]);

    const parentOpen: InstitutionCase = {
      schema: 1, caseId: "case-parent-1", institutionId: "inst-parent", revision: 1,
      facts: { lot: "L-9" }, text: "Ship lot L-9", doneWhen: ["lot passed"], workspaceId: "ws-1",
      openedAt: "2026-12-28T10:00:00Z", openedBy: "alice", status: "running", reason: "",
      steps: {
        build: { status: "working", startedAt: "2026-12-28T10:01:00Z" },
        inspect: { status: "pending" },
      },
      runs: { "0": { try: 1, childId: "case-child-1", elsewhere: true } },
    };
    const childOpen: InstitutionCase = {
      schema: 1, caseId: "case-child-1", institutionId: "inst-supplier", revision: 1,
      facts: { lot: "L-9" }, text: "Build lot L-9", doneWhen: ["lot passed"], workspaceId: "ws-1",
      openedAt: "2026-12-28T10:01:00Z", openedBy: "alice", status: "running", reason: "",
      origin: { kind: "institution", id: "case-parent-1", step: "build", chain: ["inst-parent"] },
      steps: { fabricate: { status: "working", startedAt: "2026-12-28T10:01:30Z" } },
      runs: {},
    };

    // Mid-flight: request + OPEN commitment, no settlement yet (zero messages exist).
    const mid = reconstructInterTeamState([parentOpen, childOpen], institutions);
    expect(mid.requests).toEqual([
      expect.objectContaining({ parentCaseId: "case-parent-1", childCaseId: "case-child-1", fromInstitutionId: "inst-parent", toInstitutionId: "inst-supplier", stepId: "build", facts: { lot: "L-9" } }),
    ]);
    expect(mid.commitments).toEqual([
      expect.objectContaining({ parentCaseId: "case-parent-1", childCaseId: "case-child-1", providerInstitutionId: "inst-supplier", stepId: "build", status: "open", withinMinutes: 45 }),
    ]);
    expect(mid.settlements).toEqual([]);

    // After child settles: request + FULFILLED commitment + settlement with output & workers (still zero messages).
    const parentDone: InstitutionCase = {
      ...parentOpen,
      status: "done",
      steps: {
        build: { status: "done", output: "fabricate: Lot L-9 ready", workers: ["actor:bob"], receipt: { id: "rcpt-1" }, endedAt: "2026-12-28T10:20:00Z" },
        inspect: { status: "done", output: "ok", endedAt: "2026-12-28T10:25:00Z" },
      },
    };
    const childDone: InstitutionCase = {
      ...childOpen,
      status: "done",
      steps: { fabricate: { status: "done", output: "Lot L-9 ready", endedAt: "2026-12-28T10:19:00Z" } },
    };
    const settled = reconstructInterTeamState([parentDone, childDone], institutions);
    expect(settled.requests).toHaveLength(1);
    expect(settled.commitments[0]?.status).toBe("fulfilled");
    expect(settled.settlements).toEqual([
      expect.objectContaining({
        parentCaseId: "case-parent-1",
        childCaseId: "case-child-1",
        providerInstitutionId: "inst-supplier",
        stepId: "build",
        output: "fabricate: Lot L-9 ready",
        workers: ["actor:bob"],
        receipt: { id: "rcpt-1" },
      }),
    ]);
  });

  test("completed work keeps the settlement standing its own case record has: absent, pending, rejected, settled", () => {
    const step = (id: string, kind: string) => ({ id, semantic_ref: `s::${id}`, performed_by: "Maker", kind, after: [], reviews: null, when: null, requires_person: false, evidence: null });
    const child = (permits?: unknown, steps: Record<string, unknown> = { make: { status: "done", output: "made" } }): InstitutionCase => ({
      schema: 1, caseId: "case-c", institutionId: "inst-c", revision: 1, facts: {}, text: "Make it", doneWhen: [], workspaceId: "ws-1",
      openedAt: "2026-12-28T10:01:00Z", openedBy: "alice", status: "done", reason: "", runs: {}, steps,
      origin: { kind: "institution", id: "case-p", step: "build", chain: ["inst-p"] }, ...(permits ? { permits } : {}),
    }) as unknown as InstitutionCase;
    const read = (kinds: string[], c: InstitutionCase) => {
      const manifest = { interactions: kinds.map((k) => step(k === "work" ? "make" : "check", k)) } as unknown as Institution["manifest"];
      const state = reconstructInterTeamState([c], new Map([["inst-c", { institutionId: "inst-c", manifest }]]));
      // The reconstruction says what the providing case itself says, by the one rule.
      expect(state.completions.map((x) => x.settlement)).toEqual([caseSettlementState(manifest, c)]);
      return { settlement: state.completions[0]!.settlement, settlements: state.settlements.length, commitment: state.commitments[0]!.status };
    };
    expect(read(["work"], child())).toEqual({ settlement: "none", settlements: 0, commitment: "fulfilled" });
    expect(read(["work"], child({ accept: { held: { expected: "x" } } }))).toEqual({ settlement: "pending", settlements: 0, commitment: "fulfilled" });
    expect(read(["work", "settlement"], child(undefined, { make: { status: "done" }, check: { status: "failed" } }))).toEqual({ settlement: "rejected", settlements: 1, commitment: "fulfilled" });
    expect(read(["work", "settlement"], child(undefined, { make: { status: "done" }, check: { status: "done" } }))).toEqual({ settlement: "settled", settlements: 1, commitment: "fulfilled" });
  });
});

describe("NERV-5 deterministic: agent-to-agent talk excluded from human transcript but inspectable", () => {
  test("partitions addressed Expert messages out of human conversation transcript and renders them only in inspection drawer", () => {
    const humanMsg: ExpertMessage = {
      id: "m-human", conversationId: "c-1", assignmentId: "a-root", sender: { kind: "human", id: "alice" },
      recipientId: "pm", text: "Coordinate release readiness", correlationId: "cor-1", causationId: null, delivery: "delivered", replyTo: null, sequence: 1,
    };
    const agentMsg1: ExpertMessage = {
      id: "m-agent-1", conversationId: "c-1", assignmentId: "a-child-1", sender: { kind: "expert", id: "builder" },
      recipientId: "pm", text: "INTERNAL_AGENT_NOTE_ALPHA: schema check done", correlationId: "cor-1", causationId: null,
      delivery: "queued", replyTo: "run-1", visibility: "addressed", sequence: 2, targetAssignmentId: "a-root", inboxStatus: "incorporated",
    };
    const agentMsg2: ExpertMessage = {
      id: "m-agent-2", conversationId: "c-1", assignmentId: "a-child-2", sender: { kind: "expert", id: "tester" },
      recipientId: "builder", text: "INTERNAL_AGENT_NOTE_BETA: queued without active target", correlationId: "cor-1", causationId: null,
      delivery: "queued", replyTo: "run-2", visibility: "addressed", sequence: 3, targetAssignmentId: null, inboxStatus: "queued",
    };

    expect(isAgentToAgentMessage(humanMsg)).toBe(false);
    expect(isAgentToAgentMessage(agentMsg1)).toBe(true);
    expect(isAgentToAgentMessage(agentMsg2)).toBe(true);

    const { humanMessages, agentMessages } = partitionConversationMessages([humanMsg, agentMsg1, agentMsg2]);
    expect(humanMessages.map((m) => m.id)).toEqual(["m-human"]);
    expect(agentMessages.map((m) => m.id)).toEqual(["m-agent-1", "m-agent-2"]);

    // Render ConversationTranscriptView even if raw mixed messages were passed: human transcript MUST exclude agent-to-agent messages,
    // while the inspection drawer MUST expose EVERY agent-to-agent message with its trajectory link.
    const html = renderToStaticMarkup(
      <ConversationTranscriptView
        scope="team"
        messages={[humanMsg, agentMsg1]}
        agentMessages={[agentMsg1, agentMsg2]}
        experts={{ pm: { id: "pm", name: "PM" } as never, builder: { id: "builder", name: "Builder" } as never, tester: { id: "tester", name: "Tester" } as never }}
      />,
    );

    const transcriptStart = html.indexOf('class="experts-transcript"');
    const transcriptEnd = html.indexOf("</ol>", transcriptStart);
    const humanTranscriptHtml = html.slice(transcriptStart, transcriptEnd);
    expect(humanTranscriptHtml).toContain("Coordinate release readiness");
    expect(humanTranscriptHtml).not.toContain("INTERNAL_AGENT_NOTE_ALPHA");
    expect(humanTranscriptHtml).not.toContain("INTERNAL_AGENT_NOTE_BETA");

    const inspectStart = html.indexOf("data-agent-messages");
    expect(inspectStart).toBeGreaterThan(-1);
    const inspectHtml = html.slice(inspectStart);
    expect(inspectHtml).toContain("Inspect agent-to-agent messages (2)");
    expect(inspectHtml).toContain('data-agent-message-id="m-agent-1"');
    expect(inspectHtml).toContain("INTERNAL_AGENT_NOTE_ALPHA");
    expect(inspectHtml).toContain('data-agent-message-id="m-agent-2"');
    expect(inspectHtml).toContain("INTERNAL_AGENT_NOTE_BETA");
    expect(inspectHtml).toContain("#trajectories/assignment%3Aa-root");
    expect(inspectHtml).toContain("#trajectories/assignment%3Aa-child-2");
  });
});
