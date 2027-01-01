/**
 * Service-free deterministic proofs for #328 (CONF-1, CONF-2, CONF-4, CONF-6)
 * and #322 (TWIN-2, TWIN-3, TWIN-5).
 *
 * Runs purely in-memory with fixed records: zero servers, zero HTTP, zero external binaries.
 */
import { describe, expect, test } from "bun:test";
import {
  assertCannotPromoteStanding,
  evaluateInferredConflict,
  evaluateTwinRelationClash,
  MAX_TALK,
  stepBoundedNegotiation,
} from "../src/institutions/conflicts.ts";
import { evaluateResourceContention, type Terms } from "../src/institutions/mandates.ts";
import { canAgentReadOrganizationOverview, deriveTeamObservedFacts } from "../src/institutions/overview.ts";
import type { Institution, InstitutionCase, Manifest } from "../src/institutions/types.ts";
import { everyClass } from "./conflict-classes.ts";
import { inMemoryApp } from "./in-memory-institutions.ts";

const baseTerms = (overrides: Partial<Terms> = {}): Terms => ({
  title: "Duty A",
  direction: "Carry out the work",
  serves: { kind: "policy", name: "policy-a" },
  owner: "Lead",
  watches: [{ kind: "event", source: "ops", type: "tick", when: null }],
  doneWhen: ["done"],
  facts: {},
  workspaceId: "ws-1",
  startNow: false,
  limits: { open: 2, perDay: 10, tokens: 50_000, payment: 0 },
  failuresBeforePause: 3,
  claims: [],
  priority: 1,
  expiresAt: "2027-06-01T00:00:00Z",
  intervene: "",
  endWhen: "",
  evidence: "",
  ...overrides,
});

const baseManifest = (overrides: Partial<Manifest> = {}): Manifest => ({
  schema_version: "domainforge-institution/v1",
  namespace: "org.test",
  world_ref: "world:org-test@sha256:" + "a".repeat(64),
  roles: [{ name: "Lead" }, { name: "Maker" }, { name: "Reviewer", independent_of: ["Maker"] }],
  interactions: [
    { id: "work", semantic_ref: "s:work", performed_by: "Maker", kind: "work", after: [], reviews: null, when: null, requires_person: false, evidence: "work output" },
    { id: "settle", semantic_ref: "s:settle", performed_by: "Reviewer", kind: "settlement", after: ["work"], reviews: "work", when: null, requires_person: true, evidence: "settlement proof" },
  ],
  policies: [{ name: "policy-a" }, { name: "policy-b" }],
  measures: [{ name: "latency" }, { name: "queue_depth" }, { name: "error_rate" }],
  relations: [],
  gaps: [],
  ...overrides,
});

test("CONF-3: each of the fourteen classes has a detecting case and a near case, with no server or database", async () => {
  await everyClass(inMemoryApp());
});

describe("CONF-1 deterministic: competing resource claims raise one matter identifying the exact decider", () => {
  test("fixed claims exceeding capacity produce exactly one resource matter with shared parent decider", () => {
    const out = evaluateResourceContention({
      resource: "gpu_slot",
      capacity: 1,
      claimants: [
        {
          dutyId: "mandate-alpha",
          title: "Alpha Training",
          institution: "Team Alpha",
          amount: 1,
          ownerHolder: "Alice",
          ownerRole: "AlphaLead",
          parentDecider: { institution: "Operations Board", role: "Director", holder: "Elena" },
        },
        {
          dutyId: "mandate-beta",
          title: "Beta Inference",
          institution: "Team Beta",
          amount: 1,
          ownerHolder: "Bob",
          ownerRole: "BetaLead",
          parentDecider: { institution: "Operations Board", role: "Director", holder: "Elena" },
        },
      ],
    });
    expect(out.matters).toHaveLength(1);
    expect(out.matters[0]).toEqual({
      kind: "resource",
      resource: "gpu_slot",
      totalClaimed: 2,
      capacity: 1,
      contenders: ["mandate-alpha", "mandate-beta"],
      decider: { institution: "Operations Board", role: "Director", holder: "Elena" },
    });
  });

  test("falls back to shared owner when no parent institution exists, and stays silent within capacity", () => {
    const shared = evaluateResourceContention({
      resource: "build_runner",
      capacity: 2,
      claimants: [
        { dutyId: "m-1", title: "D1", institution: "Platform", amount: 2, ownerHolder: "Maya", ownerRole: "Owner" },
        { dutyId: "m-2", title: "D2", institution: "Release", amount: 1, ownerHolder: "Maya", ownerRole: "Owner" },
      ],
    });
    expect(shared.matters).toHaveLength(1);
    expect(shared.matters[0]!.decider).toEqual({ institution: "Platform", role: "Owner", holder: "Maya" });

    const fits = evaluateResourceContention({
      resource: "build_runner",
      capacity: 3,
      claimants: [
        { dutyId: "m-1", title: "D1", institution: "Platform", amount: 2, ownerHolder: "Maya", ownerRole: "Owner" },
        { dutyId: "m-2", title: "D2", institution: "Release", amount: 1, ownerHolder: "Maya", ownerRole: "Owner" },
      ],
    });
    expect(fits.matters).toHaveLength(0);
  });
});

describe("CONF-2 deterministic: twin relations link independent teams with incompatible effects and withdraw cleanly", () => {
  test("detects clash across two independent teams with zero shared resources via twin relation, and withdraws when relation or effect is removed", () => {
    const manifestWithRelation = baseManifest({
      relations: [{ from: "batch_size", to: "queue_latency", kind: "increases" }],
    });
    const manifestWithoutRelation = baseManifest({ relations: [] });

    const teamA = {
      dutyId: "mandate-throughput",
      title: "Maximize Throughput",
      institutionId: "inst-throughput",
      institutionTitle: "Throughput Team",
      terms: baseTerms({
        title: "Maximize Throughput",
        serves: { kind: "policy", name: "policy-a" },
        claims: [],
        effects: [{ subject: "batch_size", change: "raise" }],
      }),
      manifest: manifestWithRelation,
    };
    const teamB = {
      dutyId: "mandate-sla",
      title: "Protect SLA",
      institutionId: "inst-sla",
      institutionTitle: "SLA Team",
      terms: baseTerms({
        title: "Protect SLA",
        serves: { kind: "policy", name: "policy-b" },
        claims: [],
        effects: [{ subject: "queue_latency", change: "lower" }],
      }),
      manifest: manifestWithoutRelation,
    };

    // 1. Teams have independent purposes, zero shared resources, and incompatible effects linked by twin relation.
    expect(teamA.terms.serves.name).not.toBe(teamB.terms.serves.name);
    expect(teamA.terms.claims).toEqual([]);
    expect(teamB.terms.claims).toEqual([]);

    const found = evaluateTwinRelationClash(teamA, teamB);
    expect(found).toHaveLength(1);
    expect(found[0]!.class).toBe("downstream-effect");
    expect(found[0]!.via).toEqual(["batch_size", "queue_latency"]);
    expect(found[0]!.because).toContain("batch_size leads to queue_latency");
    expect(found[0]!.evidence).toEqual(expect.arrayContaining(["mandate-throughput", "mandate-sla", "relation:batch_size->queue_latency"]));

    // 2. Removing the relation withdraws the finding.
    const afterRelationRemoved = evaluateTwinRelationClash({ ...teamA, manifest: manifestWithoutRelation }, teamB);
    expect(afterRelationRemoved).toHaveLength(0);

    // 3. Restoring the relation and removing the incompatible effect also withdraws the finding.
    const afterEffectRemoved = evaluateTwinRelationClash(
      { ...teamA, terms: baseTerms({ ...teamA.terms, effects: [] }) },
      teamB,
    );
    expect(afterEffectRemoved).toHaveLength(0);
  });
});

describe("CONF-4 deterministic: inferred conflicts validate evidence & certainty, stay passive, and respect observed collisions", () => {
  const knownCases = new Set(["case-101", "case-102"]);
  const between = [
    { kind: "duty" as const, id: "m-1", title: "Team A Duty", institution: "Team A" },
    { kind: "duty" as const, id: "m-2", title: "Team B Duty", institution: "Team B" },
  ];

  test("rejects missing/unknown evidence and out-of-range certainty", () => {
    expect(evaluateInferredConflict({
      class: "incompatible-state", subject: "cache", because: "Suspected race", certainty: 0.7,
      evidence: ["case-nonexistent"], knownCaseIds: knownCases, between, nowIso: "2026-12-28T00:00:00Z",
    })).toEqual({ ok: false, error: "It names no case on record" });

    expect(evaluateInferredConflict({
      class: "incompatible-state", subject: "cache", because: "Suspected race", certainty: 1.5,
      evidence: ["case-101"], knownCaseIds: knownCases, between, nowIso: "2026-12-28T00:00:00Z",
    })).toEqual({ ok: false, error: "Say how sure you are, from 0 to 1" });
  });

  test("stays strictly passive despite differing priorities, repeated reports, or yielding", () => {
    const first = evaluateInferredConflict({
      class: "incompatible-state", subject: "cache", because: "Suspected stale write", certainty: 0.65,
      evidence: ["case-101"], knownCaseIds: knownCases, between, priorities: [10, 1], position: "insist",
      nowIso: "2026-12-28T00:01:00Z",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.standing).toBe("inferred");
    expect(first.status).toBe("open");
    expect(first.certainty).toBe(0.65);
    expect(first.evidence).toEqual(["case-101"]);
    expect(first.holds).toBeUndefined();
    expect(first.ordered).toBe(false);

    // Yielding still never auto-settles or orders mandates without a person.
    const yielded = evaluateInferredConflict({
      class: "incompatible-state", subject: "cache", because: "We yield to Team A", certainty: 0.8,
      evidence: ["case-102"], knownCaseIds: knownCases, between, priorities: [10, 1], position: "yield",
      existing: { standing: "inferred", status: "open", talk: first.talk, negotiation: first.negotiation },
      nowIso: "2026-12-28T00:02:00Z",
    });
    expect(yielded.ok).toBe(true);
    if (!yielded.ok) return;
    expect(yielded.standing).toBe("inferred");
    expect(yielded.status).toBe("open");
    expect(yielded.holds).toBeUndefined();
    expect(yielded.ordered).toBe(false);
    expect(yielded.talk).toHaveLength(2);
  });

  test("colliding with an existing observed conflict preserves the observed conflict and never downgrades or overwrites it", () => {
    const collided = evaluateInferredConflict({
      class: "competing-resource", subject: "gpu_slot", because: "Suspected clash", certainty: 0.5,
      evidence: ["case-101"], knownCaseIds: knownCases, between,
      existing: { standing: "observed", status: "open", holds: ["m-2", "m-1"], talk: [] },
      nowIso: "2026-12-28T00:03:00Z",
    });
    expect(collided.ok).toBe(true);
    if (!collided.ok) return;
    expect(collided.standing).toBe("observed");
    expect(collided.holds).toEqual(["m-2", "m-1"]);
    expect(collided.collisionPreservedObserved).toBe(true);
    expect(collided.talk).toHaveLength(0);
  });
});

describe("CONF-6 deterministic: bounded negotiation stops at MAX_TALK, escalates once, and ignores repeated/reworded reports", () => {
  test("accepts turns up to MAX_TALK, transitions to escalated exactly once, and drops further identical or reworded turns", () => {
    let state: {
      subject: string;
      standing: "inferred";
      status: "open";
      talk: { by: string; position: "yield" | "insist" | null; words: string; at: string; about?: string }[];
      negotiation: "negotiating" | "settled" | "escalated";
      escalatedAt?: string;
    } = {
      subject: "cache",
      standing: "inferred",
      status: "open",
      talk: [{ by: "m-1", position: "insist", words: "Turn 1", at: "2026-12-28T00:00:00Z" }],
      negotiation: "negotiating",
    };

    let escalations = 0;
    for (let i = 2; i <= MAX_TALK; i++) {
      const res = stepBoundedNegotiation(
        state,
        { by: i % 2 === 0 ? "m-2" : "m-1", position: "insist", words: `Turn ${i}`, at: `2026-12-28T00:0${i}:00Z` },
        `cache-reworded-${i}`,
        `2026-12-28T00:0${i}:00Z`,
        MAX_TALK,
      );
      expect(res.accepted).toBe(true);
      if (res.escalatedNow) escalations++;
      state = { ...state, talk: res.talk, negotiation: res.negotiation, escalatedAt: res.escalatedAt ?? state.escalatedAt };
    }

    expect(state.talk).toHaveLength(MAX_TALK);
    expect(state.negotiation).toBe("escalated");
    expect(escalations).toBe(1);
    expect(state.escalatedAt).toBe(`2026-12-28T00:0${MAX_TALK}:00Z`);

    // 5th (identical) and 6th (reworded) reports after limit must be rejected with zero further talk or escalations.
    const afterIdentical = stepBoundedNegotiation(
      state,
      { by: "m-1", position: "insist", words: "Turn 4", at: "2026-12-28T00:05:00Z" },
      "cache",
      "2026-12-28T00:05:00Z",
      MAX_TALK,
    );
    const afterReworded = stepBoundedNegotiation(
      state,
      { by: "m-2", position: "insist", words: "Brand new wording after limit", at: "2026-12-28T00:06:00Z" },
      "completely-reworded-subject",
      "2026-12-28T00:06:00Z",
      MAX_TALK,
    );
    expect(afterIdentical.accepted).toBe(false);
    expect(afterIdentical.escalatedNow).toBe(false);
    expect(afterIdentical.talk).toHaveLength(MAX_TALK);
    expect(afterReworded.accepted).toBe(false);
    expect(afterReworded.escalatedNow).toBe(false);
    expect(afterReworded.talk).toHaveLength(MAX_TALK);
  });
});

describe("TWIN-2, TWIN-3, TWIN-5 deterministic: execution-derived team facts, standing non-promotion, and overview permission", () => {
  test("TWIN-2: derives observedState, execution-derived commitments, resourceUse, settlements, and history solely from cases", () => {
    const team: Pick<Institution, "institutionId" | "title" | "manifest"> = {
      institutionId: "inst-alpha",
      title: "Team Alpha",
      manifest: baseManifest(),
    };
    const before = deriveTeamObservedFacts(team, []);
    expect(before.observedState).toEqual({ standing: "observed", open: 0, waiting: 0, stopped: 0, completed: 0, settled: 0, totalCases: 0 });
    expect(before.commitments).toEqual([]);
    expect(before.resourceUse).toEqual({ standing: "observed", tokens: 0, resources: [] });
    expect(before.settlements).toEqual([]);
    expect(before.history).toEqual([]);

    const doneCase: InstitutionCase = {
      schema: 1,
      caseId: "case-1",
      institutionId: "inst-alpha",
      revision: 1,
      facts: {},
      text: "Deliver report",
      doneWhen: ["settled"],
      workspaceId: "ws-1",
      openedAt: "2026-12-28T01:00:00Z",
      openedBy: "actor:alice",
      status: "done",
      reason: "Settled",
      claims: [{ resource: "gpu_slot", amount: 2 }],
      steps: {
        work: { status: "done", tokens: 1200, endedAt: "2026-12-28T01:01:00Z" },
        settle: { status: "done", tokens: 300, endedAt: "2026-12-28T01:02:00Z" },
      },
      runs: { "0": { try: 1, childId: "case-child-9", to: "inst-beta" } },
    };

    const after = deriveTeamObservedFacts(team, [doneCase]);
    expect(after.standing).toBe("observed");
    expect(after.observedState).toEqual({ standing: "observed", open: 0, waiting: 0, stopped: 0, completed: 1, settled: 1, totalCases: 1 });
    expect(after.commitments).toEqual([{ caseId: "case-1", target: "inst-beta", status: "fulfilled", standing: "observed" }]);
    expect(after.resourceUse).toEqual({
      standing: "observed",
      tokens: 1500,
      resources: [{ resource: "gpu_slot", amount: 2, standing: "observed" }],
    });
    expect(after.settlements).toEqual([{ caseId: "case-1", interaction: "settle", status: "done", settledAt: "2026-12-28T01:02:00Z", standing: "observed" }]);
    expect(after.history).toEqual([{ caseId: "case-1", status: "done", openedAt: "2026-12-28T01:00:00Z", tokens: 1500, standing: "observed" }]);
  });

  test("TWIN-3: refuses promoting hypothetical or inferred records to observed or settled", () => {
    expect(() => assertCannotPromoteStanding("hypothetical", "observed")).toThrow(/Cannot promote hypothetical.*to observed/);
    expect(() => assertCannotPromoteStanding("hypothetical", "settled")).toThrow(/Cannot promote hypothetical.*to settled/);
    expect(() => assertCannotPromoteStanding("inferred", "observed")).toThrow(/Cannot promote inferred.*to observed/);
    expect(() => assertCannotPromoteStanding("inferred", "settled")).toThrow(/Cannot promote inferred.*to settled/);
    expect(() => assertCannotPromoteStanding("observed", "settled")).not.toThrow();
  });

  test("TWIN-5: permission rule allows overview only when institution, tool grant, and mandate allow all hold", () => {
    expect(canAgentReadOrganizationOverview({ hasInstitution: true, hasToolGrant: true, mandateAllowsOverview: true })).toEqual({ allowed: true });
    expect(canAgentReadOrganizationOverview({ hasInstitution: true, hasToolGrant: true, mandateAllowsOverview: false }).allowed).toBe(false);
    expect(canAgentReadOrganizationOverview({ hasInstitution: true, hasToolGrant: false, mandateAllowsOverview: true }).allowed).toBe(false);
    expect(canAgentReadOrganizationOverview({ hasInstitution: false, hasToolGrant: true, mandateAllowsOverview: true }).allowed).toBe(false);
  });
});
