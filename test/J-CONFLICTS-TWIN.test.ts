// Integration tests for #328 (CONF-2, CONF-6) and #322 (TWIN-1..TWIN-5).
// Exercises real InstitutionsService, StandingWork, Conflicts, Overview, and (when DOMAINFORGE_BIN is available)
// real DomainForge CLI projection from .sea source text.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idOf, MAX_TALK, type Conflict } from "../src/institutions/conflicts.ts";
import { sha256 } from "../src/institutions/manifest.ts";
import { institutionThread } from "../src/institutions/store.ts";
import type { Institution, Manifest } from "../src/institutions/types.ts";
import { type ExpertTestApp, invoke, withExpertApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { type Any, give, go, hear, items, loop, machine, machineHeld, mandateOf, quiet, start, terms } from "./standing-helpers.ts";
import { DOMAINFORGE_BIN } from "./support/domainforge.ts";

const hasInstitutionProjector = (() => {
  try {
    if (Bun.spawnSync([DOMAINFORGE_BIN, "--version"]).exitCode !== 0) return false;
    const help = Bun.spawnSync([DOMAINFORGE_BIN, "project", "--help"]);
    return help.exitCode === 0 && help.stdout.toString().includes("institution");
  } catch {
    return false;
  }
})();

const TWIN1_SEA = `@namespace "twin-check"
@version "1.0.0"
@owner "test"

entity "Dispatch"
entity "Warehouse"
entity "batch_size"
entity "queue_latency"
entity "Actor"
entity "StandingDuty"
entity "ResourceCapacity"
entity "Commitment"

role "Dispatcher"
role "Packer"
role "Auditor"
role_binding "Dispatcher" for "Dispatch"
role_binding "Packer" for "Warehouse"
role_binding "Auditor" for "Warehouse"

resource "Batch"
resource "Pallet"

flow "Batch"
    @interaction "dispatch_batch"
    @performed_by "Dispatcher"
    @kind "work"
    @within_minutes 30
    @evidence "Dispatch batch log"
    @basis "declared"
    @source ["DOC#1"]
    from "Dispatch" to "Warehouse"
    quantity 1

flow "Pallet"
    @interaction "audit_pallet"
    @performed_by "Auditor"
    @kind "review"
    @after ["dispatch_batch"]
    @reviews "dispatch_batch"
    @evidence "Independent audit check"
    @basis "declared"
    @source ["DOC#2"]
    from "Warehouse" to "Warehouse"
    quantity 1

flow "Batch"
    @relation "drives_queue"
    from "batch_size" to "queue_latency"
    quantity 1

policy no_self_audit per Constraint Prohibition priority 9
    @rationale "Dispatcher must not audit own batch"
    @tags ["separates:Dispatcher|Auditor"]
    as: auditor != dispatcher

Metric "queue_depth" as:
    count(Batch)

instance disp_a of "Actor" {
    role: "Dispatcher",
    unit: "Dispatch",
    substrate: "expert"
}

instance cap_batch of "ResourceCapacity" {
    resource: "Batch",
    holder: "Dispatch",
    amount: 4
}

instance duty_dispatch of "StandingDuty" {
    unit: "Dispatch",
    owner: "Dispatcher",
    serves: "no_self_audit",
    watch: "order.ready"
}

instance sla_dispatch of "Commitment" {
    subject: "dispatch_batch",
    target: "30m"
}
`;

const shop = (name: string, more: Partial<Manifest> = {}): Manifest => ({ ...machine(name), ...more });
const listens = (type: string) => [{ kind: "event", source: "shop", type }];
const conflictMatters = async (app: ExpertTestApp) => (await items(app)).filter((i) => i.kind === "conflict");
const allConflicts = async (app: ExpertTestApp): Promise<Conflict[]> => {
  const ov = await go(app, "organization.overview", {});
  return (ov.conflicts ?? []) as Conflict[];
};

describe("TWIN-1 + CONF-2: real .sea projection, relation-bridged clash, and withdrawal on original records", () => {
  test("domainforge projects all 12 kinds and refuses invalid .sea; removing relation or effect withdraws clash", async () => {
    let projectedRelations: { from: string; to: string; kind?: string }[] = [
      { from: "batch_size", to: "queue_latency", kind: "drives_queue" },
    ];

    if (hasInstitutionProjector) {
      const dir = mkdtempSync(join(tmpdir(), "wb-twin1-"));
      try {
        const goodPath = join(dir, "twin.sea");
        const goodOut = join(dir, "good-out");
        writeFileSync(goodPath, TWIN1_SEA);
        const ok = Bun.spawnSync([DOMAINFORGE_BIN, "project", "--format", "institution", "--world-name", "twin-check", goodPath, goodOut]);
        expect(ok.exitCode).toBe(0);
        const inst = JSON.parse(readFileSync(join(goodOut, "institution.json"), "utf8")) as Record<string, any>;
        expect(inst.world_ref).toMatch(/^world:twin-check@sha256:[0-9a-f]{64}$/);
        expect(sha256(inst)).toMatch(/^sha256:[0-9a-f]{64}$/);
        for (const k of ["units", "roles", "interactions", "policies", "measures", "actors", "relations", "resources", "capacities", "duties", "commitments", "evidence_rules"]) {
          expect(Array.isArray(inst[k])).toBe(true);
          expect(inst[k].length).toBeGreaterThan(0);
        }
        const rel = (inst.relations as Any[]).find((r) => r.from === "batch_size" && r.to === "queue_latency")!;
        expect(rel).toBeTruthy();
        projectedRelations = [{ from: rel.from, to: rel.to, kind: rel.kind }];

        const badPath = join(dir, "bad.sea");
        const badOut = join(dir, "bad-out");
        writeFileSync(badPath, '@namespace "broken"\nentity "Broken" {\n not valid syntax !!\n');
        const refused = Bun.spawnSync([DOMAINFORGE_BIN, "project", "--format", "institution", "--world-name", "broken", badPath, badOut]);
        expect(refused.exitCode).not.toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } else {
      console.warn("[TWIN-1] domainforge binary with --format institution not available; running manifest/rebind/withdrawal checks only");
    }

    await withExpertApp(quiet, async (app) => {
      const A = await start(
        app,
        "DispatchTeam",
        shop("dispatch", {
          policies: [{ name: "Keep shipments moving" }],
          relations: projectedRelations,
        }),
        machineHeld,
      );
      const B = await start(
        app,
        "QueueTeam",
        shop("queue", {
          policies: [{ name: "Keep latency bounded" }],
        }),
        machineHeld,
      );

      // Independent purposes, zero shared resources, incompatible effects bridged only by the twin relation.
      const mA = await give(app, A, {
        title: "Raise batch size",
        serves: { kind: "policy", name: "Keep shipments moving" },
        watches: listens("a"),
        claims: [],
        effects: [{ subject: "batch_size", change: "raise" }],
      });
      await give(app, B, {
        title: "Lower queue latency",
        serves: { kind: "policy", name: "Keep latency bounded" },
        watches: listens("b"),
        claims: [],
        effects: [{ subject: "queue_latency", change: "lower" }],
      });

      const found = (await allConflicts(app)).filter((c) => c.class === "downstream-effect");
      expect(found.length).toBeGreaterThanOrEqual(1);
      expect(`${found[0]!.subject} ${found[0]!.because}`).toContain("batch_size");
      expect(`${found[0]!.subject} ${found[0]!.because}`).toContain("queue_latency");
      expect(found[0]!.evidence).toContain(mA);
      expect((await conflictMatters(app)).length).toBeGreaterThanOrEqual(1);

      // Remove the relation on the ORIGINAL institution record -> existing conflict withdrawn.
      const instA = (await go(app, "institution.read", { institutionId: A })).institution;
      await go(app, "institution.rebind", {
        institutionId: A,
        expectedRevision: instA.revision,
        role: "Clerk",
        binding: machineHeld[0],
        relations: [],
      });
      expect((await allConflicts(app)).filter((c) => c.class === "downstream-effect")).toEqual([]);
      expect(await conflictMatters(app)).toEqual([]);

      // Restore the relation -> conflict returns; then remove the effect on the mandate -> conflict withdrawn again.
      const instA2 = (await go(app, "institution.read", { institutionId: A })).institution;
      await go(app, "institution.rebind", {
        institutionId: A,
        expectedRevision: instA2.revision,
        role: "Clerk",
        binding: machineHeld[0],
        relations: projectedRelations,
      });
      expect((await allConflicts(app)).filter((c) => c.class === "downstream-effect").length).toBeGreaterThanOrEqual(1);

      await go(app, "mandate.manage", {
        mandateId: mA,
        action: "revise",
        why: "No longer changes batch size",
        terms: { ...terms(app, { title: "Raise batch size", serves: { kind: "policy", name: "Keep shipments moving" }, watches: listens("a"), claims: [], effects: [] }) },
      });
      expect((await allConflicts(app)).filter((c) => c.class === "downstream-effect")).toEqual([]);
      expect(await conflictMatters(app)).toEqual([]);
    });
  });
});

describe("CONF-6: priority replay, bounded talk limit, single escalation, and zero extra agent starts", () => {
  test("priority settles without opening matters; suspected talk stops at MAX_TALK=4 with single escalation and 0 extra agent starts", async () => {
    await withExpertApp(quiet, async (app) => {
      const A = await start(app, "TeamA", shop("ta", { policies: [{ name: "Purpose A" }] }), machineHeld);
      const B = await start(app, "TeamB", shop("tb", { policies: [{ name: "Purpose B" }] }), machineHeld);
      const mA = await give(app, A, { title: "Duty A", serves: { kind: "policy", name: "Purpose A" }, watches: listens("a"), priority: 5, effects: [{ subject: "crane", change: "raise" }] });
      const mB = await give(app, B, { title: "Duty B", serves: { kind: "policy", name: "Purpose B" }, watches: listens("b"), priority: 1, effects: [{ subject: "crane", change: "keep" }] });

      const svc = loop(app).institutions;
      await svc.standing.check("local", mA);
      await svc.standing.check("local", mB);
      expect(await conflictMatters(app)).toEqual([]);
      const found = await svc.standing.conflicts.find("local", (await svc.standing.mandate("local", mB)).record);
      expect(found.length).toBeGreaterThanOrEqual(1);
      const settled = await svc.standing.conflicts.read("local", idOf(found[0]!));
      expect(settled?.status).toBe("settled");
      const mAAfter = (await svc.standing.mandate("local", mA)).record;
      const mBAfter = (await svc.standing.mandate("local", mB)).record;
      expect(mAAfter.before.some((b) => b.includes(mB))).toBe(true);
      const againstAfter = mBAfter.against;

      // Replay the actual priority-settled conflict: ordering persists and no new human matter is opened.
      await svc.standing.check("local", mA);
      await svc.standing.check("local", mB);
      expect(await conflictMatters(app)).toEqual([]);
      expect((await svc.standing.mandate("local", mA)).record.before).toEqual(mAAfter.before);
      expect((await svc.standing.mandate("local", mB)).record.against).toEqual(againstAfter);

      const beforeCalls = app.providerCalls.length;
      const beforeAssignments = Object.keys((await svc.experts.state("local")).assignments).length;
      const baseReport = { between: [mA, mB] as [string, string], subject: "crane handoff", because: "Teams collide over crane", evidence: ["obs-1"] };

      // Send MAX_TALK + 2 reports (5th identical, 6th reworded) via real Conflicts.raise().
      let conflictId = "";
      for (let i = 1; i <= MAX_TALK + 2; i++) {
        const msg = i === MAX_TALK + 1
          ? "Teams collide over crane"
          : i === MAX_TALK + 2
            ? "Teams   collide   over  crane!"
            : `Talk turn ${i} discussing handoff`;
        const c = await svc.standing.conflicts.raise(
          "local",
          {
            class: "competing-resource",
            between: [{ kind: "duty", id: mA, title: "Duty A", institution: A }, { kind: "duty", id: mB, title: "Duty B", institution: B }],
            subject: baseReport.subject,
            because: baseReport.because,
            evidence: baseReport.evidence,
            newer: mB,
          },
          {
            standing: "inferred",
            certainty: 0.7,
            said: { by: mA, position: "insist", words: msg, at: new Date(Date.now() + i * 1000).toISOString(), evidence: ["obs-1"] },
          },
        );
        if (c) conflictId = c.id;
        if (i < MAX_TALK) {
          expect(await conflictMatters(app)).toEqual([]);
        } else {
          expect(await conflictMatters(app)).toHaveLength(1);
        }
      }

      const ov = await go(app, "organization.overview", {});
      const matching = (ov.conflicts as Conflict[]).filter((c) => c.id === conflictId || c.subject === "crane handoff");
      expect(matching).toHaveLength(1);
      expect(matching[0]!.talk?.length).toBe(MAX_TALK);
      expect(matching[0]!.negotiation).toBe("escalated");
      expect(typeof matching[0]!.escalatedAt).toBe("string");
      expect((await conflictMatters(app)).length).toBe(1);
      expect(app.providerCalls.length).toBe(beforeCalls);
      expect(Object.keys((await svc.experts.state("local")).assignments).length).toBe(beforeAssignments);
    });
  });
});

describe("TWIN-2: execution-derived facts across all 5 categories resist hand-edits", () => {
  test("all 5 derived categories update from real execution and ignore injected hand-edits", async () => {
    await withExpertApp(quiet, async (app) => {
      const A = await start(app, "Ops", shop("ops", { policies: [{ name: "Keep ops healthy" }] }), machineHeld);
      await go(app, "resource.set", { resource: "press", amount: 2, why: "two presses" });
      await give(app, A, {
        title: "Handle alert",
        serves: { kind: "policy", name: "Keep ops healthy" },
        watches: listens("shelf.empty"),
        claims: [{ resource: "press", amount: 1 }],
      });

      const beforeRead = (await go(app, "institution.read", { institutionId: A })).derived;
      const beforeOv = ((await go(app, "organization.overview", {})).derived as Any[]).find((d) => d.team === A)!;
      for (const view of [beforeRead, beforeOv]) {
        expect(view.observedState).toBeDefined();
        expect(view.commitments).toBeDefined();
        expect(view.resourceUse).toBeDefined();
        expect(view.settlements).toBeDefined();
        expect(view.history).toBeDefined();
      }
      expect(beforeOv.history.length).toBe(0);

      // Run a real case via mandate.observe.
      await hear(app, "ev-twin2-1", { shelf: "A", stock: 5 });
      await loop(app).institutions.standing.evaluate("local");

      const afterRead = (await go(app, "institution.read", { institutionId: A })).derived;
      const afterOv = ((await go(app, "organization.overview", {})).derived as Any[]).find((d) => d.team === A)!;
      expect(afterOv.history.length).toBeGreaterThan(0);
      expect(afterRead.history.length).toBeGreaterThan(0);
      expect(afterOv.settlements.length + afterOv.observedState.open + afterOv.observedState.settled).toBeGreaterThan(0);
      expect(JSON.stringify(afterOv)).not.toBe(JSON.stringify(beforeOv));

      // Attempt hand-edits / injections into derived fields via institution.rebind.
      const inst = (await go(app, "institution.read", { institutionId: A })).institution;
      await go(app, "institution.rebind", {
        institutionId: A,
        expectedRevision: inst.revision,
        role: "Clerk",
        binding: machineHeld[0],
        derived: { observedState: { open: 999 }, commitments: ["forged"], resourceUse: [], settlements: ["forged"], history: [] },
      });
      const postEditOv = ((await go(app, "organization.overview", {})).derived as Any[]).find((d) => d.team === A)!;
      expect(postEditOv).toEqual(afterOv);
    });
  });
});

describe("TWIN-3, TWIN-4, TWIN-5: mandatory standings, human/orchestrator simulations, and agent access control", () => {
  test("all 4 standings populated, hypothetical never promoted, both callers see differing histories with 0 mutations, and agent access is enforced", async () => {
    await withExpertApp(quiet, async (app) => {
      const A = await start(
        app,
        "Alpha",
        shop("alpha", {
          policies: [{ name: "Alpha goal" }],
          interactions: [step("look", "Clerk"), step("settle", "Gate", { kind: "settlement", after: ["look"] })],
        }),
        machineHeld,
      );
      const B = await start(app, "Beta", shop("beta", { policies: [{ name: "Beta goal" }] }), machineHeld);
      const svc = loop(app).institutions;

      const mA = await give(app, A, { title: "Alpha watch", serves: { kind: "policy", name: "Alpha goal" }, watches: listens("shelf.empty"), claims: [{ resource: "rig", amount: 1 }], allows: ["organization.overview"] });
      await give(app, B, { title: "Beta watch", serves: { kind: "policy", name: "Beta goal" }, watches: listens("beta"), claims: [{ resource: "rig", amount: 1 }] });
      await go(app, "resource.set", { resource: "rig", amount: 1, why: "single rig" });

      // Propose a conflicting mandate -> MUST be standing: "hypothetical", never "observed".
      const proposed = await go(app, "mandate.propose", {
        institutionId: A,
        ...terms(app, { title: "Prop", serves: { kind: "policy", name: "Alpha goal" }, watches: listens("p"), claims: [{ resource: "rig", amount: 1 }] }),
      });
      expect(proposed.conflicts.length).toBeGreaterThan(0);
      expect(proposed.conflicts.every((c: Any) => c.standing === "hypothetical")).toBe(true);

      // Inject an inferred conflict and verify all 4 standings coexist simultaneously.
      await svc.standing.conflicts.raise(
        "local",
        {
          class: "downstream-effect",
          between: [{ kind: "duty", id: mA, title: "Alpha watch", institution: A }],
          subject: "rig wear",
          because: "Suspected drift",
          evidence: ["e1"],
          newer: mA,
        },
        {
          standing: "inferred",
          certainty: 0.6,
          said: { by: mA, position: "insist", words: "checking", at: new Date().toISOString(), evidence: ["e1"] },
        },
      );

      const supposePayload = {
        institutionId: A,
        ...terms(app, { title: "WhatIfDuty", serves: { kind: "policy", name: "Alpha goal" }, watches: listens("w"), claims: [{ resource: "rig", amount: 1 }] }),
      };

      // History 1: no executed cases yet.
      const humanSim1 = await go(app, "organization.overview", { suppose: supposePayload });
      const standingsSeen = new Set<string>([
        ...(humanSim1.teams as Any[]).map((t) => t.standing),
        ...(humanSim1.work as Any[]).map((w) => w.standing),
        ...(humanSim1.conflicts as Any[]).map((c) => c.standing),
        humanSim1.supposed.standing,
      ]);
      expect(standingsSeen.has("declared")).toBe(true);
      expect(standingsSeen.has("observed")).toBe(true);
      expect(standingsSeen.has("inferred")).toBe(true);
      expect(standingsSeen.has("hypothetical")).toBe(true);
      expect(humanSim1.supposed.standing).toBe("hypothetical");
      expect([...(humanSim1.teams as Any[]), ...(humanSim1.duties as Any[]), ...(humanSim1.work as Any[]), ...(humanSim1.conflicts as Any[])].every((x) => typeof x.standing === "string" && x.standing.length > 0)).toBe(true);

      // Stub experts.invocation for TWIN-4 / TWIN-5 agent calls.
      const instA = (await svc.institution("local", A)).record;
      const instB = (await svc.institution("local", B)).record;
      const teamAId = instA.teamIds[0] ?? `inst-${A.slice(5, 13)}-team-1`;
      const teamBId = instB.teamIds[0] ?? `inst-${B.slice(5, 13)}-team-1`;
      if (!instA.teamIds.includes(teamAId)) {
        const g = await svc.institution("local", A);
        g.record.teamIds.push(teamAId);
        await svc.write("local", institutionThread(A), g.record, g.version);
      }
      if (!instB.teamIds.includes(teamBId)) {
        const g = await svc.institution("local", B);
        g.record.teamIds.push(teamBId);
        await svc.write("local", institutionThread(B), g.record, g.version);
      }
      const origInvocation = svc.experts.invocation.bind(svc.experts);
      svc.experts.invocation = async (_ctx: any, assignmentId: unknown) => {
        if (assignmentId === "as-permitted") return { teamId: teamAId, execution: { tools: ["organization_overview"] } } as never;
        if (assignmentId === "as-unauth") return { teamId: teamBId, execution: { tools: [] } } as never;
        if (assignmentId === "as-revoked") return { teamId: teamBId, execution: { tools: ["organization_overview"] } } as never;
        return origInvocation(_ctx, assignmentId);
      };

      try {
        const agentCall = (assignmentId: string, input: Record<string, unknown> = {}) =>
          (svc as unknown as { lookedAt: (raw: unknown, ctx: unknown) => Promise<Any> }).lookedAt(
            { assignmentId, ...input },
            { tenant: "local", actor: { id: "agent", kind: "agent" } },
          );
        // Words are looked for one by one, in the standing duties as well.
        const everyone = (await agentCall("as-permitted")).teams.length, found = await agentCall("as-permitted", { about: "WATCH alpha" });
        expect(everyone).toBeGreaterThan(1);
        expect(found.teams.map((t: Any) => t.id)).toEqual([A]);
        expect(found.note).toBeUndefined();
        // Words nobody uses: an empty organization would be a false answer. All of it is shown, and that they were not found is said.
        // The name of a field is in every team and says nothing about any; a word with combining marks is one word.
        for (const about of ["alpha interactions performed_by", "वित्त"]) expect((await agentCall("as-permitted", { about })).note).toBeDefined();
        const none = await agentCall("as-permitted", { about: "organization.read entries" });
        expect(none.note).toContain("organization.read entries");
        expect(none.teams).toHaveLength(everyone);
        // Whoever goes on to the next page gives the same words again.
        const next = await agentCall("as-permitted", { about: "organization.read entries", after: none.teams[0].id });
        expect(next.teams.map((t: Any) => t.id)).toEqual(none.teams.slice(1).map((t: Any) => t.id));
        expect(next.note).toContain("organization.read entries");
        expect(none.duties.length).toBeGreaterThan(0);

        const agentSim1 = await agentCall("as-permitted", { suppose: supposePayload });
        expect(agentSim1.supposed.standing).toBe("hypothetical");
        // TWIN-5: permitted agent receives actual team identities, duties, capabilities, limits.
        expect(agentSim1.teams.length).toBeGreaterThanOrEqual(2);
        expect(agentSim1.teams.every((t: Any) => Array.isArray(t.can) && t.can.length > 0)).toBe(true);
        expect(agentSim1.duties.length).toBeGreaterThanOrEqual(2);
        expect(agentSim1.limits.length).toBeGreaterThan(0);

        // Unauthorized & revoked agents directly refused with zero organizational data.
        await expect(agentCall("as-unauth")).rejects.toThrow(/may not look at the organization/);
        await expect(agentCall("as-revoked")).rejects.toThrow(/may not look at the organization/);

        // Snapshot before/after simulations to confirm 0 mutations.
        const beforeMandates = (await go(app, "mandate.list", {})).mandates.length;
        const beforeConflicts = (await go(app, "organization.overview", {})).conflicts.length;
        expect(humanSim1.supposed.standing).toBe("hypothetical");
        expect((await go(app, "mandate.list", {})).mandates.length).toBe(beforeMandates);
        expect((await go(app, "organization.overview", {})).conflicts.length).toBe(beforeConflicts);

        // History 2: execute a real case so observed context differs.
        await hear(app, "ev-twin4-1", { shelf: "B", stock: 1 });
        await svc.standing.evaluate("local");

        const humanSim2 = await go(app, "organization.overview", { suppose: supposePayload });
        const agentSim2 = await agentCall("as-permitted", { suppose: supposePayload });
        expect(JSON.stringify(humanSim2.supposed.observedContext)).not.toBe(JSON.stringify(humanSim1.supposed.observedContext));
        expect(JSON.stringify(agentSim2.supposed.observedContext)).not.toBe(JSON.stringify(agentSim1.supposed.observedContext));
        expect((await go(app, "mandate.list", {})).mandates.length).toBe(beforeMandates);
      } finally {
        svc.experts.invocation = origInvocation;
      }
    });
  });
});
