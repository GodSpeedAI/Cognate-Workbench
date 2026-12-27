// Two whole Workbenches, each with its own store, people and keys. One gives work to the other over HTTP.
import { expect, test } from "bun:test";
import { verified, type Signed } from "../src/institutions/cells.ts";
import { withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { answer, DAY, go, items, loop, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";

const shopModel = { ...manifest([step("deliver", "Supplier"), step("settle", "Manager", { kind: "settlement", after: ["deliver"] })]), namespace: "shop" };
/** A line between the cells that a test can cut or meddle with. */
function line(target: number) {
  const state: { mode: "open" | "cut" | "forge" | "stale"; asked: number; last?: string; first?: string } = { mode: "open", asked: 0 };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (state.mode === "cut") return new Response(null, { status: 502 });
    const body = await request.text(); state.asked++; state.last = body;
    const got = await fetch(`http://127.0.0.1:${target}/cell/v1`, { method: "POST", body }), said = await got.text();
    state.first ??= said;
    if (state.mode === "stale") return new Response(state.first);
    if (state.mode === "forge") { const m = JSON.parse(said) as Any; m.envelope.body = { ...m.envelope.body, status: "done", output: "All delivered", childId: "case-x", workers: [] }; return Response.json(m); }
    return new Response(said, { status: got.status });
  } });
  return { state, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
async function two(run: (x: { shop: ExpertTestApp; plant: ExpertTestApp; wire: ReturnType<typeof line>; supplier: string; mine: string; code: string; guest: string; turn: () => Promise<void> }) => Promise<void>, limits = { open: 2, perDay: 3 }) {
  await withExpertApp(quiet, (plant) => withExpertApp(quiet, async (shop) => {
    const wire = line(plant.app.cellPort!);
    try {
      const supplier = await start(plant, "Supplier", office("supplier"), officeHeld);
      const { code, id: guest } = await go(plant, "cell.invite", { institutionId: supplier, name: "The shop", url: wire.url, workspaceId: plant.workspaceId, limits, expiresAt: new Date(Date.now() + DAY).toISOString() });
      const joined = await go(shop, "cell.join", { code, name: "Shop cell" });
      const mine = await start(shop, "Shop", shopModel, [holds("Supplier", "institution", joined.participant), holds("Manager", "person", "Theo")]);
      const there = loop(plant);
      // The app's own service asks and remembers; `schedule.dispatch` is what its loop calls.
      const turn = async () => { for (let n = 0; n < 3; n++) { await tick(shop); await Bun.sleep(40); } await there.turn(); };
      await run({ shop, plant, wire, supplier, mine, code, guest, turn });
    } finally { await wire.stop(); }
  }), { cellPort: 0 });
}
const tick = (app: ExpertTestApp) => app.app.runtime.service.invoke({ actor: { id: "system", kind: "system" }, tenant: "local" }, { capability: "schedule.dispatch", input: {} });
const stepOf = async (app: ExpertTestApp, id: string, n = 0): Promise<Any> => (await go(app, "institution.read", { institutionId: id })).cases[n].steps[0];
const until = async (what: () => Promise<boolean>, turn: () => Promise<void>) => { for (const end = Date.now() + 15_000; Date.now() < end; ) { await turn(); if (await what()) return; } throw new Error("it never came to that"); };

test("J-CELLS: work given to another cell is settled there, and comes back signed; the case runs under that cell's rules", async () => {
  await two(async ({ shop, plant, supplier, mine, code, turn }) => {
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
    await withExpertApp(quiet, async (thief) => { await expect(go(thief, "cell.join", { code, name: "Thief" })).rejects.toThrow("used or has run out"); });

    expect(await go(plant, "cell.withdraw", { id: guest })).toMatchObject({ stopped: 1 });
    expect(await items(plant)).toEqual([]);
    await until(async () => (await stepOf(shop, mine)).status === "failed" && (await stepOf(shop, mine, 1)).status === "failed", turn);
    expect((await stepOf(shop, mine)).note).toContain("withdrawn the permission");
    expect((await items(shop)).map((i) => i.kind)).toEqual(["stopped", "stopped"]);
  }, { open: 1, perDay: 3 });
}, 90_000);

test("J-CELLS: what was accepted before a permission ran out still comes back; nothing new is accepted after it", async () => {
  await two(async ({ shop, plant, supplier, mine, turn }) => {
    const open = (shelf: string) => go(shop, "institution.open_case", { institutionId: mine, facts: { shelf }, text: `Fill ${shelf}` });
    await open("A"); await until(async () => (await items(plant)).length === 1, turn);
    // Both sides remember the day it ends. That day has passed.
    for (const app of [shop, plant]) {
      const { institutions } = loop(app), got = await institutions.read<Any>("local", "institutions:cells"), over = new Date(Date.now() - 1_000).toISOString();
      for (const x of [...Object.values<Any>(got.record!.guests), ...Object.values<Any>(got.record!.hosts)]) x.expiresAt = over;
      await institutions.write("local", "institutions:cells", got.record, got.version);
    }
    await answer(plant, (await items(plant))[0]!, "done", "Two boxes sent");
    await until(async () => (await stepOf(shop, mine)).status === "done", turn);
    expect((await stepOf(shop, mine)).output).toContain("Two boxes sent");
    await open("B");
    const late = async () => (await go(shop, "institution.read", { institutionId: mine })).cases.find((c: Any) => c.facts.shelf === "B").steps[0] as Any;
    await until(async () => (await late()).status === "failed", turn);
    expect((await late()).note).toContain("run out");
    expect((await go(plant, "institution.read", { institutionId: supplier })).cases).toHaveLength(1);
  });
}, 60_000);
