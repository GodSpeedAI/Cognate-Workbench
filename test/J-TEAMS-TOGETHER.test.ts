// Teams that need each other: a role held by another team, the same duty twice, one thing two teams want.
import { expect, test } from "bun:test";
import { withExpertApp } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { decide, answer, give, go, hear, items, loop, machine, machineHeld, mandateOf, mandates, office, officeHeld, quiet, start } from "./standing-helpers.ts";

const asks = (namespace: string) => ({ ...manifest([step("prepare", "Clerk"), step("deliver", "Supplier", { after: ["prepare"] }), step("settle", "Manager", { kind: "settlement", after: ["deliver"] })], { policies: [{ name: "Deliver" }] }), namespace });
const asking = (supplier: string, manager = holds("Manager", "person", "Theo")) => [holds("Clerk", "program", "facts.present", "shelf"), holds("Supplier", "institution", supplier), manager];

test("J-TEAMS: a step held by another team is that team's own case, and its settlement is the answer", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), supplier = await start(app, "Supplier", office("supplier"), officeHeld), shop = await start(app, "Shop", asks("shop"), asking(supplier));
    const { caseId } = await go(app, "institution.open_case", { institutionId: shop, facts: { shelf: "A" }, text: "Fill shelf A" });
    await l.turn(); await l.turn();
    const [item, ...rest] = await items(app);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ institution: "Supplier", step: "settle" });
    expect(item!.title).toContain("Fill shelf A (asked by Shop)");
    expect(item).toMatchObject({ role: "Manager", facts: { shelf: "A" } });
    await expect(go(app, "institution.retire", { institutionId: supplier })).rejects.toThrow("still going on");
    await answer(app, item!, "done", "Two boxes sent");
    await l.turn();
    const view = (await go(app, "institution.read", { institutionId: shop })).cases.find((c: { caseId: string }) => c.caseId === caseId);
    expect(view.steps.find((s: { interaction: string }) => s.interaction === "deliver")).toMatchObject({ status: "done", output: expect.stringContaining("Two boxes sent") });
    expect(view.status).toBe("waiting");
    expect((await go(app, "institution.read", { institutionId: supplier })).cases).toHaveLength(1);
  });
}, 60_000);

test("J-TEAMS: whoever did the work in one team cannot settle it in the other; a circle is refused", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), work = manifest([step("make", "Maker"), step("settle", "Gate", { kind: "settlement", after: ["make"] })]);
    const supplier = await start(app, "Supplier", { ...work, namespace: "s" }, [holds("Maker", "person", "Theo"), holds("Gate", "program", "facts.present", "shelf")]), shop = await start(app, "Shop", asks("shop"), asking(supplier));
    const { caseId } = await go(app, "institution.open_case", { institutionId: shop, facts: { shelf: "A" }, text: "Fill shelf A" });
    const c = (await go(app, "institution.read", { institutionId: shop })).cases.find((x: { caseId: string }) => x.caseId === caseId);
    expect([c.status, c.reason]).toEqual(["stopped", expect.stringContaining("deliver was not handed to Supplier: Theo would do make there and settle for Shop")]);
    expect((await go(app, "institution.read", { institutionId: supplier })).cases).toEqual([]);

    const one = await start(app, "One", asks("one"), asking("inst-none")), two = await start(app, "Two", asks("two"), asking(one, holds("Manager", "person", "Ann")));
    await go(app, "institution.rebind", { institutionId: one, role: "Supplier", binding: holds("Supplier", "institution", two), expectedRevision: 1 });
    await go(app, "institution.open_case", { institutionId: one, facts: { shelf: "A" }, text: "Round and round" });
    for (let n = 0; n < 4; n++) await l.turn();
    expect((await items(app)).filter((i) => i.kind === "stopped" && i.because.includes("circle"))).toHaveLength(1);
    expect((await go(app, "institution.read", { institutionId: one })).cases).toHaveLength(1);
  });
}, 60_000);

test("J-TEAMS: how one team's case ended sets another off, and never itself", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), a = await start(app, "A", machine("a"), machineHeld), b = await start(app, "B", machine("b"), machineHeld);
    const first = await give(app, a, { watches: [{ kind: "event", source: "shop", type: "shelf.empty" }, { kind: "event", source: `institution:${b}`, type: "settled" }] });
    const second = await give(app, b, { watches: [{ kind: "event", source: `institution:${a}`, type: "settled" }] });
    await hear(app, "e1");
    for (let n = 0; n < 8; n++) await l.turn();
    expect([(await mandateOf(app, first)).settled, (await mandateOf(app, second)).settled]).toEqual([1, 1]);
  });
}, 60_000);

test("J-TEAMS: the same duty twice is seen before it starts", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await start(app, "Day", office("shop"), officeHeld), b = await start(app, "Night", office("shop"), officeHeld);
    await give(app, a, { watches: [{ kind: "event", source: "x", type: "y" }] });
    await expect(give(app, b)).rejects.toThrow("Day already looks after this (Shelves)");
    await give(app, b, {}, true);
    expect(await mandates(app)).toHaveLength(3); // the refused one is still only proposed
  });
}, 60_000);

test("J-TEAMS: two want one thing: a priority decides alone; without one a person decides once", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), gpu = { claims: [{ resource: "gpu", amount: 1 }] };
    const speed = await give(app, await start(app, "Speed", office("speed"), officeHeld), { title: "Faster", ...gpu }), research = await give(app, await start(app, "Research", office("research"), officeHeld), { title: "Trials", ...gpu }, true);
    await hear(app, "e1"); await l.turn();
    const unset = (await items(app)).filter((i) => i.kind === "resource");
    expect(unset.map((i) => i.asks)).toEqual(["How much gpu is there?", "How much gpu is there?"]);
    await go(app, "resource.set", { resource: "gpu", amount: 1, why: "One card, held down by Cost control" });
    await l.turn(); await l.turn();
    const [ask, ...more] = (await items(app)).filter((i) => i.kind === "resource");
    expect(more).toEqual([]);
    expect(ask!.asks).toBe("Who gets gpu first?");
    const settle = async () => { const s = (await items(app)).find((i) => i.kind === "step")!; await answer(app, s, "done"); return s.mandateId as string; };
    const other = ask!.mandateId === speed ? research : speed;
    await answer(app, ask!, "first");
    await l.turn();
    expect((await items(app)).filter((i) => i.kind === "resource")).toEqual([]);
    expect(await settle()).toBe(other); // work under way is finished first
    await l.turn();
    expect(await settle()).toBe(ask!.mandateId);
    await hear(app, "e2"); await l.turn(); await l.turn();
    expect((await items(app)).filter((i) => i.kind === "resource")).toEqual([]); // never asked again
    expect(await settle()).toBe(ask!.mandateId);
    await l.turn(); await settle();

    const big = await give(app, await start(app, "Reliability", office("reliable"), officeHeld), { title: "Spare", claims: [{ resource: "gpu", amount: 2 }], watches: [{ kind: "event", source: "ops", type: "down" }] });
    await hear(app, "d1", { shelf: "A" }, { source: "ops", type: "down" }); await l.turn();
    const [raise] = (await items(app)).filter((i) => i.kind === "resource");
    expect(raise).toMatchObject({ mandateId: big, asks: "Allow 2 of gpu?" });
    expect(raise!.because).toContain("Cost control");
    await answer(app, raise!, "raise"); await l.turn();
    expect(await settle()).toBe(big);
  });
}, 90_000);
