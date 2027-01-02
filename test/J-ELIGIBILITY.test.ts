/**
 * Who may do a step is asked before the work is given out, not only after it is done (#185). Nobody checks or settles what they
 * worked on: that rule is the same as before, and has the last word at the end.
 */
import { expect, test } from "bun:test";
import { barredBy, selfSettled } from "../src/institutions/service.ts";
import { withExpertApp } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { answer, decide, go, items, loop, quiet, start, type Any } from "./standing-helpers.ts";

const shopWork = (namespace: string, resource?: string) => ({ ...manifest([step("deliver", "Supplier", resource ? { resource } : {}), step("release", "Manager", { kind: "settlement", after: ["deliver"] })], { policies: [{ name: "Deliver" }] }), namespace });
const shopHeld = (supplier: string, manager = "Sam") => [holds("Supplier", "institution", supplier), holds("Manager", "person", manager)];
/** Makes a thing; a person verifies it only when more than 78 percent is used. */
const supply = (namespace: string, when: string | null = null) => ({ ...manifest([step("make", "Maker", { resource: "widget" }), step("verify", "Verifier", { after: ["make"], when }), step("gate", "Gate", { kind: "settlement", after: ["verify"] })], { policies: [{ name: "Make" }] }), namespace });
const supplyHeld = (verifier: string) => [holds("Maker", "program", "facts.present", "shelf"), holds("Verifier", "person", verifier), holds("Gate", "program", "facts.compare", "size >= 0")];
const casesOf = async (app: Parameters<typeof go>[0], institutionId: string): Promise<Any[]> => (await go(app, "institution.read", { institutionId })).cases;
const open = (app: Parameters<typeof go>[0], institutionId: string, facts: Any = {}) => go(app, "institution.open_case", { institutionId, facts: { shelf: "A", size: 1, ...facts }, text: "Fill shelf A" });

test("J-ELIGIBILITY: nothing is begun in the other team when its person is the one to release it here; with another person the work goes on", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), supplier = await start(app, "Supplier", supply("supplier"), supplyHeld("Sam")), shop = await start(app, "Shop", shopWork("shop"), shopHeld(supplier));
    await open(app, shop);
    expect(await casesOf(app, supplier)).toEqual([]);
    const [item, ...rest] = await items(app);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ kind: "stopped", institution: "Shop", asks: "Name somebody else, or leave it?", because: expect.stringContaining("deliver was not handed to Supplier: Sam would do verify there and release for Shop") });
    expect(item!.choices.map((c: Any) => c.label)).toEqual(["Somebody else is named now", "Leave it"]);
    // Nobody else is named: it stops again, and still nothing is begun.
    await answer(app, item!, "again");
    expect((await casesOf(app, shop))[0]).toMatchObject({ status: "stopped" });
    expect(await casesOf(app, supplier)).toEqual([]);
    await go(app, "institution.rebind", { institutionId: supplier, role: "Verifier", binding: holds("Verifier", "person", "Kim"), expectedRevision: 1 });
    await answer(app, (await items(app))[0]!, "again");
    const asked = (await items(app))[0]!;
    expect(asked).toMatchObject({ kind: "step", institution: "Supplier", step: "verify", who: { holder: "Kim" } });
    // One account answers here for both, as on a desk that several people share. What counts is who it is, so the release is refused.
    await answer(app, asked, "done", "Looked"); await l.turn();
    const waiting = (await casesOf(app, shop))[0]!;
    expect(waiting).toMatchObject({ status: "waiting" });
    await expect(decide(app, { institutionId: shop, caseId: waiting.caseId, interaction: "release", decision: "done" })).rejects.toThrow("You had a hand in deliver");
    expect((await casesOf(app, shop))[0]).toMatchObject({ status: "waiting" });
  });
}, 60_000);

test("J-ELIGIBILITY: when any team may do it, one whose people may do it is taken, not the first", async () => {
  await withExpertApp(quiet, async (app) => {
    const barred = await start(app, "First", supply("first"), supplyHeld("Sam")), free = await start(app, "Second", supply("second"), supplyHeld("Kim"));
    const shop = await start(app, "Shop", shopWork("shop", "widget"), shopHeld("any"));
    await open(app, shop);
    expect([(await casesOf(app, barred)).length, (await casesOf(app, free)).length]).toEqual([0, 1]);
  });
}, 60_000);

test("J-ELIGIBILITY: no team left that may do it is said as that, and not as if nobody made it", async () => {
  await withExpertApp(quiet, async (app) => {
    await start(app, "First", supply("first"), supplyHeld("Sam"));
    const shop = await start(app, "Shop", shopWork("shop", "widget"), shopHeld("any"));
    await open(app, shop);
    expect((await casesOf(app, shop))[0]).toMatchObject({ status: "stopped", reason: expect.stringContaining("deliver was not handed to First: Sam would do verify there and release for Shop") });
  });
}, 60_000);

test("J-ELIGIBILITY: a step that is not needed keeps nobody away, and one that turns out to be is not given to them", async () => {
  await withExpertApp(quiet, async (app) => {
    const supplier = await start(app, "Supplier", supply("supplier", "used > 78"), supplyHeld("Sam")), shop = await start(app, "Shop", shopWork("shop"), shopHeld(supplier));
    await open(app, shop, { used: 45 });
    await loop(app).turn();
    expect((await casesOf(app, supplier))[0]).toMatchObject({ status: "done" });
    expect((await casesOf(app, shop)).at(-1)).toMatchObject({ status: "waiting" });
    // Nobody can tell yet whether it is needed. Once it is, Sam is not asked to verify what Sam is to release.
    const { caseId } = await open(app, shop);
    const there = (await casesOf(app, supplier)).find((c) => c.status === "waiting")!;
    await go(app, "institution.advance", { institutionId: supplier, caseId: there.caseId, facts: { used: 92 } });
    const after = (await casesOf(app, supplier)).find((c) => c.caseId === there.caseId)!;
    expect(after).toMatchObject({ status: "stopped", reason: expect.stringContaining("verify was not given to Sam: they are to do release for Shop") });
    expect(after.steps.find((s: Any) => s.interaction === "verify")).toMatchObject({ status: "pending" });
    expect((await casesOf(app, shop)).find((c) => c.caseId === caseId)).toBeDefined();
  });
}, 60_000);

test("J-ELIGIBILITY: what is asked before and what is judged at the end never disagree", () => {
  const m = manifest([step("a", "A"), step("b", "B", { after: ["a"] }), step("look", "C", { kind: "review", reviews: "a", after: ["a"] }), step("settle", "D", { kind: "settlement", after: ["b", "look"] })]);
  const people = ["Ana", "Ben", "Cy"], ids = ["a", "b", "look", "settle"] as const, roles = ["A", "B", "C", "D"];
  let compared = 0, refused = 0;
  for (let n = 0; n < people.length ** ids.length; n++) {
    const who = ids.map((_, k) => people[Math.floor(n / people.length ** k) % people.length]!), bindings = ids.map((_, k) => holds(roles[k]!, "person", `Desk ${k}`));
    const done = Object.fromEntries(ids.map((id, k) => [id, { status: "done" as const, by: who[k]! }]));
    for (const [k, id] of ids.entries()) {
      const before = { steps: { ...done, [id]: { status: "pending" as const } }, facts: {} };
      const own = [`actor:${who[k]}`, `desk ${k}`], bar = barredBy(m, bindings, before, id, own);
      // At the end the whole case is judged, so only this step's share of it is compared.
      const others = Object.fromEntries(ids.map((x) => [x, x === id || x === bar?.id ? done[x]! : { status: "done" as const, by: `nobody-${x}` }]));
      const judged = selfSettled(m, bindings, { steps: others });
      expect(judged !== undefined).toBe(bar !== undefined);
      compared++; if (bar) refused++;
    }
    const all = ids.some((id, k) => barredBy(m, bindings, { steps: { ...done, [id]: { status: "pending" } }, facts: {} }, id, [`actor:${who[k]}`]));
    expect(all).toBe(selfSettled(m, bindings, { steps: done }) !== undefined);
  }
  expect([compared, refused > 0, refused < compared]).toEqual([324, true, true]);
});
