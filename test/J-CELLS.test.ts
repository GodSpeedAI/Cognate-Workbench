// Two whole Workbenches, each with its own store, people and keys. One gives work to the other over HTTP.
import { expect, test } from "bun:test";
import { verified, type Signed } from "../src/institutions/cells.ts";
import { stepOf, two, until } from "./cell-helpers.ts";
import { withExpertApp } from "./expert-helpers.ts";
import { answer, go, items, loop, quiet, type Any } from "./standing-helpers.ts";
import { seaForgeBook } from "./support/seaForgeBook.ts";

test("J-CELLS: work given to another cell is settled there, and comes back signed; the case runs under that cell's rules", async () => {
  await two(async ({ shop, plant, supplier, mine, code, turn, books }) => {
    await expect(go(shop, "cell.join", { code: `${code.slice(0, -8)}AAAAAAAA`, name: "x" })).rejects.toThrow();
    await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "A" }, text: "Fill shelf A" });
    await until(async () => (await items(plant)).length === 1, turn);
    const [asked] = await items(plant);
    expect(asked).toMatchObject({ institution: "Supplier", step: "settle" });
    expect((await items(shop)).length).toBe(0); // the asking cell has nothing to decide, and no way to
    expect((await stepOf(shop, mine)).status).toBe("working");
    await answer(plant, asked!, "done", "Two boxes sent");
    await until(async () => (await stepOf(shop, mine)).status === "done", turn);
    const done = await stepOf(shop, mine), receipt = done.receipt as Signed;
    expect(done.output).toContain("Two boxes sent");
    const { publicKey } = JSON.parse(Buffer.from(code, "base64url").toString()) as { publicKey: string };
    expect(verified(receipt, publicKey)).toBe(true);
    expect(verified({ ...receipt, envelope: { ...receipt.envelope, body: { ...receipt.envelope.body, output: "Three" } } }, publicKey)).toBe(false);
    expect((receipt.envelope.body.evidence as Any[]).map((e) => [e.step, e.by])).toEqual([["look", "facts.present"], ["settle", "operator"]]);
    const there = (await go(plant, "institution.read", { institutionId: supplier })).cases;
    expect(there).toHaveLength(1);
    expect(there[0].origin.kind).toBe("cell");
    // Both sides asked before it left, before it was taken on and before each step; both have settled their own part.
    expect(books.shop.log.map((l) => [l.op, l.said])).toEqual([["cell.work.send", "allow"]]);
    expect(books.plant.log.map((l) => [l.op, l.said, l.claims.step ?? null])).toEqual([["cell.work.accept", "allow", null], ["cell.work.step", "allow", "look"], ["cell.work.step", "allow", "settle"], ["cell.work.step", "allow", "settle"]]);
    expect(books.plant.log.map((l) => l.claims.moment ?? null)).toEqual([null, null, null, "answer"]);
    expect(books.plant.log[0]!.claims.request).toBe(books.shop.log[0]!.claims.request);
    await until(async () => books.shop.settlements.length === 1, turn);
    expect([books.shop.settlements[0]!.status, books.plant.settlements.map((x) => x.status)]).toEqual(["settled", ["settled"]]);
  });
}, 60_000);

test("J-CELLS: a cut line, a forged answer and an old one leave the step waiting; after both restart nothing is done twice", async () => {
  await two(async ({ shop, plant, wire, supplier, mine, turn }) => {
    await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "A" }, text: "Fill shelf A" });
    await until(async () => (await items(plant)).length === 1, turn);
    for (const mode of ["cut", "forge", "stale"] as const) {
      wire.state.mode = mode;
      await until(async () => String((await stepOf(shop, mine)).note).includes("cannot be reached"), turn);
      expect((await stepOf(shop, mine)).status).toBe("working");
      wire.state.mode = "open";
      await until(async () => !String((await stepOf(shop, mine)).note).includes("cannot be reached"), turn);
    }
    await answer(plant, (await items(plant))[0]!, "done", "Sent");
    wire.state.mode = "cut";
    await shop.restart();
    await turn();
    expect((await stepOf(shop, mine)).status).toBe("working");
    wire.state.mode = "open";
    await until(async () => (await stepOf(shop, mine)).status === "done", turn);
    expect((await go(plant, "institution.read", { institutionId: supplier })).cases).toHaveLength(1);
  });
}, 90_000);

test("J-CELLS: the cell that does the work sets the limits, and taking the permission back stops what runs under it", async () => {
  await two(async ({ shop, plant, wire, mine, guest, code, turn }) => {
    const open = (text: string) => go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "A" }, text });
    await open("One"); await until(async () => (await items(plant)).length === 1, turn);
    await open("Two"); await until(async () => String((await stepOf(shop, mine, 1)).note).includes("as much open from here"), turn);
    expect((await items(plant)).length).toBe(1);
    // A third party with a copy of a message, or with its own key, gets nowhere.
    const door = (body: string) => fetch(`http://127.0.0.1:${plant.app.cellPort}/cell/v1`, { method: "POST", body }).then((r) => r.status);
    const copy = JSON.parse(wire.state.last!) as Any;
    expect(await door(JSON.stringify({ ...copy, envelope: { ...copy.envelope, body: { ...copy.envelope.body, requestId: "mine" } } }))).toBe(403);
    expect(await door(JSON.stringify({ ...copy, envelope: { ...copy.envelope, at: "2026-01-01T00:00:00.000Z" } }))).toBe(403);
    expect(await door("{}")).not.toBe(200);
    expect((await fetch(`http://127.0.0.1:${plant.app.cellPort}/cognate.v1.RuntimeService/Invoke`, { method: "POST", body: "{}" })).status).toBe(404);
    await withExpertApp(quiet, async (thief) => { await expect(go(thief, "cell.join", { code, name: "Thief" })).rejects.toThrow("used or has run out"); }, { workAuthority: seaForgeBook("thief").port });

    expect(await go(plant, "cell.withdraw", { id: guest })).toMatchObject({ stopped: 1 });
    expect(await items(plant)).toEqual([]);
    await until(async () => (await stepOf(shop, mine)).status === "failed" && (await stepOf(shop, mine, 1)).status === "failed", turn);
    expect((await stepOf(shop, mine)).note).toContain("withdrawn the permission");
    expect((await items(shop)).map((i) => i.kind)).toEqual(["stopped", "stopped"]);
  }, { open: 1, perDay: 3 });
}, 90_000);

test("J-CELLS: after a permission runs out, both existing-case answers/inquiries and new asks are strictly refused", async () => {
  await two(async ({ shop, plant, supplier, mine, turn }) => {
    const open = (shelf: string) => go(shop, "institution.open_case", { institutionId: mine, facts: { shelf }, text: `Fill ${shelf}` });
    await open("A"); await until(async () => (await items(plant)).length === 1, turn);
    // Both sides remember the day it ends. That day has passed.
    for (const app of [shop, plant]) {
      const { institutions } = loop(app), got = await institutions.read<Any>("local", "institutions:cells"), over = new Date(Date.now() - 1_000).toISOString();
      for (const x of [...Object.values<Any>(got.record!.guests), ...Object.values<Any>(got.record!.hosts)]) x.expiresAt = over;
      await institutions.write("local", "institutions:cells", got.record, got.version);
    }
    const answered = await answer(plant, (await items(plant))[0]!, "done", "Two boxes sent");
    expect(answered.status).toBe("stopped");
    const plantCaseA = (await go(plant, "institution.read", { institutionId: supplier })).cases[0] as Any;
    const failedStep = plantCaseA.steps.find((s: Any) => s.status === "failed");
    expect(failedStep).toBeDefined();
    expect(failedStep.note).toContain("ran out");
    await open("B");
    const first = async () => (await go(shop, "institution.read", { institutionId: mine })).cases.find((c: Any) => c.facts.shelf === "A").steps[0] as Any;
    const late = async () => (await go(shop, "institution.read", { institutionId: mine })).cases.find((c: Any) => c.facts.shelf === "B").steps[0] as Any;
    await until(async () => (await late()).status === "failed", turn);
    expect((await late()).note).toMatch(/r[au]n out/);
    expect((await first()).status).not.toBe("done");
    expect((await go(plant, "institution.read", { institutionId: supplier })).cases).toHaveLength(1);
  });
}, 60_000);
