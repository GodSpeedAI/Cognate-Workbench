// Two duties that get in each other's way are found from what the approved models and terms say, before either does harm; an
// approved priority settles it, and otherwise one person is asked, once. Every class has a case that must be found and one
// next to it that must stay silent.
import { expect, test } from "bun:test";
import { CLASSES } from "../src/institutions/conflicts.ts";
import type { Manifest } from "../src/institutions/types.ts";
import { type ExpertTestApp, withExpertApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { answer, type Any, give, go, hear, items, loop, machine, machineHeld, mandateOf, officeHeld, quiet, start, terms } from "./standing-helpers.ts";

const T = 280_000;
/** A team of programs with a person to answer for it. `more` is what its model says besides. */
const shop = (name: string, more: Partial<Manifest> = {}): Manifest => ({ ...machine(name), ...more });
/** `mandate.propose` compares with what is at work and shows it before anybody says yes. */
const meets = async (app: ExpertTestApp, institutionId: string, more: Any): Promise<Any[]> => (await go(app, "mandate.propose", { institutionId, ...terms(app, more) })).conflicts;
const listens = (type: string) => [{ kind: "event", source: "shop", type }];
const event = (app: ExpertTestApp, facts: Any, type = "reading") => go(app, "mandate.observe", { source: "world", type, eventId: crypto.randomUUID(), facts });
const matters = async (app: ExpertTestApp) => (await items(app)).filter((i) => i.kind === "conflict");
const rule = (modality: string, name = "Night noise") => ({ policies: [{ name: "Keep the shelves full", modality: "Permission" }, { name, modality }] });

test("J-CONFLICTS: each class is found from what is declared, and a near case stays silent", async () => {
  await withExpertApp(quiet, async (app) => {
    const plain = (name: string, more: Partial<Manifest> = {}) => start(app, name, shop(name.toLowerCase(), { policies: [{ name: `Purpose of ${name}` }], ...more }), machineHeld);
    const mine = (name: string, type: string, more: Any = {}) => ({ title: `Duty of ${name}`, serves: { kind: "policy", name: `Purpose of ${name}` }, watches: listens(type), ...more });
    const seen = new Map<string, true>(), is = async (cls: string, id: string, bad: Any, near: Any) => {
      const found = await meets(app, id, bad), silent = await meets(app, id, near);
      expect([cls, found.map((c) => c.class)]).toEqual([cls, [cls]]);
      expect([cls, silent.map((c) => c.class)]).toEqual([cls, []]);
      // TWIN-3: conflicts computed for unapproved proposed terms carry "hypothetical" standing, never "observed".
      expect(found[0]).toMatchObject({ standing: "hypothetical", decidedBy: { holder: "Mara" } });
      expect(found[0]!.evidence.length).toBeGreaterThan(0);
      seen.set(cls, true);
    };
    const A = await plain("A"), B = await plain("B", { relations: [{ from: "Discount", to: "Margin" }] });
    await go(app, "resource.set", { resource: "crane", amount: 1, why: "There is one" });
    await go(app, "resource.set", { resource: "bench", amount: 4, why: "Four places" });
    await give(app, A, mine("A", "a", {
      effects: [{ subject: "stock", change: "raise" }, { subject: "Recipe", change: "keep" }], relies: [{ subject: "Margin", expects: ">= 20" }, { subject: "queue", expects: "<= 5" }],
      windows: [{ subject: "crane", from: "08:00", to: "10:00", use: "needs" }, { subject: "Hall", from: "12:00", to: "13:00", use: "needs" }], claims: [{ resource: "bench", amount: 3 }],
    }));
    const b = (more: Any) => mine("B", "b", more);
    await is("incompatible-state", B, b({ effects: [{ subject: "Stock", change: "lower" }] }), b({ effects: [{ subject: "Stock", change: "raise" }] }));
    await is("downstream-effect", B, b({ effects: [{ subject: "Discount", change: "raise" }] }), b({ effects: [{ subject: "Voucher", change: "raise" }] }));
    await is("broken-assumption", B, b({ effects: [{ subject: "queue", change: "raise" }] }), b({ effects: [{ subject: "queue", change: "lower" }] }));
    await is("conflicting-commitment", B, b({ windows: [{ subject: "crane", from: "09:00", to: "11:00", use: "needs" }] }), b({ windows: [{ subject: "crane", from: "10:00", to: "11:00", use: "needs" }] }));
    await is("incompatible-schedule", B, b({ windows: [{ subject: "Hall", from: "12:30", to: "14:00", use: "blocks" }] }), b({ windows: [{ subject: "Hall", from: "12:30", to: "14:00", use: "needs" }] }));
    await is("competing-resource", B, b({ claims: [{ resource: "bench", amount: 2 }] }), b({ claims: [{ resource: "bench", amount: 1 }] }));
    await is("duplicate-work", A, mine("A", "other"), { ...mine("A", "other"), serves: { kind: "step", name: "look" } });
    await is("conflicting-obligation", A, { ...mine("A", "other"), serves: { kind: "step", name: "look" }, effects: [{ subject: "stock", change: "lower" }] }, { ...mine("A", "other"), serves: { kind: "step", name: "look" }, effects: [{ subject: "stock", change: "raise" }] });

    // The recipe is to stay as it is: somebody whose work leaves it is one thing, somebody who counts on it staying another.
    const C = await plain("C");
    await give(app, C, mine("C", "c", { relies: [{ subject: "Label", expects: "unchanged" }] }));
    await is("unintended-change", B, b({ effects: [{ subject: "Label", change: "set", value: "red" }] }), b({ effects: [{ subject: "Label", change: "keep" }] }));

    // One team works for the other, and what it wins the other loses.
    const whole = await start(app, "Whole", shop("whole", { policies: [{ name: "Purpose of Whole" }], interactions: [step("look", "Clerk"), step("settle", "Gate", { kind: "settlement", after: ["look"] })] }), [holds("Clerk", "institution", B), holds("Gate", "program", "facts.compare", "stock >= 0"), holds("Manager", "person", "Mara")]);
    await give(app, B, b({ effects: [{ subject: "Returns", change: "raise" }] }));
    await is("local-gain-global-loss", whole, mine("Whole", "w", { effects: [{ subject: "Returns", change: "lower" }] }), mine("Whole", "w", { effects: [{ subject: "Repairs", change: "lower" }] }));

    // The same name is asked for by one rule and forbidden by the other.
    const must = await start(app, "Must", shop("must", rule("Obligation")), machineHeld), mayNot = await start(app, "Not", shop("not", rule("Prohibition")), machineHeld), may = await start(app, "Also", shop("also", rule("Obligation", "Day noise")), machineHeld);
    await give(app, must, { title: "Must", serves: { kind: "policy", name: "Night noise" }, watches: listens("m") });
    expect((await meets(app, mayNot, { title: "Not", serves: { kind: "policy", name: "Night noise" }, watches: listens("n") })).map((c) => c.class)).toEqual(["contradictory-policy"]);
    expect(await meets(app, may, { title: "Also", serves: { kind: "policy", name: "Day noise" }, watches: listens("n") })).toEqual([]);
    seen.set("contradictory-policy", true);

    // Nobody holds a role it needs. And: somebody else is to decide what it changes.
    const gap = (holder: ReturnType<typeof holds>, id: string) => start(app, id, shop(id.toLowerCase(), { policies: [{ name: `Purpose of ${id}` }], roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }, { name: "Buyer" }], interactions: [step("look", "Clerk"), step("price", "Buyer", { kind: "decision", resource: "Price", when: "big = yes" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })] }), [...machineHeld, holder]);
    const open = await gap(holds("Buyer", "unassigned"), "Open"), held = await gap(holds("Buyer", "person", "Bea"), "Held"), same = await gap(holds("Buyer", "person", "Mara"), "Same");
    const price = (id: string) => mine(id, id, { effects: [{ subject: "Price", change: "set", value: 3 }] });
    expect((await meets(app, open, price("Open"))).map((c) => c.class)).toEqual(["missing-owner"]);
    expect((await meets(app, held, price("Held"))).map((c) => [c.class, c.decidedBy.holder])).toEqual([["authority-conflict", "Bea"]]);
    expect(await meets(app, same, price("Same"))).toEqual([]);
    seen.set("missing-owner", true); seen.set("authority-conflict", true);

    // A person said who goes first, and the numbers say the other.
    const P = await plain("P"), Q = await plain("Q"), l = loop(app);
    const p = await give(app, P, mine("P", "p", { priority: 1, claims: [{ resource: "lift", amount: 1 }] })), q = await give(app, Q, mine("Q", "q", { priority: 1, claims: [{ resource: "lift", amount: 1 }] }));
    await l.institutions.exclusive(() => l.institutions.standing.goesBefore("local", p, q));
    await go(app, "mandate.manage", { mandateId: q, action: "revise", terms: { priority: 5 }, why: "It matters more" });
    expect((await matters(app)).filter((i) => i.standing === "observed").map((i) => i.title)).toContain("Two priorities contradict each other");
    await go(app, "mandate.manage", { mandateId: q, action: "revise", terms: { priority: 1 }, why: "It does not" });
    expect((await matters(app)).map((i) => i.title)).not.toContain("Two priorities contradict each other");
    seen.set("inconsistent-priority", true);
    expect([...seen.keys()].sort()).toEqual([...CLASSES].sort());
  });
}, T);

test("J-CONFLICTS: two teams that share nothing are found through the model before harm; taking the relation or the effect away takes the finding away", async () => {
  await withExpertApp(quiet, async (app) => {
    const related = async (name: string, on: boolean) => start(app, name, shop(name.toLowerCase(), { policies: [{ name: "Sell more" }], ...(on ? { relations: [{ from: "Promotion", to: "Orders" }, { from: "Orders", to: "Picking load" }] } : {}) }), machineHeld);
    const stock = await start(app, "Warehouse", shop("warehouse", { policies: [{ name: "Ship on time" }] }), machineHeld);
    const w = await give(app, stock, { title: "Shipping", serves: { kind: "policy", name: "Ship on time" }, watches: listens("ship"), relies: [{ subject: "Picking load", expects: "<= 100" }] });
    const promo = { title: "Promotions", serves: { kind: "policy", name: "Sell more" }, watches: listens("promo"), effects: [{ subject: "Promotion", change: "raise" }] };
    const sales = await related("Sales", true), found = await meets(app, sales, promo);
    expect(found.map((c) => [c.class, c.subject])).toEqual([["downstream-effect", "Promotion"]]);
    expect(found[0]!.because).toContain("promotion leads to orders leads to picking load");
    // The same terms where the model says nothing about it, and the same model without the effect.
    expect(await meets(app, await related("Kiosk", false), promo)).toEqual([]);
    expect(await meets(app, sales, { ...promo, effects: [] })).toEqual([]);

    // Started all the same, it does nothing until somebody says who goes first. That is asked once, and says who may answer.
    const s = await give(app, sales, promo), l = loop(app);
    const [ask, ...more] = await matters(app);
    expect(more).toEqual([]);
    expect(ask).toMatchObject({ title: "One team's work reaches another's", standing: "observed", who: { institution: "Warehouse", holder: "Mara" }, ifNothing: "Promotions starts nothing until this is settled" });
    await go(app, "mandate.observe", { source: "shop", type: "promo", eventId: "1", facts: { shelf: "A" } });
    await l.turn(); await l.turn();
    expect((await mandateOf(app, s)).cases ?? []).toEqual([]);
    expect((await mandateOf(app, s)).settled).toBe(0);
    // The effect is taken out of its words, so the question is gone and the work goes on.
    await go(app, "mandate.manage", { mandateId: s, action: "revise", terms: { effects: [] }, why: "Another way was found" });
    expect(await matters(app)).toEqual([]);
    await l.turn();
    expect((await mandateOf(app, s)).settled).toBe(1);
    expect((await mandateOf(app, w)).settled).toBe(0);
  });
}, T);

test("J-CONFLICTS: a standing priority settles it with no person; an answer is kept, holds the other back and is never asked for again", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await start(app, "A", shop("a", { policies: [{ name: "Fill" }] }), machineHeld), b = await start(app, "B", shop("b", { policies: [{ name: "Empty" }] }), officeHeld.concat(holds("Gate", "program", "facts.compare", "stock >= 0")));
    const up = (more: Any = {}) => ({ title: "Fill", serves: { kind: "policy", name: "Fill" }, watches: listens("up"), effects: [{ subject: "stock", change: "raise" }], ...more }), down = (more: Any = {}) => ({ title: "Empty", serves: { kind: "policy", name: "Empty" }, watches: listens("down"), effects: [{ subject: "stock", change: "lower" }], ...more });
    const first = await give(app, a, up({ priority: 5 })), second = await give(app, b, down({ priority: 1 }));
    expect(await matters(app)).toEqual([]);
    expect((await mandateOf(app, second)).against[first]).toMatchObject({ how: "behind", subject: "stock" });
    await go(app, "mandate.manage", { mandateId: second, action: "end" });

    // Equal numbers: a person is asked, once, and the answer holds from then on.
    const third = await give(app, b, down({ priority: 5 })), l = loop(app), [ask] = await matters(app);
    expect(await matters(app)).toHaveLength(1);
    await expect(answer(app, { ...ask, digest: "sha256:old" }, "first")).rejects.toThrow("changed");
    await answer(app, ask!, "after"); // the one that was there goes first
    expect(await matters(app)).toEqual([]);
    expect((await mandateOf(app, third)).against[first]).toMatchObject({ how: "behind" });
    await go(app, "mandate.manage", { mandateId: third, action: "revise", terms: { direction: "Empty it slowly" }, why: "Slowly" });
    for (let n = 0; n < 3; n++) { l.clock.now += 61_000; await l.turn(); }
    expect(await matters(app)).toEqual([]);
    expect((await mandateOf(app, third)).against[first]).toMatchObject({ how: "behind" });
  });
}, T);

test("J-CONFLICTS: what is observed can break what a duty counts on; the same reading asks nothing twice, and a good one ends the question", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await start(app, "Kiln", shop("kiln", { policies: [{ name: "Fire well" }] }), machineHeld), l = loop(app);
    const id = await give(app, a, { title: "Firing", serves: { kind: "policy", name: "Fire well" }, watches: listens("fire"), relies: [{ subject: "gas_price", expects: "<= 200" }, { subject: "clay", expects: "unchanged" }] });
    await event(app, { gas_price: 150, clay: "white", other: 1 });
    expect(await matters(app)).toEqual([]);
    await event(app, { gas_price: 250 }); await event(app, { gas_price: 260 }); await event(app, { gas_price: 260 });
    const [ask, ...more] = await matters(app);
    expect(more).toEqual([]);
    expect(ask).toMatchObject({ title: "A team counts on something that is not so", standing: "observed" });
    await hear(app, "f1", { shelf: "A" }, { type: "fire" }); await l.turn();
    expect((await mandateOf(app, id)).settled).toBe(0);
    await event(app, { gas_price: 180 });
    expect(await matters(app)).toEqual([]);
    await l.turn();
    expect((await mandateOf(app, id)).settled).toBe(1);
    // Nobody has the duty to change the clay, and it changed.
    await event(app, { clay: "red" });
    expect((await matters(app)).map((i) => i.title)).toEqual(["Something changed that nobody asked for"]);
  });
}, T);

test("J-CONFLICTS: a supposed duty shows what it would meet and leaves nothing behind", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await start(app, "A", shop("a", { policies: [{ name: "Fill" }] }), machineHeld), b = await start(app, "B", shop("b", { policies: [{ name: "Empty" }] }), machineHeld);
    await give(app, a, { title: "Fill", serves: { kind: "policy", name: "Fill" }, watches: listens("up"), effects: [{ subject: "stock", change: "raise" }] });
    const suppose = { institutionId: b, ...terms(app, { title: "Empty", serves: { kind: "policy", name: "Empty" }, watches: listens("down"), effects: [{ subject: "stock", change: "lower" }] }) };
    const service = app.app.runtime.service, write = service.updateSharedState.bind(service); let writes = 0;
    service.updateSharedState = async (caller, input) => { if (input.threadId.startsWith("institutions:")) writes++; return write(caller, input); };
    const seen = await go(app, "organization.overview", { suppose });
    expect(seen.supposed.conflicts.map((c: Any) => [c.class, c.standing])).toEqual([["incompatible-state", "hypothetical"]]);
    expect([writes, seen.conflicts, await matters(app)]).toEqual([0, [], []]);
    // Every row says how it is known.
    for (const rows of [seen.teams, seen.duties, seen.work, seen.limits, seen.cases, seen.conflicts, seen.proposals]) for (const r of rows) expect(["declared", "observed", "inferred"]).toContain(r.standing);
    expect(seen.teams.every((t: Any) => t.standing === "declared") && seen.work.every((t: Any) => t.standing === "observed")).toBe(true);
  });
}, T);
