// Two duties that get in each other's way are found from what the approved models and terms say, before either does harm; an
// approved priority settles it, and otherwise one person is asked, once. Every class has a case that must be found and one
// next to it that must stay silent.
import { expect, test } from "bun:test";
import type { Manifest } from "../src/institutions/types.ts";
import { type ExpertTestApp, withExpertApp } from "./expert-helpers.ts";
import { event, everyClass, listens, matters, meets, shop } from "./conflict-classes.ts";
import { holds, step } from "./institution-fixtures.ts";
import { answer, type Any, give, go, hear, items, loop, machine, machineHeld, mandateOf, officeHeld, quiet, start, terms } from "./standing-helpers.ts";

const T = 280_000;

test("J-CONFLICTS: each class is found from what is declared, and a near case stays silent", async () => {
  await withExpertApp(quiet, everyClass);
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
