// NERV-3 without any outside service: the sensing and deduplication that production runs (StandingWork), with the clock moved by hand,
// and the matters counted as the cases they open. No model is called.
import { expect, test } from "bun:test";
import type { Binding, Manifest } from "../src/institutions/types.ts";
import { type ExpertTestApp, withExpertApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { type Any, crew, DAY, give, go, hear, items, loop, machine, machineHeld, mandateOf, quiet, start, terms } from "./standing-helpers.ts";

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
const packing = (name: string, more: Any = {}) => shop(name, { interactions: [step("look", "Manager", { requires_person: true, ...more }), step("pack", "Clerk", { after: ["look"] }), step("settle", "Gate", { kind: "settlement", after: ["pack"] })] });

test("NERV-3: a missed commitment, expired authority and an exhausted resource each open exactly one case through the production rules, however often they are evaluated", async () => {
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
    // Evaluated again and again, later, and by a service that starts anew from the store: still one each.
    const count = async (what: string) => (await why()).filter((w) => w === what).length;
    for (let round = 0; round < 2; round++) {
      l.clock.now += DAY; for (let n = 0; n < 4; n++) await l.turn();
      expect({ missed: await count("commitment.missed"), expired: await count("authority.expired"), exhausted: await count("resource.exhausted") }).toEqual({ missed: 1, expired: 1, exhausted: 1 });
      l.again();
    }
  });
}, T);

