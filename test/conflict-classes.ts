// Every class of conflict with a case that must be found and one next to it that must stay silent. Run against the app and,
// with the same steps, against the services over a store in memory.
import { expect } from "bun:test";
import { CLASSES } from "../src/institutions/conflicts.ts";
import type { Manifest } from "../src/institutions/types.ts";
import type { ExpertTestApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { type Any, give, go, items, loop, machine, machineHeld, start, terms } from "./standing-helpers.ts";

/** A team of programs with a person to answer for it. `more` is what its model says besides. */
export const shop = (name: string, more: Partial<Manifest> = {}): Manifest => ({ ...machine(name), ...more });
/** `mandate.propose` compares with what is at work and shows it before anybody says yes. */
export const meets = async (app: ExpertTestApp, institutionId: string, more: Any): Promise<Any[]> => (await go(app, "mandate.propose", { institutionId, ...terms(app, more) })).conflicts;
export const listens = (type: string) => [{ kind: "event", source: "shop", type }];
export const event = (app: ExpertTestApp, facts: Any, type = "reading") => go(app, "mandate.observe", { source: "world", type, eventId: crypto.randomUUID(), facts });
export const matters = async (app: ExpertTestApp) => (await items(app)).filter((i) => i.kind === "conflict");
export const rule = (modality: string, name = "Night noise") => ({ policies: [{ name: "Keep the shelves full", modality: "Permission" }, { name, modality }] });

export async function everyClass(app: ExpertTestApp): Promise<void> {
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
}
