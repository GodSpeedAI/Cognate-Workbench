/**
 * Service-free deterministic proofs for #328 (CONF-1, CONF-2, CONF-4, CONF-6)
 * and #322 (TWIN-2, TWIN-3, TWIN-5).
 *
 * Runs purely in-memory with fixed records: zero servers, zero HTTP, zero external binaries.
 */
import { describe, expect, test } from "bun:test";
import {
  assertCannotPromoteStanding,
  type Conflict,
  MAX_TALK,
  stepBoundedNegotiation,
} from "../src/institutions/conflicts.ts";
import { canAgentReadOrganizationOverview, deriveTeamObservedFacts } from "../src/institutions/overview.ts";
import type { Institution, InstitutionCase, Manifest } from "../src/institutions/types.ts";
import { caseThread } from "../src/institutions/store.ts";
import { everyClass, listens, meets, shop } from "./conflict-classes.ts";
import type { ExpertTestApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { give, go, machineHeld, start } from "./standing-helpers.ts";
import { inMemoryApp } from "./in-memory-institutions.ts";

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

/** A team of programs with a person to answer for it, and a duty that hears of events of its own type. */
const team = (app: ExpertTestApp, name: string, more: Partial<Manifest> = {}, lead = holds("Manager", "person", "Mara", "", "operator")) =>
  start(app, name, shop(name.toLowerCase(), { policies: [{ name: `Purpose of ${name}` }], ...more }), [...machineHeld.filter((b) => b.role !== "Manager"), lead]);
const duty = (name: string, more: Record<string, unknown> = {}) => ({ title: `Duty of ${name}`, serves: { kind: "policy", name: `Purpose of ${name}` }, watches: listens(name.toLowerCase()), ...more });

describe("CONF-1 deterministic: competing resource claims raise one matter identifying the exact decider", () => {
  const claims = (amount: number) => ({ claims: [{ resource: "gpu", amount }] });
  test("claims that do not fit are one clash, which the person who answers for both teams decides; claims that fit are none", async () => {
    const app = inMemoryApp(), A = await team(app, "Alpha"), B = await team(app, "Beta");
    await go(app, "resource.set", { resource: "gpu", amount: 4, why: "Four" });
    await give(app, A, duty("Alpha", claims(3)));
    expect(await meets(app, B, duty("Beta", claims(1)))).toEqual([]);
    const found = await meets(app, B, duty("Beta", claims(2)));
    expect(found.map((c) => [c.class, c.subject, c.decidedBy.holder])).toEqual([["competing-resource", "gpu", "Mara"]]);
  });
  test("with different people it goes to whoever holds the team above both, and to nobody in particular without one", async () => {
    const meet = async (above: boolean) => {
      const app = inMemoryApp(), A = await team(app, "Alpha", {}, holds("Manager", "person", "Alice")), B = await team(app, "Beta", {}, holds("Manager", "person", "Bob"));
      await go(app, "resource.set", { resource: "gpu", amount: 4, why: "Four" });
      if (above) await start(app, "Board", { ...shop("board"), interactions: [step("one", "First"), step("two", "Second", { after: ["one"] }), step("settle", "Director", { kind: "settlement", after: ["two"] })], roles: [{ name: "First" }, { name: "Second" }, { name: "Director" }] },
        [holds("First", "institution", A), holds("Second", "institution", B), holds("Director", "person", "Elena")]);
      await give(app, A, duty("Alpha", claims(3)));
      return (await meets(app, B, duty("Beta", claims(2)))).map((c) => [c.class, c.decidedBy]);
    };
    const [[kind, decider]] = (await meet(true)) as [[string, Record<string, unknown>]];
    expect([kind, decider.institution, decider.role, decider.holder]).toEqual(["competing-resource", "Board", "Director", "Elena"]);
    expect(JSON.stringify(await meet(false))).not.toContain("Board");
  });
});

describe("CONF-2 deterministic: what one team says about the world links it to another, and the clash ends with its cause", () => {
  test("no shared resource: the relation alone makes the clash; without it, or once the duty is over, there is none", async () => {
    const meet = async (relations: Manifest["relations"]) => {
      const app = inMemoryApp(), A = await team(app, "Throughput", { relations }), B = await team(app, "Sla"), id = await give(app, A, duty("Throughput", { effects: [{ subject: "batch", change: "raise" }] }));
      return { app, B, id, found: await meets(app, B, duty("Sla", { effects: [{ subject: "latency", change: "lower" }] })) };
    };
    const linked = await meet([{ from: "batch", to: "latency" }]);
    expect(linked.found.map((c) => c.class)).toEqual(["downstream-effect"]);
    expect(linked.found[0]!.because).toContain("batch leads to latency");
    expect((await meet([])).found).toEqual([]);
    await go(linked.app, "mandate.manage", { mandateId: linked.id, action: "end", reason: "Not needed now" });
    expect(await meets(linked.app, linked.B, duty("Sla", { effects: [{ subject: "latency", change: "lower" }] }))).toEqual([]);
  });
});

describe("CONF-4 deterministic: what an Expert suspects needs evidence, stays a question, and never changes what was seen", () => {
  const between = async () => {
    const app = inMemoryApp(), A = await team(app, "Alpha"), B = await team(app, "Beta"), a = await give(app, A, duty("Alpha", { priority: 9 })), b = await give(app, B, duty("Beta", { priority: 1 }));
    const { institutions } = app.memory, { caseId } = await go(app, "institution.open_case", { institutionId: A, text: "Look", facts: { shelf: "A", stock: 1 } });
    const record = (await institutions.institution("local", A)).record, c = { ...(await institutions.read<InstitutionCase>("local", caseThread(caseId))).record!, origin: { kind: "mandate", id: a, chain: [] } } as unknown as InstitutionCase;
    const hear = (more: Record<string, unknown>) => institutions.standing.conflicts.heard("local", { class: "incompatible-state", subject: "cache", because: "Suspected stale write", certainty: 0.65, evidence: [caseId], with: b, ...more }, { record, c, step: "look", holder: "Scout" });
    // As it is on record, and not as some page shows it.
    const all = async (): Promise<Conflict[]> => [...app.memory.threads.values()].flatMap((t) => [t.state, ...Object.values(t.state)]).filter((v): v is Conflict => !!v && typeof v === "object" && "class" in v && "between" in v && "standing" in v);
    return { app, a, b, A, B, caseId, hear, all };
  };
  test("without a case on record, or with no honest certainty, it is refused and nothing is kept", async () => {
    const w = await between();
    await expect(w.hear({ evidence: ["case-nowhere"] })).rejects.toThrow("It names no case on record");
    for (const certainty of [1.5, -0.1, "sure", undefined]) await expect(w.hear({ certainty })).rejects.toThrow("Say how sure you are, from 0 to 1");
    expect(await w.all()).toEqual([]);
  });
  test("different priorities, a second report and giving way change nothing: it stays open and suspected, and nobody is held", async () => {
    const w = await between();
    await w.hear({ position: "insist" }); await w.hear({ because: "We give way", certainty: 0.8, position: "yield" });
    const all = await w.all();
    expect(all[0]!.talk!.map((t) => t.position)).toEqual(["insist", "yield"]);
    expect(all.map((c) => [c.standing, c.status, c.certainty, c.holds])).toEqual([["inferred", "open", 0.65, undefined]]);
    for (const id of [w.a, w.b]) expect(JSON.stringify((await go(w.app, "mandate.list", {})).mandates.find((m: { mandateId: string }) => m.mandateId === id).against ?? {})).toBe("{}");
  });
  test("the same matter with a team, worded differently about the same case, is one question; about another case it is another", async () => {
    const w = await between(), other = (await go(w.app, "institution.open_case", { institutionId: w.A, text: "Look again", facts: { shelf: "B", stock: 1 } })).caseId as string;
    await w.hear({ with: w.B, class: "downstream-effect", subject: "a step the other team owns" });
    await w.hear({ with: w.B, class: "downstream-effect", subject: "a step that Beta owns" });
    expect((await w.all()).map((c) => c.talk?.length)).toEqual([2]);
    await w.hear({ with: w.B, class: "downstream-effect", subject: "what Beta stores", evidence: [other] });
    expect(await w.all()).toHaveLength(2);
  });
  test("a report that shows two cases ties the later ones to the same question with the team", async () => {
    const w = await between(), other = (await go(w.app, "institution.open_case", { institutionId: w.A, text: "Look again", facts: { shelf: "B", stock: 1 } })).caseId as string;
    for (const [subject, evidence] of [["a step Beta owns", [w.caseId]], ["the step of Beta", [w.caseId, other]], ["what Beta does", [other]]] as const) await w.hear({ with: w.B, class: "downstream-effect", subject, evidence });
    expect((await w.all()).map((c) => c.talk.length)).toEqual([3]);
  });
  test("a repeat that only shows one more case adds that case, also after the talk has ended", async () => {
    const w = await between(), look = async (shelf: string) => (await go(w.app, "institution.open_case", { institutionId: w.A, text: "Look again", facts: { shelf, stock: 1 } })).caseId as string;
    const [two, three] = [await look("B"), await look("C")], say = (subject: string, because: string, ...evidence: string[]) => w.hear({ with: w.B, class: "downstream-effect", subject, because, evidence });
    await say("a step Beta owns", "It waits", w.caseId); await say("a step Beta owns", "It waits", w.caseId, two);
    await say("what Beta does", "It waits for Beta", two);
    expect((await w.all()).map((c) => c.talk.length)).toEqual([2]);
    for (let i = 3; i <= MAX_TALK; i++) await say("a step Beta owns", `It waits, ${i}`, w.caseId);
    await say("a step Beta owns", "Once more", three);
    const [c] = await w.all();
    expect(c!.talk).toHaveLength(MAX_TALK);
    expect(c!.also).toEqual([two, three]);
    expect(w.app.memory.institutions.standing.conflicts.item(c!)!.evidence.map((e) => e.step)).toEqual([w.caseId, two, three]);
  });
  test("a report about a team is never lost: once a question takes no more words, the next one is a question of its own", async () => {
    const w = await between();
    for (let i = 1; i <= MAX_TALK; i++) await w.hear({ with: w.B, class: "downstream-effect", subject: `a step Beta owns, ${i}` });
    expect(await w.all()).toHaveLength(1);
    await w.hear({ with: w.B, class: "downstream-effect", subject: "invoices are lost" });
    const all = await w.all();
    expect(all).toHaveLength(2);
    expect(JSON.stringify(all)).toContain("invoices are lost");
  });
  test("a suspicion about a clash that was seen leaves it as it was seen", async () => {
    const w = await between(), f = { class: "incompatible-state" as const, subject: "cache", because: "Seen on record", evidence: ["obs-1"], newer: w.b, between: [{ kind: "duty" as const, id: w.a, title: "Duty of Alpha", institution: "Alpha" }, { kind: "duty" as const, id: w.b, title: "Duty of Beta", institution: "Beta" }] };
    await w.app.memory.institutions.standing.conflicts.raise("local", f);
    const before = (await w.all()).find((c) => c.subject === "cache")!;
    await w.hear({ position: "yield" });
    const after = (await w.all()).filter((c) => c.subject === "cache");
    expect(before.standing).toBe("observed");
    expect(after.map((c) => [c.id, c.standing, c.status, c.because, c.holds, c.certainty])).toEqual([[before.id, "observed", before.status, "Seen on record", before.holds, undefined]]);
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
