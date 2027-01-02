// An Expert may say that the organization should be different. That is words: it is held against the records, most of it ends
// there, and what is left waits for the person the approved model names. Only a team that was allowed it beforehand narrows or
// ends its own duty, or makes a team for a while.
import { expect, test } from "bun:test";
import type { Manifest } from "../src/institutions/types.ts";
import { type ExpertTestApp, waitForState, withExpertApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { answer, type Any, crew, DAY, give, go, hear, items, loop, machine, machineHeld, mandateOf, quiet, start } from "./standing-helpers.ts";

const T = 280_000;
const shop = (name: string, more: Partial<Manifest> = {}): Manifest => ({ ...machine(name), policies: [{ name: "Keep the shelves full" }, { name: "Keep it clean" }, { name: "Keep it cheap" }], ...more });
const on = (type: string, source = "shop") => [{ kind: "event", source, type, when: null }];
const read = async (app: ExpertTestApp, institutionId: string): Promise<Any> => go(app, "institution.read", { institutionId });
const waiting = async (app: ExpertTestApp) => (await items(app)).filter((i) => i.kind === "change");
/** Cases a person opened, one for each set of facts. */
const cases = async (app: ExpertTestApp, institutionId: string, all: readonly Any[]) => { const ids: string[] = []; for (const facts of all) ids.push((await go(app, "institution.open_case", { institutionId, facts: { stock: 1, ...facts }, text: "Look at it" })).caseId); return ids; };
type Loop = ReturnType<typeof loop>;
let nth = 0;
/** What a return of an Expert leads to, without waiting for a model: the same door `moved` uses. */
const says = async (l: Loop, institutionId: string, caseId: string, raw: Any): Promise<Any> => {
  const { record } = await l.institutions.institution("local", institutionId), { record: c } = await l.institutions.caseOf("local", record, caseId);
  return await l.institutions.exclusive(() => l.institutions.standing.changes.propose("local", `change-test-${++nth}`, raw, { record, c, step: "look", holder: "Ann" }));
};
const newDuty = (evidence: readonly string[], more: Any = {}, terms: Any = {}) => ({ kind: "duty.new", reason: "It keeps getting dirty", shows: "dirt = yes", evidence, terms: { title: "Cleaning", serves: { kind: "policy", name: "Keep it clean" }, watches: on("dirty"), doneWhen: ["It is clean"], ...terms }, ...more });
const spots = [{ shelf: "A", dirt: "yes" }, { shelf: "B", dirt: "yes" }, { shelf: "C", dirt: "yes" }];

test("J-CHANGES: an Expert's return proposes a duty; it grants nothing, an answer is bound to what was shown, and both answers work", async () => {
  const w = crew(() => ({}));
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const id = await start(app, "Store", shop("store"), [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)]), l = loop(app), found = await cases(app, id, spots);
    await w.idle(app); for (const caseId of found) await go(app, "institution.advance", { institutionId: id, caseId });
    w.says = () => ({ proposal: newDuty(found) });
    const { caseId } = await go(app, "institution.open_case", { institutionId: id, facts: { shelf: "A", stock: 1 }, text: "Look" });
    await w.idle(app); await go(app, "institution.advance", { institutionId: id, caseId });
    const [ask, ...more] = await waiting(app);
    expect(more).toEqual([]);
    expect(ask).toMatchObject({ asks: "Give it this standing responsibility?", standing: "inferred", who: { institution: "Store", holder: "Mara" }, proposed: { kind: "duty.new" } });
    expect(ask!.evidence).toHaveLength(3);
    expect((await go(app, "mandate.list", {})).mandates).toEqual([]);
    await hear(app, "d1", { shelf: "A" }, { type: "dirty" }); await l.turn();
    expect((await read(app, id)).cases).toHaveLength(4);

    const [change] = (await go(app, "change.list", {})).changes;
    expect(change.status).toBe("waiting");
    await expect(go(app, "change.answer", { changeId: change.id, choice: "approve", expectedDigest: "sha256:old" })).rejects.toThrow("changed");
    expect((await go(app, "mandate.list", {})).mandates).toEqual([]);
    await go(app, "change.answer", { changeId: change.id, choice: "approve", expectedDigest: change.digest });
    await expect(go(app, "change.answer", { changeId: change.id, choice: "approve", expectedDigest: change.digest })).rejects.toThrow("settled already");
    const [duty] = (await go(app, "mandate.list", {})).mandates;
    expect(duty.terms).toMatchObject({ title: "Cleaning", owner: "Manager" });
    w.says = () => ({});
    await hear(app, "d2", { shelf: "B" }, { type: "dirty" }); await l.turn();
    expect((await read(app, id)).cases).toHaveLength(5);
    expect(await waiting(app)).toEqual([]);

    // The other answer. It is kept for 30 days, however it is worded, and then it may be asked again.
    const priced = await cases(app, id, [{ shelf: "P1", price: 90 }, { shelf: "P2", price: 95 }, { shelf: "P3", price: 99 }]);
    const cheap = (words: string) => newDuty(priced, { reason: words, shows: "price > 50" }, { title: words, serves: { kind: "policy", name: "Keep it cheap" }, watches: on("price") });
    expect((await says(l, id, caseId, cheap("Watch the price"))).status).toBe("waiting");
    expect((await says(l, id, caseId, cheap("Look at prices"))).because).toContain("waits for an answer");
    const [no] = await waiting(app);
    await answer(app, no!, "decline", "We do that by hand");
    expect((await go(app, "mandate.list", {})).mandates).toHaveLength(1);
    const again = await says(l, id, caseId, cheap("Prices, please"));
    expect([again.status, again.because]).toEqual(["refused", expect.stringContaining("said no")]);
    l.clock.now += 31 * DAY;
    expect((await says(l, id, caseId, cheap("Prices, please"))).status).toBe("waiting");
  });
}, T);

test("J-CHANGES: too few cases, cases that are not there or do not show it, a silly kind and a duty somebody has are refused without a person", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), other = await start(app, "Yard", shop("yard"), machineHeld), l = loop(app), found = await cases(app, id, spots), clean = await cases(app, id, [{ shelf: "D", dirt: "no" }, { shelf: "E", dirt: "no" }]);
    const no = async (raw: Any) => { const c = await says(l, id, found[0]!, raw); expect(c.status).toBe("refused"); expect(c.answers).not.toBeNull(); expect(await waiting(app)).toEqual([]); return c.because as string; };
    expect(await no(newDuty(found.slice(0, 2)))).toContain("It takes 3");
    expect(await no(newDuty([found[0]!, found[0]!, found[0]!]))).toContain("cites 1 case");
    expect(await no(newDuty([found[0]!, "case-made-up", "case-also"]))).toContain("cites 1 case");
    expect(await no(newDuty([found[0]!, ...clean]))).toContain("cites 1 case");
    // MAND-7: mixed evidence with 3 qualifying cases PLUS a nonexistent or mismatched citation is still refused, and unrelated comparison is refused.
    expect(await no(newDuty([...found, "case-not-real"]))).toContain("not on record");
    expect(await no(newDuty([...found, clean[0]!]))).toContain("do not match");
    expect(await no(newDuty(found, { shows: "shelf != Z" }))).toContain("does not support");
    expect(await no(newDuty(found, { shows: "" }))).toContain("one comparison");
    expect(await no(newDuty(found, { reason: "" }))).toContain("why");
    expect(await no({ ...newDuty(found), kind: "duty.everything" })).toContain("no change");
    expect(await no(newDuty(found, {}, { serves: { kind: "policy", name: "Rule the world" } }))).toContain("Rule the world");
    expect(await no({ kind: "duty.retire", reason: "x", shows: "dirt = yes", evidence: found, target: "mandate-nobody" })).toContain("not one that is at work");
    // It acts on the same events as one that is there, in another team. Whoever has it is named.
    await give(app, other, { title: "Yard cleaning", serves: { kind: "policy", name: "Keep it clean" }, watches: on("dirty") });
    const covered = await says(l, id, found[0]!, newDuty(found));
    expect([covered.status, covered.answers.coveredBy.value]).toEqual(["refused", "Yard"]);
    expect(covered.because).toContain("Yard already looks after this (Yard cleaning)");
    expect((await go(app, "change.list", { status: "refused" })).changes.length).toBe(13);
    expect((await go(app, "change.list", { status: "refused" })).changes.every((x: Any) => x.answers !== null)).toBe(true);
    // TWIN-3: a served change record says what it is; one that was only proposed is never observed or declared.
    expect((await go(app, "change.list", {})).changes.every((x: Any) => x.standing === (x.status === "applied" ? "declared" : "hypothetical"))).toBe(true);
    // MAND-7: the records satisfy the comparison, and it is the concern they contradict, under a watch with no condition.
    expect(await no(newDuty([clean[0]!, clean[1]!, (await cases(app, id, [{ shelf: "F", dirt: "no" }]))[0]!], { shows: "dirt = no", reason: "Recurring dirt" }))).toContain("claims the opposite");
    expect((await go(app, "mandate.list", {})).mandates).toHaveLength(1);
  });
}, T);

test("J-CHANGES: any one watch starts a duty, so the cited cases need to meet only one of them", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), l = loop(app), found = await cases(app, id, spots);
    const when = (w?: string) => ({ kind: "event", source: "shop", type: "dirty", ...(w ? { when: w } : {}) });
    const told = async (title: string, ...watches: Any[]) => says(l, id, found[0]!, newDuty(found, {}, { title, watches }));
    const none = await told("Cleaning", when("dirt = no"), when("dirt = maybe"));
    expect([none.status, none.because]).toEqual(["refused", expect.stringContaining("contradict the proposed watch condition")]);
    expect((await told("Cleaning", when("dirt = no"), when("dirt = yes"))).status).not.toBe("refused");
  });
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), l = loop(app), found = await cases(app, id, spots);
    const on = (w?: string) => ({ kind: "event", source: "shop", type: "dirty", ...(w ? { when: w } : {}) });
    expect((await says(l, id, found[0]!, newDuty(found, {}, { watches: [on("dirt = no"), on()] }))).status).not.toBe("refused");
  });
}, 60_000);

test("J-CHANGES: each of the five answers leads somewhere else, and only one of them to a duty", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), l = loop(app), found = await cases(app, id, spots);
    const mandates = async () => (await go(app, "mandate.list", {})).mandates.length, yes = async () => { const [i] = await waiting(app); await answer(app, i!, "approve"); };
    // Another team makes it as part of its approved work: one case there.
    const paint = await start(app, "Painters", shop("painters", { interactions: [step("look", "Clerk", { resource: "Fresh paint" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })] }), machineHeld);
    const able = await says(l, id, found[0]!, newDuty(found, {}, { effects: [{ subject: "Fresh paint", change: "raise" }] }));
    expect([able.status, able.outcome, able.answers.teamsAble.value.map((t: Any) => t.title)]).toEqual(["waiting", "case-there", ["Painters"]]);
    expect((await read(app, paint)).cases).toHaveLength(0);
    await yes();
    expect((await read(app, paint)).cases).toHaveLength(1);
    // One spell of one thing: one more case here.
    const spill = await cases(app, id, [1, 2, 3].map(() => ({ shelf: "Z", dirt: "yes" }))), before = (await read(app, id)).cases.length;
    const once = await says(l, id, found[0]!, newDuty(spill));
    expect([once.outcome, once.answers.temporaryEnough.value]).toEqual(["case-here", true]);
    await yes();
    expect((await read(app, id)).cases).toHaveLength(before + 1);
    expect(await mandates()).toBe(0);
    // It would cost more than it saves: nobody had to step in, and nothing was spent.
    await give(app, id, { title: "Shelves", limits: { open: 5, perDay: 9, tokens: 1_000 }, facts: { stock: 1, dirt: "yes" } });
    for (const s of ["K", "L", "M"]) { await hear(app, s, { shelf: s }); await l.turn(); }
    const auto = (await read(app, id)).cases.filter((c: Any) => c.origin?.kind === "mandate").map((c: Any) => c.caseId);
    const dear = await says(l, id, found[0]!, newDuty(auto));
    expect([dear.status, dear.answers.standingCheaper.value]).toEqual(["refused", false]);
    // It keeps coming, a person had to do it each time, nobody has it: a matter for the person the model names.
    const real = await says(l, id, found[0]!, newDuty(found));
    expect([real.status, real.outcome]).toEqual(["waiting", "change"]);
    expect(real.answers.needsAuthority.value).toMatchObject({ institution: "Store", role: "Manager", holder: "Mara", actorId: "operator" });
    await yes();
    expect(await mandates()).toBe(2);
  });
}, T);

test("J-CHANGES: a duty is changed, handed over and ended on an Expert's word only when a person agrees; the old words stay in its history", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), yard = await start(app, "Yard", shop("yard"), machineHeld), l = loop(app), found = await cases(app, id, spots);
    const duty = await give(app, id, { direction: "Old words" }), base = { reason: "It is better", shows: "dirt = yes", evidence: found };
    const propose = async (raw: Any, choice: "approve" | "decline") => { const c = await says(l, id, found[0]!, { ...base, ...raw }); expect([c.status, c.because]).toEqual(["waiting", expect.any(String)]); const [i] = await waiting(app); await answer(app, i!, choice); return (await go(app, "change.list", {})).changes.find((x: Any) => x.id === c.id); };
    await propose({ kind: "duty.revise", target: duty, terms: { priority: 4 } }, "decline");
    expect((await mandateOf(app, duty)).terms.priority).toBe(0);
    expect((await mandateOf(app, duty)).terms.direction).toBe("Old words");
    await propose({ kind: "duty.revise", target: duty, terms: { direction: "New words" } }, "approve");
    const m = await mandateOf(app, duty);
    expect([m.terms.direction, m.revision, m.history.map((h: Any) => h.terms.direction)]).toEqual(["New words", 2, ["Old words"]]);
    await hear(app, "n"); await l.turn();
    expect((await read(app, id)).cases.at(-1).text).toStartWith("New words");

    // What it would change has changed since: the yes is for something that is not there any more.
    const stale = await says(l, id, found[0]!, { ...base, kind: "duty.revise", target: duty, terms: { direction: "Stale words" } }), [shown] = await waiting(app);
    await go(app, "mandate.manage", { mandateId: duty, action: "revise", terms: { priority: 2 }, why: "x" });
    await expect(answer(app, shown!, "approve")).rejects.toThrow("has changed since");
    expect((await go(app, "change.list", {})).changes.find((x: Any) => x.id === stale.id).status).toBe("withdrawn");
    expect((await mandateOf(app, duty)).terms.direction).toBe("New words");

    const moved = await propose({ kind: "duty.reassign", target: duty, to: yard }, "approve");
    expect(await mandateOf(app, duty)).toBeUndefined(); // no longer among those at work
    expect(await mandateOf(app, moved.effect.mandateId)).toMatchObject({ institutionId: yard });
    await hear(app, "y"); await l.turn();
    expect((await read(app, yard)).cases).toHaveLength(1);
    await propose({ kind: "duty.retire", target: moved.effect.mandateId }, "approve");
    await hear(app, "z"); await l.turn();
    expect((await read(app, yard)).cases).toHaveLength(1);
  });
}, T);

test("J-CHANGES: a person is told what would change, and how many of the cited cases the new condition would have started all the same", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), l = loop(app), found = await cases(app, id, [45, 92, 92].map((used) => ({ shelf: "A", dirt: "yes", used })));
    const duty = await give(app, id, { watches: on("cost") }), when = (w: string | null) => ({ watches: [{ kind: "event", source: "shop", type: "cost", when: w }] });
    const ask = async (terms: Any) => {
      const c = await says(l, id, found[0]!, { kind: "duty.revise", target: duty, reason: "The same comes back.", shows: "dirt = yes", evidence: found, terms }), [item] = await waiting(app);
      expect([c.status, c.because]).toEqual(["waiting", expect.any(String)]); await answer(app, item!, "decline"); return item!;
    };
    const some = await ask(when("used >= 90"));
    expect(some.asks).toBe("Change when it starts a case?");
    expect(some.because).toContain("The same comes back. The new condition: used >= 90. 2 of the 3 cases it cites would have started all the same.");
    expect((await ask(when("used < 10"))).because).toContain("0 of the 3 cases");
    // Nothing is said that the cases do not tell, or that is not about a condition.
    expect((await ask(when("colour = red"))).because).not.toContain("all the same");
    expect((await ask({ watches: [...when("used < 10").watches, { kind: "calendar", recurrence: { kind: "daily", time: "04:00", timezone: "UTC" } }] })).because).not.toContain("all the same");
    const words = await ask({ priority: 4, direction: "New words" });
    expect(words.asks).toBe("Change what it looks after and how much it matters?"); expect(words.because).not.toContain("condition");
  });
}, T);

test("J-CHANGES: a team that was allowed to narrows and ends its own duty by itself; anything wider, looser or not its own asks, by whatever way it comes", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), l = loop(app), found = await cases(app, id, spots), allows = ["duty.revise", "duty.retire", "routine.change"];
    const duty = await give(app, id, { limits: { open: 2, perDay: 9, tokens: 1_000 }, doneWhen: ["Looked at", "Counted"], priority: 3, claims: [{ resource: "crane", amount: 2 }], watches: [...on("shelf.empty"), ...on("shelf.low")], allows });
    await go(app, "resource.set", { resource: "crane", amount: 9, why: "Nine" });
    const other = await give(app, id, { title: "Other", serves: { kind: "policy", name: "Keep it cheap" }, watches: on("price") });
    await hear(app, "one"); await l.turn();
    const mine = (await read(app, id)).cases.find((c: Any) => c.origin?.id === duty).caseId, base = { reason: "Less is enough", shows: "dirt = yes", evidence: found };
    const revise = (terms: Any, from = mine, target = duty) => says(l, id, from, { ...base, kind: "duty.revise", target, terms });
    for (const [terms, what] of [
      [{ limits: { tokens: 2_000 } }, "limits.tokens"], [{ limits: { open: 3 } }, "limits.open"], [{ limits: { perDay: 10 } }, "limits.perDay"], [{ limits: { payment: 5 } }, "limits.payment"], [{ doneWhen: ["Looked at"] }, "doneWhen"],
      [{ priority: 4 }, "priority"], [{ claims: [{ resource: "crane", amount: 3 }] }, "claims"], [{ claims: [{ resource: "crane", amount: 1 }] }, "claims"], [{ watches: [...on("shelf.empty"), ...on("shelf.empty")] }, "watches"], [{ allows: [...allows, "team.form"] }, "allows"], [{ watches: [...on("shelf.empty"), ...on("shelf.low"), ...on("shelf.full")] }, "watches"], [{ failuresBeforePause: 9 }, "failuresBeforePause"],
      [{ expiresAt: new Date(Date.now() + 60 * DAY).toISOString() }, "expiresAt"], [{ direction: "Do as you like" }, "direction"], [{ effects: [{ subject: "stock", change: "raise" }] }, "effects"], [{ intervene: "stock = 0" }, "intervene"], [{ endWhen: "stock = 0" }, "endWhen"], [{ startNow: true }, "startNow"], [{ windows: [{ subject: "crane", from: "08:00", to: "09:00", use: "needs" }] }, "windows"], [{ title: "Another" }, "title"],
    ] as const) {
      const c = await revise(terms);
      expect([what, c.status]).toEqual([what, "waiting"]);
      expect(c.because).toContain(what);
    }
    expect((await revise({ doneWhen: [] })).status).toBe("refused");
    // The same narrowing for a duty that is not its own, and from a case nobody allowed anything: a person opened it.
    expect((await revise({ priority: 1 }, mine, other)).because).toContain("another standing responsibility");
    expect((await revise({ priority: 1 }, found[0]!)).status).toBe("waiting");
    expect((await mandateOf(app, duty)).revision).toBe(1);

    const less = await revise({ limits: { perDay: 4 }, watches: on("shelf.empty"), doneWhen: ["Looked at", "Counted", "Signed"] });
    expect([less.status, less.decidedBy]).toEqual(["applied", null]);
    const m = await mandateOf(app, duty);
    expect([m.terms.limits.perDay, m.terms.watches.length, m.terms.doneWhen.length, m.history.length]).toEqual([4, 1, 3, 1]);
    expect(m.history[0].why).toContain("Less is enough");
    expect((await says(l, id, mine, { ...base, kind: "duty.retire", target: other })).status).toBe("waiting");
    const retired = await says(l, id, mine, { ...base, kind: "duty.retire", target: duty });
    expect([retired.status, retired.decidedBy, retired.answers.needsAuthority.value]).toEqual(["applied", null, null]);
    expect(retired.settled).toMatchObject({ note: "Allowed beforehand" });
    expect(await mandateOf(app, duty)).toBeUndefined(); // no longer among those at work
    // MAND-9: read back persisted ended mandate status, reason, and change approval record.
    const endedRecord = (await go(app, "mandate.list", { includeEnded: true })).mandates.find((x: Any) => x.mandateId === duty);
    expect(endedRecord).toMatchObject({ status: "ended", over: expect.stringContaining("Less is enough") });
    const persistedRetire = (await go(app, "change.list", {})).changes.find((x: Any) => x.id === retired.id);
    expect(persistedRetire).toMatchObject({ status: "applied", decidedBy: null, settled: expect.objectContaining({ note: "Allowed beforehand" }) });
    // Wider change on `other` remains unapplied pending a person's answer.
    expect((await mandateOf(app, other)).status).toBe("active");
    // Its permission ended with it.
    expect((await says(l, id, mine, { ...base, kind: "duty.revise", target: other, terms: { priority: 1, direction: "x" } })).status).toBe("waiting");
  });
}, T);

test("J-CHANGES: a team for a while is made without a person inside what was allowed, does real work, is dissolved and starts nothing more", async () => {
  await withExpertApp(quiet, async (app) => {
    const three = shop("store", { interactions: [step("look", "Clerk"), step("count", "Counter", { after: ["look"] }), step("settle", "Gate", { kind: "settlement", after: ["count"] })], roles: [{ name: "Clerk" }, { name: "Counter" }, { name: "Gate" }, { name: "Manager" }] });
    const id = await start(app, "Store", three, [...machineHeld, holds("Counter", "institution", await start(app, "Counters", shop("counters"), machineHeld))]), l = loop(app), found = await cases(app, id, spots);
    const duty = await give(app, id, { limits: { open: 3, perDay: 3, tokens: 1_000 }, allows: ["team.form", "team.dissolve"] });
    await hear(app, "one"); for (let n = 0; n < 4; n++) await l.turn();
    const mine = (await read(app, id)).cases.find((c: Any) => c.origin?.id === duty).caseId, base = { reason: "One big spill", shows: "dirt = yes", evidence: found };
    const form = (steps: string[], from = mine) => says(l, id, from, { ...base, kind: "team.form", terms: { title: "Spill team", steps } });
    expect((await form(["look"])).because).toContain("Nobody in it would check");
    expect((await form(["look", "nothing"])).because).toContain("no step called nothing");
    const made = await form(["look", "settle"]);
    expect([made.status, made.decidedBy]).toEqual(["applied", null]);
    const team = made.effect.institutionId, [c] = (await read(app, team)).cases;
    expect([c.status, c.origin.id, (await read(app, team)).institution.temporary.of]).toEqual(["done", duty, id]);
    // Counted with all the others of that duty. The first was settled by the program that also did the counting, so it stopped.
    expect(await mandateOf(app, duty).then((m) => [m.settled, m.stopped])).toEqual([1, 1]);
    expect((await form(["look", "settle"])).because).toContain("was made for the same steps");
    // What it was made with is all it has: it cannot change the duty of the team it came from.
    expect((await says(l, team, c.caseId, { ...base, kind: "team.dissolve", target: id })).status).toBe("waiting");
    const ended = await says(l, id, mine, { ...base, kind: "team.dissolve", target: team }); expect(`${ended.status}: ${ended.because}`).toStartWith("applied");
    expect((await read(app, team)).institution.status).toBe("retired");
    await expect(go(app, "institution.open_case", { institutionId: team, facts: {}, text: "x" })).rejects.toThrow("Activate");
    await expect(go(app, "mandate.propose", { institutionId: team, title: "x" })).rejects.toThrow();
    expect((await read(app, team)).cases).toHaveLength(1);
    // As many cases today as allowed: now a person is asked. So is one from a case nobody allowed it.
    await hear(app, "two"); await l.turn();
    expect((await form(["look", "settle"])).status).toBe("waiting");
    expect((await form(["count", "settle"], found[0]!)).status).toBe("waiting");

    // One that nobody dissolves is over when its time is, whatever it still had open.
    l.clock.now += DAY; await l.turn();
    const late = await says(l, id, mine, { ...base, kind: "team.form", terms: { title: "Count team", steps: ["look", "count", "settle"], until: new Date(l.clock.now + 3_600_000).toISOString() } });
    expect(late.status).toBe("applied");
    l.clock.now += 2 * 3_600_000; await l.turn();
    expect((await read(app, late.effect.institutionId)).institution.status).toBe("retired");
  });
}, T);

test("J-CHANGES: a routine, a limit and who holds a role change by the same way, and change how work runs", async () => {
  await withExpertApp(quiet, async (app) => {
    const steps = [step("look", "Clerk"), step("polish", "Clerk", { after: ["look"] }), step("settle", "Gate", { kind: "settlement", after: ["polish"] })];
    const id = await start(app, "Store", shop("store", { interactions: steps }), machineHeld), l = loop(app), found = await cases(app, id, spots), base = { reason: "It is never needed", shows: "dirt = yes", evidence: found };
    const yes = async (raw: Any) => { const c = await says(l, id, found[0]!, { ...base, ...raw }); expect([c.because, c.status]).toEqual([c.because, "waiting"]); const [i] = await waiting(app); await answer(app, i!, "approve"); };
    expect((await says(l, id, found[0]!, { ...base, kind: "routine.change", target: id, terms: { without: ["settle"] } })).because).toContain("cannot be left out");
    await yes({ kind: "routine.change", target: id, terms: { without: ["polish"] } });
    const [one] = await cases(app, id, [{ shelf: "Q" }]), done = (await read(app, id)).cases.find((c: Any) => c.caseId === one);
    expect([done.status, done.steps.map((s: Any) => s.status)]).toEqual(["done", ["done", "skipped", "done"]]);

    await yes({ kind: "resource.change", target: "crane", terms: { amount: 2 } });
    expect((await go(app, "mandate.list", {})).resources).toMatchObject([{ resource: "crane", amount: 2 }]);
    expect((await says(l, id, found[0]!, { ...base, kind: "resource.change", target: "crane", terms: { amount: 2 } })).because).toContain("2 already");

    // A role is filled by what a team can do. Those that may not hold it are passed over, and one that is named is refused.
    const makes = (title: string, more: Partial<Manifest> = {}, held = machineHeld) => start(app, title, shop(title.toLowerCase(), { interactions: [step("look", "Clerk", { resource: "Clean floor" })], ...more }), held); // Hall settles it: a gate of their own would be the same program
    const asks = await start(app, "Hall", shop("hall", { interactions: [step("wash", "Washer", { resource: "Clean floor" }), step("check", "Checker", { kind: "review", reviews: "wash" }), step("settle", "Gate", { kind: "settlement", after: ["check"] })], roles: [{ name: "Washer" }, { name: "Checker" }, { name: "Gate" }, { name: "Manager" }, { name: "Clerk" }] }),
      [holds("Washer", "program", "facts.present", "shelf"), holds("Checker", "institution", await makes("Alpha")), ...machineHeld]);
    const hall = await cases(app, asks, spots), need = (more: Any = {}) => says(l, asks, hall[0]!, { ...base, evidence: hall, kind: "capability.need", terms: { role: "Washer", ...more } });
    expect((await need()).because).toContain("Alpha"); // it checks this very work, so it may not do it
    // Gated by the program that settles Hall's work: it could never do this for Hall, so it is not proposed.
    await makes("Gated", { interactions: [step("look", "Clerk", { resource: "Clean floor" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })] });
    expect((await need()).because).toContain("would do settle there and settle for Hall");
    const beta = await makes("Beta"), fit = await need();
    expect([fit.status, fit.terms.binding.participant]).toEqual(["waiting", beta]);
    expect((await need({ binding: { substrate: "program", participant: "no.such.program" } })).status).toBe("refused");
    await answer(app, (await waiting(app))[0]!, "approve");
    await cases(app, asks, [{ shelf: "R" }]);
    expect((await read(app, beta)).cases).toHaveLength(1);
  });
}, T);

test("J-CHANGES: an Expert looks at the organization only where its team was allowed to, and only while that holds", async () => {
  const w = crew(() => ({}));
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const held = [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)], open = { limits: { open: 3, perDay: 9, tokens: 100_000 } };
    const may = await start(app, "Seer", shop("seer"), held), not = await start(app, "Blind", shop("blind"), held), l = loop(app);
    const seer = await give(app, may, { ...open, watches: on("a"), allows: ["organization.overview"] });
    await give(app, not, { ...open, title: "Blind duty", serves: { kind: "policy", name: "Keep it clean" }, watches: on("b") });
    w.first = "organization_overview";
    const look = async (type: string, n: string) => { w.saw.length = 0; w.offered.length = 0; await hear(app, n, { shelf: "A", stock: 1 }, { type }); await l.turn(); await w.idle(app); await l.turn(); return w.saw.join("\n"); };
    const seen = await look("a", "1");
    expect(seen).toContain("Blind duty"); expect(seen).toContain("declared"); expect(seen).toContain("observed");
    expect(w.offered.flat()).toContain("organization_overview");
    const blind = await look("b", "2");
    expect(w.offered.flat()).not.toContain("organization_overview");
    expect(blind).not.toContain("Blind duty");
    // The permission is taken back, and the next look is refused.
    await go(app, "mandate.manage", { mandateId: seer, action: "revise", terms: { allows: [] }, why: "No longer" });
    expect(await look("a", "3")).not.toContain("Blind duty");
    expect(w.offered.flat()).not.toContain("organization_overview");
  });
}, T);

/** Work, a check, an approval and a release: the last two are for people. */
const gated = (name: string, more: Partial<Manifest> = {}): Manifest => shop(name, { roles: [{ name: "Helper" }, { name: "Clerk" }, { name: "Gate" }, { name: "Manager" }], interactions: [step("look", "Clerk"), step("check", "Gate", { kind: "review", reviews: "look" }), step("approve", "Manager", { kind: "decision", after: ["check"] }), step("publish", "Manager", { kind: "settlement", after: ["approve"], requires_person: true })], policies: [{ name: "Keep the shelves full" }, { name: "Keep it clean" }, { name: "Keep it cheap" }, { name: "Apart", separates: ["Clerk", "Manager"] }], ...more });
const base = (found: readonly string[], more: Any = {}) => ({ reason: "It is better", shows: "dirt = yes", evidence: found, ...more });

test("J-CHANGES: a team for a while keeps whoever judges its work, or a person is asked; it makes no team, takes no duty and does not act for the one it came from", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Press", gated("press"), [...machineHeld, holds("Helper", "person", "Hal")]), l = loop(app), found = await cases(app, id, spots), wide = { limits: { open: 5, perDay: 20, tokens: 100_000 } };
    const duty = await give(app, id, { ...wide, allows: ["team.form", "team.dissolve", "duty.revise", "duty.retire", "case.open"] });
    await hear(app, "one"); await l.turn();
    const mine = (await read(app, id)).cases.find((c: Any) => c.origin?.id === duty).caseId, form = (title: string, steps: string[]) => says(l, id, mine, base(found, { kind: "team.form", terms: { title, steps } }));
    for (const [title, steps, lost] of [["No approval", ["look", "check", "publish"], "approve"], ["Nobody", ["look", "check"], "approve, publish"], ["No release", ["look", "check", "approve"], "publish"]] as const) {
      const c = await form(title, [...steps]);
      expect([title, c.status]).toEqual([title, "waiting"]);
      expect(c.because).toContain(`do without ${lost}`);
    }
    // The same where a program is the gate before what is kept.
    const mill = await start(app, "Mill", shop("mill", { roles: [{ name: "Guard" }, { name: "Clerk" }, { name: "Gate" }, { name: "Manager" }], interactions: [step("admit", "Guard"), step("look", "Clerk", { after: ["admit"] }), step("settle", "Gate", { kind: "settlement", after: ["look"] })] }), [...machineHeld, holds("Guard", "program", "facts.present", "shelf")]), milled = await cases(app, mill, spots);
    const md = await give(app, mill, { ...wide, title: "Mill duty", serves: { kind: "policy", name: "Keep it cheap" }, watches: on("mill"), allows: ["team.form"] }); await hear(app, "m", { shelf: "A" }, { type: "mill" }); await l.turn();
    const cut = await says(l, mill, (await read(app, mill)).cases.find((c: Any) => c.origin?.id === md).caseId, base(milled, { kind: "team.form", terms: { title: "Unguarded", steps: ["look", "settle"] } }));
    expect([cut.status, cut.terms.leavesOut]).toEqual(["waiting", ["admit"]]);

    // With all of them it is made at once, and every rule of its team came with it.
    const made = await form("Whole", ["look", "check", "approve", "publish"]);
    expect(made.status).toBe("applied");
    const team = made.effect.institutionId, view = await read(app, team), [work] = view.cases;
    expect(view.manifest.policies.map((p: Any) => p.name)).toContain("Apart");
    expect(work.origin.id).toBe(duty);
    // It works for that duty, and may not do to it what the team that has it may.
    for (const raw of [{ kind: "duty.revise", target: duty, terms: { priority: 0, limits: { perDay: 1 } } }, { kind: "duty.retire", target: duty }]) expect((await says(l, team, work.caseId, base(found, raw))).status).toBe("waiting");
    expect((await mandateOf(app, duty)).revision).toBe(1);
    expect((await says(l, team, work.caseId, base(found, { kind: "team.form", terms: { title: "Again", steps: ["look", "check", "approve", "publish"] } }))).because).toContain("made for a while");
    expect((await says(l, team, work.caseId, newDuty(found))).because).toContain("made for a while");
    expect((await says(l, id, mine, base(found, { kind: "duty.reassign", target: duty, to: team }))).because).toContain("made for a while");
  });
}, T);

test("J-CHANGES: a yes only goes forward: what cannot be done is tried again from what was agreed, once, and never undoes what a person did after it", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), yard = await start(app, "Yard", shop("yard"), machineHeld), l = loop(app), found = await cases(app, id, spots), duty = await give(app, id, { limits: { open: 5, perDay: 20, tokens: 100_000 }, allows: ["case.open"] });
    const act = async (capability: string, input: Any): Promise<Any> => await l.institutions.command(capability, input, { tenant: "local", actor: { id: "operator", kind: "user" } } as never) as Any;
    const agree = async (raw: Any) => { const c = await says(l, id, found[0]!, base(found, raw)); expect([c.status, c.because]).toEqual(["waiting", c.because]); return [c.id, await act("change.answer", { changeId: c.id, choice: "approve", expectedDigest: c.digest })] as const; };
    const stands = async (changeId: string) => (await go(app, "change.list", {})).changes.find((c: Any) => c.id === changeId);
    /** The next write of this kind does not happen, as when the machine stops there. */
    const stopAt = (method: "save" | "remember", when: (c: Any) => boolean) => { const changes = l.institutions.standing.changes as Any, real = changes[method].bind(changes); changes[method] = async (t: string, c: Any, ...rest: unknown[]) => { if (when(c)) throw new Error("stopped"); return real(t, c, ...rest); }; };

    // The other team cannot take it now. The one that has it keeps it, and nobody is asked again.
    const folder = l.institutions.standing as Any, real = folder.folder.bind(folder); folder.folder = async () => { throw new Error("That folder is not open in Workbench"); };
    const [move, said] = await agree({ kind: "duty.reassign", target: duty, to: yard });
    expect(said).toMatchObject({ status: "approved", because: expect.stringContaining("folder is not open") });
    expect((await mandateOf(app, duty)).status).toBe("active");
    expect((await waiting(app)).map((i) => [i.asks, i.choices.map((c: Any) => c.id)])).toEqual([["Go on trying?", ["leave"]]]);
    folder.folder = real; l.clock.now += 61_000; await l.turn();
    expect((await stands(move)).status).toBe("applied");
    const next = (await stands(move)).effect.mandateId;
    expect([await mandateOf(app, duty), (await mandateOf(app, next)).institutionId]).toEqual([undefined, yard]);
    expect(await waiting(app)).toEqual([]);

    // Stopped after it was done and before that was written down; a person then set it to something else. Theirs stays.
    stopAt("save", (c) => c.status === "applied");
    const c = await says(l, id, found[0]!, base(found, { kind: "resource.change", target: "crane", terms: { amount: 2 } }));
    await expect(act("change.answer", { changeId: c.id, choice: "approve", expectedDigest: c.digest })).rejects.toThrow("stopped");
    expect((await stands(c.id)).status).toBe("approved");
    await go(app, "resource.set", { resource: "crane", amount: 7, why: "Seven came" });
    l.again(); await l.turn();
    expect([(await stands(c.id)).status, (await go(app, "mandate.list", {})).resources[0].amount]).toEqual(["applied", 7]);

    // Stopped after it was written down: the list is put right, and the same may be proposed again.
    stopAt("remember", (x) => x.status !== "waiting");
    const r = await says(l, id, found[0]!, base(found, { kind: "resource.change", target: "lift", terms: { amount: 2 } }));
    await expect(act("change.answer", { changeId: r.id, choice: "approve", expectedDigest: r.digest })).rejects.toThrow("stopped");
    l.again(); await l.turn();
    expect((await l.institutions.standing.work("local")).matters ?? {}).toEqual({});
    expect((await says(l, id, found[0]!, base(found, { kind: "resource.change", target: "lift", terms: { amount: 3 } }))).status).toBe("waiting");
  });
}, T);

test("J-CHANGES: a case that a permission allowed is opened under that duty or not at all, also when the duty ended before it could be", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), l = loop(app), same = await cases(app, id, [1, 2, 3].map(() => ({ shelf: "Z", dirt: "yes" }))), duty = await give(app, id, { limits: { open: 5, perDay: 20, tokens: 100_000 }, allows: ["case.open"] });
    await hear(app, "one"); await l.turn();
    const mine = (await read(app, id)).cases.find((c: Any) => c.origin?.id === duty).caseId, standing = l.institutions.standing as Any;
    expect((await says(l, id, mine, newDuty(same, {}, { doneWhen: [] }))).status).toBe("refused");
    const before = (await read(app, id)).cases.length;
    // MAND-8: delegated temporary case.open sets answers.needsAuthority.value === null agreeing with approved/decidedBy=null.
    standing.openUnder = async () => { throw new Error("stopped"); };
    await expect(says(l, id, mine, newDuty(same))).rejects.toThrow("stopped");
    const savedDelegated = (await go(app, "change.list", {})).changes.find((x: Any) => x.outcome === "case-here");
    expect(savedDelegated.answers.needsAuthority.value).toBeNull();
    expect(savedDelegated.decidedBy).toBeNull();
    await go(app, "mandate.manage", { mandateId: duty, action: "end" });
    l.again(); await l.turn(); await l.turn();
    // MAND-4: after mandate termination, recovery must NOT open any new case; the case count stays unchanged.
    const all = (await read(app, id)).cases;
    expect(all).toHaveLength(before);
  });
}, T);

test("J-CHANGES: a no covers the same thing in other words or another order; cases of others and claims true of any case show nothing; whoever has it already is named for every kind", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Store", shop("store"), machineHeld), yard = await start(app, "Yard", shop("yard"), machineHeld), beta = await start(app, "Beta", shop("beta", { interactions: [step("look", "Clerk", { resource: "Dust" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })] }), machineHeld), l = loop(app), found = await cases(app, id, spots), theirs = await cases(app, yard, spots);
    const duty = await give(app, id, { watches: [...on("a"), ...on("b"), ...on("c")] }), ask = (raw: Any) => says(l, id, found[0]!, base(found, raw)), steps = shop("three", { interactions: [step("look", "Clerk"), step("one", "Clerk", { after: ["look"] }), step("two", "Clerk", { after: ["one"] }), step("settle", "Gate", { kind: "settlement", after: ["two"] })] });
    const three = await start(app, "Three", steps, machineHeld), many = await cases(app, three, spots);
    const no = async (first: Any, again: Any, from = id, all = found) => {
      const c = await says(l, from, all[0]!, base(all, first)); expect([c.because, c.status]).toEqual([c.because, "waiting"]);
      await answer(app, (await waiting(app)).find((i) => i.id === `change:${c.id}`)!, "decline");
      expect((await says(l, from, all[0]!, base(all, again))).because).toContain("said no");
    };
    await no({ kind: "duty.revise", target: duty, terms: { direction: "Do it so" } }, { kind: "duty.revise", target: duty, terms: { direction: "Do it so, please" } });
    await no({ kind: "duty.revise", target: duty, terms: { watches: [...on("a"), ...on("b")] } }, { kind: "duty.revise", target: duty, terms: { watches: [...on("b"), ...on("a")] } });
    await no({ kind: "routine.change", target: three, terms: { without: ["one", "two"] } }, { kind: "routine.change", target: three, terms: { without: ["two", "one"] } }, three, many);
    const role = (reason: string) => ({ kind: "capability.need", terms: { role: "Clerk", binding: { substrate: "institution", participant: beta, reason, instructions: reason } } });
    await no(role("It is good"), role("It is very good"));
    await no(newDuty(found, {}, { watches: [...on("x"), ...on("y")] }), newDuty(found, {}, { watches: [...on("y"), ...on("x")] }));

    expect((await ask({ kind: "duty.retire", target: duty, evidence: theirs })).because).toContain("cites 0 cases");
    for (const shows of ["case_tokens >= 0", "case_status = done", "case_late = false"]) expect((await ask({ kind: "duty.retire", target: duty, shows })).because).toContain("any case that went well");

    await give(app, yard, { title: "Yard cleaning", serves: { kind: "policy", name: "Keep it clean" }, watches: on("dirty") });
    expect((await ask({ kind: "duty.revise", target: duty, terms: { serves: { kind: "policy", name: "Keep it clean" }, watches: on("dirty") } })).answers.coveredBy.value).toBe("Yard");
    const mine = await give(app, id, { title: "Also cleaning", serves: { kind: "policy", name: "Keep it cheap" }, watches: on("dirty") }, true);
    expect((await ask({ kind: "duty.reassign", target: mine, to: beta })).answers.coveredBy.value).toBe("Yard");
  });
}, T);

test("J-CHANGES: who decides comes from the records, never from the proposal; a team that is dissolved keeps no duty and sees nothing more", async () => {
  await withExpertApp(quiet, async (app) => {
    const held = [...machineHeld, holds("Helper", "person", "Hal")], id = await start(app, "Press", gated("press"), held), other = await start(app, "Other", gated("other"), held), l = loop(app), found = await cases(app, id, spots), about = await cases(app, other, spots);
    const mine = await says(l, id, found[0]!, newDuty(found, {}, { owner: "Helper" }));
    expect(mine.status).toBe("waiting");
    expect(mine.decidedBy).toMatchObject({ institution: "Press", role: "Manager", holder: "Mara", actorId: "operator" });
    const duty = await give(app, other, { allows: ["organization.overview"] });
    expect(await l.institutions.standing.lets("local", other, "organization.overview")).toBe(true);
    const gone = await says(l, id, found[0]!, base(about, { kind: "team.dissolve", target: other, terms: { owner: "Helper" } }));
    expect([gone.status, gone.terms]).toEqual(["waiting", undefined]);
    expect(gone.decidedBy).toMatchObject({ institution: "Other", role: "Manager", holder: "Mara", actorId: "operator" });
    await answer(app, (await waiting(app)).find((i) => i.id === `change:${gone.id}`)!, "approve");
    expect([(await read(app, other)).institution.status, await mandateOf(app, duty), await l.institutions.standing.lets("local", other, "organization.overview")]).toEqual(["retired", undefined, false]);
  });
}, T);
