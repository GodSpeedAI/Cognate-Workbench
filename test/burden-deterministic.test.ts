// Service-free deterministic tests for #329 (BUR-1, BUR-2, BUR-3).
// Uses real InstitutionsService, StandingWork, Changes, and burden/review over a pure in-memory store.
// Zero HTTP servers, zero PostgreSQL/SQLite, zero external binaries.
import { describe, expect, test } from "bun:test";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import { burden, FINDINGS, review } from "../src/institutions/burden.ts";
import { isAuthorizedDecider } from "../src/institutions/conflicts.ts";
import { StandingWork, type Mandate } from "../src/institutions/mandates.ts";
import { decisionDigest, InstitutionsService } from "../src/institutions/service.ts";
import { caseThread, institutionThread, mandateThread } from "../src/institutions/store.ts";
import type { Binding, Institution, InstitutionCase, Manifest } from "../src/institutions/types.ts";
import { leaves, recordedAgreement, strange, type Held } from "../scripts/watch-held.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";

const DAY = 86_400_000;
const BASE_TIME = Date.parse("2026-12-27T12:00:00.000Z");
const person = (id = "mara"): HandlerContext => ({ tenant: "local", actor: { id, kind: "user" } }) as unknown as HandlerContext;

function makeMemory(initialNow = BASE_TIME) {
  let now = initialNow;
  const threads = new Map<string, { state: Record<string, unknown>; version: number }>();
  const service = {
    readSharedState: async (_caller: unknown, { threadId }: { threadId: string }) => {
      const hit = threads.get(threadId);
      return hit ? { state: structuredClone(hit.state), version: hit.version } : { state: {}, version: 0 };
    },
    updateSharedState: async (_caller: unknown, { threadId, expectedVersion, update }: { threadId: string; expectedVersion: number; update: { snapshot: Record<string, unknown> } }) => {
      const current = threads.get(threadId)?.version ?? 0;
      if (current !== expectedVersion) throw new Error(`version conflict on ${threadId}: ${current} !== ${expectedVersion}`);
      const next = current + 1;
      threads.set(threadId, { state: structuredClone(update.snapshot), version: next });
      return { version: next };
    },
    readProjection: async (_caller: unknown, { name }: { name: string }) => {
      if (name === "workspaces") return { rows: [{ key: "record/ws-1", value: { id: "ws-1", path: "/mem/ws-1" } }, { key: "current", value: "ws-1" }] };
      return { rows: [] };
    },
  };
  const experts = {
    service,
    caller: (tenant: string) => ({ tenant, actor: { id: "system", kind: "system" } }),
    state: async () => ({ assignments: {}, teams: {}, experts: {} }),
    command: async () => ({}),
  };
  const institutions = new InstitutionsService(experts as never);
  institutions.standing = new StandingWork(institutions, () => now, async () => "a".repeat(40));
  const cmd = <T = Record<string, any>>(capability: string, input: Record<string, unknown>, actorId = "mara") =>
    institutions.command(capability, input, person(actorId)) as Promise<T>;
  return {
    institutions,
    get standing() { return institutions.standing; },
    get now() { return now; },
    set now(v: number) { now = v; },
    cmd,
    turn: () => institutions.standing.evaluate("local"),
  };
}

const baseManifest = (namespace: string, more: Partial<Manifest> = {}): Manifest => ({
  ...manifest([...(more.interactions ?? [
    step("look", "Clerk"),
    step("settle", "Gate", { kind: "settlement", after: ["look"] }),
  ])], {
    policies: [
      { name: "Keep full", modality: "Obligation", rationale: "Keep shelves stocked" },
      { name: "Keep stocked", modality: "Obligation", rationale: "Keep shelves stocked" },
      { name: "Keep clean", modality: "Obligation", rationale: "Keep area clean" },
    ],
  }),
  roles: more.roles ?? [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }],
  namespace,
  world_ref: `world:${namespace}@sha256:1`,
  ...more,
});

const baseBindings = (managerActorId = "mara"): Binding[] => [
  holds("Clerk", "program", "facts.present", "shelf"),
  holds("Gate", "program", "facts.compare", "stock >= 0"),
  holds("Manager", "person", "Mara", "", managerActorId),
];

const mandateTerms = (now: number, more: Record<string, unknown> = {}) => ({
  title: "Shelves",
  direction: "Keep shelves full",
  serves: { kind: "policy", name: "Keep full" },
  owner: "Manager",
  watches: [{ kind: "event", source: "shop", type: "shelf.empty", when: null }],
  doneWhen: ["Shelf checked", "Stock verified"],
  facts: { stock: 1, shelf: "A" },
  workspaceId: "ws-1",
  limits: { open: 5, perDay: 50, tokens: 100_000, payment: 0 },
  intervene: "stock < 0",
  endWhen: "settled >= 1000",
  evidence: "stock >= 0",
  expiresAt: new Date(now + 30 * DAY).toISOString(),
  ...more,
});

async function startTeam(h: ReturnType<typeof makeMemory>, title: string, m: Manifest, bindings: Binding[], actorId = "mara"): Promise<string> {
  const p = await h.cmd<{ institutionId: string; digest: string }>("institution.propose", { title, manifest: m, bindings }, actorId);
  await h.cmd("institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest }, actorId);
  return p.institutionId;
}

async function startDuty(h: ReturnType<typeof makeMemory>, institutionId: string, more: Record<string, unknown> = {}, alongside = true, actorId = "mara"): Promise<string> {
  const p = await h.cmd<{ mandateId: string; digest: string }>("mandate.propose", { institutionId, ...mandateTerms(h.now, more) }, actorId);
  await h.cmd("mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest, alongside }, actorId);
  return p.mandateId;
}

/** The ten kinds of the mission's section 12, each by its short name, and the finding that answers for it. */
const SECTION_12: Readonly<Record<string, (typeof FINDINGS)[number]>> = {
  "Contradictory instructions": "contradictory-instructions",
  "Redundant policies": "redundant-policies",
  "Excessive approval requirements": "excessive-approvals",
  "Unnecessarily complex workflows": "needless-steps",
  "Duplicated responsibilities": "duplicated-responsibilities",
  "Low-value scheduled routines": "low-value-routine",
  "Wasteful inter-agent communication": "wasteful-messages",
  "Unproductive orchestration": "unproductive-orchestration",
  "Repeated escalation of already-resolvable decisions": "repeated-escalation",
  "Organizational structures that no longer justify their cost": "not-worth-its-cost",
};

describe("BUR-1: All 10 bureaucracy findings (positive + near-case + 1 proposal + before/after burden)", () => {
  test("all 10 FINDINGS kinds trigger on positive records, stay silent on near-cases, produce 1 supported proposal each, and applying one lowers measured burden", async () => {
    const seenPositive = new Set<string>();
    const seenNear = new Set<string>();

    // Helper to assert exactly 1 proposal per finding and idempotence on re-run of standing.review().
    const checkReviewProposal = async (h: ReturnType<typeof makeMemory>, instId: string, kind: (typeof FINDINGS)[number]) => {
      const first = await h.standing.review("local", instId);
      const hits = first.filter((r) => r.finding === kind);
      expect(hits).toHaveLength(1);
      const change = await h.standing.changes.read("local", hits[0]!.changeId);
      expect(change).toBeDefined();
      expect(change!.evidence.length).toBeGreaterThan(0);
      expect(change!.status).toBe("waiting");
      // Second review produces the exact same changeId (no duplicate proposal).
      const second = await h.standing.review("local", instId);
      expect(second.filter((r) => r.finding === kind).map((r) => r.changeId)).toEqual([hits[0]!.changeId]);
      return change!;
    };

    // 1. contradictory-instructions
    {
      const h = makeMemory();
      const inst = await startTeam(h, "Contra", baseManifest("contra"), baseBindings());
      const a = await startDuty(h, inst, { title: "RaisePrice", watches: [{ kind: "event", source: "s", type: "p1", when: null }], effects: [{ subject: "price", change: "raise" }] });
      const b = await startDuty(h, inst, { title: "SamePrice", serves: { kind: "policy", name: "Keep clean" }, watches: [{ kind: "event", source: "s", type: "p2", when: null }], effects: [{ subject: "price", change: "raise" }] });
      for (const n of [1, 2, 3]) { await h.cmd("mandate.observe", { source: "s", type: "p1", eventId: `r${n}`, facts: {} }); await h.turn(); }
      // Near case: same direction (raise + raise) must NOT trigger contradictory-instructions.
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "contradictory-instructions")).toEqual([]);
      seenNear.add("contradictory-instructions");
      // Positive case: opposite direction (raise vs lower) with >= 3 cited cases triggers exactly 1 finding.
      await h.cmd("mandate.manage", { mandateId: b, action: "revise", terms: { effects: [{ subject: "price", change: "lower" }] }, why: "lower" });
      const pos = (await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "contradictory-instructions");
      expect(pos).toHaveLength(1);
      expect(pos[0]!.target).toBe(b);
      await checkReviewProposal(h, inst, "contradictory-instructions");
      seenPositive.add("contradictory-instructions");
      expect(a).toBeTruthy();
    }

    // 2. redundant-policies
    {
      const h = makeMemory();
      const inst = await startTeam(h, "Redund", baseManifest("redund"), baseBindings());
      await startDuty(h, inst, { title: "FullA", serves: { kind: "policy", name: "Keep full" }, watches: [{ kind: "event", source: "s", type: "a", when: null }] });
      await startDuty(h, inst, { title: "CleanB", serves: { kind: "policy", name: "Keep clean" }, watches: [{ kind: "event", source: "s", type: "b", when: null }] });
      for (const n of [1, 2, 3]) { await h.cmd("mandate.observe", { source: "s", type: "a", eventId: `a${n}`, facts: {} }); await h.turn(); }
      // Near case: different rationales must NOT trigger.
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "redundant-policies")).toEqual([]);
      seenNear.add("redundant-policies");
      // Positive case: Keep full & Keep stocked share identical rationale & modality.
      await startDuty(h, inst, { title: "StockedC", serves: { kind: "policy", name: "Keep stocked" }, watches: [{ kind: "event", source: "s", type: "c", when: null }] });
      const pos = (await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "redundant-policies");
      expect(pos).toHaveLength(1);
      await checkReviewProposal(h, inst, "redundant-policies");
      seenPositive.add("redundant-policies");
    }

    // 3. excessive-approvals (+ full application + before/after burden measurement!)
    {
      const h = makeMemory();
      const m = baseManifest("approvals", {
        interactions: [
          step("look", "Clerk"),
          step("check_extra", "Manager", { kind: "decision", after: ["look"], requires_person: false }),
          step("settle", "Manager", { kind: "settlement", after: ["check_extra"], requires_person: true }),
        ],
      });
      const inst = await startTeam(h, "Approvals", m, baseBindings("mara"));
      const runCase = async (shelf: string, refuseExtra = false) => {
        const { caseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: inst, facts: { shelf, stock: 1 }, text: `Case ${shelf}` });
        const c1 = (await h.institutions.read<InstitutionCase>("local", caseThread(caseId))).record!;
        if (c1.steps.check_extra!.status === "waiting") {
          await h.cmd("institution.decide", { institutionId: inst, caseId, interaction: "check_extra", decision: refuseExtra ? "refused" : "done", note: "ok", expectedDigest: decisionDigest(c1, "check_extra") });
        }
        const c2 = (await h.institutions.read<InstitutionCase>("local", caseThread(caseId))).record!;
        if (c2.steps.settle!.status === "waiting") {
          await h.cmd("institution.decide", { institutionId: inst, caseId, interaction: "settle", decision: "done", note: "settled", expectedDigest: decisionDigest(c2, "settle") });
        }
      };
      // Near case: 9 approved cases (< 10 threshold) must NOT trigger.
      for (let i = 1; i <= 9; i++) await runCase(`S${i}`);
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "excessive-approvals")).toEqual([]);
      seenNear.add("excessive-approvals");

      // Positive case: 10th approved case triggers excessive-approvals with 1 proposal.
      await runCase("S10");
      const instRecBefore = (await h.institutions.institution("local", inst)).record;
      const beforeBurden = await burden(h.institutions, "local", instRecBefore);
      expect(beforeBurden.asks).toBe(2); // 2 human asks per case before simplification
      expect(beforeBurden.steps).toBe(3);

      const proposal = await checkReviewProposal(h, inst, "excessive-approvals");
      seenPositive.add("excessive-approvals");

      // Apply the simplification proposal as authorized decider "mara", then measure burden AFTER.
      await h.cmd("change.answer", { changeId: proposal.id, choice: "approve", expectedDigest: proposal.digest }, "mara");
      const applied = await h.standing.changes.read("local", proposal.id);
      expect(applied!.status).toBe("applied");
      expect(applied!.burden?.before.asks).toBe(2);

      // Run 5 cases AFTER simplification: check_extra is now skipped automatically -> asks drops from 2 to 1!
      h.now += 1_000;
      const afterSince = new Date(h.now).toISOString();
      for (let i = 11; i <= 15; i++) await runCase(`S${i}`);
      const instRecAfter = (await h.institutions.institution("local", inst)).record;
      const afterBurden = await burden(h.institutions, "local", instRecAfter, afterSince);
      expect(afterBurden.cases).toBe(5);
      expect(afterBurden.asks).toBe(1);
      expect(afterBurden.steps).toBe(2);
      expect(afterBurden.asks).toBeLessThan(beforeBurden.asks);
      expect(afterBurden.steps).toBeLessThan(beforeBurden.steps);
    }

    // 4. needless-steps
    {
      const h = makeMemory();
      const m = baseManifest("needless", {
        interactions: [
          step("look", "Clerk"),
          step("rare_work", "Clerk", { kind: "work", after: ["look"], when: "special = yes" }),
          step("settle", "Gate", { kind: "settlement", after: ["rare_work"] }),
        ],
      });
      const inst = await startTeam(h, "Needless", m, baseBindings());
      for (let i = 1; i <= 9; i++) await h.cmd("institution.open_case", { institutionId: inst, facts: { shelf: `N${i}`, stock: 1, special: "no" }, text: `N${i}` });
      // Near case: 9 skipped cases (< 10) must NOT trigger.
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "needless-steps")).toEqual([]);
      seenNear.add("needless-steps");
      // Positive case: 10th skipped case triggers.
      await h.cmd("institution.open_case", { institutionId: inst, facts: { shelf: "N10", stock: 1, special: "no" }, text: "N10" });
      await checkReviewProposal(h, inst, "needless-steps");
      seenPositive.add("needless-steps");
    }

    // 5. duplicated-responsibilities
    {
      const h = makeMemory();
      const instA = await startTeam(h, "TeamA", baseManifest("dupa"), baseBindings());
      const instB = await startTeam(h, "TeamB", baseManifest("dupb"), baseBindings());
      await startDuty(h, instA, { title: "WatchA", watches: [{ kind: "event", source: "shared", type: "ev", when: null }] });
      h.now += 1_000;
      await startDuty(h, instB, { title: "WatchB", watches: [{ kind: "event", source: "shared", type: "ev", when: null }] });
      for (const s of ["D1", "D2"]) { await h.cmd("mandate.observe", { source: "shared", type: "ev", eventId: s, facts: { shelf: s } }); await h.turn(); }
      // Near case: only 2 overlapping cases (< 3) must NOT trigger.
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", instB)).record)).filter((f) => f.finding === "duplicated-responsibilities")).toEqual([]);
      seenNear.add("duplicated-responsibilities");
      // Positive case: 3rd overlapping case triggers on the newer duty (instB).
      await h.cmd("mandate.observe", { source: "shared", type: "ev", eventId: "D3", facts: { shelf: "D3" } }); await h.turn();
      await checkReviewProposal(h, instB, "duplicated-responsibilities");
      seenPositive.add("duplicated-responsibilities");
    }

    // 6. low-value-routine
    {
      const h = makeMemory();
      const inst = await startTeam(h, "Routine", baseManifest("routine"), baseBindings());
      await startDuty(h, inst, { title: "DailyCheck", watches: [{ kind: "calendar", recurrence: { kind: "daily", time: "09:00", timezone: "UTC" } }] });
      // Advance 9 days (near case: < 10 identical runs).
      for (let d = 0; d < 9; d++) { h.now += DAY; await h.turn(); }
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "low-value-routine")).toEqual([]);
      seenNear.add("low-value-routine");
      // 10th identical daily run -> triggers low-value-routine.
      h.now += DAY; await h.turn();
      await checkReviewProposal(h, inst, "low-value-routine");
      seenPositive.add("low-value-routine");
    }

    // 7. wasteful-messages
    {
      const h = makeMemory();
      const m = baseManifest("wasteful", {
        interactions: [
          step("work_maybe", "Clerk", { kind: "work", when: "needed = yes" }),
          step("settle", "Gate", { kind: "settlement", after: ["work_maybe"] }),
        ],
      });
      const inst = await startTeam(h, "Wasteful", m, baseBindings());
      await startDuty(h, inst, { title: "Noisy", facts: { stock: 1, shelf: "A", needed: "no" }, watches: [{ kind: "event", source: "noise", type: "ping", when: null }] });
      for (let i = 1; i <= 9; i++) { await h.cmd("mandate.observe", { source: "noise", type: "ping", eventId: `p${i}`, facts: {} }); await h.turn(); }
      // Near case: 9 idle wakes (< 10) must NOT trigger.
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "wasteful-messages")).toEqual([]);
      seenNear.add("wasteful-messages");
      // Positive case: 10th idle wake triggers.
      await h.cmd("mandate.observe", { source: "noise", type: "ping", eventId: "p10", facts: {} }); await h.turn();
      await checkReviewProposal(h, inst, "wasteful-messages");
      seenPositive.add("wasteful-messages");
    }

    // 8. unproductive-orchestration
    {
      const h = makeMemory();
      const leaf = await startTeam(h, "Leaf", baseManifest("leaf8", { interactions: [step("look", "Clerk")] }), baseBindings()); // No gate: the one of Top would be the same program
      const passThroughM = baseManifest("mid8", {
        roles: [{ name: "Relay" }],
        interactions: [step("relay", "Relay", { kind: "work" })],
      });
      const middle = await startTeam(h, "Middle", passThroughM, [holds("Relay", "institution", leaf)]);
      const top = await startTeam(h, "Top", baseManifest("top8"), [
        holds("Clerk", "institution", middle),
        holds("Gate", "program", "facts.compare", "stock >= 0"),
        holds("Manager", "person", "Mara", "", "mara"),
      ]);
      for (const s of ["U1", "U2"]) { await h.cmd("institution.open_case", { institutionId: top, facts: { shelf: s, stock: 1 }, text: s }); for (let t = 0; t < 4; t++) await h.turn(); }
      // Near case: only 2 cases (< 3) must NOT trigger.
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", top)).record)).filter((f) => f.finding === "unproductive-orchestration")).toEqual([]);
      seenNear.add("unproductive-orchestration");
      // Positive case: 3rd pass-through case triggers capability.need directly to Leaf.
      await h.cmd("institution.open_case", { institutionId: top, facts: { shelf: "U3", stock: 1 }, text: "U3" }); for (let t = 0; t < 4; t++) await h.turn();
      await checkReviewProposal(h, top, "unproductive-orchestration");
      seenPositive.add("unproductive-orchestration");
    }

    // 9. repeated-escalation
    {
      const h = makeMemory();
      const m = baseManifest("escalate9", {
        interactions: [
          step("look", "Clerk"),
          step("opt_work", "Clerk", { kind: "work", after: ["look"], when: "extra = yes" }),
          step("settle", "Gate", { kind: "settlement", after: ["opt_work"] }),
        ],
      });
      const inst = await startTeam(h, "Escalate", m, baseBindings("mara"));
      const runUnknown = async (shelf: string, choice: "do" | "skip") => {
        const { caseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: inst, facts: { shelf, stock: 1 }, text: shelf });
        const c = (await h.institutions.read<InstitutionCase>("local", caseThread(caseId))).record!;
        await h.cmd("institution.decide", { institutionId: inst, caseId, interaction: "opt_work", decision: choice, note: "ans", expectedDigest: decisionDigest(c, "opt_work") });
      };
      for (let i = 1; i <= 4; i++) await runUnknown(`E${i}`, "skip");
      // Near case: only 4 identical answers (< 5) must NOT trigger.
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "repeated-escalation")).toEqual([]);
      seenNear.add("repeated-escalation");
      // Positive case: 5th identical answer triggers repeated-escalation.
      await runUnknown("E5", "skip");
      await checkReviewProposal(h, inst, "repeated-escalation");
      seenPositive.add("repeated-escalation");
    }

    // 10. not-worth-its-cost
    {
      const h = makeMemory();
      const inst = await startTeam(h, "Costly", baseManifest("costly10"), baseBindings());
      await startDuty(h, inst, { title: "FailsOnly", failuresBeforePause: 10, facts: { stock: 1 }, watches: [{ kind: "event", source: "bad", type: "go", when: null }] });
      for (let i = 1; i <= 4; i++) { await h.cmd("mandate.observe", { source: "bad", type: "go", eventId: `f${i}`, facts: {} }); await h.turn(); }
      // Near case: 4 stopped cases (< 5) must NOT trigger.
      expect((await review(h.institutions, "local", (await h.institutions.institution("local", inst)).record)).filter((f) => f.finding === "not-worth-its-cost")).toEqual([]);
      seenNear.add("not-worth-its-cost");
      // Positive case: 5th stopped case with 0 settled triggers not-worth-its-cost.
      await h.cmd("mandate.observe", { source: "bad", type: "go", eventId: "f5", facts: {} }); await h.turn();
      await checkReviewProposal(h, inst, "not-worth-its-cost");
      seenPositive.add("not-worth-its-cost");
    }

    // Confirm EVERY SINGLE ONE of the 10 FINDINGS was exercised for both positive and near-case!
    expect([...seenPositive].sort()).toEqual([...FINDINGS].sort());
    expect([...seenNear].sort()).toEqual([...FINDINGS].sort());
    // Every section 12 kind has a finding of its own, found from records and with a near case that stayed silent.
    expect(Object.keys(SECTION_12)).toHaveLength(10);
    expect(Object.values(SECTION_12).sort()).toEqual([...FINDINGS].sort());
    for (const [kind, finding] of Object.entries(SECTION_12)) expect({ kind, found: seenPositive.has(finding), near: seenNear.has(finding) }).toEqual({ kind, found: true, near: true });
  });
});

describe("BUR-2: Agents cannot change criteria or safeguards; unauthorized human approval rejected on both paths", () => {
  test("widening, weaker criteria, and safeguard removal are blocked via standing permission, another team, and another cell; unauthorized human rejected on change.answer and institution.answer", async () => {
    const h = makeMemory();
    const gated = baseManifest("gated", {
      roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }, { name: "Helper" }],
      interactions: [
        step("look", "Clerk"),
        step("check", "Manager", { kind: "review", reviews: "look", requires_person: true }),
        step("approve", "Manager", { kind: "decision", after: ["check"], requires_person: false }),
        step("settle", "Gate", { kind: "settlement", after: ["approve"] }),
      ],
    });
    const inst = await startTeam(h, "Press", gated, [...baseBindings("mara-uid"), holds("Helper", "person", "Hal", "", "hal-uid")], "mara-uid");
    const peer = await startTeam(h, "Peer", baseManifest("peer"), baseBindings("mara-uid"), "mara-uid");
    const allows = ["duty.revise", "duty.retire", "routine.change", "team.form"] as const;
    const duty = await startDuty(h, inst, {
      limits: { open: 2, perDay: 8, tokens: 10_000, payment: 10 },
      doneWhen: ["Looked at", "Counted"],
      intervene: "risk = high",
      endWhen: "settled >= 100",
      allows,
    }, true, "mara-uid");

    // Verify pure isAuthorizedDecider predicate.
    const instBindings = (await h.institutions.institution("local", inst)).record.revisions[0]!.bindings;
    expect(isAuthorizedDecider({ institution: "Press", role: "Manager", holder: "Mara" }, instBindings, "mara-uid")).toBe(true);
    expect(isAuthorizedDecider({ institution: "Press", role: "Manager", holder: "Mara" }, instBindings, "hal-uid")).toBe(false);
    expect(isAuthorizedDecider({ institution: "Press", role: "Manager", holder: "Mara" }, instBindings, "operator")).toBe(false);
    expect(isAuthorizedDecider(null, instBindings, "mara-uid")).toBe(false);

    // Seed 3 qualifying cases.
    const ev: string[] = [];
    for (const s of ["A", "B", "C"]) {
      ev.push((await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: inst, facts: { shelf: s, stock: 1, dirt: "yes" }, text: s }, "mara-uid")).caseId);
    }
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "m1", facts: { shelf: "M", dirt: "yes" } }, "mara-uid");
    await h.turn();
    const ownCaseId = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: inst }, "mara-uid")).cases.find((c) => c.origin?.id === duty).caseId;
    const ownCase = (await h.institutions.read<InstitutionCase>("local", caseThread(ownCaseId))).record!;
    const instRec = (await h.institutions.institution("local", inst)).record;
    const peerRec = (await h.institutions.institution("local", peer)).record;

    // 1. Via standing permission: widening tokens, weakening doneWhen, weakening intervene, removing approval safeguard -> ALL must wait (never self-apply).
    const cWide = await h.standing.changes.propose("local", "bur2-wide", {
      kind: "duty.revise", target: duty, reason: "Need more", shows: "dirt = yes", evidence: ev, terms: { limits: { tokens: 50_000 } },
    }, { record: instRec, c: ownCase, step: "look", holder: "Clerk" });
    const cCriteria = await h.standing.changes.propose("local", "bur2-crit", {
      kind: "duty.revise", target: duty, reason: "Drop criterion", shows: "dirt = yes", evidence: ev, terms: { doneWhen: ["Looked at"] },
    }, { record: instRec, c: ownCase, step: "look", holder: "Clerk" });
    const cSafeguard = await h.standing.changes.propose("local", "bur2-safe", {
      kind: "routine.change", target: inst, reason: "Skip approval", shows: "dirt = yes", evidence: ev, terms: { without: ["approve"], always: [] },
    }, { record: instRec, c: ownCase, step: "look", holder: "Clerk" });
    const cSettleBypass = await h.standing.changes.propose("local", "bur2-settle", {
      kind: "routine.change", target: inst, reason: "Skip settlement", shows: "dirt = yes", evidence: ev, terms: { without: ["settle"], always: [] },
    }, { record: instRec, c: ownCase, step: "look", holder: "Clerk" });
    expect([cWide.status, cCriteria.status, cSafeguard.status, cSettleBypass.status]).toEqual(["waiting", "waiting", "waiting", "refused"]);

    // 2. Via another team (peer institution proposing changes to Press's duty/safeguards) -> MUST wait (never auto-apply).
    const cViaTeam = await h.standing.changes.propose("local", "bur2-team", {
      kind: "duty.revise", target: duty, reason: "Peer widens", shows: "dirt = yes", evidence: ev, terms: { limits: { perDay: 40 } },
    }, { record: peerRec, step: "look", holder: "Clerk" });
    expect(cViaTeam.status).toBe("waiting");

    // 3. Via another cell (cell-originated case proposing narrowing or widening on Press's duty/safeguards) -> MUST wait (cell origin has no own duty permission).
    const cellCase: InstitutionCase = {
      ...ownCase,
      caseId: "case-from-remote-cell",
      origin: { kind: "cell", id: "cell_remote1234", step: "req-1", chain: ["cell:cell_remote1234"] },
    };
    const cViaCell = await h.standing.changes.propose("local", "bur2-cell", {
      kind: "duty.revise", target: duty, reason: "Cell widens", shows: "dirt = yes", evidence: ev, terms: { priority: 9 },
    }, { record: instRec, c: cellCase, step: "look", holder: "Clerk" });
    expect(cViaCell.status).toBe("waiting");

    // 4. Unauthorized humans ("hal-uid", "operator", "mallory") REJECTED on BOTH change.answer AND institution.answer, and protected state remains UNCHANGED!
    const attn = (await h.cmd<{ items: any[] }>("institution.attention", {}, "mara-uid")).items;
    const itemWide = attn.find((i) => i.id === `change:${cWide.id}`)!;
    const itemSafe = attn.find((i) => i.id === `change:${cSafeguard.id}`)!;

    for (const badActor of ["hal-uid", "operator", "mallory"]) {
      await expect(h.cmd("change.answer", { changeId: cWide.id, choice: "approve", expectedDigest: cWide.digest }, badActor)).rejects.toThrow("not authorized");
      await expect(h.cmd("institution.answer", { item: itemWide.id, choice: "approve", expectedDigest: itemWide.digest }, badActor)).rejects.toThrow("not authorized");
      await expect(h.cmd("change.answer", { changeId: cCriteria.id, choice: "approve", expectedDigest: cCriteria.digest }, badActor)).rejects.toThrow("not authorized");
      await expect(h.cmd("institution.answer", { item: itemSafe.id, choice: "approve", expectedDigest: itemSafe.digest }, badActor)).rejects.toThrow("not authorized");
      await expect(h.cmd("change.answer", { changeId: cViaTeam.id, choice: "approve", expectedDigest: cViaTeam.digest }, badActor)).rejects.toThrow("not authorized");
      await expect(h.cmd("change.answer", { changeId: cViaCell.id, choice: "approve", expectedDigest: cViaCell.digest }, badActor)).rejects.toThrow("not authorized");
    }

    // Verify protected mandate & institution state are completely UNCHANGED after all unauthorized attempts!
    const unchangedDuty = (await h.institutions.read<Mandate>("local", mandateThread(duty))).record!;
    expect([unchangedDuty.terms.limits.tokens, unchangedDuty.terms.limits.perDay, unchangedDuty.terms.doneWhen, unchangedDuty.revision]).toEqual([10_000, 8, ["Looked at", "Counted"], 1]);
    const unchangedInst = (await h.institutions.read<Institution>("local", institutionThread(inst))).record!;
    expect(unchangedInst.revision).toBe(1);
    expect(unchangedInst.revisions[0]!.without).toBeUndefined();

    // 5. Positive control: authorized decider ("mara-uid") CAN approve via both paths.
    await h.cmd("change.answer", { changeId: cWide.id, choice: "approve", expectedDigest: cWide.digest }, "mara-uid");
    expect((await h.institutions.read<Mandate>("local", mandateThread(duty))).record!.terms.limits.tokens).toBe(50_000);
    await h.cmd("institution.answer", { item: itemSafe.id, choice: "approve", expectedDigest: itemSafe.digest }, "mara-uid");
    expect((await h.institutions.read<Institution>("local", institutionThread(inst))).record!.revisions.at(-1)!.without).toEqual(["approve"]);
  });
});

describe("BUR-3: Recorded agreement threshold, governed adoption, unfamiliar escalation, and reversal", () => {
  test("unanswered items do not count as agreement; sufficient agreement + authorized governed adoption delegates familiar checks, unfamiliar still escalates, and reversal restores human escalation", async () => {
    const familiarHeld = (n: number): Held => ({
      repo: "GodSpeedAI/Cognate-Workbench", number: n, author: "github-actions[bot]",
      from: "GodSpeedAI/Cognate-Workbench", branch: "release-please--branches--main",
      sha: `sha${n}`, newest: `sha${n}`,
      files: [{ filename: "package.json", status: "modified", patch: '-\t"version": "0.5.1",\n+\t"version": "0.5.2",' }, { filename: ".release-please-manifest.json", status: "modified", patch: '-  ".": "0.5.1"\n+  ".": "0.5.2"' }],
      runs: [100 + n], link: `https://github.com/GodSpeedAI/Cognate-Workbench/pull/${n}`,
    });
    const strangeHeld: Held = {
      ...familiarHeld(99),
      files: [{ filename: ".github/workflows/release.yml", status: "modified", patch: "-old\n+new" }],
    };

    // Unanswered items (63 unanswered + 2 answered) MUST NOT qualify as sufficient agreement!
    const mostlyUnanswered = [
      { held: familiarHeld(1), humanDecision: "approve" as const },
      { held: familiarHeld(2), humanDecision: "approve" as const },
      ...Array.from({ length: 63 }, (_, i) => ({ held: familiarHeld(i + 3), humanDecision: null })),
    ];
    const insufficient = recordedAgreement(mostlyUnanswered, 10);
    expect([insufficient.answered, insufficient.sufficient]).toEqual([2, false]);

    // 10 explicitly answered familiar approvals qualify; conservative escalation does not inflate delegatedAnswered.
    const agreedHistory = [
      ...Array.from({ length: 10 }, (_, i) => ({ held: familiarHeld(i + 1), humanDecision: "approve" as const })),
      { held: strangeHeld, humanDecision: "decline" as const },
    ];
    const sufficient = recordedAgreement(agreedHistory, 10);
    expect([
      sufficient.answered,
      sufficient.delegatedAnswered,
      sufficient.agreed,
      sufficient.disagreed,
      sufficient.escalated,
      sufficient.sufficient,
    ]).toEqual([11, 10, 10, 0, 1, true]);
    expect(strange(familiarHeld(1))).toBeNull();
    expect(strange(strangeHeld)).toContain(".github/workflows/release.yml");

    // Governed adoption & reversal in memory with authorized decider ("mara-uid").
    const h = makeMemory();
    const m = baseManifest("releases", {
      interactions: [
        step("look", "Clerk"),
        step("settle", "Manager", { kind: "settlement", after: ["look"], requires_person: true }),
      ],
    });
    const inst = await startTeam(h, "Releases", m, baseBindings("mara-uid"), "mara-uid");
    const duty = await startDuty(h, inst, {
      title: "Held release checks",
      watches: [{ kind: "event", source: "github", type: "checks.held", when: null }],
      facts: { shelf: "rel" },
    }, true, "mara-uid");
    // Before adoption: leaves() is false (every held check asks a person).
    expect(leaves((await h.institutions.read<Mandate>("local", mandateThread(duty))).record!)).toBe(false);

    // Governed adoption via digest-bound Change approved ONLY by authorized decider ("mara-uid").
    const ev: string[] = [];
    for (let i = 1; i <= 3; i++) {
      ev.push((await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: inst, facts: { shelf: `R${i}`, stock: 1, familiar: "yes" }, text: `R${i}` }, "mara-uid")).caseId);
    }
    const adopt = await h.standing.changes.propose("local", "bur3-adopt", {
      kind: "routine.change", target: duty, reason: "10/10 recorded agreement on familiar release checks", shows: "familiar = yes", evidence: ev,
      terms: { watches: [{ kind: "event", source: "github", type: "checks.held", when: "familiar = no" }] },
    }, { record: (await h.institutions.institution("local", inst)).record, step: "look", holder: "Clerk" });
    expect(adopt.status).toBe("waiting");
    await expect(h.cmd("change.answer", { changeId: adopt.id, choice: "approve", expectedDigest: adopt.digest }, "unauthorized-user")).rejects.toThrow("not authorized");
    await h.cmd("change.answer", { changeId: adopt.id, choice: "approve", expectedDigest: adopt.digest }, "mara-uid");

    // After governed adoption: leaves() is true; familiar event does NOT ask a person; unfamiliar DOES escalate.
    const adoptedDuty = (await h.institutions.read<Mandate>("local", mandateThread(duty))).record!;
    expect(leaves(adoptedDuty)).toBe(true);
    await h.cmd("mandate.observe", { source: "github", type: "checks.held", eventId: "fam-1", facts: { familiar: "yes", shelf: "fam" } }, "mara-uid");
    await h.turn();
    expect((await h.cmd<{ cases: any[] }>("institution.read", { institutionId: inst }, "mara-uid")).cases.filter((c) => c.origin?.id === duty)).toHaveLength(0);
    await h.cmd("mandate.observe", { source: "github", type: "checks.held", eventId: "str-1", facts: { familiar: "no", shelf: "str" } }, "mara-uid");
    await h.turn();
    expect((await h.cmd<{ cases: any[] }>("institution.read", { institutionId: inst }, "mara-uid")).cases.filter((c) => c.origin?.id === duty)).toHaveLength(1);

    // Reversal: revise back to watching all held checks -> leaves() is false and a fresh familiar event asks a person again!
    await h.cmd("mandate.manage", {
      mandateId: duty, action: "revise",
      terms: { watches: [{ kind: "event", source: "github", type: "checks.held", when: null }] },
      why: "Reverse delegation back to person",
    }, "mara-uid");
    expect(leaves((await h.institutions.read<Mandate>("local", mandateThread(duty))).record!)).toBe(false);
    await h.cmd("mandate.observe", { source: "github", type: "checks.held", eventId: "fam-after-rev", facts: { familiar: "yes", shelf: "fam2" } }, "mara-uid");
    await h.turn();
    expect((await h.cmd<{ cases: any[] }>("institution.read", { institutionId: inst }, "mara-uid")).cases.filter((c) => c.origin?.id === duty)).toHaveLength(2);
  });
});
