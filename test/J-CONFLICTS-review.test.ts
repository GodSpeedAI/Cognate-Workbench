// What the second review of the conflicts and standing work found, one case each.
import { expect, test } from "bun:test";
import type { Manifest } from "../src/institutions/types.ts";
import { type ExpertTestApp, withExpertApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { answer, type Any, DAY, give, go, items, loop, machine, machineHeld, mandateOf, mandates, quiet, start } from "./standing-helpers.ts";

const T = 280_000;
const shop = (name: string, more: Partial<Manifest> = {}): Manifest => ({ ...machine(name), ...more });
const listens = (type: string) => [{ kind: "event", source: "shop", type }];
const matters = async (app: ExpertTestApp) => (await items(app)).filter((i) => i.kind === "conflict");
const team = (app: ExpertTestApp, name: string, who = "Mara") => start(app, name, shop(name.toLowerCase(), { policies: [{ name: `Purpose of ${name}` }] }), [...machineHeld.slice(0, 2), holds("Manager", "person", who)]);
const duty = (name: string, more: Any = {}) => ({ title: name, serves: { kind: "policy", name: `Purpose of ${name}` }, watches: listens(name.toLowerCase()), ...more });
const moves = (change: string, ...subjects: string[]) => subjects.map((subject) => ({ subject, change }));
const revise = (app: ExpertTestApp, mandateId: string, patch: Any) => go(app, "mandate.manage", { mandateId, action: "revise", terms: patch, why: "Changed" });

test("J-CONFLICTS review: neither side decides for the other", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A", "Ann"), b = await team(app, "B", "Bo");
    await give(app, a, duty("A", { effects: moves("raise", "stock") }));
    await give(app, b, duty("B", { effects: moves("lower", "stock") }));
    const [ask] = await matters(app);
    expect(ask!.who).toEqual({ institution: "No team above both", holder: "" });
  });
}, T);

test("J-CONFLICTS review: an answer about one matter orders nothing about the next", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), b = await team(app, "B");
    const one = await give(app, a, duty("A", { effects: moves("raise", "stock") })), two = await give(app, b, duty("B", { effects: moves("lower", "stock") }));
    await answer(app, (await matters(app))[0]!, "first");
    await revise(app, one, { effects: moves("raise", "stock", "price") });
    await revise(app, two, { effects: moves("lower", "stock", "price") });
    expect((await matters(app)).map((i) => i.asks)).toEqual(["Who goes first on price?"]);
  });
}, T);

test("J-CONFLICTS review: an answer on record before a stop is carried out after it", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), b = await team(app, "B"), l = loop(app);
    const one = await give(app, a, duty("A", { effects: moves("raise", "stock") })), two = await give(app, b, duty("B", { effects: moves("lower", "stock") }));
    const id = (await matters(app))[0]!.id.slice("conflict:".length), standing = l.institutions.standing;
    // The answer is written and the process ends there.
    await l.institutions.exclusive(async () => {
      const thread = `institutions:conflict:${id}`, got = await l.institutions.read<Any>("local", thread);
      await l.institutions.write("local", thread, { ...got.record!, status: "settled", answer: { choice: "first", by: "operator", at: standing.iso() } }, got.version);
    });
    l.again(); await l.turn();
    const waits = [(await mandateOf(app, one)).against, (await mandateOf(app, two)).against];
    // The duty that came last is the first named in the question, so it is the one that goes first.
    expect(waits[0]![two]).toMatchObject({ how: "behind" });
    expect(waits[1]![one]).toBeUndefined();
  });
}, T);

test("J-CONFLICTS review: a finding about one duty goes when its words no longer say it", async () => {
  await withExpertApp(quiet, async (app) => {
    const open = await start(app, "Open", shop("open", { policies: [{ name: "Purpose of Open" }], roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }, { name: "Buyer" }], interactions: [step("look", "Clerk"), step("price", "Buyer", { kind: "decision", resource: "Price", when: "big = yes" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })] }), [...machineHeld, holds("Buyer", "unassigned")]);
    const id = await give(app, open, duty("Open", { effects: moves("raise", "Price") }));
    expect(await matters(app)).toHaveLength(1);
    await revise(app, id, { effects: [] });
    expect(await matters(app)).toEqual([]);
  });
}, T);

test("J-CONFLICTS review: every way of opening a case under a duty meets the same limits", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), l = loop(app), id = await give(app, a, duty("A", { limits: { open: 1, perDay: 5, tokens: 100_000 } }));
    const open = (key: string, facts: Any = {}) => l.institutions.exclusive(() => l.institutions.standing.openUnder("local", id, a, key, "Once more", facts, { tenant: "local", actor: { id: "operator", kind: "user" } } as never));
    await expect(open("paid", { payment: 5 })).rejects.toThrow("is to pay 5");
    await go(app, "mandate.manage", { mandateId: id, action: "pause" });
    await expect(open("paused")).rejects.toThrow("not at work");
    expect((await mandateOf(app, id)).episodes).toEqual([]);
    await go(app, "mandate.manage", { mandateId: id, action: "resume" });
    await go(app, "resource.set", { resource: "bench", amount: 1, why: "There is one" });
    await revise(app, id, { claims: [{ resource: "bench", amount: 2 }] });
    await expect(open("big")).rejects.toThrow("is not free");
  });
}, T);

test("J-CONFLICTS review: a missed promise nobody waits for is not counted as taken up", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), b = await team(app, "B"), l = loop(app);
    await give(app, b, duty("B", { watches: [{ kind: "event", source: `institution:${a}`, type: "commitment.missed", when: 'step = "deploy"' }] }));
    const sensed = (name: string) => l.institutions.exclusive(async () => {
      const { record } = await l.institutions.institution("local", a);
      return l.institutions.standing.sense("local", record, "commitment.missed", { step: name }, { step: name });
    });
    expect(await sensed("review")).toBe(false);
    expect(await sensed("deploy")).toBe(true);
  });
}, T);

test("J-CONFLICTS review: ended responsibilities are listed only when asked for", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), id = await give(app, a, duty("A", { expiresAt: new Date(Date.now() + DAY).toISOString() }));
    await go(app, "mandate.manage", { mandateId: id, action: "end" });
    expect(await mandates(app)).toEqual([]);
    expect((await go(app, "mandate.list", { includeEnded: true })).mandates.map((m: Any) => [m.mandateId, m.status])).toEqual([[id, "ended"]]);
  });
}, T);
