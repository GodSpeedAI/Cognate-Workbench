// Service-free, fixed-input deterministic tests for ORCH-2, ORCH-3, ORCH-4, and ORCH-5.
import { describe, expect, test } from "bun:test";
import type { Caller, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { evaluateTemporaryTeamAuthority } from "../src/institutions/changes.ts";
import type { Mandate } from "../src/institutions/mandates.ts";
import { compilePlan } from "../src/institutions/plan.ts";
import { isAuthorizedStepDecider } from "../src/institutions/service.ts";
import { caseThread, institutionThread, mandateThread, readRecord, registryThread, writeRecord } from "../src/institutions/store.ts";
import type { Binding, Institution, InstitutionCase } from "../src/institutions/types.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";

const SYSTEM: Caller = { tenant: "t1", actor: { kind: "system", id: "orchestration-deterministic" } };

/** Minimal deterministic in-memory RuntimeService backing only shared-state threads. */
function makeThreadStore(initial: Record<string, { version: number; state: Record<string, unknown> }> = {}) {
  const threads = new Map<string, { version: number; state: Record<string, unknown> }>(
    Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]),
  );
  const service = {
    async readSharedState(_caller: Caller, input: { threadId: string }) {
      const got = threads.get(input.threadId);
      return got ? { version: got.version, state: structuredClone(got.state) } : { version: 0, state: {} };
    },
    async updateSharedState(_caller: Caller, input: { threadId: string; update: { snapshot: Record<string, unknown> }; expectedVersion: number }) {
      const cur = threads.get(input.threadId)?.version ?? 0;
      if (cur !== input.expectedVersion) throw new Error(`version conflict: expected ${input.expectedVersion}, got ${cur}`);
      const next = cur + 1;
      threads.set(input.threadId, { version: next, state: structuredClone(input.update.snapshot) });
      return { version: next };
    },
  } as unknown as RuntimeService;
  return {
    service,
    exportJson: () => JSON.stringify(Object.fromEntries(threads.entries())),
  };
}

describe("ORCH-2 deterministic persistence and restoration", () => {
  test("serialized team, mandate, revision history, and case threads restore identically through readRecord/writeRecord", async () => {
    const storeA = makeThreadStore();

    const teamManifest = manifest([
      step("do_work", "Worker"),
      step("settle_work", "Reviewer", { kind: "settlement", reviews: "do_work", after: ["do_work"], requires_person: false }),
    ], { namespace: "ops", world_ref: "world:ops@sha256:1" });
    const bindings: Binding[] = [
      holds("Worker", "expert", "Ada"),
      holds("Reviewer", "expert", "Ben"),
    ];
    const plan = compilePlan(teamManifest, bindings);
    expect(plan.blockers).toEqual([]);

    const inst: Institution = {
      schema: 1,
      institutionId: "inst-ops-det",
      title: "Ops Team",
      worldRef: "world:ops@sha256:1",
      manifest: teamManifest,
      manifestDigest: "sha256:ops-manifest",
      status: "active",
      revision: 2,
      revisions: [
        { revision: 1, bindings: [holds("Worker", "expert", "OldWorker"), holds("Reviewer", "expert", "Ben")], items: plan.stages, at: "2026-01-01T00:00:00.000Z", by: "actor:owner" },
        { revision: 2, bindings, items: plan.stages, at: "2026-01-02T00:00:00.000Z", by: "actor:owner" },
      ],
      expertIds: ["inst-ops-lead", "inst-ops-ada", "inst-ops-ben"],
      teamIds: ["inst-ops-team-1"],
      caseIds: ["case-ops-1"],
    };

    const duty: Mandate = {
      schema: 1,
      mandateId: "mandate-ops-det",
      institutionId: inst.institutionId,
      terms: {
        title: "Keep ops healthy",
        direction: "Watch alerts and verify ops health",
        serves: { kind: "policy", name: "Ops Team" },
        watches: [{ kind: "event", source: "ops:events", type: "alert", when: null }],
        workspaceId: "ws:ops",
        owner: "Owner",
        doneWhen: ["Alert resolved"],
        facts: { service: "ops" },
        startNow: false,
        limits: { open: 2, perDay: 10, tokens: 50_000, payment: 0 },
        claims: [],
        priority: 1,
        expiresAt: "2027-01-01T00:00:00.000Z",
        intervene: "risk = high",
        endWhen: "settled >= 100",
        evidence: "alert_checked = true",
        failuresBeforePause: 3,
        allows: ["team.form", "team.dissolve"],
      },
      by: "actor:owner",
      at: "2026-01-01T01:00:00.000Z",
      status: "active",
      paused: null,
      next: {},
      commits: {},
      pending: [],
      heard: ["evt-1"],
      failures: 0,
      used: 1200,
      allowed: 50_000,
      expiresAt: "2027-01-01T00:00:00.000Z",
      opened: { day: "2026-01-02", count: 1 },
      episodes: [{ caseId: "case-ops-1", why: "Alert 1", at: "2026-01-02T02:00:00.000Z", status: "settled", tokens: 1200 }],
      settled: 1,
      stopped: 0,
      before: [],
      revision: 2,
      history: [{ revision: 1, until: "2026-01-02T01:00:00.000Z", by: "actor:owner", why: "Raised daily limit", terms: { title: "Keep ops healthy", direction: "Watch alerts", serves: { kind: "policy", name: "Ops Team" }, watches: [{ kind: "event", source: "ops:events", type: "alert", when: null }], workspaceId: "ws:ops", owner: "Owner", doneWhen: ["Alert resolved"], facts: { service: "ops" }, startNow: false, limits: { open: 1, perDay: 5, tokens: 50_000, payment: 0 }, claims: [], priority: 1, expiresAt: "2027-01-01T00:00:00.000Z", intervene: "risk = high", endWhen: "settled >= 100", evidence: "alert_checked = true", failuresBeforePause: 3 } }],
      wait: null,
    };

    const priorCase: InstitutionCase = {
      schema: 1,
      caseId: "case-ops-1",
      institutionId: inst.institutionId,
      revision: 2,
      facts: { service: "ops", severity: "low" },
      text: "Handle alert 1",
      doneWhen: ["Alert resolved"],
      evidence: "alert_checked = true",
      workspaceId: "ws:ops",
      openedAt: "2026-01-02T02:00:00.000Z",
      openedBy: "actor:owner",
      status: "done",
      reason: "",
      origin: { kind: "mandate", id: duty.mandateId, chain: [duty.mandateId] },
      steps: {
        do_work: { status: "done", output: "Checked alert 1", tokens: 700, startedAt: "2026-01-02T02:00:01.000Z", endedAt: "2026-01-02T02:00:05.000Z" },
        settle_work: { status: "done", output: "Verified", verdict: "holds", tokens: 500, startedAt: "2026-01-02T02:00:06.000Z", endedAt: "2026-01-02T02:00:09.000Z" },
      },
      runs: { "0": { try: 1, assignmentId: "as-ops-1" } },
    };

    // Persist durable threads through the real writeRecord path.
    await writeRecord(storeA.service, SYSTEM, registryThread, { ids: [inst.institutionId] }, 0);
    await writeRecord(storeA.service, SYSTEM, institutionThread(inst.institutionId), inst, 0);
    await writeRecord(storeA.service, SYSTEM, mandateThread(duty.mandateId), duty, 0);
    await writeRecord(storeA.service, SYSTEM, caseThread(priorCase.caseId), priorCase, 0);

    // Serialize across a cold boundary and rehydrate a brand-new store.
    const serialized = storeA.exportJson();
    const storeB = makeThreadStore(JSON.parse(serialized) as Record<string, { version: number; state: Record<string, unknown> }>);

    const restoredRegistry = (await readRecord<{ ids: string[] }>(storeB.service, SYSTEM, registryThread)).record!;
    const restoredInst = (await readRecord<Institution>(storeB.service, SYSTEM, institutionThread(inst.institutionId))).record!;
    const restoredDuty = (await readRecord<Mandate>(storeB.service, SYSTEM, mandateThread(duty.mandateId))).record!;
    const restoredCase = (await readRecord<InstitutionCase>(storeB.service, SYSTEM, caseThread(priorCase.caseId))).record!;

    expect(restoredRegistry.ids).toEqual([inst.institutionId]);
    expect(restoredInst.institutionId).toBe(inst.institutionId);
    expect(restoredInst.revision).toBe(2);
    expect(restoredInst.revisions).toEqual(inst.revisions);
    expect(restoredDuty.mandateId).toBe(duty.mandateId);
    expect(restoredDuty.terms).toEqual(duty.terms);
    expect(restoredDuty.history).toEqual(duty.history);
    expect(restoredDuty.episodes).toEqual(duty.episodes);
    expect(restoredCase).toEqual(priorCase);
  });
});

describe("ORCH-3 deterministic replacement authority rules", () => {
  test("current-holder authority rejects former lead actor even when digest is fresh", () => {
    const newLead: Binding = holds("Manager", "person", "Nia", "", "actor:nia");
    expect(isAuthorizedStepDecider(newLead, "actor:nia")).toBe(true);
    expect(isAuthorizedStepDecider(newLead, " actor:nia ")).toBe(true);
    expect(isAuthorizedStepDecider(newLead, "actor:mara")).toBe(false);
    expect(isAuthorizedStepDecider(newLead, "operator")).toBe(false);
  });

  test("unauthenticated non-person or legacy bindings without actorId remain compatible", () => {
    expect(isAuthorizedStepDecider(holds("Manager", "person", "Nia"), "operator")).toBe(true);
    expect(isAuthorizedStepDecider(holds("Worker", "expert", "Ada"), "operator")).toBe(true);
    expect(isAuthorizedStepDecider(undefined, "operator")).toBe(true);
  });
});

describe("ORCH-4 deterministic unified model for human-only, agent-only, and mixed teams", () => {
  const twoStep = manifest([
    step("work", "Worker"),
    step("settle", "Settler", { kind: "settlement", reviews: "work", after: ["work"], requires_person: false }),
  ], { namespace: "unified", world_ref: "world:unified@sha256:1" });

  test("human-only, exclusively-Expert agent-only, and mixed teams all compile through compilePlan with separation enforced", () => {
    const humanOnly = compilePlan(twoStep, [
      holds("Worker", "person", "Hana", "", "actor:hana"),
      holds("Settler", "person", "Soren", "", "actor:soren"),
    ]);
    const agentOnly = compilePlan(twoStep, [
      holds("Worker", "expert", "Ada"),
      holds("Settler", "expert", "Ben"),
    ]);
    const mixed = compilePlan(twoStep, [
      holds("Worker", "expert", "Ada"),
      holds("Settler", "person", "Mara", "", "actor:mara"),
    ]);

    expect(humanOnly.blockers).toEqual([]);
    expect(humanOnly.stages.map((s) => s.kind)).toEqual(["person", "person"]);

    expect(agentOnly.blockers).toEqual([]);
    expect(agentOnly.stages).toHaveLength(1);
    expect(agentOnly.stages[0]!.kind).toBe("team");
    expect(agentOnly.stages[0]!.interactions).toEqual(["work", "settle"]);
    expect(agentOnly.stages[0]!.arrangement?.pattern).toBe("verify");

    expect(mixed.blockers).toEqual([]);
    expect(mixed.stages.map((s) => s.kind)).toEqual(["team", "person"]);
  });

  test("agent-only team refuses self-settlement when the same Expert holds both work and settlement", () => {
    const sameExpert = [
      holds("Worker", "expert", "Ada"),
      holds("Settler", "expert", "Ada"),
    ];
    const plan = compilePlan(twoStep, sameExpert);
    expect(plan.blockers.length).toBeGreaterThan(0);
    expect(plan.blockers.join(" ")).toMatch(/same|cannot check|settle|own/i);
  });
});

describe("ORCH-5 deterministic formation and dissolution authority", () => {
  test("formation within authority is authorized without a person; outside authority is refused/escalated", () => {
    expect(evaluateTemporaryTeamAuthority("team.form", {
      title: "Spill watch",
      allows: ["team.form", "team.dissolve"],
      leavesOut: [],
    })).toEqual({
      authorizedWithoutPerson: true,
      reason: "Spill watch may make a team for a while, out of its own steps and people",
    });

    const missingAllow = evaluateTemporaryTeamAuthority("team.form", {
      title: "Spill watch",
      allows: ["duty.revise"],
      leavesOut: [],
    });
    expect(missingAllow.authorizedWithoutPerson).toBe(false);
    expect(missingAllow.reason).toContain("No permission");

    const leavesOutJudge = evaluateTemporaryTeamAuthority("team.form", {
      title: "Spill watch",
      allows: ["team.form"],
      leavesOut: ["settle"],
    });
    expect(leavesOutJudge.authorizedWithoutPerson).toBe(false);
    expect(leavesOutJudge.reason).toContain("settle");

    const exhaustedLimit = evaluateTemporaryTeamAuthority("team.form", {
      title: "Spill watch",
      allows: ["team.form"],
      leavesOut: [],
      mandateNoPlace: '"Spill watch" opened as many cases today as it was allowed',
    });
    expect(exhaustedLimit.authorizedWithoutPerson).toBe(false);
    expect(exhaustedLimit.reason).toContain("as many cases today");
  });

  test("dissolution within authority is authorized only for the orchestrator's own temporary team", () => {
    expect(evaluateTemporaryTeamAuthority("team.dissolve", {
      title: "Spill watch",
      allows: ["team.dissolve"],
      isOwnTemporaryTeam: true,
    })).toEqual({
      authorizedWithoutPerson: true,
      reason: "It made this team itself, for a while",
    });

    const foreignTeam = evaluateTemporaryTeamAuthority("team.dissolve", {
      title: "Spill watch",
      allows: ["team.dissolve"],
      isOwnTemporaryTeam: false,
    });
    expect(foreignTeam.authorizedWithoutPerson).toBe(false);
    expect(foreignTeam.reason).toContain("not one");

    const noPermission = evaluateTemporaryTeamAuthority("team.dissolve", {
      title: "Spill watch",
      allows: ["team.form"],
      isOwnTemporaryTeam: true,
    });
    expect(noPermission.authorizedWithoutPerson).toBe(false);
    expect(noPermission.reason).toContain("No permission");
  });
});
