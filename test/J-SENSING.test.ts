// What happens in the world, and in the work itself, starts what is needed once and nothing twice. What allowed a case can end
// while it is under way: then nothing more is started until a person says so. And who gets work, whether it starts and who
// decides follow from the model and from what was observed.
import { expect, test } from "bun:test";
import type { Binding, Manifest } from "../src/institutions/types.ts";
import { type ExpertTestApp, withExpertApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { type Any, crew, DAY, give, go, hear, items, loop, machine, machineHeld, mandateOf, quiet, start, terms, team as scripted } from "./standing-helpers.ts";

const T = 280_000, HOUR = 3_600_000;
const shop = (name: string, more: Partial<Manifest> = {}): Manifest => ({ ...machine(name), policies: [{ name: "Keep the shelves full" }, { name: "Keep it clean" }, { name: "Answer" }], ...more });
const on = (...types: string[]) => types.map((t) => { const [source, type] = t.split("/"); return { kind: "event", source, type, when: null }; });
const read = async (app: ExpertTestApp, institutionId: string): Promise<Any> => go(app, "institution.read", { institutionId });
const cases = async (app: ExpertTestApp, id: string): Promise<Any[]> => (await read(app, id)).cases;
const stepOf = (c: Any, id: string): Any => c.steps.find((s: Any) => s.interaction === id);
type Loop = ReturnType<typeof loop>;
/** A person's act at the time the test has set. */
const act = async (l: Loop, capability: string, input: Any, actorId = "operator"): Promise<Any> => await l.institutions.command(capability, input, { tenant: "local", actor: { id: actorId, kind: "user" } } as never) as Any;
const owed = async (l: Loop, kind?: string): Promise<Any[]> => ((await act(l, "institution.attention", {})).items as Any[]).filter((i) => !kind || i.kind === kind);
const reply = (l: Loop, i: Any, choice: string, note = "", actorId?: string) => act(l, "institution.answer", { item: i.id, choice, expectedDigest: i.digest, ...(note ? { note } : {}) }, actorId ?? "operator");
const wide = { limits: { open: 5, perDay: 50, tokens: 1_000_000, payment: 0 } }, always = { stock: 1, shelf: "A" };
/** A person looks, a program packs, another program settles. */
// For teams that work for another one here: another gate than its own, as nobody settles what they worked on.
const helpers: Binding[] = machineHeld.map((b) => (b.role === "Gate" ? holds("Gate", "program", "facts.present", "shelf") : b));
const packing = (name: string, more: Any = {}) => shop(name, { interactions: [step("look", "Manager", { requires_person: true, ...more }), step("pack", "Clerk", { after: ["look"] }), step("settle", "Gate", { kind: "settlement", after: ["pack"] })] });
/** The same work for another team here, which settles it: a gate of its own would be the same program. */
const ungated = (name: string) => { const m = packing(name); return { ...m, interactions: m.interactions.filter((i) => i.kind !== "settlement") }; };

test("J-SENSING: a commit, a failed check, a request, a reading, a dependency and the clock each open one case, and nothing opens two", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Desk", shop("desk"), machineHeld), l = loop(app);
    await give(app, id, { ...wide, facts: always, watches: [...on("ci/check.failed", "support/request", "npm/release"), { kind: "event", source: "meter", type: "reading", when: "heat > 90" }, { kind: "repository", everyMinutes: 5 }, { kind: "calendar", recurrence: { kind: "daily", time: "09:00", timezone: "UTC" } }] });
    const told = (source: string, type: string, eventId: string, facts: Any = {}) => go(app, "mandate.observe", { source, type, eventId, facts });
    // From here on the folder stands at this commit.
    l.clock.now += 6 * 60_000; await l.turn(); await l.turn();
    let n = (await cases(app, id)).length; const adds = async (more: number, fn: () => Promise<unknown>) => { await fn(); await fn(); await l.turn(); await l.turn(); expect(await cases(app, id)).toHaveLength(n += more); };
    await l.turn();
    await adds(1, () => told("ci", "check.failed", "run-1", { check: "unit" }));
    await adds(1, () => told("support", "request", "mail-1", { from_customer: true }));
    await adds(1, () => told("npm", "release", "lib@2", { library: "lib" }));
    await adds(0, () => told("meter", "reading", "r1", { heat: 80 }));
    await adds(1, () => told("meter", "reading", "r2", { heat: 95 }));
    await adds(0, () => told("nobody", "listens", "x"));
    l.clock.now += 6 * 60_000; await adds(0, async () => {});
    l.clock.commit = "b".repeat(40); l.clock.now += 6 * 60_000; await adds(1, async () => {});
    // To just after the next 09:00 there is, and no commit since.
    const next = new Date(l.clock.now); next.setUTCHours(9, 1, 0, 0); if (next.getTime() <= l.clock.now) next.setUTCDate(next.getUTCDate() + 1);
    l.clock.now = next.getTime(); await adds(1, async () => {});
    expect((await cases(app, id)).every((c) => c.status === "done")).toBe(true);
  });
}, T);

test("J-SENSING: a promise not kept, a check that failed, a failure that comes back, time that ran out and a limit reached open one case each where a team listens", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), work = await start(app, "Packing", packing("packing", { within_minutes: 30 }), machineHeld), sums = await start(app, "Sums", shop("sums", { interactions: [step("look", "Clerk"), step("check", "Gate", { kind: "review", reviews: "look" }), step("settle", "Manager", { kind: "settlement", after: ["check"] })] }), [machineHeld[0]!, holds("Gate", "program", "facts.compare", "total >= 0"), machineHeld[2]!]), care = await start(app, "Care", shop("care"), machineHeld);
    const from = (id: string) => `institution:${id}`;
    await give(app, care, { ...wide, facts: always, watches: on(...["commitment.missed", "authority.expired", "resource.exhausted"].map((t) => `${from(work)}/${t}`), ...["check.failed", "failure.recurring"].map((t) => `${from(sums)}/${t}`)).map((w) => ({ ...w })) });
    const why = async () => (await cases(app, care)).map((c) => c.text.split("Why now: ")[1].split(" from ")[0]).sort();
    const pack = await give(app, work, { ...wide, facts: always, claims: [{ resource: "crane", amount: 1 }], expiresAt: new Date(l.clock.now + 2 * DAY).toISOString() });
    await act(l, "resource.set", { resource: "crane", amount: 1, why: "One" });
    await hear(app, "one"); await l.turn();
    expect(await why()).toEqual([]);
    l.clock.now += 31 * 60_000; for (let n = 0; n < 4; n++) await l.turn();
    expect(await why()).toEqual(["commitment.missed"]);
    expect((await owed(l, "step"))[0]!.because).toContain("It was due at");
    // The one crane is in use, so the next piece of work has to wait for it.
    await act(l, "resource.set", { resource: "crane", amount: 0, why: "Broken" });
    await hear(app, "two"); for (let n = 0; n < 4; n++) await l.turn();
    expect(await why()).toEqual(["commitment.missed", "resource.exhausted"]);
    const bad = await give(app, sums, { ...wide, facts: { ...always, total: -1 }, failuresBeforePause: 2, watches: on("shop/sum") });
    await hear(app, "s1", {}, { type: "sum" }); for (let n = 0; n < 3; n++) await l.turn();
    expect(await why()).toEqual(["check.failed", "commitment.missed", "resource.exhausted"]);
    await hear(app, "s2", {}, { type: "sum" }); for (let n = 0; n < 3; n++) await l.turn();
    expect(await why()).toEqual(["check.failed", "check.failed", "commitment.missed", "failure.recurring", "resource.exhausted"]);
    expect((await mandateOf(app, bad)).paused.why).toBe("failures");
    l.clock.now += 3 * DAY; for (let n = 0; n < 4; n++) await l.turn();
    expect((await why()).filter((w) => w === "authority.expired")).toHaveLength(1);
    expect((await owed(l, "paused")).map((i) => i.mandateId)).toContain(pack);
  });
}, T);

test("J-SENSING: where nobody listens a late piece of work is asked about once; more time asks again only when that is over too", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), slow = await start(app, "Slow", ungated("slow"), machineHeld);
    const id = await start(app, "Asks", shop("asks", { interactions: [step("fetch", "Clerk", { within_minutes: 60 }), step("settle", "Gate", { kind: "settlement", after: ["fetch"] })] }), [holds("Clerk", "institution", slow), ...machineHeld.slice(1)]);
    await go(app, "institution.open_case", { institutionId: id, facts: always, text: "Fetch it" });
    await l.turn(); l.clock.now += HOUR + 60_000; await l.turn(); await l.turn();
    const [late, ...more] = await owed(l, "ended");
    expect(more).toEqual([]);
    expect(late).toMatchObject({ step: "fetch", asks: "fetch is not back in time. Wait longer?", ifNothing: "It is still waited for" });
    await reply(l, late!, "wait"); await l.turn();
    expect(await owed(l, "ended")).toEqual([]);
    l.clock.now += HOUR + 60_000; await l.turn();
    const [again] = await owed(l, "ended");
    await reply(l, again!, "close"); await l.turn();
    // Both are given up: the case, and the one the other team had for it.
    expect((await cases(app, id))[0]!.closed).toBe(true); expect((await cases(app, slow))[0]!.closed).toBe(true);
    expect(await owed(l)).toEqual([]);
  });
}, T);

test("J-SENSING: when what allowed it runs out or is ended, a case under way starts no further step until a person says so", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), id = await start(app, "Packing", packing("packing"), machineHeld), look = async () => { const i = (await owed(l, "step"))[0]!; await reply(l, i, "done"); await l.turn(); };
    const duty = await give(app, id, { ...wide, facts: always, expiresAt: new Date(l.clock.now + DAY).toISOString() });
    await hear(app, "one"); await hear(app, "two"); await l.turn(); await l.turn();
    expect(await cases(app, id)).toHaveLength(2);
    l.clock.now += 2 * DAY; await l.turn();
    await look();
    const held = (await cases(app, id)).find((c) => c.held)!;
    expect([stepOf(held, "look").status, stepOf(held, "pack").status, held.status]).toEqual(["done", "pending", "waiting"]);
    const [ask] = await owed(l, "authority");
    expect(ask).toMatchObject({ caseId: held.caseId, because: '"Shelves" has run out'.length ? expect.stringContaining("has run out") : "", ifNothing: "No further step is started", who: { institution: "Packing", holder: "Mara" } });
    await hear(app, "three"); await l.turn(); await l.turn();
    expect(await cases(app, id)).toHaveLength(2);
    await expect(reply(l, { ...ask, digest: "sha256:old" }, "finish")).rejects.toThrow("changed");
    await reply(l, ask!, "finish"); await l.turn();
    expect((await cases(app, id)).find((c) => c.caseId === held.caseId)!.status).toBe("done");
    // That was for one case only. The other is held in its turn, and goes on when all of it is allowed again.
    await look();
    expect(await owed(l, "authority")).toHaveLength(1);
    await reply(l, (await owed(l, "paused"))[0]!, "renew"); await l.turn(); await l.turn();
    expect(await owed(l, "authority")).toEqual([]);
    expect((await cases(app, id)).filter((c) => c.status === "done").length).toBeGreaterThanOrEqual(2);

    // Ended by a person while two are open: nothing follows from the answer to the step that was asked before.
    await hear(app, "four"); await l.turn(); await l.turn();
    await act(l, "mandate.manage", { mandateId: duty, action: "end" });
    await look();
    const [over] = await owed(l, "authority");
    expect(over!.because).toContain("has ended");
    await reply(l, over!, "close"); await l.turn();
    expect((await cases(app, id)).find((c) => c.caseId === over!.caseId)).toMatchObject({ closed: true });

    // MAND-4: Pre-existing fresh approval cannot silently bypass a later expiry, termination, or revision;
    // revision during an open case governs its next step, and > 20 revisions preserve history from revision 1.
    const governed = await give(app, id, { ...wide, title: "Governed", facts: always, watches: on("shop/gov"), intervene: "risk = high", expiresAt: new Date(l.clock.now + 2 * DAY).toISOString() });
    await hear(app, "g1", { shelf: "A", risk: "high" }, { type: "gov" }); await l.turn();
    const [askIntervene] = await owed(l, "authority");
    await reply(l, askIntervene!, "finish"); await l.turn();
    // Case is now waiting on step "look" with a fresh approval bound to the intervention hold at revision 1.
    // Revise the mandate while the case is underway (> 20 times to also verify history retention past 20).
    for (let r = 1; r <= 22; r++) {
      await act(l, "mandate.manage", { mandateId: governed, action: "revise", terms: { direction: `Revised direction ${r}`, doneWhen: [`Criterion ${r}`] }, why: `revision ${r}` });
    }
    const revDuty = await mandateOf(app, governed);
    expect(revDuty.revision).toBe(23);
    expect(revDuty.history).toHaveLength(22);
    expect(revDuty.history.at(-1).revision).toBe(1);
    expect(revDuty.history.at(-1).terms.direction).toBe("Keep the shelves full");
    // Now expire the mandate after the earlier fresh approval: finishing "look" must still hold before "pack"!
    l.clock.now += 3 * DAY; await l.turn();
    await look();
    const afterExp = (await cases(app, id)).find((c) => c.caseId === askIntervene!.caseId)!;
    expect([stepOf(afterExp, "look").status, stepOf(afterExp, "pack").status, afterExp.status]).toEqual(["done", "pending", "waiting"]);
    expect(afterExp.text).toStartWith("Revised direction 22");
    expect(afterExp.doneWhen).toEqual(["Criterion 22"]);
    expect(afterExp.held.why).toBe("expired");
    // Renew and terminate instead: an earlier approval for expiry cannot bypass later termination.
    const [expAsk] = await owed(l, "authority");
    // Letting it finish after the duty ran out is its owner's to allow.
    await expect(reply(l, expAsk!, "finish", "", "actor:hal")).rejects.toThrow("actor:hal is not authorized");
    await reply(l, expAsk!, "finish");
    await act(l, "mandate.manage", { mandateId: governed, action: "end" });
    await l.turn();
  });
}, T);

test("J-SENSING: every rule of a duty is needed, and each one is kept", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), id = await start(app, "Packing", packing("packing", { evidence: "The number on the box" }), machineHeld), full = terms(app);
    for (const missing of ["title", "direction", "serves", "owner", "watches", "doneWhen", "limits", "expiresAt", "workspaceId", "intervene", "endWhen", "evidence"]) { const { [missing]: _gone, ...rest } = full; await expect(go(app, "mandate.propose", { institutionId: id, ...rest })).rejects.toThrow(); }
    for (const part of ["open", "perDay", "tokens", "payment"]) { const { [part]: _gone, ...limits } = full.limits; await expect(go(app, "mandate.propose", { institutionId: id, ...full, limits })).rejects.toThrow(); }
    expect((await go(app, "mandate.list", {})).mandates).toEqual([]);

    // Asked first when the risk is high, and nothing is packed before that.
    const careful = await give(app, id, { ...wide, facts: always, intervene: "risk = high", endWhen: "settled >= 2", evidence: "box_sealed = yes" });
    // Unmet mandate evidence rule prevents settlement even when all steps succeed.
    await hear(app, "no-proof", { shelf: "A", risk: "low", box_sealed: "no" }); await l.turn();
    await reply(l, (await owed(l, "step"))[0]!, "done", "Box 6"); await l.turn();
    const unmet = (await cases(app, id))[0]!;
    expect(unmet.status).toBe("stopped");
    expect(unmet.reason).toContain("Mandate evidence rule not met");

    await hear(app, "low", { shelf: "A", risk: "low", box_sealed: "yes" }); await l.turn();
    const [first] = await owed(l, "step");
    await expect(reply(l, first!, "done")).rejects.toThrow("The number on the box");
    await reply(l, first!, "done", "Box 7"); await l.turn();
    expect((await cases(app, id))[1]!.status).toBe("done");
    await hear(app, "high", { shelf: "A", risk: "high", box_sealed: "yes" }); await l.turn();
    expect((await cases(app, id))[2]).toMatchObject({ status: "waiting" });
    expect(await owed(l, "step")).toEqual([]);
    await reply(l, (await owed(l, "authority"))[0]!, "finish"); await l.turn();
    await reply(l, (await owed(l, "step"))[0]!, "done", "Box 8"); await l.turn(); await l.turn();
    // Two went well, which is all it was for.
    expect(await mandateOf(app, careful)).toBeUndefined();
    await hear(app, "more", { shelf: "A", risk: "low", box_sealed: "yes" }); await l.turn();
    expect(await cases(app, id)).toHaveLength(3);

    // It may pay 8 in all. The first 5 are paid; the second time a person is asked before anything is opened.
    const paid = await start(app, "Till", shop("till"), machineHeld), till = await give(app, paid, { ...wide, title: "Till", facts: { ...always, payment: 5 }, watches: on("shop/bill"), limits: { ...wide.limits, payment: 8 } });
    for (const n of ["1", "2"]) { await hear(app, `b${n}`, {}, { type: "bill" }); await l.turn(); await l.turn(); }
    expect(await cases(app, paid)).toHaveLength(1);
    expect((await mandateOf(app, till)).paid).toBe(5);
    const [more] = await owed(l, "paused");
    expect(more).toMatchObject({ asks: "Allow this to be paid?" });
    await reply(l, more!, "more"); await l.turn();
    expect(await cases(app, paid)).toHaveLength(2);
    // Explicit 0 payment limit stops any positive payment.
    const none = await start(app, "Free", shop("free"), machineHeld); await give(app, none, { ...wide, title: "Free", facts: { ...always, payment: 1 }, watches: on("shop/gift"), limits: { ...wide.limits, payment: 0 } });
    await hear(app, "g", {}, { type: "gift" }); await l.turn();
    expect(await cases(app, none)).toEqual([]);
  });
}, T);

test("J-SENSING: the model and what was observed say who gets the work, whether it starts and who decides", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), makes = (title: string, resource: string) => start(app, title, shop(title.toLowerCase(), { interactions: [step("make", "Manager", { resource, requires_person: true }), step("settle", "Gate", { kind: "settlement", after: ["make"] })] }), helpers);
    const any: Binding[] = [holds("Clerk", "institution", "any"), ...machineHeld.slice(1)], asks = (title: string, resource: string) => start(app, title, shop(title.toLowerCase(), { interactions: [step("get", "Clerk", { resource }), step("settle", "Gate", { kind: "settlement", after: ["get"] })] }), any);
    const red = await makes("Red", "Paint"), blue = await makes("Blue", "Paint"), wood = await makes("Wood", "Timber");
    const want = async (id: string) => { await go(app, "institution.open_case", { institutionId: id, facts: always, text: "Get it" }); await l.turn(); }, count = async () => [await cases(app, red), await cases(app, blue), await cases(app, wood)].map((c) => c.length);
    // Only what the approved model says it makes differs.
    const paint = await asks("Paints", "Paint"), timber = await asks("Timbers", "Timber"), glass = await asks("Glasses", "Glass");
    await want(timber); expect(await count()).toEqual([0, 0, 1]);
    await want(glass); expect((await cases(app, glass))[0]).toMatchObject({ status: "stopped", reason: "No team at work makes Glass" });
    // Only what was observed differs: whoever has less open gets it, and one with no room gets none.
    await want(paint); await want(paint); expect(await count()).toEqual([1, 1, 1]);
    await go(app, "resource.set", { resource: `team:${red}`, amount: 1, why: "One at a time" }); await want(paint); expect(await count()).toEqual([1, 2, 1]);
    await go(app, "resource.set", { resource: `team:${blue}`, amount: 2, why: "Two at a time" }); await want(paint); expect(await count()).toEqual([1, 2, 1]);
    expect(stepOf((await cases(app, paint)).at(-1)!, "get")).toMatchObject({ status: "working", note: expect.stringContaining("no room") });
    const [job] = (await owed(l, "step")).filter((i) => i.institution === "Red"); await reply(l, job!, "done"); await l.turn(); await l.turn();
    expect(await count()).toEqual([2, 2, 1]);

    // The same two duties want the same thing. Who is asked is whoever the model gives that decision.
    const buyer = (title: string, holder: string) => start(app, title, shop(title.toLowerCase(), { roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }, { name: "Buyer" }], interactions: [step("look", "Clerk"), step("allot", "Buyer", { kind: "decision", resource: "crane", when: "never = yes" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })] }), [...machineHeld, holds("Buyer", "person", holder)]);
    const plain = await start(app, "Plain", shop("plain"), machineHeld), ruled = await buyer("Ruled", "Bea");
    await give(app, plain, { ...wide, facts: { ...always, never: "no" }, title: "Plain", watches: on("shop/p"), claims: [{ resource: "crane", amount: 1 }] });
    await hear(app, "p", {}, { type: "p" }); await l.turn();
    expect((await owed(l, "resource")).map((i) => i.who)).toEqual([{ institution: "Plain", holder: "Mara" }]);
    await give(app, ruled, { ...wide, facts: { ...always, never: "no" }, title: "Ruled", serves: { kind: "policy", name: "Keep it clean" }, watches: on("shop/r"), claims: [{ resource: "crane", amount: 1 }] });
    await hear(app, "r", {}, { type: "r" }); await l.turn();
    expect((await owed(l, "resource")).map((i) => i.who.holder).sort()).toEqual(["Bea", "Mara"]);
  });
}, T);

test("J-SENSING: a team of teams of teams splits the work, somebody else checks it at every level, and the records alone say who asked and who settled", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), leaf = (title: string) => start(app, title, shop(title.toLowerCase()), machineHeld), east = await leaf("East"), west = await leaf("West"), judge = async (title: string, who: string) => start(app, title, shop(title.toLowerCase(), { roles: [{ name: "Judge" }], interactions: [step("look", "Judge", { kind: "settlement", requires_person: true })] }), [holds("Judge", "person", who)]);
    const near = await judge("Near", "Jo"), far = await judge("Far", "Ada");
    const level = (name: string) => shop(name, { roles: [{ name: "One" }, { name: "Two" }, { name: "Check" }, { name: "Gate" }, { name: "Manager" }], interactions: [step("first", "One"), step("second", "Two"), step("check", "Check", { kind: "review", reviews: "first" }), step("settle", "Gate", { kind: "settlement", after: ["check", "second"], requires_person: true })] });
    const held = (one: string, two: string, check: string, last = "Mo") => [holds("One", "institution", one), holds("Two", "institution", two), holds("Check", "institution", check), holds("Gate", "person", last), holds("Manager", "person", last)];
    /** Every person answers what they are asked, and the work goes on until nobody is. */
    const through = async () => { for (let n = 0; n < 12; n++) { await l.turn(); for (const i of await owed(l, "step")) await reply(l, i, i.choices[0].id, "", i.who?.holder || "operator"); } };
    await expect(start(app, "Self", level("self"), held(east, west, east))).rejects.toThrow("cannot both do first and review it");
    const middle = await start(app, "Middle", level("middle"), held(east, west, near)), top = await start(app, "Top", level("top"), held(middle, west, far, "Tea"));
    const duty = await give(app, top, { ...wide, facts: always });
    await hear(app, "one"); await through();
    const [c] = await cases(app, top), [m] = await cases(app, middle), [e] = await cases(app, east);
    expect([c!.status, m!.status, e!.status]).toEqual(["done", "done", "done"]);
    expect([c!.origin, m!.origin, e!.origin].map((o) => [o.kind, o.id, o.step])).toEqual([["mandate", duty, undefined], ["institution", c!.caseId, "first"], ["institution", m!.caseId, "first"]]);
    expect(e!.origin.chain).toEqual([duty, top, middle]);
    expect(stepOf(c!, "first")).toMatchObject({ participant: middle, status: "done", note: "Done by the team that holds it; settled" });
    expect(stepOf(c!, "check")).toMatchObject({ participant: far, verdict: "holds" });
    expect(stepOf(c!, "first").output).toContain("first");
    expect(await cases(app, west)).toHaveLength(2);
    // A limit of the lowest holds the whole up, and starts nothing in its place.
    await go(app, "resource.set", { resource: `team:${east}`, amount: 0, why: "Closed today" });
    await hear(app, "two"); for (let n = 0; n < 4; n++) await l.turn();
    expect([(await cases(app, east)).length, (await cases(app, top))[1]!.status]).toEqual([1, "running"]);
    await go(app, "resource.set", { resource: `team:${east}`, amount: 1, why: "Open" }); await through();
    expect((await cases(app, top))[1]!.status).toBe("done");
  });
}, T);

test("J-SENSING: a worker and the lead are replaced half way; the case goes on from its records, and what the old one brings late counts for nothing", async () => {
  const w = crew(() => ({})); let let_go = () => {}; const gate = new Promise<void>((r) => { let_go = r; }); let asked = () => {}; const began = new Promise<void>((r) => { asked = r; });
  const plain = w.responder;
  w.responder = async (route, request, ...rest) => { if (JSON.stringify(request).includes("You are Ann,")) { asked(); await gate; } return plain(route, request, ...rest); };
  await withExpertApp((...a) => w.responder(...a), async (app) => {
    await w.attach(app);
    const l = loop(app), m = shop("mill", { roles: [{ name: "Clerk" }, { name: "Miller" }, { name: "Gate" }, { name: "Manager" }], interactions: [step("look", "Clerk"), step("grind", "Miller", { after: ["look"] }), step("settle", "Manager", { kind: "settlement", after: ["grind"], requires_person: true })] });
    const id = await start(app, "Mill", m, [...machineHeld, holds("Miller", "expert", "Ann")]);
    const { caseId } = await go(app, "institution.open_case", { institutionId: id, facts: always, text: "Grind it" });
    await began;
    const before = (await cases(app, id))[0], old = Object.values((await app.state()).assignments).find((a) => a.parentId)!;
    const rebind = async (role: string, binding: Any) => act(l, "institution.rebind", { institutionId: id, expectedRevision: (await read(app, id)).institution.revision, role, binding, openCases: "move" });
    expect(await rebind("Miller", holds("Miller", "expert", "Bob"))).toMatchObject({ moved: 1 });
    await w.idle(app).catch(() => {}); let_go(); await w.idle(app);
    await go(app, "institution.advance", { institutionId: id, caseId });
    const [c] = await cases(app, id), ground = stepOf(c!, "grind");
    expect([ground.status, ground.participant, c!.revision]).toEqual(["done", "Bob", 2]);
    expect(ground.assignmentId).not.toBe(old.id);
    expect(stepOf(c!, "look").endedAt).toBe(stepOf(before!, "look").endedAt); // done once, and kept
    expect((await app.state()).assignments[old.id]!.status).toBe("cancelled");
    // The one who settles leaves too. What was shown to them is no longer an answer to anything.
    const [mara] = await owed(l, "step");
    await rebind("Manager", holds("Manager", "person", "Nia"));
    await expect(reply(l, mara!, "done")).rejects.toThrow("changed");
    // Nor may the account that had the role answer for the new holder, until it is said that Nia signs in with it.
    await expect(reply(l, (await owed(l, "step"))[0]!, "done")).rejects.toThrow("which account the new holder signs in with");
    await rebind("Manager", holds("Manager", "person", "Nia", "", "operator"));
    const [nia] = await owed(l, "step");
    expect(nia!.who.holder).toBe("Nia");
    await reply(l, nia!, "done");
    expect((await cases(app, id))[0]!.status).toBe("done");
    // The next holder is a team, and its own limit counts from now on.
    const slow = await start(app, "Slow", ungated("slow"), [...machineHeld.filter((b) => b.role !== "Manager"), holds("Manager", "person", "Zoe", "", "zoe")]); await go(app, "resource.set", { resource: `team:${slow}`, amount: 0, why: "Full" });
    await rebind("Miller", holds("Miller", "institution", slow));
    await go(app, "institution.open_case", { institutionId: id, facts: always, text: "Again" });
    expect([(await cases(app, slow)).length, stepOf((await cases(app, id))[1]!, "grind").note]).toEqual([0, "Slow has no room for grind now"]);
  });
}, T);

test("J-SENSING: what an Expert suspects is asked with how sure it is and holds nobody up; two teams settle it themselves, or one person is asked once", async () => {
  const w = crew(() => ({}));
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const l = loop(app), held = [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)], more = { ...wide, facts: always };
    const a = await start(app, "Alpha", shop("alpha"), held), b = await start(app, "Beta", shop("beta"), held), known = await start(app, "Past", shop("past"), machineHeld);
    const old = (await go(app, "institution.open_case", { institutionId: known, facts: always, text: "x" })).caseId;
    const da = await give(app, a, { ...more, title: "Alpha duty", watches: on("shop/a") }), db = await give(app, b, { ...more, title: "Beta duty", serves: { kind: "policy", name: "Keep it clean" }, watches: on("shop/b") });
    let n = 0; const run = async (type: "a" | "b", conflict: Any) => { const seen: string[] = []; w.says = (q) => { seen.push(q); return conflict ? { conflict } : {}; }; await hear(app, `${++n}`, {}, { type }); await l.turn(); await w.idle(app); await l.turn(); return seen.join("\n"); };
    const thinks = (subject: string, who: string, more: Any = {}) => ({ class: "local-gain-global-loss", with: who, subject, because: "Fewer calls here mean more there", evidence: [old], certainty: 0.6, ...more });
    // Without a case on record, or without saying how sure, it is no finding at all.
    await run("a", thinks("calls", db, { evidence: ["case-made-up"] })); await run("a", thinks("calls", db, { certainty: undefined }));
    expect(await owed(l, "conflict")).toEqual([]);
    await run("a", thinks("calls", db));
    const [ask, ...none] = await owed(l, "conflict");
    expect(none).toEqual([]);
    expect(ask).toMatchObject({ standing: "inferred", because: expect.stringContaining("60% sure"), ifNothing: "Both go on as they are", recommend: null });
    expect(ask!.evidence.map((e: Any) => e.step)).toEqual([old]);
    await run("a", thinks("calls", db)); expect(await owed(l, "conflict")).toHaveLength(1);
    const settled = async () => [(await mandateOf(app, da)).settled, (await mandateOf(app, db)).settled];
    expect(await settled()).toEqual([4, 0]); // it held nobody up
    // Found again in the next case and worded differently, while it waits: one question, which shows both. Another kind of clash is another question.
    const newer = (await go(app, "institution.open_case", { institutionId: known, facts: always, text: "y" })).caseId;
    await run("a", thinks("phone calls we would stop", db, { because: "Beta counts them", evidence: [newer] }));
    const [both, ...second] = await owed(l, "conflict");
    expect(second).toEqual([]); expect(both!.id).toBe(ask!.id); expect(both!.digest).not.toBe(ask!.digest);
    expect(both!.because).toContain("Fewer calls here mean more there"); expect(both!.because).toContain("about phone calls we would stop: Beta counts them");
    expect(both!.evidence.map((e: Any) => e.step)).toEqual([old, newer]);
    // The same words about another matter are not the same report; the very same report adds nothing.
    await run("a", thinks("visits as well", db, { because: "Beta counts them" })); await run("a", thinks("visits as well", db, { because: "Beta counts them" }));
    const [all, ...third] = await owed(l, "conflict"); expect(third).toEqual([]); expect(all!.because.split("visits as well")).toHaveLength(2);
    await run("a", thinks("calls", db, { class: "duplicate-work" }));
    const other = (await owed(l, "conflict")).filter((i) => i.id !== ask!.id); expect(other).toHaveLength(1); await reply(l, other[0]!, "both");
    await reply(l, all!, "both"); await run("a", thinks("calls", db)); expect(await owed(l, "conflict")).toEqual([]);
    // Once answered, a matter that was not there before is asked about.
    await run("a", thinks("letters", db)); const [later] = await owed(l, "conflict"); expect(later!.asks).toContain("letters"); await reply(l, later!, "both");

    // What two agents say about it is kept for the person. Giving way, or refusing to, settles and orders nothing.
    await run("a", thinks("visits", db, { position: "insist" })); expect(await owed(l, "conflict")).toEqual([]);
    const heard = await run("b", thinks("visits", da, { position: "yield" }));
    expect(heard).toContain("Open between this team and another"); expect(heard).toContain("visits");
    const [still, ...rest] = await owed(l, "conflict");
    expect([still!.standing, rest]).toEqual(["inferred", []]);
    expect((await mandateOf(app, db)).against).toEqual({});
    await reply(l, still!, "both");
    // Neither gives way: deferred while negotiating below MAX_TALK, then one person is asked once at the limit.
    const cases_ = (await cases(app, a)).length + (await cases(app, b)).length;
    await run("a", thinks("mails", db, { position: "insist", because: "Alpha turn 1" })); await run("b", thinks("mails", da, { position: "insist", because: "Beta turn 1" })); await run("a", thinks("mails", db, { position: "insist", because: "Alpha turn 2" }));
    expect(await owed(l, "conflict")).toEqual([]);
    await run("b", thinks("mails", da, { position: "insist", because: "Beta turn 2" }));
    expect(await owed(l, "conflict")).toHaveLength(1);
    expect((await cases(app, a)).length + (await cases(app, b)).length).toBe(cases_ + 4); // what was asked for, and nobody extra
    expect((await items(app)).filter((i) => i.kind === "conflict")).toHaveLength(1);
  });
}, T);

test("J-SENSING: a report stays as it was written, and what it leaves open about another team is asked beside it", async () => {
  const w = crew(() => ({}));
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const l = loop(app), held = [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)], more = { ...wide, facts: always };
    const a = await start(app, "Alpha", shop("alpha"), held), b = await start(app, "Beta", shop("beta"), held);
    const da = await give(app, a, { ...more, title: "Alpha duty", watches: on("shop/a") }), db = await give(app, b, { ...more, title: "Beta duty", serves: { kind: "policy", name: "Keep it clean" }, watches: on("shop/b") });
    let n = 0;
    /** What the Expert was told on its way, and what its team has on record afterwards. */
    const run = async (answers: readonly Any[]) => {
      let questions = 0, told = ""; const before = new Set(Object.keys((await app.state()).assignments));
      w.says = (q) => { const n = (q.match(/One thing is still open/g) ?? []).length; if (n > questions) { questions = n; told = q; } return answers[Math.min(n, answers.length - 1)]!; };
      await hear(app, `${++n}`, {}, { type: "a" }); await l.turn(); await w.idle(app); await l.turn();
      const done = Object.values((await app.state()).assignments).filter((x) => !before.has(x.id) && x.handoff && !x.execution.tools.includes("team_delegate")).at(-1)!;
      return { questions, told, handoff: done.handoff as Any };
    };
    const names = `It changes what ${db} counts on`, thinks = (evidence: readonly string[], who = db) => ({ class: "downstream-effect", with: who, subject: "calls", because: "Fewer calls here mean more there", evidence, certainty: 0.6 });

    // Its own duty, and one that is made up, are nobody else's business.
    expect((await run([{ output: `I worked under ${da} and not under mandate-00000000-0000-4000-8000-000000000000` }])).questions).toBe(0);
    expect(await owed(l, "conflict")).toEqual([]);

    // Named and left at that: it is told, and says that the two do not meet.
    const apart = await run([{ output: names }, { output: names, unaffected: [db] }]);
    expect(apart).toMatchObject({ questions: 1, handoff: { output: names, unaffected: [db] } });
    expect(apart.told).toContain("Beta duty, of Beta");
    expect(await owed(l, "conflict")).toEqual([]);

    // What it says of the other team cannot be read: it hears that while it can still put it right, and then the matter is raised.
    const met = await run([{ output: names }, { output: names, conflict: thinks(["case-made-up"]) }, { output: names, get conflict() { return thinks([w.saw.join(" ").match(/the one you work in is (case-[\w-]+)/g)!.at(-1)!.slice("the one you work in is ".length)]); } }]);
    expect(met.questions).toBe(2);
    const [ask, ...none] = await owed(l, "conflict");
    expect(none).toEqual([]);
    expect(ask).toMatchObject({ standing: "inferred", because: expect.stringContaining("60% sure") });

    // It is asked twice at most. What it wrote stays, whatever it does next, and says what is open.
    const open = expect.arrayContaining([expect.stringContaining("does not say whether its work meets theirs")]);
    for (const [said, answers] of [[false, [{ output: names }]], [true, [{ output: "Looked.", conflict: { ...thinks([]), because: "They share a till" } }, { output: "Done." }]]] as const) {
      const left = await run(answers);
      expect(left.questions).toBe(2);
      expect(JSON.stringify(left.handoff.uncertainties)).toContain(said ? "They share a till" : "does not say whether its work meets theirs");
      expect(left.handoff).toMatchObject({ disposition: "result", output: said ? "Looked.\n\nAdded later:\nDone." : names });
      expect(left.handoff.conflict !== undefined).toBe(said);
    }
    // A shorter answer does not replace what it wrote, and the question is asked of both together.
    const short = await run([{ output: names, uncertainties: ["How often"] }, { output: "Done." }, { output: "Done.", disposition: "abstained" }]);
    expect(short.handoff.uncertainties).toContain("How often");
    expect(short).toMatchObject({ questions: 2, handoff: { disposition: "result", output: `${names}\n\nAdded later:\nDone.`, uncertainties: open } });
    expect((await run([{ output: names }, { output: "It does not.", unaffected: [db] }])).handoff).toMatchObject({ output: `${names}\n\nAdded later:\nIt does not.`, uncertainties: [], unaffected: [db] });
    // Work that was declined stays declined, and a team named among the failures is asked about as well.
    expect(await run([{ disposition: "declined", output: "Not mine.", failures: [names] }, { output: "It does not.", unaffected: [db] }])).toMatchObject({ questions: 1, handoff: { disposition: "declined", output: "Not mine.\n\nAdded later:\nIt does not.", uncertainties: [] } });
    // Saying that the two do not meet does not hide what it says elsewhere, and a conflict in no form at all costs no report.
    const torn = await run([{ output: "Looked.", unaffected: [db], conflicts: [{ ...thinks([]), because: "They share a till" }, "and a door"] }]);
    expect(torn).toMatchObject({ questions: 2, handoff: { disposition: "result", output: "Looked." } });
    expect(JSON.stringify(torn.handoff.uncertainties)).toMatch(/share a till.*and a door/s);
    // Something else it found settles nothing about the duty it names, and what it did say is still taken up.
    const c = await start(app, "Gamma", shop("gamma"), held), dc = await give(app, c, { ...more, title: "Gamma duty", serves: { kind: "policy", name: "Keep it clean" }, watches: on("shop/c") });
    const evidence = [Object.keys((await l.institutions.standing.work("local")).open)[0] ?? (await go(app, "institution.read", { institutionId: a })).cases[0].caseId];
    const other = await run([{ output: names, conflict: { ...thinks(evidence, dc), subject: "shelves" } }]);
    expect(other).toMatchObject({ questions: 2, handoff: { uncertainties: open, conflict: { with: dc } } });
    // Two teams at once.
    const both = await run([{ output: `${names}, and ${dc}`, conflict: { ...thinks(evidence, dc), subject: "shelves" }, conflicts: [{ ...thinks(evidence), subject: "calls" }] }]);
    expect(both).toMatchObject({ questions: 0, handoff: { uncertainties: [] } });
    const raised = await Promise.all(Object.entries((await l.institutions.standing.work("local")).matters ?? {}).flatMap(([id, k]) => (k === "conflict" ? [l.institutions.standing.conflicts.read("local", id)] : [])));
    expect(new Set(raised.map((x) => x!.between.map((p) => p.id).sort().join(" ")))).toEqual(new Set([[da, db].sort().join(" "), [da, dc].sort().join(" ")]));
  });
}, T);

test("J-SENSING: an Expert that answers in words hands over the same way, and a closing word replaces nothing", async () => {
  let db = "", closing = false; const asked: string[] = [];
  const w = crew(() => ({})), say = (text: string) => ({ message: { role: "assistant", content: text }, toolCalls: [], finishReason: "stop" }) as unknown as Awaited<ReturnType<typeof w.responder>>;
  await withExpertApp(async (route, request) => {
    const q = JSON.stringify(request.messages), last = String(request.messages.at(-1)!.content);
    if ((request.tools ?? []).some((t) => t.name === "team_delegate") || !(request.tools ?? []).some((t) => t.name === "expert_return")) return w.responder(route, request);
    asked.push(last);
    if (closing && last.includes('"ok":true')) return say("Done.");
    if (closing || q.includes("One thing is still open")) return w.responder(route, request);
    return say(`It changes what ${db} counts on`);
  }, async (app) => {
    await w.attach(app);
    const l = loop(app), held = [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)], more = { ...wide, facts: always };
    const a = await start(app, "Alpha", shop("alpha"), held), b = await start(app, "Beta", shop("beta"), held);
    await give(app, a, { ...more, title: "Alpha duty", watches: on("shop/a") }); db = await give(app, b, { ...more, title: "Beta duty", serves: { kind: "policy", name: "Keep it clean" }, watches: on("shop/b") });
    let n = 0;
    const run = async () => { const before = new Set(Object.keys((await app.state()).assignments)); await hear(app, `${++n}`, {}, { type: "a" }); await l.turn(); await w.idle(app); await l.turn(); return Object.values((await app.state()).assignments).filter((x) => !before.has(x.id) && x.handoff && !x.execution.tools.includes("team_delegate")).at(-1)!.handoff as Any; };
    w.says = () => ({ output: "Put right", unaffected: [db] });
    expect(await run()).toMatchObject({ disposition: "result", output: expect.stringMatching(/counts on\n\nAdded later:\nPut right$/), uncertainties: [], unaffected: [db] });
    expect(asked.some((x) => x.includes("One thing is still open") && x.includes("Beta duty, of Beta"))).toBe(true);
    closing = true;
    expect(await run()).toMatchObject({ disposition: "result", output: "Put right", unaffected: [db] });
    expect(asked.at(-1)).toContain('"ok":true');
  });
}, T);

test("J-SENSING: nothing an Expert says after its report replaces it, and a coordinator's words are read as well", async () => {
  let db = "", how: "expert" | "long" | "coordinator" = "expert"; const lead = scripted();
  const w = crew(() => ({})), say = (text: string) => ({ message: { role: "assistant", content: text }, toolCalls: [], finishReason: "stop" }) as unknown as Awaited<ReturnType<typeof w.responder>>;
  await withExpertApp(async (route, request) => {
    const names = (request.tools ?? []).map((t) => t.name), leads = names.includes("team_delegate"), last = String(request.messages.at(-1)!.content);
    if (!names.includes("expert_return")) return w.responder(route, request);
    if (how === "expert" && !leads && last.includes("One thing is still open")) return say("Sorry.");
    if (how === "long" && !leads) return say(last.includes("One thing is still open") ? "Sorry, shortened." : `${"x".repeat(21_000)} ${db}`);
    if (!leads) return w.responder(route, request);
    const reply = await lead.responder(route, request);
    return how === "coordinator" && !reply.toolCalls.length ? say(`This changes what ${db} counts on`) : reply;
  }, async (app) => {
    await w.attach(app); await lead.attach(app);
    const l = loop(app), held = [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)], more = { ...wide, facts: always };
    const a = await start(app, "Alpha", shop("alpha"), held), b = await start(app, "Beta", shop("beta"), held);
    await give(app, a, { ...more, title: "Alpha duty", watches: on("shop/a") }); db = await give(app, b, { ...more, title: "Beta duty", serves: { kind: "policy", name: "Keep it clean" }, watches: on("shop/b") });
    let n = 0;
    const run = async () => { const before = new Set(Object.keys((await app.state()).assignments)); await hear(app, `${++n}`, {}, { type: "a" }); await l.turn(); await w.idle(app); await l.turn(); return Object.values((await app.state()).assignments).filter((x) => !before.has(x.id)); };
    const open = [expect.stringContaining("does not say whether its work meets theirs")];
    w.says = () => ({ output: `The real report about ${db}` });
    const first = (await run()).find((x) => !x.execution.tools.includes("team_delegate"))!;
    expect(first.handoff).toMatchObject({ output: `The real report about ${db}\n\nAdded later:\nSorry.`, uncertainties: open });
    // However long it is, it is read and stays.
    how = "long";
    expect((await run()).find((x) => !x.execution.tools.includes("team_delegate"))!.handoff).toMatchObject({ output: `${"x".repeat(21_000)} ${db}\n\nAdded later:\nSorry, shortened.`, uncertainties: open });
    // In whatever form and wherever it says so, it is read and stays.
    how = "expert"; w.says = () => ({ output: "Done.", followUp: [{ team: db, why: "we change what it counts on" }] });
    const formed = (await run()).find((x) => !x.execution.tools.includes("team_delegate"))!;
    expect(formed.handoff).toMatchObject({ followUp: [JSON.stringify({ team: db, why: "we change what it counts on" })], uncertainties: open });
    w.says = () => ({ output: "Done.", evidence: [`${"x".repeat(13_000)} ${db}`] });
    expect((await run()).find((x) => !x.execution.tools.includes("team_delegate"))!.handoff).toMatchObject({ uncertainties: open });
    how = "coordinator"; w.says = () => ({ output: "Looked." });
    const second = (await run()).find((x) => x.execution.tools.includes("team_delegate"))!;
    expect(second.handoff).toMatchObject({ output: `This changes what ${db} counts on`, uncertainties: open });
    // What an Expert could not say in a readable way reaches nobody, so the coordinator that names the same team is asked all the same.
    w.says = () => ({ output: "Looked.", conflict: { class: "downstream-effect", with: db, subject: "calls", because: "They share a till", evidence: ["case-made-up"], certainty: 0.6 } });
    const third = (await run()).find((x) => x.execution.tools.includes("team_delegate"))!;
    expect(third.handoff!.uncertainties).toEqual(open);
  }, { rawCoordinator: true });
}, T);

test("J-SENSING: what an Expert raised is taken up also when its step was done again and the second answer no longer says it", async () => {
  let db = "", old = "", looked = 0, checked = 0, checks = false;
  const w = crew(() => checks
    ? { output: "Checked.", verdict: checked === 1 ? "fails" : "holds" }
    : looked === 1 ? { output: "First.", conflict: { class: "downstream-effect", with: db, subject: "calls", because: "Fewer calls here mean more there", evidence: [old], certainty: 0.6 } } : { output: "Second." });
  await withExpertApp(async (route, request) => { checks = JSON.stringify(request).includes("You check that work"); if (!request.messages.some((m) => m.role === "tool")) { if (checks) checked++; else looked++; } return w.responder(route, request); }, async (app) => {
    await w.attach(app);
    const l = loop(app), twice = shop("alpha", { interactions: [step("look", "Clerk"), step("check", "Checker", { kind: "review", reviews: "look", after: ["look"] }), step("settle", "Gate", { kind: "settlement", after: ["check"] })], roles: [{ name: "Clerk" }, { name: "Checker" }, { name: "Gate" }, { name: "Manager" }] as Manifest["roles"] });
    const a = await start(app, "Alpha", twice, [holds("Clerk", "expert", "Ann"), holds("Checker", "expert", "Bob"), ...machineHeld.slice(1)]), b = await start(app, "Beta", shop("beta"), machineHeld);
    old = (await go(app, "institution.open_case", { institutionId: b, facts: always, text: "x" })).caseId;
    await give(app, a, { ...wide, facts: always, title: "Alpha duty", watches: on("shop/a") }); db = await give(app, b, { ...wide, facts: always, title: "Beta duty", serves: { kind: "policy", name: "Keep it clean" }, watches: on("shop/b") });
    await hear(app, "1", {}, { type: "a" }); await l.turn(); await w.idle(app); await l.turn();
    expect([looked, checked]).toEqual([2, 2]);
    expect((await owed(l, "conflict")).map((x) => x.standing)).toEqual(["inferred"]);
  });
}, T);
