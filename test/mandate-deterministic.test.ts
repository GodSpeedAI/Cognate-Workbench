// Service-free deterministic tests for standing responsibilities (#323: MAND-1, MAND-2, MAND-4, MAND-7, MAND-8, MAND-9).
// Uses the real InstitutionsService, StandingWork, and Changes classes over a pure in-memory store with an injectable clock.
// Zero HTTP servers, zero PostgreSQL/SQLite, zero external binaries.
import { describe, expect, test } from "bun:test";
import { wider } from "../src/institutions/changes.ts";
import { ENVELOPE, holdKey, mandateEvidenceMet, type Mandate, type Terms } from "../src/institutions/mandates.ts";
import { decisionDigest } from "../src/institutions/service.ts";
import { caseThread, institutionThread, mandateThread } from "../src/institutions/store.ts";
import { settlementTold } from "../src/institutions/authority.ts";
import type { Binding, InstitutionCase, Manifest } from "../src/institutions/types.ts";
import { BASE_TIME, DAY, inMemoryApp, makeInMemoryInstitutions } from "./in-memory-institutions.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { shop } from "./conflict-classes.ts";
import { go, machineHeld, start } from "./standing-helpers.ts";

const shopManifest = (namespace: string, more: Partial<Manifest> = {}): Manifest => ({
  ...manifest([
    step("look", "Clerk"),
    step("settle", "Manager", { kind: "settlement", after: ["look"], requires_person: true }),
  ], { policies: [{ name: "Keep the shelves full", modality: "Obligation" }, { name: "Keep it clean", modality: "Obligation" }] }),
  namespace,
  world_ref: `world:${namespace}@sha256:1`,
  ...more,
});

const machineManifest = (namespace: string, more: Partial<Manifest> = {}): Manifest => ({
  ...shopManifest(namespace, more),
  roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }],
  interactions: more.interactions ?? [
    step("look", "Clerk"),
    step("settle", "Gate", { kind: "settlement", after: ["look"] }),
  ],
});

const shopBindings: Binding[] = [holds("Clerk", "program", "facts.present", "shelf"), holds("Manager", "person", "Mara")];
const machineBindings: Binding[] = [holds("Clerk", "program", "facts.present", "shelf"), holds("Gate", "program", "facts.compare", "stock >= 0"), holds("Manager", "person", "Mara")];

const baseTerms = (now: number, more: Record<string, unknown> = {}) => ({
  title: "Shelves",
  direction: "Keep the shelves full",
  serves: { kind: "policy", name: "Keep the shelves full" },
  owner: "Manager",
  watches: [{ kind: "event", source: "shop", type: "shelf.empty", when: null }],
  doneWhen: ["The shelf was looked at"],
  facts: { stock: 1 },
  workspaceId: "ws-1",
  intervene: "risk = high",
  endWhen: "settled >= 1000",
  evidence: "evidence_recorded = true",
  expiresAt: new Date(now + 30 * DAY).toISOString(),
  ...more,
  limits: more.limits && typeof more.limits === "object"
    ? { open: 1, perDay: 5, tokens: 100_000, payment: 0, ...(more.limits as Record<string, unknown>) }
    : (more.limits ?? { open: 1, perDay: 5, tokens: 100_000, payment: 0 }),
});

async function activateTeam(h: ReturnType<typeof makeInMemoryInstitutions>, title: string, m: Manifest, bindings: Binding[]): Promise<string> {
  const p = await h.cmd<{ institutionId: string; digest: string }>("institution.propose", { title, manifest: m, bindings });
  await h.cmd("institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest });
  return p.institutionId;
}

async function activateMandate(h: ReturnType<typeof makeInMemoryInstitutions>, institutionId: string, more: Record<string, unknown> = {}, alongside = false): Promise<string> {
  const p = await h.cmd<{ mandateId: string; digest: string }>("mandate.propose", { institutionId, ...baseTerms(h.now, more) });
  await h.cmd("mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest, ...(alongside ? { alongside } : {}) });
  return p.mandateId;
}

describe("Standing responsibilities deterministic (service-free)", () => {
  test("MAND-1: every omitted rule is refused, and limits, intervention, end, and settlement evidence rules are enforced", async () => {
    const h = makeInMemoryInstitutions();
    const m = machineManifest("pack", {
      interactions: [
        step("look", "Manager", { requires_person: true }),
        step("pack", "Clerk", { after: ["look"] }),
        step("settle", "Gate", { kind: "settlement", after: ["pack"] }),
      ],
    });
    const inst = await activateTeam(h, "Packing", m, machineBindings);
    const full = baseTerms(h.now) as Record<string, unknown>;

    // Every required top-level rule must be explicitly supplied.
    for (const missing of ["title", "direction", "serves", "owner", "watches", "doneWhen", "limits", "expiresAt", "workspaceId", "intervene", "endWhen", "evidence"]) {
      const { [missing]: _omit, ...rest } = full;
      await expect(h.cmd("mandate.propose", { institutionId: inst, ...rest })).rejects.toThrow();
    }
    // Without its envelope, or any part of it, there is no duty; what would widen it is nothing unless it is named.
    for (const part of ENVELOPE) { const { [part]: _omit, ...rest } = full; await expect(h.cmd("mandate.propose", { institutionId: inst, ...rest })).rejects.toThrow(`needs its envelope: say its ${part}`); }
    { const { claims: _c, allows: _a, ...rest } = full, other = makeInMemoryInstitutions(), id = await activateTeam(other, "Packing", m, machineBindings);
      await other.cmd("mandate.propose", { institutionId: id, ...rest });
      const [d] = (await other.cmd<{ mandates: { terms: Terms }[] }>("mandate.list", {})).mandates; expect([d!.terms.claims, d!.terms.allows ?? []]).toEqual([[], []]); }
    // Every required limit field (including payment) must be explicitly supplied.
    for (const part of ["open", "perDay", "tokens", "payment"]) {
      const { [part]: _omit, ...limits } = full.limits as Record<string, unknown>;
      await expect(h.cmd("mandate.propose", { institutionId: inst, ...full, limits })).rejects.toThrow();
    }
    expect((await h.cmd<{ mandates: unknown[] }>("mandate.list", {})).mandates).toHaveLength(0);

    // Pure mandateEvidenceMet unit checks (fail-closed on false or missing/unknown fact).
    const dummyCase = {
      schema: 1, caseId: "c1", institutionId: inst, revision: 1,
      facts: { stock: 1, box_sealed: "no" }, text: "x", doneWhen: ["sealed"], evidence: "box_sealed = yes",
      workspaceId: "ws-1", openedAt: new Date(h.now).toISOString(), openedBy: "operator",
      status: "running", reason: "", steps: { look: { status: "done", output: "ok" } }, runs: {},
    } as unknown as InstitutionCase;
    expect(mandateEvidenceMet(dummyCase, m).ok).toBe(false);
    expect(mandateEvidenceMet({ ...dummyCase, facts: { stock: 1 } }, m).ok).toBe(false); // missing = unknown -> fail-closed
    expect(mandateEvidenceMet({ ...dummyCase, facts: { stock: 1, box_sealed: "yes" } }, m).ok).toBe(true);

    // Runtime enforcement: unmet evidence prevents settlement; met evidence settles; intervene holds; endWhen ends mandate.
    const duty = await activateMandate(h, inst, {
      limits: { open: 4, perDay: 10, tokens: 100_000, payment: 5 },
      facts: { stock: 1, shelf: "A" },
      intervene: "risk = high",
      endWhen: "settled >= 2",
      evidence: "box_sealed = yes",
    });

    // 1. Unmet mandate evidence stops settlement even after all steps succeed; revising evidence rule and retrying via institution.advance recovers it.
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "ev-unmet", facts: { risk: "low", box_sealed: "no" } });
    await h.turn();
    const step1 = (await h.cmd<{ items: any[] }>("institution.attention", {})).items.find((i) => i.kind === "step")!;
    await h.cmd("institution.answer", { item: step1.id, choice: "done", expectedDigest: step1.digest, note: "done" });
    await h.turn();
    const cUnmet = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: inst })).cases[0];
    expect(cUnmet.status).toBe("stopped");
    expect(cUnmet.reason).toContain("Mandate evidence rule not met");
    // Revise evidence rule to match and explicitly retry settlement -> refreshes c.evidence and settles!
    await h.cmd("mandate.manage", { mandateId: duty, action: "revise", terms: { evidence: "box_sealed = no" }, why: "relax for test retry" });
    const retried = await h.cmd<{ status: string }>("institution.advance", { institutionId: inst, caseId: cUnmet.caseId });
    expect(retried.status).toBe("done");
    // Restore strict evidence rule for remaining assertions.
    await h.cmd("mandate.manage", { mandateId: duty, action: "revise", terms: { evidence: "box_sealed = yes", endWhen: "settled >= 3" }, why: "restore strict evidence" });

    // 2. Payment limit stops spending beyond allowance (payment = 6 > limit 5).
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "ev-pay", facts: { risk: "low", box_sealed: "yes", payment: 6 } });
    await h.turn();
    const pausedPay = (await h.cmd<{ items: any[] }>("institution.attention", {})).items.find((i) => i.kind === "paused")!;
    expect(pausedPay.asks).toBe("Allow this to be paid?");
    await h.cmd("institution.answer", { item: pausedPay.id, choice: "leave", expectedDigest: pausedPay.digest });

    // 3. Intervention condition holds the case before any step runs.
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "ev-high", facts: { risk: "high", box_sealed: "yes" } });
    await h.turn();
    const authItem = (await h.cmd<{ items: any[] }>("institution.attention", {})).items.find((i) => i.kind === "authority")!;
    expect(authItem.because).toContain("risk = high");
    await h.cmd("institution.answer", { item: authItem.id, choice: "finish", expectedDigest: authItem.digest });
    await h.turn();
    const step2 = (await h.cmd<{ items: any[] }>("institution.attention", {})).items.find((i) => i.kind === "step")!;
    await h.cmd("institution.answer", { item: step2.id, choice: "done", expectedDigest: step2.digest, note: "sealed" });
    await h.turn();

    // 4. Second settled case triggers endWhen ("settled >= 2") and ends the mandate.
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "ev-ok2", facts: { risk: "low", box_sealed: "yes" } });
    await h.turn();
    const step3 = (await h.cmd<{ items: any[] }>("institution.attention", {})).items.find((i) => i.kind === "step")!;
    await h.cmd("institution.answer", { item: step3.id, choice: "done", expectedDigest: step3.digest, note: "sealed" });
    await h.turn();
    const endedM = (await h.cmd<{ mandates: any[] }>("mandate.list", { includeEnded: true })).mandates.find((x) => x.mandateId === duty);
    expect(endedM.status).toBe("ended");
    expect(endedM.settled).toBe(3);
  });

  test("MAND-2: two event identities map to two distinct cases with independent settlements", async () => {
    const h = makeInMemoryInstitutions();
    const inst = await activateTeam(h, "Shop", shopManifest("shop"), shopBindings);
    await activateMandate(h, inst, { limits: { open: 3, perDay: 10, tokens: 100_000, payment: 0 } });

    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "evt-alpha", facts: { shelf: "A" } });
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "evt-beta", facts: { shelf: "B" } });
    await h.turn();

    const readCases = async () => (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: inst })).cases;
    const both = await readCases();
    expect(both).toHaveLength(2);
    expect(both[0].caseId).not.toBe(both[1].caseId);
    expect(both.map((c) => c.status)).toEqual(["waiting", "waiting"]);

    // Settle case 1 independently: case 2 remains waiting (not settled).
    const c1 = (await h.institutions.read<InstitutionCase>("local", caseThread(both[0].caseId))).record!;
    await h.cmd("institution.decide", {
      institutionId: inst, caseId: c1.caseId, interaction: "settle", decision: "done",
      note: "Filled A", expectedDigest: decisionDigest(c1, "settle"),
    });
    await h.turn();
    const afterFirst = await readCases();
    expect(afterFirst.find((c) => c.caseId === both[0].caseId).status).toBe("done");
    expect(afterFirst.find((c) => c.caseId === both[1].caseId).status).toBe("waiting");

    // Refuse settlement of case 2 independently: case 1 stays settled ("done"), case 2 becomes "stopped".
    const c2 = (await h.institutions.read<InstitutionCase>("local", caseThread(both[1].caseId))).record!;
    await h.cmd("institution.decide", {
      institutionId: inst, caseId: c2.caseId, interaction: "settle", decision: "refused",
      note: "Shelf B damaged", expectedDigest: decisionDigest(c2, "settle"),
    });
    await h.turn();
    const afterSecond = await readCases();
    expect(afterSecond.find((c) => c.caseId === both[0].caseId).status).toBe("done");
    expect(afterSecond.find((c) => c.caseId === both[1].caseId).status).toBe("stopped");
  });

  test("MAND-4: pre-existing approval never bypasses later expiry/termination/revision, open case follows revised terms on next step, and >20 revisions stay in history", async () => {
    const h = makeInMemoryInstitutions();
    const m = machineManifest("pack4", {
      interactions: [
        step("look", "Manager", { requires_person: true }),
        step("pack", "Clerk", { after: ["look"] }),
        step("settle", "Gate", { kind: "settlement", after: ["pack"] }),
      ],
    });
    const inst = await activateTeam(h, "Pack4", m, machineBindings);
    const duty = await activateMandate(h, inst, {
      limits: { open: 3, perDay: 10, tokens: 100_000, payment: 0 },
      facts: { stock: 1, shelf: "A" },
      intervene: "risk = high",
      expiresAt: new Date(h.now + 2 * DAY).toISOString(),
    });

    // Open a case that triggers intervention and gets a fresh approval at revision 1.
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "e-rev", facts: { risk: "high" } });
    await h.turn();
    const ask1 = (await h.cmd<{ items: any[] }>("institution.attention", {})).items.find((i) => i.kind === "authority")!;
    await h.cmd("institution.answer", { item: ask1.id, choice: "finish", expectedDigest: ask1.digest });
    await h.turn();

    // Verify pure holdKey differentiates reason, revision, expiry, termination, and intervention rule.
    const m1 = (await h.institutions.read<Mandate>("local", mandateThread(duty))).record!;
    const cNow = (await h.institutions.read<InstitutionCase>("local", caseThread(ask1.caseId))).record!;
    expect(holdKey("asks", m1, cNow)).not.toBe(holdKey("expired", m1, cNow));
    expect(holdKey("expired", m1, cNow)).not.toBe(holdKey("ended", { ...m1, status: "ended", endedAt: new Date(h.now).toISOString() }, cNow));
    expect(holdKey("asks", m1, cNow)).not.toBe(holdKey("asks", { ...m1, revision: 2 }, cNow));

    // Revise 25 times while case is underway -> all 25 prior revisions preserved across archived pages (beyond 20 cap, without bloating main mandate record).
    for (let r = 1; r <= 25; r++) {
      await h.cmd("mandate.manage", {
        mandateId: duty, action: "revise",
        terms: { direction: `Direction v${r + 1}`, doneWhen: [`Check v${r + 1}`], intervene: "risk = high" },
        why: `rev ${r}`,
      });
    }
    const mAfter = (await h.institutions.read<Mandate>("local", mandateThread(duty))).record!;
    expect(mAfter.revision).toBe(26);
    expect(mAfter.historyPages).toBe(1);
    const fullHist = await h.standing.historyOf("local", mAfter);
    expect(fullHist).toHaveLength(25);
    expect(fullHist[0]!.revision).toBe(1);
    expect(fullHist[0]!.terms.direction).toBe("Keep the shelves full");

    // Finish step 1 ("look"): because revision changed (1 -> 26), pre-existing approval from revision 1 MUST NOT bypass
    // the intervention hold at revision 26, AND the case picks up the revised direction & doneWhen for its next step!
    const stepLook = (await h.cmd<{ items: any[] }>("institution.attention", {})).items.find((i) => i.kind === "step")!;
    await h.cmd("institution.answer", { item: stepLook.id, choice: "done", expectedDigest: stepLook.digest, note: "looked" });
    await h.turn();
    const afterRevStep = (await h.institutions.read<InstitutionCase>("local", caseThread(ask1.caseId))).record!;
    expect(afterRevStep.duty).toBe(26);
    expect(afterRevStep.text).toStartWith("Direction v26");
    expect(afterRevStep.doneWhen).toEqual(["Check v26"]);
    expect(afterRevStep.steps.pack!.status).toBe("pending");
    expect(afterRevStep.held?.why).toBe("asks");

    // Stale authority prompt digest is rejected if the mandate is revised while the prompt is open!
    const ask2 = (await h.cmd<{ items: any[] }>("institution.attention", {})).items.find((i) => i.kind === "authority")!;
    expect(ask2.because).toContain("risk = high");
    await h.cmd("mandate.manage", { mandateId: duty, action: "revise", terms: { direction: "Direction v27" }, why: "rev while prompt open" });
    await expect(h.cmd("institution.answer", { item: ask2.id, choice: "finish", expectedDigest: ask2.digest })).rejects.toThrow("changed");

    // Now expire and end the mandate: hold reflects ended state.
    const m2 = (await h.institutions.read<Mandate>("local", mandateThread(duty))).record!;
    h.now = Date.parse(m2.expiresAt) + 1_000;
    await h.turn();
    await h.cmd("mandate.manage", { mandateId: duty, action: "end" });
    await h.turn();
    const heldEnded = await h.standing.mayGo("local", afterRevStep);
    expect(heldEnded?.why).toBe("ended");
  });

  test("MAND-4: what ends between two steps of one look is not used for the second", async () => {
    const h = makeInMemoryInstitutions(), team = await activateTeam(h, "Yard", machineManifest("yard-clock"), machineBindings);
    await activateMandate(h, team);
    const standing = h.institutions.standing, mayGo = standing.mayGo.bind(standing);
    // The duty ends right after the first step was allowed, while the same look goes on.
    standing.mayGo = async (...given) => { const held = await mayGo(...given); h.now += 400 * 86_400_000; return held; };
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "clock", facts: { shelf: "A", risk: "low", stock: 1 } });
    await h.turn();
    const [c] = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: team })).cases;
    expect(c.steps.map((x: any) => x.status)).toEqual(["done", "pending"]);
    expect(c.status).not.toBe("done");
  });

  for (const how of ["expiry", "termination"] as const) {
    test(`MAND-4: after ${how} a case under way starts no further step, in this team or another, until a person allows it`, async () => {
      const h = makeInMemoryInstitutions();
      // No gate of its own: it would be the same program as the one that settles this, and nobody settles what they worked on.
      const other = await activateTeam(h, "Yard", machineManifest("yard4", { interactions: [step("look", "Clerk")] }), machineBindings);
      const team = await activateTeam(h, "Packing", machineManifest("pack4", {
        interactions: [
          step("look", "Manager", { requires_person: true }),
          step("pack", "Clerk", { after: ["look"] }),
          step("settle", "Gate", { kind: "settlement", after: ["pack"] }),
        ],
      }), [holds("Clerk", "institution", other), machineBindings[1]!, machineBindings[2]!]);
      const duty = await activateMandate(h, team, { intervene: "risk = high" });
      await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "e1", facts: { shelf: "A", risk: "high" } });
      await h.turn();
      const items = async () => (await h.cmd<{ items: any[] }>("institution.attention", {})).items;
      const answer = async (item: any, choice: string) => h.cmd("institution.answer", { item: item.id, choice, expectedDigest: item.digest, note: "done" });
      const yardCases = async () => (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: other })).cases;
      // An approval given while the duty was in force.
      await answer((await items()).find((i) => i.kind === "authority"), "finish");
      await h.turn();
      const look = (await items()).find((i) => i.kind === "step");
      const caseId = look.caseId as string;
      const now = async () => (await h.institutions.read<InstitutionCase>("local", caseThread(caseId))).record!;

      // The folder changes and the duty then ends, while the person still has the step.
      await h.cmd("mandate.manage", { mandateId: duty, action: "revise", terms: { workspaceId: "ws-2" }, why: "Moved" });
      if (how === "expiry") h.now += 31 * DAY;
      else await h.cmd("mandate.manage", { mandateId: duty, action: "end" });
      await h.turn();
      await answer(look, "done");
      await h.turn(); await h.turn();
      const held = await now();
      expect([held.steps.look!.status, held.steps.pack!.status, held.held?.why]).toEqual(["done", "pending", how === "expiry" ? "expired" : "ended"]);
      expect(await yardCases()).toHaveLength(0);

      // Fresh authority lets it go on, and what is given out then is worked in the revised folder.
      await answer((await items()).find((i) => i.kind === "authority" && i.caseId === caseId), "finish");
      await h.turn(); await h.turn();
      // That it is over is one question; the high risk, under words that changed since it was answered, is another.
      expect([(await now()).steps.pack!.status, (await now()).held?.why]).toEqual(["pending", "asks"]);
      await answer((await items()).find((i) => i.kind === "authority" && i.caseId === caseId), "finish");
      await h.turn(); await h.turn();
      // The second answer did not undo the first.
      expect([(await now()).steps.pack!.status === "pending", (await now()).held]).toEqual([false, undefined]);
      const [asked] = await yardCases();
      expect((await h.institutions.read<InstitutionCase>("local", caseThread(asked.caseId))).record!.workspaceId).toBe("ws-2");
    });
  }

  test("MAND-7 & MAND-8: mixed evidence/nonexistent/mismatched/unrelated comparison refused, all 5 answers persisted before proposing, and authority answer governs delegated case.open", async () => {
    const h = makeInMemoryInstitutions();
    const store = await activateTeam(h, "Store", machineManifest("store7"), machineBindings);
    const yard = await activateTeam(h, "Yard", machineManifest("yard7"), machineBindings);
    const painters = await activateTeam(h, "Painters", machineManifest("paint7", {
      interactions: [step("look", "Clerk", { resource: "Fresh paint" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })],
    }), machineBindings);

    const openCase = async (facts: Record<string, string | number | boolean>) =>
      (await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: store, facts: { stock: 1, ...facts }, text: "Check" })).caseId;
    const dirty = [
      await openCase({ shelf: "A", dirt: "yes" }),
      await openCase({ shelf: "B", dirt: "yes" }),
      await openCase({ shelf: "C", dirt: "yes" }),
    ];
    const clean = await openCase({ shelf: "D", dirt: "no" });
    const storeRec = (await h.institutions.institution("local", store)).record;
    const propose = (id: string, raw: Record<string, unknown>, fromCase?: InstitutionCase, found?: true) =>
      h.standing.changes.propose("local", id, raw, { record: storeRec, c: fromCase, step: "look", holder: "Clerk", ...(found ? { found: true as const } : {}) });
    const dutyRaw = (evidence: string[], more: Record<string, unknown> = {}, termsMore: Record<string, unknown> = {}) => ({
      kind: "duty.new", reason: "It keeps getting dirty", shows: "dirt = yes", evidence,
      terms: { title: "Cleaning", serves: { kind: "policy", name: "Keep it clean" }, watches: [{ kind: "event", source: "shop", type: "dirty", when: null }], doneWhen: ["It is clean"], workspaceId: "ws-1", ...termsMore },
      ...more,
    });

    // MAND-7: 3 qualifying + 1 nonexistent -> refused; 3 qualifying + 1 mismatched -> refused; unrelated comparison -> refused; found=true still rejects missing/under-3.
    const mixMissing = await propose("ch-mix-miss", dutyRaw([...dirty, "case-missing"]));
    expect([mixMissing.status, mixMissing.answers !== null]).toEqual(["refused", true]);
    expect(mixMissing.because).toContain("not on record");

    const mixBad = await propose("ch-mix-bad", dutyRaw([...dirty, clean]));
    expect([mixBad.status, mixBad.answers !== null]).toEqual(["refused", true]);
    expect(mixBad.because).toContain("do not match");

    // MAND-7: records that satisfy the comparison but contradict the concern claimed (value, then direction), unconditional watch.
    const cleanOnes = [clean, await openCase({ shelf: "E", dirt: "no" }), await openCase({ shelf: "F", dirt: "no" })];
    const opposite = await propose("ch-opposite", dutyRaw(cleanOnes, { shows: "dirt = no", reason: "Recurring dirt" }));
    expect([opposite.status, opposite.because]).toEqual(["refused", expect.stringContaining("claims the opposite")]);
    const agreeing = await propose("ch-agree", dutyRaw(cleanOnes, { shows: "dirt = no", reason: "Shelves keep having no dirt to remove" }));
    expect(agreeing.because ?? "").not.toContain("does not match");
    const unrelated = await propose("ch-unrel", dutyRaw(dirty, { shows: "shelf != Z" }));
    expect([unrelated.status, unrelated.answers !== null]).toEqual(["refused", true]);
    expect(unrelated.because).toContain("does not support");

    const foundMissing = await propose("ch-found-miss", dutyRaw([...dirty, "case-missing"]), undefined, true);
    expect([foundMissing.status, foundMissing.answers !== null]).toEqual(["refused", true]);

    // MAND-8: All 5 discovery answers are computed and persisted for EVERY path (including early refusals & each of the 5 outcomes).
    // 1. teamsAble -> outcome "case-there"
    const able = await propose("ch-able", dutyRaw(dirty, {}, { watches: [{ kind: "event", source: "shop", type: "dirty.paint", when: null }], effects: [{ subject: "Fresh paint", change: "raise" }] }));
    expect(able.answers).not.toBeNull();
    expect([able.status, able.outcome, able.answers!.teamsAble.value.map((t) => t.title)]).toEqual(["waiting", "case-there", ["Painters"]]);

    // 2. temporaryEnough + delegated case.open -> outcome "case-here", answers.needsAuthority.value === null agrees with status "approved" and decidedBy === null!
    const spell = [
      await openCase({ shelf: "Z", dirt: "yes" }),
      await openCase({ shelf: "Z", dirt: "yes" }),
      await openCase({ shelf: "Z", dirt: "yes" }),
    ];
    const delegating = await activateMandate(h, store, {
      limits: { open: 5, perDay: 20, tokens: 100_000, payment: 0 },
      allows: ["case.open"],
    });
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "e-del", facts: { shelf: "Q" } });
    await h.turn();
    const originCase = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: store })).cases.find((c) => c.origin?.id === delegating);
    const originRec = (await h.institutions.read<InstitutionCase>("local", caseThread(originCase.caseId))).record!;
    const tempDelegated = await propose("ch-temp-del", dutyRaw(spell, {}, { watches: [{ kind: "event", source: "shop", type: "dirty.spell", when: null }] }), originRec);
    expect([tempDelegated.outcome, tempDelegated.answers!.temporaryEnough.value]).toEqual(["case-here", true]);
    expect(tempDelegated.answers!.needsAuthority.value).toBeNull();
    expect(tempDelegated.decidedBy).toBeNull();
    expect(tempDelegated.status).toBe("applied");

    // 3. standingCheaper = false -> refused (auto-opened cases where no person stepped in)
    for (const s of ["M1", "M2", "M3"]) {
      await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: `auto-${s}`, facts: { shelf: s, dirt: "yes" } });
      await h.turn();
    }
    const autoIds = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: store })).cases
      .filter((c) => c.origin?.kind === "mandate" && c.facts.dirt === "yes").map((c) => c.caseId);
    const notCheaper = await propose("ch-cost", dutyRaw(autoIds, {}, { watches: [{ kind: "event", source: "shop", type: "dirty.cost", when: null }] }));
    expect([notCheaper.status, notCheaper.outcome, notCheaper.answers!.standingCheaper.value]).toEqual(["refused", "single-cases", false]);

    // 4. coveredBy -> refused with covering team named ("Yard")
    await activateMandate(h, yard, { title: "Yard clean", serves: { kind: "policy", name: "Keep it clean" }, watches: [{ kind: "event", source: "shop", type: "dirty.yard", when: null }] });
    const dup = await propose("ch-dup", dutyRaw(dirty, {}, { watches: [{ kind: "event", source: "shop", type: "dirty.yard", when: null }] }));
    expect([dup.status, dup.outcome, dup.answers!.coveredBy.value]).toEqual(["refused", "covered", "Yard"]);
    expect(dup.because).toContain("Yard");

    // 5. needsAuthority -> waiting for Manager ("Mara") when novel, recurring, cheaper, not covered
    const novel = await propose("ch-novel", dutyRaw(dirty, {}, { title: "Sweeping", serves: { kind: "policy", name: "Keep it clean" }, watches: [{ kind: "event", source: "shop", type: "sweep", when: null }] }));
    expect([novel.status, novel.outcome]).toEqual(["waiting", "change"]);
    expect(novel.answers!.needsAuthority.value).toMatchObject({ institution: "Store", role: "Manager", holder: "Mara" });

    // What was answered is what is kept: each record holds all five, as returned.
    for (const made of [able, tempDelegated, notCheaper, dup, novel]) {
      const kept = (await h.standing.changes.read("local", made.id))!;
      expect(Object.keys(kept.answers!).sort()).toEqual(["coveredBy", "needsAuthority", "standingCheaper", "teamsAble", "temporaryEnough"]);
      expect(kept.answers).toEqual(made.answers);
      expect([kept.status, kept.outcome]).toEqual([made.status, made.outcome]);
    }
    // None of the five outcomes made a duty: only the two activated by hand above are there.
    expect((await h.cmd<{ mandates: any[] }>("mandate.list", {})).mandates.map((d) => d.terms.title).sort()).toEqual(["Shelves", "Yard clean"]);
    // The two that answer with one case opened or will open it in the named team, and the refused ones opened none.
    expect(tempDelegated.effect?.caseId).toBeString();
    expect(notCheaper.effect).toBeUndefined();
    expect(dup.effect).toBeUndefined();
  });

  test("MAND-9: wider() classification, delegated tightening & retirement persisted, wider & cross-duty changes stay unapplied", async () => {
    const h = makeInMemoryInstitutions();
    const inst = await activateTeam(h, "Store9", machineManifest("store9"), machineBindings);
    const duty = await activateMandate(h, inst, {
      limits: { open: 2, perDay: 8, tokens: 10_000, payment: 10 },
      doneWhen: ["Looked at", "Counted"],
      priority: 3,
      allows: ["duty.revise", "duty.retire", "routine.change"],
    });
    const other = await activateMandate(h, inst, {
      title: "Other", serves: { kind: "policy", name: "Keep it clean" },
      watches: [{ kind: "event", source: "shop", type: "other", when: null }],
    });

    // Pure wider() deterministic classification across narrowing vs widening terms.
    const m = (await h.institutions.read<Mandate>("local", mandateThread(duty))).record!;
    const base: Terms = m.terms;
    expect(wider(base, { ...base, limits: { ...base.limits, perDay: 4, tokens: 5_000, payment: 5 }, priority: 1, doneWhen: ["Looked at", "Counted", "Signed"] })).toEqual([]);
    expect(wider(base, { ...base, limits: { ...base.limits, perDay: 9 } })).toEqual(["limits.perDay"]);
    expect(wider(base, { ...base, limits: { ...base.limits, payment: 11 } })).toEqual(["limits.payment"]);
    expect(wider(base, { ...base, doneWhen: ["Looked at"] })).toEqual(["doneWhen"]);
    expect(wider(base, { ...base, intervene: "risk = critical" })).toEqual(["intervene"]);
    expect(wider(base, { ...base, endWhen: "settled >= 9999" })).toEqual(["endWhen"]);
    expect(wider(base, { ...base, evidence: "stock >= 0" })).toEqual(["evidence"]);
    expect(wider(base, { ...base, allows: [...(base.allows ?? []), "team.form"] })).toEqual(["allows"]);

    // Open 3 qualifying cases and 1 mandate-originated case.
    const ev: string[] = [];
    for (const s of ["A", "B", "C"]) {
      ev.push((await h.cmd<{ caseId: string }>("institution.open_case", { institutionId: inst, facts: { stock: 1, shelf: s, dirt: "yes" }, text: "c" })).caseId);
    }
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "m9", facts: { shelf: "M", dirt: "yes" } });
    await h.turn();
    const mineCaseId = (await h.cmd<{ cases: any[] }>("institution.read", { institutionId: inst })).cases.find((c) => c.origin?.id === duty).caseId;
    const mineCase = (await h.institutions.read<InstitutionCase>("local", caseThread(mineCaseId))).record!;
    const instRec = (await h.institutions.institution("local", inst)).record;

    // Wider change waits and leaves mandate unchanged.
    const wideChange = await h.standing.changes.propose("local", "ch-m9-wide", {
      kind: "duty.revise", target: duty, reason: "Want more", shows: "dirt = yes", evidence: ev, terms: { limits: { tokens: 20_000 } },
    }, { record: instRec, c: mineCase, step: "look", holder: "Clerk" });
    expect(wideChange.status).toBe("waiting");
    expect((await h.institutions.read<Mandate>("local", mandateThread(duty))).record!.terms.limits.tokens).toBe(10_000);

    // Delegated tightening applies automatically without a person and records history.
    const narrowChange = await h.standing.changes.propose("local", "ch-m9-narrow", {
      kind: "duty.revise", target: duty, reason: "Tighten budget", shows: "dirt = yes", evidence: ev, terms: { limits: { tokens: 5_000 } },
    }, { record: instRec, c: mineCase, step: "look", holder: "Clerk" });
    expect([narrowChange.status, narrowChange.decidedBy, narrowChange.answers!.needsAuthority.value]).toEqual(["applied", null, null]);
    const tightened = (await h.institutions.read<Mandate>("local", mandateThread(duty))).record!;
    expect([tightened.terms.limits.tokens, tightened.revision, tightened.history!.length]).toEqual([5_000, 2, 1]);

    // Cross-duty retirement waits and leaves `other` active.
    const otherRetire = await h.standing.changes.propose("local", "ch-m9-other", {
      kind: "duty.retire", target: other, reason: "End other", shows: "dirt = yes", evidence: ev,
    }, { record: instRec, c: mineCase, step: "look", holder: "Clerk" });
    expect(otherRetire.status).toBe("waiting");
    expect((await h.institutions.read<Mandate>("local", mandateThread(other))).record!.status).toBe("active");

    // Delegated retirement of own duty applies automatically and persists ended status, reason, and Change approval record.
    const ownRetire = await h.standing.changes.propose("local", "ch-m9-retire", {
      kind: "duty.retire", target: duty, reason: "No longer needed", shows: "dirt = yes", evidence: ev,
    }, { record: instRec, c: mineCase, step: "look", holder: "Clerk" });
    expect([ownRetire.status, ownRetire.decidedBy, ownRetire.answers!.needsAuthority.value]).toEqual(["applied", null, null]);
    expect(ownRetire.settled).toMatchObject({ note: "Allowed beforehand" });
    const persistedMandate = (await h.institutions.read<Mandate>("local", mandateThread(duty))).record!;
    expect(persistedMandate.status).toBe("ended");
    expect(persistedMandate.over).toContain("No longer needed");
    const persistedChange = await h.standing.changes.read("local", "ch-m9-retire");
    expect(persistedChange).toMatchObject({ status: "applied", decidedBy: null, settled: expect.objectContaining({ note: "Allowed beforehand" }) });
  });
});

describe("who may let a duty go on, and what counts as settled", () => {
  const person = (id: string) => ({ tenant: "local", actor: { id, kind: "user" } }) as never;
  const steps = [step("look", "Manager", { requires_person: true }), step("pack", "Clerk", { after: ["look"] }), step("settle", "Gate", { kind: "settlement", after: ["pack"] })];
  /** A team with one duty and one case under it. Its owner, Mara, has no account: the operator named her. */
  const scene = async (interactions = steps, more: Record<string, unknown> = {}, facts: Record<string, unknown> = {}) => {
    const h = makeInMemoryInstitutions(), inst = await activateTeam(h, "Packing", machineManifest("going", { interactions }), machineBindings);
    const duty = await activateMandate(h, inst, { evidence: "stock >= 0", facts: { stock: 1, shelf: "A" }, ...more });
    await h.cmd("mandate.observe", { source: "shop", type: "shelf.empty", eventId: "e1", facts: { risk: "low", ...facts } });
    await h.turn();
    const mandate = async () => (await h.institutions.read<Mandate>("local", mandateThread(duty))).record!;
    const id = (await mandate()).episodes[0]!.caseId, one = async () => (await h.institutions.read<InstitutionCase>("local", caseThread(id))).record!;
    const answer = async (kind: string, choice: string, who = "operator") => { const i = (await h.cmd<{ items: any[] }>("institution.attention", {})).items.find((x) => x.kind === kind)!; return h.cmd("institution.answer", { item: i.id, choice, expectedDigest: i.digest }, who); };
    return { h, inst, duty, id, mandate, one, answer };
  };
  /** The same case as if it had ended with a settlement that nothing on record bears out. */
  const forged = (c: InstitutionCase): InstitutionCase => ({ ...c, status: "done", steps: Object.fromEntries(Object.entries(c.steps).map(([k, v]) => [k, { ...v, status: "done" }])), permits: { accept: { held: { question: { claims: {} }, settlement: { status: "settled" } } } } }) as never;

  test("an owner without an account is answered for by whoever named them, and by nobody else", async () => {
    const { h, duty, mandate } = await scene();
    await h.cmd("mandate.manage", { mandateId: duty, action: "pause" }, "actor:hal");
    await expect(h.cmd("mandate.manage", { mandateId: duty, action: "resume" }, "actor:hal")).rejects.toThrow("actor:hal is not authorized");
    expect((await mandate()).status).toBe("paused");
    await h.cmd("mandate.manage", { mandateId: duty, action: "resume" });
    expect((await mandate()).status).toBe("active");
  });

  test("while a duty rests, only its owner may have a stopped case of it tried again", async () => {
    const { h, inst, duty, id, one } = await scene([step("look", "Manager", { kind: "settlement", requires_person: true })]);
    await h.cmd("institution.decide", { institutionId: inst, caseId: id, interaction: "look", decision: "refused", note: "Broken", expectedDigest: decisionDigest(await one(), "look") });
    expect((await one()).status).toBe("stopped");
    await h.cmd("mandate.manage", { mandateId: duty, action: "pause" });
    await expect(h.cmd("institution.advance", { institutionId: inst, caseId: id }, "actor:hal")).rejects.toThrow("actor:hal is not authorized");
    expect((await one()).status).toBe("stopped");
    await h.cmd("institution.advance", { institutionId: inst, caseId: id });
    expect((await one()).status).toBe("waiting");
  });

  test("allowed for one reason is not allowed for another: a payment that came later is asked about by itself", async () => {
    const { h, inst, id, one, mandate, answer } = await scene(steps, { intervene: "risk = high" }, { risk: "high" });
    expect((await one()).held!.why).toBe("asks");
    await answer("authority", "finish");
    await h.cmd("institution.advance", { institutionId: inst, caseId: id, facts: { payment: 6 } });
    await h.cmd("institution.decide", { institutionId: inst, caseId: id, interaction: "look", decision: "done", note: "Seen", expectedDigest: decisionDigest(await one(), "look") });
    expect([(await one()).held?.why, (await one()).steps.pack!.status, (await mandate()).paid ?? 0]).toEqual(["payment", "pending", 0]);
    await expect(answer("authority", "finish", "actor:hal")).rejects.toThrow("actor:hal is not authorized");
    for (let n = 0; n < 3 && (await one()).held; n++) await answer("authority", "finish");
    expect([(await one()).status, (await mandate()).paid]).toEqual(["done", 6]);
  });

  test("a step that waited for a fact begins only if the duty still allows it", async () => {
    const { h, inst, id, one } = await scene([step("pack", "Clerk", { when: "grade = good" }), step("settle", "Gate", { kind: "settlement", after: ["pack"] })], { expiresAt: new Date(BASE_TIME + DAY).toISOString() });
    expect((await one()).steps.pack!.status).toBe("waiting");
    h.now = BASE_TIME + 2 * DAY;
    await h.cmd("institution.advance", { institutionId: inst, caseId: id, facts: { grade: "good" } }, "actor:hal");
    expect([(await one()).steps.pack!.status, (await one()).held?.why]).toEqual(["pending", "expired"]);
  });

  test("a person is not asked, and cannot answer, before the duty allows a step that waited for a fact; so for a record of 0.7.0", async () => {
    const { h, inst, id, one } = await scene([step("look", "Manager", { when: "grade = good", requires_person: true }), step("settle", "Gate", { kind: "settlement", after: ["look"] })], { expiresAt: new Date(BASE_TIME + DAY).toISOString() });
    // 0.7.0 kept no word of who was asked what: the step only waits.
    expect([(await one()).steps.look!.status, (await one()).steps.look!.asked]).toEqual(["waiting", undefined]);
    h.now = BASE_TIME + 2 * DAY;
    await h.cmd("institution.advance", { institutionId: inst, caseId: id, facts: { grade: "good" } }, "actor:hal");
    expect([(await one()).steps.look!.status, (await one()).held?.why]).toEqual(["pending", "expired"]);
    await expect(h.cmd("institution.decide", { institutionId: inst, caseId: id, interaction: "look", decision: "done", note: "Seen", expectedDigest: decisionDigest(await one(), "look") })).rejects.toThrow("not waiting for you");
  });

  test("a step a person was asked for while the duty ran may still be finished after it", async () => {
    const { h, inst, id, one } = await scene([step("look", "Manager", { when: "shelf = A", requires_person: true }), step("settle", "Gate", { kind: "settlement", after: ["look"] })], { expiresAt: new Date(BASE_TIME + DAY).toISOString() });
    expect((await one()).steps.look!.asked).toBe(true);
    h.now = BASE_TIME + 2 * DAY;
    await h.cmd("institution.decide", { institutionId: inst, caseId: id, interaction: "look", decision: "done", note: "Seen", expectedDigest: decisionDigest(await one(), "look") });
    expect([(await one()).steps.look!.status, (await one()).held?.why]).toEqual(["done", "expired"]);
  });

  test("when finishing a case also allows a payment, whoever is asked is told so", async () => {
    const { h, inst, id, one, mandate, answer } = await scene([step("look", "Clerk", { when: "grade = good" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })], { expiresAt: new Date(BASE_TIME + DAY).toISOString() });
    h.now = BASE_TIME + 2 * DAY;
    await h.cmd("institution.advance", { institutionId: inst, caseId: id, facts: { grade: "good", payment: 6 } });
    expect((await one()).held).toMatchObject({ why: "expired", words: expect.stringContaining("It is also to pay 6") });
    // A hold kept by an older version says nothing of the payment: it is shown again before anything is allowed.
    const at = await h.institutions.read<InstitutionCase>("local", caseThread(id)), old = at.record!;
    await h.institutions.write("local", caseThread(id), { ...old, held: { ...old.held!, words: old.held!.words.split(". It is also")[0]!, pays: undefined } } as never, at.version);
    await expect(answer("authority", "finish")).rejects.toThrow("has changed");
    expect([(await mandate()).paid ?? 0, (await one()).held!.words]).toEqual([0, expect.stringContaining("It is also to pay 6")]);
    await answer("authority", "finish");
    expect([(await one()).status, (await mandate()).paid]).toEqual(["done", 6]);
  });

  test("an answer to a step nobody is on record as having been asked for needs the duty's leave", async () => {
    const { h, inst, id, one, answer } = await scene([step("look", "Manager", { when: "grade = good", requires_person: true }), step("settle", "Gate", { kind: "settlement", after: ["look"] })], { expiresAt: new Date(BASE_TIME + DAY).toISOString() });
    // The fact came in, and the case was saved before this step was looked at again.
    const at = await h.institutions.read<InstitutionCase>("local", caseThread(id));
    await h.institutions.write("local", caseThread(id), { ...at.record!, facts: { ...at.record!.facts, grade: "good" } }, at.version);
    const decide = async () => h.cmd("institution.decide", { institutionId: inst, caseId: id, interaction: "look", decision: "done", note: "Seen", expectedDigest: decisionDigest(await one(), "look") });
    h.now = BASE_TIME + 2 * DAY;
    await expect(decide()).rejects.toThrow("has run out");
    // The refusal leaves a question for whoever may allow it, and once they do the step is asked for and can be answered.
    expect([(await one()).steps.look!.status, (await one()).held?.why]).toEqual(["pending", "expired"]);
    await answer("authority", "finish");
    await decide();
    expect((await one()).steps.look!.status).toBe("done");
  });

  test("writing the owner's name another way makes nobody else the one who answers for them", async () => {
    const { h, inst, duty } = await scene();
    const at = await h.institutions.institution("local", inst), last = at.record.revisions.at(-1)!;
    const renamed = { ...at.record, revision: last.revision + 1, revisions: [...at.record.revisions, { ...last, revision: last.revision + 1, by: "actor:hal", bindings: last.bindings.map((b) => (b.role === "Manager" ? { ...b, participant: "MARA" } : b)) }] };
    await h.institutions.write("local", institutionThread(inst), renamed as never, at.version);
    await h.cmd("mandate.manage", { mandateId: duty, action: "pause" });
    await expect(h.cmd("mandate.manage", { mandateId: duty, action: "resume" }, "actor:hal")).rejects.toThrow("actor:hal is not authorized");
    await h.cmd("mandate.manage", { mandateId: duty, action: "resume" });
    // Nor does having named a program or an Expert of the same name.
    const now = await h.institutions.institution("local", inst), as = (by: string, substrate: string) => ({ ...last, by, bindings: last.bindings.map((b) => (b.role === "Manager" ? { ...b, substrate } : b)) });
    await h.institutions.write("local", institutionThread(inst), { ...now.record, revision: 2, revisions: [{ ...as("actor:hal", "expert"), revision: 1 }, { ...as("operator", "person"), revision: 2 }] } as never, now.version);
    await h.cmd("mandate.manage", { mandateId: duty, action: "pause" });
    await expect(h.cmd("mandate.manage", { mandateId: duty, action: "resume" }, "actor:hal")).rejects.toThrow("actor:hal is not authorized");
  });

  test("that nobody can look now does not take back a refusal, and does take back a settlement", () => {
    const out = { state: "pending", reason: "RealityTrace is off" } as const;
    expect([settlementTold(out, "rejected"), settlementTold(out, "settled"), settlementTold({ state: "rejected", reason: "changed" }, "settled"), settlementTold(undefined, "settled")]).toEqual(["rejected", "pending", "rejected", "settled"]);
  });

  test("a case whose settlement nothing bears out is not counted for its duty", async () => {
    const { h, inst, one, mandate } = await scene(), record = (await h.institutions.institution("local", inst)).record;
    await h.standing.moved(record, forged(await one()), person("operator"));
    expect([(await mandate()).settled, (await mandate()).episodes[0]!.status]).toEqual([0, "rejected"]);
  });

  test("0.7.0 kept one total for a case and those that work for it: each one's share is still known, and only more than that is asked about", async () => {
    const { h, id, one, mandate } = await scene(), c = await one(), helper = "case-helper", duty = (await mandate()).mandateId;
    const put = async (thread: string, next: unknown) => h.institutions.write("local", thread, next as never, (await h.institutions.read("local", thread)).version);
    const root = (payment: number) => ({ ...c, facts: { ...c.facts, payment } });
    await put(caseThread(helper), { ...c, caseId: helper, facts: { ...c.facts, payment: 3 }, origin: { ...c.origin, kind: "institution", id, step: "look", chain: [duty] } });
    const m = await mandate();
    await put(mandateThread(duty), { ...m, paid: 10, episodes: m.episodes.map((e) => ({ ...e, paid: 10, late: [helper] })) });
    const asked = async (x: InstitutionCase) => (await h.standing.mayGo("local", x))?.pays;
    await put(caseThread(id), root(7));
    expect([await asked(root(7)), await asked((await h.institutions.read<InstitutionCase>("local", caseThread(helper))).record!)]).toEqual([undefined, undefined]);
    await put(caseThread(id), root(9));
    expect(await asked(root(9))).toBe(2);
  });

  test("a settlement told before a stop is looked at again after it: changed since, it counts for nothing and starts nothing", async () => {
    const { h, inst, id, one, mandate } = await scene(), at = await h.institutions.read<InstitutionCase>("local", caseThread(id));
    const next = await activateMandate(h, inst, { title: "After it", watches: [{ kind: "event", source: `institution:${inst}`, type: "settled", when: null }], evidence: "stock >= 0", facts: { stock: 1, shelf: "B" } }, true);
    await h.institutions.write("local", caseThread(id), forged(await one()), at.version);
    await h.standing.index("local", (w) => { w.signals["told-before"] = { key: "told-before", source: `institution:${inst}`, type: "settled", at: new Date(h.now).toISOString(), facts: { shelf: "A" }, chain: [], ended: id } as never; });
    await h.turn(); await h.turn();
    expect([(await mandate()).settled, (await mandate()).episodes[0]!.status]).toEqual([0, "rejected"]);
    const after = (await h.institutions.read<Mandate>("local", mandateThread(next))).record!;
    expect([after.status, after.episodes.length, after.pending.length]).toEqual(["active", 0, 0]);
    // No record of the case at all shows no settlement either.
    await h.standing.index("local", (w) => { w.signals["told-of-none"] = { key: "told-of-none", source: `institution:${inst}`, type: "settled", at: new Date(h.now).toISOString(), facts: { shelf: "A" }, chain: [], ended: "case-gone" } as never; });
    await h.turn(); await h.turn();
    expect((await h.institutions.read<Mandate>("local", mandateThread(next))).record!.episodes).toHaveLength(0);
  });

  test("what is supposed for a team that is not on the page is checked as well", async () => {
    const { h, inst, id, one, mandate } = await scene(), at = await h.institutions.read<InstitutionCase>("local", caseThread(id));
    await h.institutions.write("local", caseThread(id), forged(await one()), at.version);
    const { terms } = await mandate();
    const seen = await h.cmd<Record<string, any>>("organization.overview", { about: "no team is called this", suppose: { ...terms, institutionId: inst, title: "Another" } });
    expect(seen.teams).toEqual([]);
    expect(JSON.stringify(seen.supposed)).toContain('"settledCases":0');
  });
});

test("ORCH-6: a role is filled by who can do what it takes; who may not hold it is passed over, and with nobody left nothing is proposed", async () => {
  const app = inMemoryApp(), { institutions } = app.memory, spots = ["A", "B", "C"], held = machineHeld;
  const cleans = (title: string, more: Partial<Manifest> = {}) => start(app, title, shop(title.toLowerCase(), { interactions: [step("look", "Clerk", { resource: "Clean floor" })], ...more }), held);
  const team = async (checker: string) => start(app, `Hall ${checker}`, shop(`hall-${checker.slice(-4)}`, { interactions: [step("wash", "Washer", { resource: "Clean floor" }), step("check", "Checker", { kind: "review", reviews: "wash" }), step("settle", "Gate", { kind: "settlement", after: ["check"] })], roles: [{ name: "Washer" }, { name: "Checker" }, { name: "Gate" }, { name: "Manager" }, { name: "Clerk" }] }),
    [holds("Washer", "program", "facts.present", "shelf"), holds("Checker", "institution", checker), ...held]);
  const alpha = await cleans("Alpha"), hall = await team(alpha), cases: string[] = [];
  for (const shelf of spots) cases.push((await go(app, "institution.open_case", { institutionId: hall, facts: { stock: 1, shelf, dirt: "yes" }, text: "Look" })).caseId);
  let n = 0;
  const need = async (more: Record<string, unknown> = {}) => {
    const { record } = await institutions.institution("local", hall), { record: c } = await institutions.caseOf("local", record, cases[0]!);
    return institutions.exclusive(() => institutions.standing.changes.propose("local", `need-${++n}`, { kind: "capability.need", reason: "It is better", shows: "dirt = yes", evidence: cases, terms: { role: "Washer", ...more } }, { record, c, step: "look", holder: "Ann" }));
  };
  // Alpha can, and checks this very work. Gated can, and is settled there by the program that settles here.
  await cleans("Gated", { interactions: [step("look", "Clerk", { resource: "Clean floor" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })] });
  await cleans("Painter", { interactions: [step("look", "Clerk", { resource: "Painted wall" })] });
  const nobody = await need();
  expect([nobody.status, (nobody.terms as { binding?: unknown }).binding ?? null]).toEqual(["refused", null]);
  for (const named of [alpha, "nobody-of-that-name"]) expect([named, (await need({ binding: { substrate: "institution", participant: named } })).status]).toEqual([named, "refused"]);
  const beta = await cleans("Beta"), found = await need();
  expect([found.status, (found.terms as { binding: { participant: string } }).binding.participant]).toEqual(["waiting", beta]);
});
