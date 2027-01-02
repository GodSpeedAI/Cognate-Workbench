// Service-free deterministic tests for #327 (EVID-1, EVID-3, EVID-4).
// Uses real InstitutionsService, StandingWork, compilePlan, overview, and authority criterion/observation
// verifiers over a pure in-memory store. Zero HTTP servers, zero databases, zero external binaries.
import { describe, expect, test } from "bun:test";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import {
  buildEvaluationCriterion,
  criterionDigest,
  digestOfText,
  question,
  verifyCriterionIntegrity,
  verifyObservationIntegrity,
  type Held,
} from "../src/institutions/authority.ts";
import { StandingWork } from "../src/institutions/mandates.ts";
import { readBindings, readManifest } from "../src/institutions/manifest.ts";
import { overview } from "../src/institutions/overview.ts";
import { compilePlan } from "../src/institutions/plan.ts";
import { apart, decisionDigest, InstitutionsService, selfSettled, selfSettledDetail, whoDid } from "../src/institutions/service.ts";
import { caseAcceptanceState, casePermissionState, caseSettlementState, isCaseSettled } from "../src/domain/workStates.ts";
import { ObservationMissingError } from "../src/settlement/realitytrace.ts";
import { caseThread } from "../src/institutions/store.ts";
import type { Binding, InstitutionCase, Manifest } from "../src/institutions/types.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";

const DAY = 86_400_000;
const BASE_TIME = Date.parse("2026-12-27T12:00:00.000Z");
const person = (id: string): HandlerContext => ({ tenant: "local", actor: { id, kind: "user" } }) as unknown as HandlerContext;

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

async function startTeam(h: ReturnType<typeof makeMemory>, title: string, m: Manifest, bindings: Binding[], actorId = "mara"): Promise<string> {
  const p = await h.cmd<{ institutionId: string; digest: string }>("institution.propose", { title, manifest: m, bindings }, actorId);
  await h.cmd("institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest }, actorId);
  return p.institutionId;
}

describe("EVID-1: Separation of work and settlement by authenticated human identity (local, cross-team, cross-machine)", () => {
  test("static compilePlan rejects two differently-named roles sharing the same authenticated actorId", () => {
    const m: Manifest = {
      ...manifest([
        step("do_work", "Worker", { kind: "work", requires_person: true }),
        step("settle", "Settler", { kind: "settlement", after: ["do_work"], requires_person: true }),
      ]),
      roles: [{ name: "Worker" }, { name: "Settler" }],
      namespace: "evid1-plan",
      world_ref: "world:evid1-plan@sha256:1",
    };
    const sameActorPlan = compilePlan(m, [
      holds("Worker", "person", "Alice Alias", "", "user-shared-42"),
      holds("Settler", "person", "Bob Alias", "", "user-shared-42"),
    ]);
    expect(sameActorPlan.blockers.some((b) => b.includes("does the work and also settles it"))).toBe(true);

    const distinctActorPlan = compilePlan(m, [
      holds("Worker", "person", "Alice Alias", "", "user-alice"),
      holds("Settler", "person", "Bob Alias", "", "user-bob"),
    ]);
    expect(distinctActorPlan.blockers).toEqual([]);
  });

  test("same authenticated human cannot work and settle under differently-named roles in one team; distinct human can", async () => {
    const h = makeMemory();
    const m: Manifest = {
      ...manifest([
        step("do_work", "Worker", { kind: "work", requires_person: true }),
        step("settle", "Settler", { kind: "settlement", after: ["do_work"], requires_person: true }),
      ]),
      roles: [{ name: "Worker" }, { name: "Settler" }],
      namespace: "evid1-one",
      world_ref: "world:evid1-one@sha256:1",
    };
    // Roles have different display names and no static actorId overlap: runtime authenticated actor must still enforce separation.
    const inst = await startTeam(h, "OneTeam", m, [
      holds("Worker", "person", "Alice Label"),
      holds("Settler", "person", "Bob Label"),
    ], "alice");

    // Negative: same authenticated actor ("alice") answers BOTH do_work and settle -> refused (stopped)!
    const { caseId: badId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: inst, facts: { shelf: "A" }, text: "Bad case" }, "alice");
    const badCase = (await h.institutions.read<InstitutionCase>("local", caseThread(badId))).record!;
    await h.cmd("institution.decide", { institutionId: inst, caseId: badId, interaction: "do_work", decision: "done", note: "did it", expectedDigest: decisionDigest(badCase, "do_work") }, "alice");
    const badAfterWork = (await h.institutions.read<InstitutionCase>("local", caseThread(badId))).record!;
    await expect(h.cmd<{ status: string; reason: string }>("institution.decide", { institutionId: inst, caseId: badId, interaction: "settle", decision: "done", note: "self settled", expectedDigest: decisionDigest(badAfterWork, "settle") }, "alice")).rejects.toThrow("You had a hand in do_work");
    // Refused before it counted: the step still waits, for somebody else.
    expect((await h.institutions.read<InstitutionCase>("local", caseThread(badId))).record!).toEqual(badAfterWork);

    // Positive: "alice" does do_work, distinct human "bob" answers settle -> done & settled!
    const { caseId: goodId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: inst, facts: { shelf: "B" }, text: "Good case" }, "alice");
    const goodCase = (await h.institutions.read<InstitutionCase>("local", caseThread(goodId))).record!;
    await h.cmd("institution.decide", { institutionId: inst, caseId: goodId, interaction: "do_work", decision: "done", note: "did it", expectedDigest: decisionDigest(goodCase, "do_work") }, "alice");
    const goodAfterWork = (await h.institutions.read<InstitutionCase>("local", caseThread(goodId))).record!;
    const goodFinal = await h.cmd<{ status: string; reason: string }>("institution.decide", { institutionId: inst, caseId: goodId, interaction: "settle", decision: "done", note: "settled by bob", expectedDigest: decisionDigest(goodAfterWork, "settle") }, "bob");
    expect(goodFinal.status).toBe("done");
    expect(goodFinal.reason).toBe("");
  });

  test("same authenticated human cannot do work in sub-team under one label and settle in parent team under another; cross-machine worker propagation refuses overlap and allows distinct", async () => {
    const h = makeMemory();
    const subManifest: Manifest = {
      ...manifest([
        step("build", "Maker", { kind: "work", resource: "widget", requires_person: true }),
        step("verify", "SubGate", { kind: "settlement", after: ["build"] }),
      ]),
      roles: [{ name: "Maker" }, { name: "SubGate" }],
      namespace: "evid1-sub",
      world_ref: "world:evid1-sub@sha256:1",
    };
    const subId = await startTeam(h, "SubTeam", subManifest, [
      holds("Maker", "person", "Eve SubLabel"),
      holds("SubGate", "program", "facts.present", "shelf"),
    ], "alice");

    const parentManifest: Manifest = {
      ...manifest([
        step("deliver", "Vendor", { kind: "work", resource: "widget" }),
        step("settle", "Boss", { kind: "settlement", after: ["deliver"], requires_person: true }),
      ]),
      roles: [{ name: "Vendor" }, { name: "Boss" }],
      namespace: "evid1-parent",
      world_ref: "world:evid1-parent@sha256:1",
    };
    const parentId = await startTeam(h, "ParentTeam", parentManifest, [
      holds("Vendor", "institution", subId),
      holds("Boss", "person", "Zed ParentLabel"),
    ], "alice");

    // Open parent case -> delegates to sub team; authenticated actor "alice" completes sub-team work as "Eve SubLabel".
    const { caseId: parentCase1 } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: parentId, facts: { shelf: "X" }, text: "Cross-team 1" }, "alice");
    const subCases1 = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: subId }, "alice")).cases;
    const subCase1Id = subCases1[0].caseId as string;
    const subRec1 = (await h.institutions.read<InstitutionCase>("local", caseThread(subCase1Id))).record!;
    await h.cmd("institution.decide", { institutionId: subId, caseId: subCase1Id, interaction: "build", decision: "done", note: "built", expectedDigest: decisionDigest(subRec1, "build") }, "alice");
    // Advance parent case to pick up sub-team result.
    await h.cmd("institution.advance", { institutionId: parentId, caseId: parentCase1 }, "alice");
    const p1 = (await h.institutions.read<InstitutionCase>("local", caseThread(parentCase1))).record!;
    // Sub-team propagated actual human actor "actor:alice" into parent step workers!
    expect(p1.steps.deliver!.workers).toContain("actor:alice");
    // Negative: "alice" tries to settle parent case under "Zed ParentLabel" -> REFUSED!
    await expect(h.cmd<{ status: string; reason: string }>("institution.decide", { institutionId: parentId, caseId: parentCase1, interaction: "settle", decision: "done", note: "ok", expectedDigest: decisionDigest(p1, "settle") }, "alice")).rejects.toThrow("You had a hand in deliver");
    expect((await h.institutions.read<InstitutionCase>("local", caseThread(parentCase1))).record!).toEqual(p1);

    // Positive: "alice" does sub-team work, distinct human "carol" settles parent case -> DONE!
    const { caseId: parentCase2 } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: parentId, facts: { shelf: "Y" }, text: "Cross-team 2" }, "alice");
    const subCases2 = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: subId }, "alice")).cases;
    const subCase2Id = subCases2.find((c) => c.caseId !== subCase1Id).caseId as string;
    const subRec2 = (await h.institutions.read<InstitutionCase>("local", caseThread(subCase2Id))).record!;
    await h.cmd("institution.decide", { institutionId: subId, caseId: subCase2Id, interaction: "build", decision: "done", note: "built2", expectedDigest: decisionDigest(subRec2, "build") }, "alice");
    await h.cmd("institution.advance", { institutionId: parentId, caseId: parentCase2 }, "alice");
    const p2 = (await h.institutions.read<InstitutionCase>("local", caseThread(parentCase2))).record!;
    const p2Settled = await h.cmd<{ status: string; reason: string }>("institution.decide", { institutionId: parentId, caseId: parentCase2, interaction: "settle", decision: "done", note: "carol ok", expectedDigest: decisionDigest(p2, "settle") }, "carol");
    expect(p2Settled.status).toBe("done");

    // Cross-machine deterministic check: remote cell returned workers including actor:alice.
    const remoteBindings: Binding[] = [holds("Vendor", "institution", "cell:far-cell"), holds("Boss", "person", "Zed")];
    const remoteOverlap = selfSettled(parentManifest, remoteBindings, {
      steps: {
        deliver: { status: "done", by: "cell:far-cell", workers: ["cell:far-cell", "person:eve", "actor:alice"] },
        settle: { status: "done", by: "alice" },
      },
    });
    expect(remoteOverlap).toContain("someone who did the work");
    const remoteDistinct = selfSettled(parentManifest, remoteBindings, {
      steps: {
        deliver: { status: "done", by: "cell:far-cell", workers: ["cell:far-cell", "person:eve", "actor:alice"] },
        settle: { status: "done", by: "carol" },
      },
    });
    expect(remoteDistinct).toBeUndefined();
    expect(whoDid(parentManifest.interactions[1]!, remoteBindings, { steps: { settle: { status: "done", by: "carol" } } })).toContain("actor:carol");
  });
});

describe("EVID-3: Proposed, allowed, done, settled, and accepted stay strictly distinct across records and views", () => {
  test("every state pair is independently representable and never conflated in mandates, overview, or case views", async () => {
    const h = makeMemory();
    const withSettle: Manifest = {
      ...manifest([
        step("work", "Clerk", { kind: "work" }),
        step("settle", "Gate", { kind: "settlement", after: ["work"] }),
      ], { policies: [{ name: "Keep full", modality: "Obligation" }] }),
      roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }],
      namespace: "evid3-settle",
      world_ref: "world:evid3-settle@sha256:1",
    };
    const withReviewAndSettle: Manifest = {
      ...manifest([
        step("work", "Clerk", { kind: "work" }),
        step("review", "Manager", { kind: "review", reviews: "work", after: ["work"], requires_person: true }),
        step("settle", "Gate", { kind: "settlement", after: ["review"] }),
      ], { policies: [{ name: "Keep full", modality: "Obligation" }] }),
      roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }],
      namespace: "evid3-review",
      world_ref: "world:evid3-review@sha256:1",
    };
    const workOnly: Manifest = {
      ...manifest([
        step("work", "Clerk", { kind: "work" }),
      ], { policies: [{ name: "Keep full", modality: "Obligation" }] }),
      roles: [{ name: "Clerk" }, { name: "Manager" }],
      namespace: "evid3-workonly",
      world_ref: "world:evid3-workonly@sha256:1",
    };
    const bindings: Binding[] = [
      holds("Clerk", "program", "facts.present", "shelf"),
      holds("Gate", "program", "facts.compare", "stock >= 0"),
      holds("Manager", "person", "Mara", "", "mara"),
    ];

    // 1. PROPOSED: unactivated institution and unactivated mandate stay proposed (not allowed/done/settled).
    const propInst = await h.cmd<{ institutionId: string; digest: string }>("institution.propose", { title: "DraftTeam", manifest: withSettle, bindings });
    expect((await h.cmd<{ institution: any }>("institution.read", { institutionId: propInst.institutionId })).institution.status).toBe("proposed");
    const activeInst = await startTeam(h, "ActiveTeam", withSettle, bindings);
    const propMandate = await h.cmd<{ mandateId: string; digest: string }>("mandate.propose", {
      institutionId: activeInst, title: "DraftDuty", direction: "Stock", serves: { kind: "policy", name: "Keep full" },
      owner: "Manager", watches: [{ kind: "event", source: "shop", type: "shelf.empty", when: null }],
      doneWhen: ["Checked"], facts: { stock: 1 }, workspaceId: "ws-1",
      limits: { open: 3, perDay: 10, tokens: 10_000, payment: 0 }, intervene: "stock < 0", endWhen: "settled >= 100", evidence: "stock >= 0", expiresAt: new Date(h.now + 7 * DAY).toISOString(),
    });
    const proposedList = (await h.cmd<{ mandates: any[] }>("mandate.list", {})).mandates.find((m) => m.mandateId === propMandate.mandateId);
    expect(proposedList).toMatchObject({ status: "proposed", completed: 0, settled: 0, stopped: 0 });

    // 2. ALLOWED WITHOUT COMPLETION: active mandate + permit granted, case still waiting (not done/settled/accepted).
    const reviewInst = await startTeam(h, "ReviewTeam", withReviewAndSettle, bindings);
    const { caseId: waitingCaseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: reviewInst, facts: { shelf: "W", stock: 1 }, text: "Waiting review" });
    const waitingView = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: reviewInst })).cases.find((c) => c.caseId === waitingCaseId);
    expect(waitingView).toMatchObject({ status: "waiting", settlement: "pending", accepted: "pending", permission: "allowed" });

    // 3. DONE WITH PENDING SETTLEMENT (external permit awaiting SEA-Forge settlement): NOT marked settled!
    await h.cmd("mandate.activate", { mandateId: propMandate.mandateId, expectedDigest: propMandate.digest });
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "ev-pending", facts: { shelf: "P", stock: 1 } });
    // Intercept: open a mandate-originated case whose external SEA-Forge accept permit has NO settlement yet.
    const { record: instRec } = await h.institutions.institution("local", activeInst);
    const { record: mRec, version: mVer } = await h.standing.mandate("local", propMandate.mandateId);
    const pendingCase: InstitutionCase = {
      schema: 1, caseId: "case-done-pending", institutionId: activeInst, revision: 1,
      facts: { shelf: "P", stock: 1 }, text: "Pending settle", doneWhen: ["Checked"], workspaceId: "ws-1",
      openedAt: h.standing.iso(), openedBy: "mara", status: "done", reason: "",
      steps: { work: { status: "done", by: "facts.present" }, settle: { status: "done", by: "facts.compare" } },
      runs: {}, origin: { kind: "mandate", id: propMandate.mandateId, chain: [] },
      permits: {
        accept: {
          held: {
            operationId: "op-cell-work-accept-1", decisionId: "env-authority_decision-1", ledgerEntry: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
            worldRef: withSettle.world_ref, at: h.standing.iso(),
            question: question("cell.work.accept", "cell:a/institution:b", "a", ["x"], h.standing.iso(), { expects: digestOfText("ok") }),
            expected: "ok", found: "ok",
          },
        },
      },
    };
    await h.institutions.write("local", caseThread(pendingCase.caseId), pendingCase, 0);
    mRec.episodes.push({ caseId: pendingCase.caseId, why: "event", at: h.standing.iso(), status: "open", tokens: 0 });
    await h.standing.keep("local", mRec, mVer);
    // Register in open work first so moved() observes the transition to done+pending.
    await h.standing.index("local", (w) => { w.open[pendingCase.caseId] = { institutionId: activeInst, status: "running", moving: true, auto: true, by: "mara", mandateId: propMandate.mandateId }; });
    await h.standing.moved(instRec, pendingCase, person("mara"));

    expect(caseSettlementState(withSettle, pendingCase)).toBe("pending");
    expect(isCaseSettled(withSettle, pendingCase)).toBe(false);
    let mAfterPending = (await h.cmd<{ mandates: any[] }>("mandate.list", {})).mandates.find((m) => m.mandateId === propMandate.mandateId);
    expect(mAfterPending.settled).toBe(0);
    expect(mAfterPending.completed).toBe(1);
    expect(mAfterPending.episodes.find((e: any) => e.caseId === pendingCase.caseId).status).toBe("done");
    const ovPending = await overview(h.standing, "local", {}, activeInst);
    const workRowPending = ovPending.work.find((w: any) => w.duty === propMandate.mandateId) as any;
    expect(workRowPending).toMatchObject({ status: "active", completed: 1, settled: 0, stopped: 0 });

    // 4. DONE WITH REJECTED SETTLEMENT: still NEVER counted as settled!
    pendingCase.permits!.accept!.held!.settlement = { status: "rejected", envelopeId: "env-settlement_packet-1", ledgerEntry: "01HZZZZZZZZZZZZZZZZZZZZZZ1" };
    await h.institutions.write("local", caseThread(pendingCase.caseId), pendingCase, 1);
    await h.standing.moved(instRec, pendingCase, person("mara"));
    expect(caseSettlementState(withSettle, pendingCase)).toBe("rejected");
    expect(isCaseSettled(withSettle, pendingCase)).toBe(false);
    const mAfterRejected = (await h.cmd<{ mandates: any[] }>("mandate.list", {})).mandates.find((m) => m.mandateId === propMandate.mandateId);
    expect(mAfterRejected.settled).toBe(0);
    expect(mAfterRejected.completed).toBe(0);
    expect(mAfterRejected.stopped).toBe(1);
    expect(mAfterRejected.episodes.find((e: any) => e.caseId === pendingCase.caseId).status).toBe("rejected");

    // 5. DONE WITHOUT SETTLEMENT STEP (work-only manifest): done != settled!
    const workOnlyInst = await startTeam(h, "WorkOnly", workOnly, [holds("Clerk", "program", "facts.present", "shelf"), holds("Manager", "person", "Mara", "", "mara")]);
    const { caseId: woCaseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: workOnlyInst, facts: { shelf: "WO" }, text: "Work only" });
    const woView = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: workOnlyInst })).cases.find((c) => c.caseId === woCaseId);
    expect(woView).toMatchObject({ status: "done", settlement: "none", accepted: "none", permission: "allowed" });

    // 6. SETTLED WITHOUT ACCEPTANCE: work + settlement step, no review/decision -> settled === "settled", accepted === "none"!
    const { caseId: settledNoAcceptId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: activeInst, facts: { shelf: "S", stock: 1 }, text: "Settled without acceptance" });
    const settledNoAcceptView = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: activeInst })).cases.find((c) => c.caseId === settledNoAcceptId);
    expect(settledNoAcceptView).toMatchObject({ status: "done", settlement: "settled", accepted: "none", permission: "allowed" });
    const ovSettled = await overview(h.standing, "local", {}, activeInst);
    const ovCase = ovSettled.cases.find((c: any) => c.id === settledNoAcceptId) as any;
    expect(ovCase).toMatchObject({ status: "done", settlement: "settled", accepted: "none", permission: "allowed" });

    // 7. ACCEPTED + SETTLED vs REJECTED REVIEW: review holds -> accepted+settled; review fails -> rejected!
    const wRec = (await h.institutions.read<InstitutionCase>("local", caseThread(waitingCaseId))).record!;
    await h.cmd("institution.decide", { institutionId: reviewInst, caseId: waitingCaseId, interaction: "review", decision: "holds", note: "verified", expectedDigest: decisionDigest(wRec, "review") }, "mara");
    const acceptedView = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: reviewInst })).cases.find((c) => c.caseId === waitingCaseId);
    expect(acceptedView).toMatchObject({ status: "done", settlement: "settled", accepted: "accepted", permission: "allowed" });
    expect(caseAcceptanceState(withReviewAndSettle, (await h.institutions.read<InstitutionCase>("local", caseThread(waitingCaseId))).record!)).toBe("accepted");
    expect(casePermissionState({ status: "proposed" }, wRec)).toBe("proposed");
  });
});

describe("EVID-4: CEP evaluation criterion commitment and independent mutation detection for criterion and observation", () => {
  test("CEP evaluation criterion binds expectations before work, and mutating criterion or observation afterwards is detected with typed codes", () => {
    const expected = "request=sha256:abc\ncase=case-evid4\nstatus=done\nsteps=look,settle\n";
    const committedAt = "2026-12-27T12:00:00.000Z";
    const criterion = buildEvaluationCriterion({
      caseId: "case-evid4",
      operation: "cell.work.accept",
      revision: 1,
      expected,
      committedAt,
    });
    expect(criterion.cep_version).toBe("1.0.0");
    expect(criterion.profile_id).toBe("godspeed.evaluation_criterion");
    expect(criterion.criterion_id).toStartWith("crit-cell-work-accept-");
    expect(criterion.expected_digest).toBe(digestOfText(expected));
    expect(criterion.required_lines).toHaveLength(4);

    const cDigest = criterionDigest(criterion);
    const q = question("cell.work.accept", "cell:shop/institution:sup", "shop", ["case-evid4"], committedAt, {
      expects: criterion.expected_digest,
      criterion_id: criterion.criterion_id,
      criterion_revision: criterion.revision,
      criterion_digest: cDigest,
    });
    const held: Held = {
      operationId: q.id,
      decisionId: `env-authority_decision-${q.id}`,
      ledgerEntry: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
      worldRef: "world:sup@sha256:1",
      at: committedAt,
      question: q,
      expected,
      criterion,
    };

    // Intact criterion passes.
    expect(verifyCriterionIntegrity(held)).toEqual({ ok: true, criterionDigest: cDigest, expectedDigest: criterion.expected_digest });

    // Mutation 1: changing CEP criterion revision afterwards is explicitly detected.
    expect(verifyCriterionIntegrity({ ...held, criterion: { ...criterion, revision: 2 } })).toMatchObject({ ok: false, code: "criterion_digest_mismatch" });

    // Mutation 2: changing CEP criterion required_lines afterwards is explicitly detected.
    expect(verifyCriterionIntegrity({ ...held, criterion: { ...criterion, required_lines: [...criterion.required_lines, "extra=1"] } })).toMatchObject({ ok: false, code: "criterion_expected_mismatch" });

    // Mutation 3: changing expected text afterwards is explicitly detected.
    expect(verifyCriterionIntegrity({ ...held, expected: `${expected}tampered=1\n` })).toMatchObject({ ok: false, code: "criterion_expected_mismatch" });

    // Mutation 4: stripping the CEP criterion after admission is explicitly detected.
    expect(verifyCriterionIntegrity({ ...held, criterion: undefined })).toMatchObject({ ok: false, code: "criterion_missing" });

    // Observation integrity verification: intact vs tampered cached row vs tampered underlying observation.
    const recorded = {
      row: {
        evidence: { evidence_id: "ev-1", direction: "supports", target_digest: "sha256:target-1", observation_id: "obs-1" },
        position: { ledger_id: "l-1", append_ordinal: 4 },
      },
      question: { question_id: "workbench-task-proof", cep_criterion: criterion },
    };
    expect(verifyObservationIntegrity(recorded, structuredClone(recorded), "sha256:target-1")).toEqual({ ok: true });

    // Tampered cached observation direction -> detected.
    const tamperedCached = structuredClone(recorded);
    tamperedCached.row.evidence.direction = "contradicts";
    expect(verifyObservationIntegrity(recorded, tamperedCached, "sha256:target-1")).toMatchObject({ ok: false, code: "observation_tampered" });

    // Tampered underlying observation target_digest -> detected even if cached copy is re-synced to tampered row.
    const tamperedUnderlying = structuredClone(recorded);
    tamperedUnderlying.row.evidence.target_digest = "sha256:forged-target";
    expect(verifyObservationIntegrity(tamperedUnderlying, structuredClone(tamperedUnderlying), "sha256:target-1")).toMatchObject({ ok: false, code: "observation_target_mismatch" });

    // Missing underlying observation -> detected.
    expect(verifyObservationIntegrity(null, recorded, "sha256:target-1")).toMatchObject({ ok: false, code: "observation_missing" });
  });

  test("PR #141 review regressions: actorId case sensitivity, unassigned step attribution, superseded/pending permits, and refused send permission", () => {
    const manifest = readManifest({
      schema_version: "domainforge-institution/v1",
      namespace: "regressions",
      world_ref: "world:regressions@sha256:0",
      roles: [{ name: "Worker" }, { name: "Settler" }],
      gaps: [],
      policies: [],
      interactions: [
        { id: "do-work", semantic_ref: "r::work", performed_by: "Worker", kind: "work", after: [], reviews: null, when: "flag = yes", requires_person: false, evidence: null },
        { id: "settle-work", semantic_ref: "r::settle", performed_by: "Settler", kind: "settlement", after: ["do-work"], reviews: null, when: null, requires_person: true, evidence: null },
      ],
    });

    // 1. Opaque authenticated actorIds preserve case: "Alice" and "alice" are distinct identities.
    const distinctCaseBindings = readBindings([
      { role: "Worker", substrate: "person", participant: "Alice Upper", actorId: "Alice" },
      { role: "Settler", substrate: "person", participant: "Alice Lower", actorId: "alice" },
    ], manifest);
    expect(compilePlan(manifest, distinctCaseBindings).blockers).toEqual([]);
    expect(whoDid(manifest.interactions[0]!, distinctCaseBindings, { steps: { "do-work": { status: "done", by: "Alice" } } })).toContain("actor:Alice");
    expect(whoDid(manifest.interactions[1]!, distinctCaseBindings, { steps: { "settle-work": { status: "done", by: "alice" } } })).toContain("actor:alice");
    expect(apart(manifest, {
      steps: {
        "do-work": { status: "done", by: "Alice" },
        "settle-work": { status: "done", by: "alice" },
      },
    }, distinctCaseBindings)).toEqual(["settle-work from do-work"]);

    // 2. Human completing a conditional step under an unassigned role is attributed and blocked from settling.
    const unassignedWorkBindings = readBindings([
      { role: "Worker", substrate: "unassigned", participant: "" },
      { role: "Settler", substrate: "person", participant: "Sam", actorId: "user-Sam" },
    ], manifest);
    const unassignedCase = {
      steps: {
        "do-work": { status: "done" as const, by: "user-Sam", forced: true },
        "settle-work": { status: "done" as const, by: "user-Sam" },
      },
    };
    expect(whoDid(manifest.interactions[0]!, unassignedWorkBindings, unassignedCase)).toContain("actor:user-Sam");
    expect(apart(manifest, unassignedCase, unassignedWorkBindings)).toEqual([]);

    // 3. Superseded earlier rejected send permit does not poison a settled retry on try 2.
    const retried = {
      status: "done" as const,
      runs: { "0": { try: 2 } },
      steps: { "do-work": { status: "done" as const }, "settle-work": { status: "done" as const } },
      permits: {
        "send:0:1": { held: { ledgerEntry: "le-1", settlement: { status: "rejected" as const, why: "first try refused", at: "2026-12-28T00:00:00Z" } } as never },
        "send:0:2": { held: { ledgerEntry: "le-2", expected: "x", settlement: { status: "settled" as const, at: "2026-12-28T00:01:00Z" } } as never },
      },
    };
    expect(caseSettlementState(manifest, retried)).toBe("settled");

    // 4. Settled accept permit does NOT bypass an unsettled current send permit.
    const acceptSettledSendPending = {
      status: "done" as const,
      runs: { "0": { try: 1 } },
      steps: { "do-work": { status: "done" as const }, "settle-work": { status: "done" as const } },
      permits: {
        accept: { held: { ledgerEntry: "le-acc", expected: "a", settlement: { status: "settled" as const, at: "2026-12-28T00:00:00Z" } } as never },
        "send:0:1": { held: { ledgerEntry: "le-send", expected: "s" } as never },
      },
    };
    expect(caseSettlementState(manifest, acceptSettledSendPending)).toBe("pending");

    // 5. Refused send permit classifies permission as "refused" even on an active institution with another held ledgerEntry.
    expect(casePermissionState({ status: "active" }, {
      runs: { "0": { try: 1 } },
      permits: {
        accept: { held: { ledgerEntry: "le-acc" } as never },
        "send:0:1": { refused: "denied by authority" },
      },
    })).toBe("refused");
  });

  test("regression coverage for PR #141 review findings", async () => {
    // 1. Malformed required_lines returns typed criterion failure instead of throwing TypeError.
    const expected = "result=pass\n";
    const validCrit = buildEvaluationCriterion({
      caseId: "case-reg",
      operation: "cell.work.send",
      revision: 1,
      expected,
      committedAt: "2026-12-27T12:00:00.000Z",
    });
    const q = question("cell.work.send", "cell:b", "cell:a", ["reg"], "2026-12-27T12:00:00.000Z", {
      expects: validCrit.expected_digest,
      criterion_id: validCrit.criterion_id,
      criterion_revision: validCrit.revision,
      criterion_digest: criterionDigest(validCrit),
    });
    for (const bad of [undefined, null, "not-an-array", [123]]) {
      const res = verifyCriterionIntegrity({
        question: q,
        expected,
        criterion: { ...validCrit, required_lines: bad as never },
      });
      expect(res).toMatchObject({ ok: false, code: "criterion_claim_mismatch" });
    }

    // 2. ObservationMissingError is distinct from generic CLI/transport errors.
    const missingErr = new ObservationMissingError("ev-missing");
    expect(missingErr).toBeInstanceOf(ObservationMissingError);
    expect(missingErr.message).toContain("ev-missing");

    // 3. A -> B -> A return-to-origin cell-qualified operator matches local operator on origin cell A, not cell B.
    const m: Manifest = {
      ...manifest([
        step("work", "Vendor", { kind: "work" }),
        step("settle", "Boss", { kind: "settlement", after: ["work"], requires_person: true }),
      ]),
      roles: [{ name: "Vendor" }, { name: "Boss" }],
      namespace: "evid-reg",
    };
    const bindings: Binding[] = [holds("Vendor", "institution", "cell:cell-b"), { ...holds("Boss", "person", "Operator"), actorId: "operator" }];
    const originLoop = selfSettledDetail(m, bindings, {
      steps: {
        work: { status: "done", by: "cell:cell-b", workers: ["cell:cell-a/actor:operator"] },
        settle: { status: "done", by: "operator" },
      },
    }, "cell-a");
    expect(originLoop?.stepId).toBe("settle");
    expect(originLoop?.reason).toContain("someone who did the work");
    expect(selfSettled(m, bindings, {
      steps: {
        work: { status: "done", by: "cell:cell-b", workers: ["cell:cell-b/actor:operator"] },
        settle: { status: "done", by: "operator" },
      },
    }, "cell-a")).toBeUndefined();

    // 4. Terminal "done" episodes (not awaiting settlement) are pruned past KEEP_EPISODES, while awaitingSettlement episodes are kept.
    const h = makeMemory();
    const counted = (h.standing as unknown as { counted: (m: Record<string, unknown>, ep: Record<string, unknown>) => void }).counted.bind(h.standing);
    const fakeMandate: { paid?: number; episodes: Record<string, unknown>[] } = { episodes: [] };
    for (let i = 0; i < 60; i++) {
      counted(fakeMandate, { caseId: `done-${i}`, why: "work", at: "2026-12-27T00:00:00.000Z", status: "done", tokens: 0 });
    }
    expect(fakeMandate.episodes.length).toBe(50);
    const withPending: { paid?: number; episodes: Record<string, unknown>[] } = {
      episodes: Array.from({ length: 55 }, (_, i) => ({ caseId: `pend-${i}`, why: "work", at: "2026-12-27T00:00:00.000Z", status: "done", awaitingSettlement: true, tokens: 0 })),
    };
    counted(withPending, { caseId: "pend-55", why: "work", at: "2026-12-27T00:00:00.000Z", status: "done", awaitingSettlement: true, tokens: 0 });
    expect(withPending.episodes.length).toBe(56);

    // 5. Answer-stage authority refusal persisted on step slot classifies permission as "refused".
    expect(casePermissionState({ status: "active" }, {
      runs: { "0": { try: 1 } },
      permits: {
        accept: { held: { ledgerEntry: "le-acc" } as never },
        "step:1": { held: { ledgerEntry: "le-step" } as never, refused: "revoked on answer" },
      },
    })).toBe("refused");

    // 6. Refused self-settlement marks the offending settlement step failed so advanceCall resets it for a distinct human.
    const localM: Manifest = {
      ...manifest([
        step("do-work", "Worker", { kind: "work", requires_person: true }),
        step("settle-work", "Settler", { kind: "settlement", after: ["do-work"], requires_person: true }),
      ]),
      roles: [{ name: "Worker" }, { name: "Settler" }],
      namespace: "evid-retry",
    };
    const localId = await startTeam(h, "Retry Team", localM, [
      { ...holds("Worker", "person", "Alice"), actorId: "alice" },
      { ...holds("Settler", "person", "Bob"), actorId: "bob" },
    ]);
    // Open case and put alice on both steps via direct case record update (simulating propagated/aliased self-settlement refusal).
    const opened = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: localId, text: "retry check", facts: {} }, "mara");
    const cGot = await h.institutions.read<InstitutionCase>("local", caseThread(opened.caseId));
    const cRec = cGot.record!;
    cRec.status = "running";
    cRec.steps["do-work"] = { status: "done", by: "alice", workers: ["actor:alice"] };
    cRec.steps["settle-work"] = { status: "done", by: "alice", workers: ["actor:alice"] };
    await h.institutions.write("local", caseThread(opened.caseId), cRec, cGot.version);
    const stopped = await h.cmd<{ status: string; reason: string }>("institution.advance", { institutionId: localId, caseId: opened.caseId }, "mara");
    // Nothing stood in the way before: this is the rule at the end, which has the last word whatever was asked earlier.
    expect(stopped).toMatchObject({ status: "stopped", reason: "settle-work was made by someone who did the work, so the case cannot be settled" });
    const afterStop = (await h.institutions.read<InstitutionCase>("local", caseThread(opened.caseId))).record!;
    expect(afterStop.steps["settle-work"]?.status).toBe("failed");
    const retried = await h.cmd<{ status: string }>("institution.advance", { institutionId: localId, caseId: opened.caseId }, "mara");
    expect(retried.status).toBe("waiting");
    const waitingCase = (await h.institutions.read<InstitutionCase>("local", caseThread(opened.caseId))).record!;
    expect(waitingCase.steps["settle-work"]?.status).toBe("waiting");
    const settled = await h.cmd<{ status: string }>("institution.decide", {
      institutionId: localId,
      caseId: opened.caseId,
      interaction: "settle-work",
      decision: "done",
      note: "bob checked",
      expectedDigest: decisionDigest(waitingCase, "settle-work"),
    }, "bob");
    expect(settled.status).toBe("done");

    // 7. Rebinding a completed human work step's role to a program with openCases: "move" preserves human attribution.
    const rebindM: Manifest = {
      ...manifest([
        step("do-work", "Worker", { kind: "work" }),
        step("settle-work", "Settler", { kind: "settlement", after: ["do-work"], requires_person: true }),
      ]),
      roles: [{ name: "Worker" }, { name: "Settler" }],
      namespace: "evid-rebind-attr",
    };
    const rebindId = await startTeam(h, "Rebind Team", rebindM, [
      { ...holds("Worker", "person", "Alice"), actorId: "alice" },
      { ...holds("Settler", "person", "Bob"), actorId: "bob" },
    ]);
    const rbCase = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: rebindId, text: "rebind attr", facts: {} }, "mara");
    const rbWaiting = (await h.institutions.read<InstitutionCase>("local", caseThread(rbCase.caseId))).record!;
    await h.cmd("institution.decide", {
      institutionId: rebindId,
      caseId: rbCase.caseId,
      interaction: "do-work",
      decision: "done",
      note: "alice did work",
      expectedDigest: decisionDigest(rbWaiting, "do-work"),
    }, "alice");
    const rbInst = (await h.institutions.institution("local", rebindId)).record;
    await h.cmd("institution.rebind", {
      institutionId: rebindId,
      expectedRevision: rbInst.revision,
      role: "Worker",
      binding: holds("Worker", "program", "facts.present", "x"),
      openCases: "move",
    }, "mara");
    const rbInst2 = (await h.institutions.institution("local", rebindId)).record;
    await h.cmd("institution.rebind", {
      institutionId: rebindId,
      expectedRevision: rbInst2.revision,
      role: "Settler",
      binding: { ...holds("Settler", "person", "Alice"), actorId: "alice" },
      openCases: "move",
    }, "mara");
    const rbAfterRebind = (await h.institutions.read<InstitutionCase>("local", caseThread(rbCase.caseId))).record!;
    // Alice is not even asked: what she did stays hers under the old role.
    expect(rbAfterRebind).toMatchObject({ status: "stopped", another: true, reason: expect.stringContaining("settle-work needs somebody else: Alice had a hand in do-work") });
    expect(rbAfterRebind.steps["settle-work"]).toEqual({ status: "pending" });
  });
});

describe("Who may do a step is asked before the work is given out (#185)", () => {
  const roles = (...names: string[]) => ({ roles: names.map((name) => ({ name })) });
  const supply: Manifest = { ...manifest([step("make", "Maker", { resource: "widget" }), step("verify", "Verifier", { after: ["make"] }), step("gate", "Gate", { kind: "settlement", after: ["verify"] })]), ...roles("Maker", "Verifier", "Gate"), namespace: "elig-supply" };
  const shop: Manifest = { ...manifest([step("deliver", "Supplier"), step("release", "Manager", { kind: "settlement", after: ["deliver"] })]), ...roles("Supplier", "Manager"), namespace: "elig-shop" };
  const teams = async (h: ReturnType<typeof makeMemory>, verifier: string) => {
    const supplier = await startTeam(h, "Supplier", supply, [holds("Maker", "program", "facts.present", "shelf"), { ...holds("Verifier", "person", verifier), actorId: verifier.toLowerCase() }, holds("Gate", "program", "facts.compare", "size >= 0")]);
    return { supplier, shop: await startTeam(h, "Shop", shop, [holds("Supplier", "institution", supplier), { ...holds("Manager", "person", "Sam"), actorId: "sam" }]) };
  };
  const open = (h: ReturnType<typeof makeMemory>, institutionId: string) => h.cmd<{ caseId: string }>("institution.open_case", { institutionId, text: "Fill shelf A", facts: { shelf: "A", size: 1 } }, "mara");
  const read = async (h: ReturnType<typeof makeMemory>, caseId: string) => h.institutions.read<InstitutionCase>("local", caseThread(caseId));

  test("a step that a person approved to leave out keeps nobody away", async () => {
    const h = makeMemory(), t = await teams(h, "Sam");
    const first = await open(h, t.shop);
    expect((await read(h, first.caseId)).record).toMatchObject({ status: "stopped", another: true });
    await h.institutions.reshape("local", t.supplier, { without: ["verify"], always: [] }, { tenant: "local", actor: { id: "mara" } } as unknown as HandlerContext);
    const second = await open(h, t.shop);
    expect((await read(h, second.caseId)).record).toMatchObject({ status: expect.stringMatching(/running|waiting/), steps: { deliver: { status: expect.stringMatching(/working|done/) } } });
  });

  test("work that had begun before a restart is found again, whoever holds the role for new cases by now", async () => {
    const h = makeMemory(), t = await teams(h, "Kim"), { caseId } = await open(h, t.shop);
    const was = await read(h, caseId), childId = was.record!.runs["0"]!.childId!;
    expect(childId).toBeDefined();
    // Stopped after the other team had opened its case, and before this one had written that down.
    const { childId: _lost, ...run } = was.record!.runs["0"]!;
    await h.institutions.write("local", caseThread(caseId), { ...was.record!, runs: { "0": run } }, was.version);
    await h.cmd("institution.rebind", { institutionId: t.supplier, expectedRevision: 1, role: "Verifier", binding: { ...holds("Verifier", "person", "Sam"), actorId: "sam" } }, "mara");
    await h.cmd("institution.advance", { institutionId: t.shop, caseId }, "mara");
    const now = (await read(h, caseId)).record!;
    expect([now.status === "stopped", now.runs["0"]!.childId]).toEqual([false, childId]);
  });

  const rebind = (h: ReturnType<typeof makeMemory>, institutionId: string, role: string, who: string, more: Record<string, unknown> = {}) => h.cmd("institution.rebind", { institutionId, expectedRevision: 1, role, binding: { ...holds(role, "person", who), actorId: who.toLowerCase() }, ...more }, "mara");

  test("a case that stopped goes on with whoever is named afterwards, and other open cases keep who they had", async () => {
    const h = makeMemory(), t = await teams(h, "Sam"), { caseId } = await open(h, t.shop);
    expect((await read(h, caseId)).record).toMatchObject({ status: "stopped", another: true, revision: 1 });
    // Nobody else is named yet, so it stops once more and nothing is lost.
    await h.cmd("institution.advance", { institutionId: t.shop, caseId }, "mara");
    expect((await read(h, caseId)).record).toMatchObject({ status: "stopped", another: true, revision: 1 });
    await rebind(h, t.shop, "Manager", "Kim");
    await h.cmd("institution.advance", { institutionId: t.shop, caseId }, "mara");
    const now = (await read(h, caseId)).record!;
    expect(now).toMatchObject({ revision: 2, steps: { deliver: { status: "working" } } });
    expect([now.status === "stopped", now.another]).toEqual([false, undefined]);
    // Stopped over something else: trying it again is no reason to change its people.
    const other = await read(h, caseId);
    await h.institutions.write("local", caseThread(caseId), { ...other.record!, status: "stopped", reason: "A check failed" }, other.version);
    await h.cmd("institution.rebind", { institutionId: t.shop, expectedRevision: 2, role: "Manager", binding: { ...holds("Manager", "person", "Lee"), actorId: "lee" } }, "mara");
    await h.cmd("institution.advance", { institutionId: t.shop, caseId }, "mara");
    expect((await read(h, caseId)).record!.revision).toBe(2);
  });

  test("the same in the team that was asked, for work that had begun there", async () => {
    const h = makeMemory(), t = await teams(h, "Kim"), { caseId } = await open(h, t.shop), childId = (await read(h, caseId)).record!.runs["0"]!.childId!, child = await read(h, childId);
    const c = child.record!;
    await h.institutions.write("local", caseThread(childId), { ...c, status: "stopped", another: true, reason: "verify was not given to Kim", steps: { ...c.steps, verify: { status: "pending" } }, runs: { "0": c.runs["0"]! } }, child.version);
    await rebind(h, t.supplier, "Verifier", "Lee");
    await h.cmd("institution.advance", { institutionId: t.supplier, caseId: childId }, "mara");
    expect((await read(h, childId)).record).toMatchObject({ status: "waiting", revision: 2, steps: { make: { status: "done" } } });
    await h.cmd("institution.decide", { institutionId: t.supplier, caseId: childId, interaction: "verify", decision: "done", expectedDigest: decisionDigest((await read(h, childId)).record!, "verify") }, "lee");
    expect((await read(h, childId)).record).toMatchObject({ status: "done" });
  });

  test("a question from an Expert at work is not work on what lies above its case", async () => {
    const h = makeMemory(), t = await teams(h, "Kim"), { caseId } = await open(h, t.shop), above = (step: string) => (h.institutions as unknown as { lineage(tenant: string, c: unknown): Promise<unknown[]> }).lineage("local", { origin: { kind: "institution", id: caseId, step } });
    expect([(await above("deliver")).length, (await above("assignment-1")).length]).toEqual([1, 0]);
  });

  test("only who does what has not begun may change: work, who did it and the way the team works stay", async () => {
    const held = [holds("Maker", "program", "facts.present", "shelf"), { ...holds("Verifier", "person", "Kim"), actorId: "kim" }, holds("Gate", "program", "facts.compare", "size >= 0")];
    const begin = async () => {
      const h = makeMemory(), id = await startTeam(h, "Supplier", supply, held), { caseId } = await open(h, id), at = await read(h, caseId), c = at.record!;
      expect(c.steps).toMatchObject({ make: { status: "done" }, verify: { status: "waiting" }, gate: { status: "pending" } });
      await h.institutions.write("local", caseThread(caseId), { ...c, status: "stopped", another: true, reason: "gate needs somebody else" }, at.version);
      return { h, id, caseId, again: async () => { await h.cmd("institution.advance", { institutionId: id, caseId }, "mara"); return (await read(h, caseId)).record!; } };
    };
    // Who made it is on record by who held the role then. That may not become somebody else.
    const made = await begin();
    await rebind(made.h, made.id, "Maker", "Lee");
    expect(await made.again()).toMatchObject({ revision: 1, steps: { make: { status: "done" }, verify: { status: "waiting" } } });
    // What waits for Kim is neither called back nor given out again.
    const waits = await begin(), before = (await read(waits.h, waits.caseId)).record!.runs;
    await rebind(waits.h, waits.id, "Verifier", "Lee");
    const still = await waits.again();
    expect([still.revision, still.runs]).toEqual([1, before]);
    // What has not begun may go to somebody else, and the rest stays as it is.
    const later = await begin(), had = (await read(later.h, later.caseId)).record!;
    await rebind(later.h, later.id, "Gate", "Lee");
    const on = await later.again();
    expect([on.revision, on.runs, on.steps.make]).toEqual([2, had.runs, { ...had.steps.make!, did: ["facts.present"] }] as unknown as [number, typeof on.runs, typeof on.steps.make]); // With who did it kept
    // A step that a person approved to leave out since is not left out of a case that had begun.
    const less = await begin();
    await less.h.institutions.reshape("local", less.id, { without: ["verify"], always: [] }, { tenant: "local", actor: { id: "mara" } } as unknown as HandlerContext);
    expect(await less.again()).toMatchObject({ revision: 1, steps: { verify: { status: "waiting" } } });
  });

  test("a case that has to keep who it began with says why", async () => {
    const h = makeMemory(), t = await teams(h, "Sam"), { caseId } = await open(h, t.shop), at = await read(h, caseId);
    await h.institutions.write("local", caseThread(caseId), { ...at.record!, permits: { accept: {} } } as InstitutionCase, at.version);
    await rebind(h, t.shop, "Manager", "Kim");
    for (let n = 0; n < 2; n++) await h.cmd("institution.advance", { institutionId: t.shop, caseId }, "mara");
    const { status, revision, reason } = (await read(h, caseId)).record!;
    expect([status, revision, reason.match(/This case keeps who it began with, because it was accepted from another machine/g)?.length]).toEqual(["stopped", 1, 1]);
    // Once the clash is gone on the other side it goes on, with the people it has.
    await rebind(h, t.supplier, "Verifier", "Lee");
    await h.cmd("institution.advance", { institutionId: t.shop, caseId }, "mara");
    expect((await read(h, caseId)).record).toMatchObject({ revision: 1, steps: { deliver: { status: "working" } } });
  });
});

describe("Who did a finished step stays who they were when a case goes to other holders (#187)", () => {
  const model: Manifest = { ...manifest([step("work", "Worker"), step("check", "Checker", { kind: "review", reviews: "work", after: ["work"] }), step("settle", "Settler", { kind: "settlement", after: ["check"] })]), roles: [{ name: "Worker" }, { name: "Checker" }, { name: "Settler" }], namespace: "stays" };
  const person = (role: string, who: string) => ({ ...holds(role, "person", who), actorId: who.toLowerCase() });
  const shelf = (role: string) => holds(role, "program", "facts.present", "shelf");
  const begin = async (worker: Binding) => {
    const h = makeMemory(), id = await startTeam(h, "Team", model, [worker, person("Checker", "Cy"), person("Settler", "Sam")]), { caseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: id, text: "Fill shelf A", facts: { shelf: "A" } });
    let revision = 1;
    const now = async () => (await h.institutions.read<InstitutionCase>("local", caseThread(caseId))).record!;
    return {
      h, caseId, now, move: async (binding: Binding) => { await h.cmd("institution.rebind", { institutionId: id, expectedRevision: revision, role: binding.role, binding, openCases: "move" }); revision++; },
      decide: async (interaction: string, who: string) => h.cmd("institution.decide", { institutionId: id, caseId, interaction, decision: (await now()).steps[interaction]!.verdict === undefined && interaction === "check" ? "holds" : "done", expectedDigest: decisionDigest(await now(), interaction) }, who),
    };
  };

  test("a program cannot check its own work after the role that did it went to somebody else", async () => {
    const t = await begin(shelf("Worker"));
    expect((await t.now()).steps.work).toMatchObject({ status: "done" });
    await t.move(person("Worker", "Lee"));
    await t.move(shelf("Checker"));
    const end = await t.now();
    expect(end).toMatchObject({ status: "stopped", reason: expect.stringContaining("check") });
    expect(end.steps.check!.status).not.toBe("done");
  });

  test("neither can a person, and who took over without doing it is free to check", async () => {
    const t = await begin(person("Worker", "Ana"));
    await t.decide("work", "ana");
    await t.move(person("Worker", "Lee"));
    expect((await t.now()).steps.work!.did).toContain("actor:ana");
    await t.move(person("Worker", "Kim"));
    expect((await t.now()).steps.work!.did).not.toContain("actor:lee");
    await t.move(person("Checker", "Lee"));
    expect(await t.now()).toMatchObject({ status: "waiting", steps: { check: { status: "waiting" } } });
    await t.decide("check", "lee"); await t.decide("settle", "sam");
    expect(await t.now()).toMatchObject({ status: "done" });
    // The one who did it is refused, though the role has been somebody else's for long.
    const own = await begin(person("Worker", "Ana"));
    await own.decide("work", "ana");
    await own.move(person("Worker", "Lee"));
    await own.move(person("Checker", "Ana"));
    expect(await own.now()).toMatchObject({ status: "stopped", another: true, reason: expect.stringContaining("Ana had a hand in work") });
  });

  test("a case that had moved before this was kept is read from the holders of that time", async () => {
    const t = await begin(shelf("Worker"));
    t.h.now += 60_000;
    await t.move(person("Worker", "Lee"));
    t.h.now += 60_000;
    await t.move(person("Worker", "Kim"));
    // As an earlier version left it.
    const at = await t.h.institutions.read<InstitutionCase>("local", caseThread(t.caseId)), { did: _none, ...work } = at.record!.steps.work!;
    await t.h.institutions.write("local", caseThread(t.caseId), { ...at.record!, steps: { ...at.record!.steps, work } }, at.version);
    t.h.now += 60_000;
    await t.move(shelf("Worker"));
    expect((await t.now()).steps.work!.did).toEqual(whoDid(model.interactions[0]!, [shelf("Worker")], { steps: {} }));
  });

  test("what was kept is read under the name this machine has now", () => {
    const kept = { steps: { work: { status: "done" as const, did: ["actor:operator"] } } }, i = model.interactions[0]!;
    expect(whoDid(i, [], kept, "here")).toEqual(whoDid(i, [{ ...holds("Worker", "person", "x") }], { steps: { work: { status: "done", by: "operator" } } }, "here").filter((w) => w.includes("operator")));
  });

  test("the same after a stopped case took on other people by itself, whatever the role went through for new cases", async () => {
    const m: Manifest = { ...manifest([step("prep", "Preparer"), step("work", "Worker", { after: ["prep"] }), step("audit", "Auditor", { kind: "review", reviews: "prep", after: ["work"] }), step("check", "Checker", { kind: "review", reviews: "work", after: ["audit"] }), step("settle", "Settler", { kind: "settlement", after: ["check"] })]), roles: ["Preparer", "Worker", "Auditor", "Checker", "Settler"].map((name) => ({ name })), namespace: "stays-too" };
    const h = makeMemory(), id = await startTeam(h, "Team", m, [person("Preparer", "Bo"), shelf("Worker"), { ...holds("Auditor", "person", "Ada"), actorId: "ada" }, person("Checker", "Cy"), person("Settler", "Sam")]);
    const { caseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: id, text: "Fill shelf A", facts: { shelf: "A" } });
    const now = async () => (await h.institutions.read<InstitutionCase>("local", caseThread(caseId))).record!;
    let revision = 1;
    const name = async (binding: Binding, more: Record<string, unknown> = {}) => { h.now += 60_000; await h.cmd("institution.rebind", { institutionId: id, expectedRevision: revision++, role: binding.role, binding, ...more }); };
    const decide = async (interaction: string, decision: string, who: string) => h.cmd("institution.decide", { institutionId: id, caseId, interaction, decision, expectedDigest: decisionDigest(await now(), interaction) }, who);
    await name(person("Worker", "Lee"));
    h.now += 60_000; await decide("prep", "done", "bo");
    // It stops before the audit, which needs somebody else.
    const at = await h.institutions.read<InstitutionCase>("local", caseThread(caseId)), { "2": _given, ...runs } = at.record!.runs;
    await h.institutions.write("local", caseThread(caseId), { ...at.record!, status: "stopped", another: true, reason: "audit needs somebody else", steps: { ...at.record!.steps, audit: { status: "pending" } }, runs }, at.version);
    await name(shelf("Worker")); await name(person("Auditor", "Eve"));
    await h.cmd("institution.advance", { institutionId: id, caseId });
    expect(await now()).toMatchObject({ revision: 4, steps: { work: { status: "done" }, audit: { status: "waiting" } } });
    await decide("audit", "holds", "eve");
    await name(person("Worker", "Kim")); await name(shelf("Checker"), { openCases: "move" });
    expect((await now()).steps.work!.did).toEqual(whoDid(m.interactions[1]!, [shelf("Worker")], { steps: {} }));
    expect(await now()).toMatchObject({ status: "stopped", reason: expect.stringContaining("had a hand in work") });
  });

  test("a case gets other people in one place only, which keeps who did what first", async () => {
    const files = (await Array.fromAsync(new Bun.Glob("src/**/*.{ts,tsx}").scan("."))), set: string[] = [];
    for (const f of files) for (const line of (await Bun.file(f).text()).split("\n")) if (/\b(c|cases?|got\.record|rec)!?\.revision\s*=[^=]/.test(line)) set.push(`${f}: ${line.trim()}`);
    expect(set).toEqual(["src/institutions/service.ts: c.revision = record.revision;"]);
  });
});

describe("EVID-3: a check done by another team counts when somebody there says that it holds, not when they are finished", () => {
  const asked = (gated: boolean): Manifest => ({ ...manifest([step("look", "Looker"), ...(gated ? [step("accept", "Lead", { kind: "settlement" as const, after: ["look"] })] : [])]), roles: [{ name: "Looker" }, ...(gated ? [{ name: "Lead" }] : [])], namespace: `looks-${gated}` });
  const model: Manifest = { ...manifest([step("work", "Worker"), step("check", "Checker", { kind: "review", reviews: "work", after: ["work"] }), step("settle", "Settler", { kind: "settlement", after: ["check"] })]), roles: [{ name: "Worker" }, { name: "Checker" }, { name: "Settler" }], namespace: "asks-check" };
  for (const gated of [false, true]) test(gated ? "settled there: it holds" : "nobody there can say so: it is not even asked", async () => {
    const h = makeMemory(), person = (role: string, who: string) => ({ ...holds(role, "person", who), actorId: who.toLowerCase() });
    const there = await startTeam(h, "Looks", asked(gated), [holds("Looker", "program", "facts.compare", "size >= 0"), ...(gated ? [person("Lead", "Kim")] : [])]);
    const here = await startTeam(h, "Asks", model, [holds("Worker", "program", "facts.present", "shelf"), holds("Checker", "institution", there), person("Settler", "Sam")]);
    const { caseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: here, text: "Fill shelf A", facts: { shelf: "A", size: 1 } });
    const now = async (id = caseId) => (await h.institutions.read<InstitutionCase>("local", caseThread(id))).record!;
    if (gated) { const childId = (await now()).runs["1"]!.childId!; await h.cmd("institution.decide", { institutionId: there, caseId: childId, interaction: "accept", decision: "done", expectedDigest: decisionDigest(await now(childId), "accept") }, "kim"); await h.cmd("institution.advance", { institutionId: here, caseId }); }
    expect((await now()).steps.check).toMatchObject(gated ? { status: "done", verdict: "holds" } : { status: "failed", note: expect.stringContaining("no step there checks or settles anything") });
    expect((await now()).status).toBe(gated ? "waiting" : "stopped");
  });

  test("what a team says about its case: finished is one thing, that it holds another; and a settlement is handed on no more easily than a check", async () => {
    const h = makeMemory(), said = async (gated: boolean) => {
      const id = await startTeam(h, `Says ${gated}`, { ...asked(gated), namespace: `says-${gated}` }, [holds("Looker", "program", "facts.present", "shelf"), ...(gated ? [holds("Lead", "program", "facts.compare", "size >= 0")] : [])]);
      const { caseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: id, text: "Look", facts: { shelf: "A", size: 1 } }), { record } = await h.institutions.read<InstitutionCase>("local", caseThread(caseId));
      return { id, answer: await h.institutions.returned("local", record!) };
    };
    const only = await said(false), settledThere = await said(true);
    expect([only.answer.status, only.answer.holds, settledThere.answer.status, settledThere.answer.holds]).toEqual(["done", undefined, "done", true]);
    const gives: Manifest = { ...manifest([step("work", "Worker"), step("settle", "Settler", { kind: "settlement", after: ["work"] })]), roles: [{ name: "Worker" }, { name: "Settler" }], namespace: "gives-settling" };
    const here = await startTeam(h, "Gives", gives, [{ ...holds("Worker", "person", "Ana"), actorId: "ana" }, holds("Settler", "institution", only.id)]), { caseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: here, text: "Do", facts: { shelf: "A" } }), now = async () => (await h.institutions.read<InstitutionCase>("local", caseThread(caseId))).record!;
    await h.cmd("institution.decide", { institutionId: here, caseId, interaction: "work", decision: "done", expectedDigest: decisionDigest(await now(), "work") }, "ana");
    expect(await now()).toMatchObject({ status: "stopped", steps: { settle: { status: "failed" } } });
  });
});

test("ORCH-3: who led a case cannot decide in it after handing the lead on themselves", async () => {
  const h = makeMemory(), m: Manifest = { ...manifest([step("work", "Lead"), step("settle", "Gate", { kind: "settlement", after: ["work"] })]), roles: [{ name: "Lead" }, { name: "Gate" }], namespace: "led" };
  const id = await startTeam(h, "Led", m, [{ ...holds("Lead", "person", "Ana"), actorId: "ana" }, holds("Gate", "program", "facts.present", "shelf")], "ana"), { caseId } = await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: id, text: "Do", facts: { shelf: "A" } });
  await h.cmd("institution.rebind", { institutionId: id, expectedRevision: 1, role: "Lead", binding: holds("Lead", "person", "Kim"), openCases: "move" }, "ana");
  const expectedDigest = decisionDigest((await h.institutions.read<InstitutionCase>("local", caseThread(caseId))).record!, "work"), say = (who: string) => h.cmd("institution.decide", { institutionId: id, caseId, interaction: "work", decision: "done", expectedDigest }, who);
  await expect(say("ana")).rejects.toThrow("not authorized");
  await say("kim");
});
