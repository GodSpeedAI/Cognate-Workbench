// A permission is asked for at the moment it is used, for exactly what is about to happen, and it is used once. Each test here is a way
// around that which a reader of the code found. SEA-Forge is the one kept in memory; the apps, their stores and the line are real.
import { expect, test } from "bun:test";
import { Cells, serveCells } from "../src/institutions/cells.ts";
import { openSecretStore } from "../src/secrets.ts";
import type { ExpertTestApp } from "./expert-helpers.ts";
import { handmade, host, shopModel, stepOf, two, until } from "./cell-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { answer, DAY, go, items, loop, office, officeHeld, start, type Any } from "./standing-helpers.ts";
import type { Book } from "./support/seaForgeBook.ts";

const casesOf = async (app: ExpertTestApp, id: string): Promise<Any[]> => (await go(app, "institution.read", { institutionId: id })).cases;
const fill = (app: ExpertTestApp, id: string, shelf = "A") => go(app, "institution.open_case", { institutionId: id, facts: { shelf }, text: `Fill ${shelf}` });
const LONG = 10 * 60_000;
/** Changes a stored record as time, a stop or a meddler would. */
const stored = async (app: ExpertTestApp, thread: string, change: (record: Any) => void): Promise<Any> => { const { institutions } = loop(app), got = await institutions.read<Any>("local", thread); const before = JSON.stringify(got.record); change(got.record!); if (JSON.stringify(got.record) !== before) await institutions.write("local", thread, got.record, got.version); return got.record!; };
const caseIn = (app: ExpertTestApp, id: string, change: (c: Any) => void = () => {}) => stored(app, `institutions:case:${id}`, change);
const cellsIn = (app: ExpertTestApp, change: (r: Any) => void = () => {}) => stored(app, "institutions:cells", change);
/** Time passes for what SEA-Forge has decided and for what is kept of it with one case. */
async function later(app: ExpertTestApp, book: Book, caseId: string): Promise<void> {
  book.age(LONG);
  await caseIn(app, caseId, (c) => { for (const p of Object.values<Any>(c.permits ?? {})) if (p.held) p.held.at = new Date(Date.parse(p.held.at) - LONG).toISOString(); });
}

test("J-CELL-GATE: a yes that came too late to be used is not used later on; SEA-Forge is asked again, and its silence is no yes", async () => {
  await host(async ({ plant, book, supplier, invite }) => {
    const secrets = new Map<string, string>(), l = loop(plant), rule = book.port.rule;
    let slow = Promise.resolve(), ahead = 0;
    (book.port as Any).rule = async (...x: Parameters<typeof rule>) => { const said = await rule(...x); await slow; return said; };
    const cells = new Cells(l.institutions, { get: async (k) => secrets.get(k), put: async (k, v) => { secrets.set(k, v); }, delete: async () => {} }, "local", book.port, () => Date.now() + ahead);
    l.institutions.cells = cells;
    const door = serveCells(cells, 0);
    try {
      const { code } = await cells.command("cell.invite", { institutionId: supplier, name: "Slow", url: `http://127.0.0.1:${door.port}`, workspaceId: plant.workspaceId, limits: { open: 5, perDay: 20 }, expiresAt: new Date(Date.now() + DAY).toISOString() }, { tenant: "local", actor: { id: "operator", kind: "user" } } as never) as Any;
      void invite;
      const shop = handmade("shop"), a = await shop.join(code), c = JSON.parse(Buffer.from(code, "base64url").toString()) as Any;
      const ask = (requestId: string) => shop.tell(a.to, "ask", { requestId, text: `Fill ${requestId}`, facts: { shelf: requestId }, doneWhen: [], chain: [], permission: c.id }, new Date(Date.now() + ahead).toISOString());
      for (const [requestId, then] of [["r1", "refused"], ["r2", "silent"]] as const) {
        let go_ = () => {};
        slow = new Promise<void>((done) => { go_ = done; });
        book.policy = () => "allow"; book.up = true;
        expect(await ask(requestId)).toMatchObject({ ok: false, later: true });
        go_(); await Bun.sleep(20);
        // The yes is here now, and nobody came for it for a good while.
        ahead += LONG; book.age(LONG); slow = Promise.resolve();
        if (then === "refused") book.policy = () => "deny"; else book.up = false;
        expect((await ask(requestId)).ok).toBe(false);
        expect(await casesOf(plant, supplier)).toEqual([]);
      }
    } finally { await door.stop(); await cells.stop(); }
  });
}, 60_000);

test("J-CELL-GATE: what was allowed and not sent yet, or not begun yet, is asked about again when its time has come", async () => {
  await two(async ({ shop, wire, mine, turn, books }) => {
    wire.state.mode = "cut";
    await fill(shop, mine); await turn();
    const { caseId } = (await casesOf(shop, mine))[0]!, before = wire.state.asked;
    expect(books.shop.allowed("cell.work.send")).toHaveLength(1);
    await later(shop, books.shop, caseId);
    books.shop.policy = () => "deny"; wire.state.mode = "open";
    await shop.restart();
    await until(async () => (await stepOf(shop, mine)).status === "failed", turn);
    expect((await stepOf(shop, mine)).note).toContain("was not sent: SEA-Forge does not allow it");
    expect(JSON.stringify(wire.state.last ?? "")).not.toContain('kind\\":\\"ask');
    expect(wire.state.asked - before).toBeLessThanOrEqual(1); // at most that it is not wanted any more
  });
  await host(async ({ plant, book, supplier, invite, turn }) => {
    // The step is going to be handed on, and there is nobody to hand it to yet. It has not begun.
    const front = await start(plant, "Front", { ...shopModel, namespace: "front" }, [holds("Supplier", "institution", "cell:any:Nobody"), holds("Manager", "person", "Mara")]);
    void supplier;
    const a = await handmade("shop").join((await invite({ institutionId: front })).code);
    await a.ask("r1"); await turn();
    const { caseId } = (await casesOf(plant, front))[0]!;
    expect((await stepOf(plant, front)).note).toContain("No connected machine offers Nobody");
    await later(plant, book, caseId); book.policy = () => "deny";
    await until(async () => (await casesOf(plant, front))[0]!.status !== "running", turn);
    expect((await casesOf(plant, front))[0]).toMatchObject({ status: "stopped", reason: "deliver did not start: SEA-Forge does not allow it" });
  });
}, 90_000);

test("J-CELL-GATE: whoever asked ends the connection: the work stops there too, is told, and is settled as not done on both sides, also over a stop", async () => {
  await two(async ({ shop, plant, wire, supplier, mine, turn, books }) => {
    await fill(shop, mine); await until(async () => (await items(plant)).length === 1 && /waiting/.test(String((await stepOf(shop, mine)).note)), turn);
    const [{ participant }] = (await go(shop, "cell.list", {})).weMayAsk;
    wire.state.mode = "cut";
    expect(await go(shop, "cell.withdraw", { id: participant.slice("cell:".length) })).toMatchObject({ status: "withdrawn", stopped: 1 });
    expect(await stepOf(shop, mine)).toMatchObject({ status: "failed", note: expect.stringContaining("no longer connected") });
    expect(await items(plant)).toHaveLength(1); // it cannot have heard yet
    await shop.restart(); wire.state.mode = "open";
    await until(async () => (await items(plant)).length === 0, turn);
    expect((await casesOf(plant, supplier))[0]).toMatchObject({ closed: true, reason: expect.stringContaining("has ended the connection") });
    await until(async () => books.shop.settlements.length === 1 && books.plant.settlements.length === 1, turn);
    expect([books.shop.settlements[0]!.status, books.plant.settlements[0]!.status]).toEqual(["rejected", "rejected"]);
  });
}, 90_000);

test("J-CELL-GATE: a person's answer goes through the same gate, whatever is missing from the record; a closed case takes none", async () => {
  await host(async ({ plant, book, supplier, invite, turn }) => {
    const a = await handmade("shop").join((await invite()).code), { id: other } = await invite({ name: "Other" });
    void other;
    await a.ask("r1"); await a.ask("r2"); await a.ask("r3"); await turn();
    const item = async (shelf: string) => (await items(plant)).find((i) => i.kind === "step" && i.facts.shelf === shelf)!, of = async (shelf: string) => (await casesOf(plant, supplier)).find((c) => c.facts.shelf === shelf)!;
    const decide = (institutions: ReturnType<typeof loop>["institutions"], c: Any, more: Any = {}) => institutions.decide({ institutionId: supplier, caseId: c.caseId, interaction: "settle", decision: "done", expectedDigest: c.steps.find((s: Any) => s.interaction === "settle").digest, ...more }, { tenant: "local", actor: { id: "operator", kind: "user" } } as never);
    // Nothing on record of what was allowed: that is no way past SEA-Forge.
    await caseIn(plant, (await of("r1")).caseId, (c) => { delete c.permits["step:settle"]; });
    book.policy = () => "deny";
    expect(await answer(plant, await item("r1"), "done")).toMatchObject({ status: "stopped" });
    // Nor is a Workbench that has no way to ask it.
    await expect(decide(loop(plant).institutions, await of("r2"))).rejects.toThrow("Nothing was changed");
    expect((await of("r2")).status).toBe("waiting");
    // Given up by the other side: nobody can bring it back by answering a step of it.
    const before = await of("r3");
    book.policy = () => "allow";
    await a.ended("r3", "No");
    await expect(go(plant, "institution.decide", { institutionId: supplier, caseId: before.caseId, interaction: "settle", decision: "done", expectedDigest: before.steps[1].digest })).rejects.toThrow();
    expect(await of("r3")).toMatchObject({ closed: true, status: "stopped" });
  });
}, 60_000);

test("J-CELL-GATE: stopped between any two of finding, handing in and settling: one act, one piece of evidence, one settlement", async () => {
  await two(async ({ shop, plant, wire, supplier, mine, turn, books }) => {
    const { submit, settle } = books.plant.port;
    let given = 0, broken: "submit" | "settle" | undefined = "submit";
    // The work was done in SEA-Forge, and the answer never came back.
    (books.plant.port as Any).submit = async (...x: Parameters<typeof submit>) => { given++; const got = await submit(...x); if (broken === "submit") throw new Error("the line broke"); return got; };
    (books.plant.port as Any).settle = async (...x: Parameters<typeof settle>) => { const got = await settle(...x); if (broken === "settle") throw new Error("the line broke"); return got; };
    await fill(shop, mine); await until(async () => (await items(plant)).length === 1, turn);
    await answer(plant, (await items(plant))[0]!, "done", "Sent");
    const { caseId } = (await casesOf(plant, supplier))[0]!, held = async () => (await caseIn(plant, caseId)).permits.accept.held;
    await until(async () => given === 1, turn);
    const seen = (await held()).seen;
    expect(seen.evidenceId).toBeString(); expect((await held()).evidence).toBeUndefined();
    const back = async () => { wire.state.mode = "cut"; await plant.restart(); wire.state.target = plant.app.cellPort!; wire.state.mode = "open"; };
    broken = "settle"; await back();
    await until(async () => (await held()).evidence !== undefined, turn);
    expect((await held()).settlement).toBeUndefined();
    broken = undefined; await back();
    await until(async () => (await held()).settlement !== undefined, turn);
    expect((await held()).seen.evidenceId).toBe(seen.evidenceId);
    expect((await held()).seen.row).toBeUndefined(); // what is settled keeps the name of its evidence, and no copy
    expect([books.plant.observed, books.plant.submitted.size, books.plant.settlements.length]).toEqual([1, 1, 1]);
    expect(await casesOf(plant, supplier)).toHaveLength(1);
  });
  await two(async ({ shop, plant, mine, turn, books }) => {
    // The asking side was stopped after it had written down how the request ended, and before it had written down that this is owed.
    await fill(shop, mine); await until(async () => (await items(plant)).length === 1, turn);
    books.shop.up = false;
    await answer(plant, (await items(plant))[0]!, "done", "Sent");
    await until(async () => (await stepOf(shop, mine)).status === "done", turn);
    await cellsIn(shop, (r) => { r.owed = {}; }); await shop.restart(); books.shop.up = true;
    await answer(shop, (await items(shop))[0]!, "done"); await until(async () => books.shop.settlements.length === 1, turn);
    expect(books.shop.settlements[0]!.status).toBe("settled");
  });
}, 90_000);

test("J-CELL-GATE: who did it is the machine that did it, whatever the role was called, and an answer that names nobody is not taken", async () => {
  const model = { ...manifest([step("deliver", "Supplier"), step("check", "Checker", { kind: "review", reviews: "deliver", after: ["deliver"] }), step("settle", "Manager", { kind: "settlement", after: ["check"] })]), namespace: "shop" };
  await two(async ({ shop, plant, wire, turn }) => {
    const checker = await start(plant, "Checker", { ...office("checker"), interactions: office("checker").interactions }, [holds("Clerk", "program", "facts.present", "shelf"), holds("Manager", "person", "Someone else")]);
    const far = await go(shop, "cell.join", { name: "Shop cell", code: (await go(plant, "cell.invite", { institutionId: checker, name: "The shop", url: wire.url, workspaceId: plant.workspaceId, limits: { open: 3, perDay: 5 }, expiresAt: new Date(Date.now() + DAY).toISOString() })).code });
    const supplier = (await go(shop, "cell.list", {})).weMayAsk.find((h: Any) => h.institution === "Supplier").participant as string, as = (who: string) => [holds("Supplier", "institution", supplier), holds("Checker", "institution", who), holds("Manager", "person", "Theo")];
    // One machine under two names is one doer. That is seen at once when the names say so, and at the end when only the work does.
    await expect(start(shop, "Named", model, as(far.participant))).rejects.toThrow("cannot both do deliver and review it");
    const any = await start(shop, "Any", model, as("cell:any:Checker"));
    await fill(shop, any);
    for (let n = 0; n < 2; n++) { await until(async () => (await items(plant)).length === 1, turn); await answer(plant, (await items(plant))[0]!, "done", "Fine"); }
    await until(async () => (await items(shop)).some((i) => i.step === "settle"), turn);
    await answer(shop, (await items(shop)).find((i) => i.step === "settle")!, "done");
    expect((await casesOf(shop, any))[0]).toMatchObject({ status: "stopped", reason: expect.stringContaining("check was made by someone who did the work") });

    // Signed, and silent about who did it.
    const quietCell = handmade("silent");
    let childId = "";
    const served = quietCell.serve((kind, body) => (kind === "ask" ? { ok: true, childId, status: "done", reason: "", output: "Done", tokens: 0, workers: body.none ?? [] } : { ok: true }));
    try {
      const to = await go(shop, "cell.join", { name: "Shop cell", code: served.code("Silent") }), { cellId } = await go(shop, "cell.list", {});
      const mine = await start(shop, "Silently", shopModel, [holds("Supplier", "institution", to.participant), holds("Manager", "person", "Theo")]);
      const { sha256 } = await import("../src/institutions/manifest.ts");
      const opened = await fill(shop, mine, "S");
      childId = `case-${sha256({ cell: cellId, requestId: `${opened.caseId}:0:1` }).slice(7, 47)}`;
      await until(async () => (await stepOf(shop, mine)).status === "failed", turn);
      expect((await stepOf(shop, mine)).note).toContain("it does not say who did the work");
    } finally { await served.stop(); }
  });
}, 120_000);

test("J-CELL-GATE: a yes to take work on is for the team as it was then, in every word of the question", async () => {
  await host(async ({ plant, book, supplier, invite, turn }) => {
    const { code, id } = await invite(), a = await handmade("shop").join(code);
    book.policy = (q) => (q.operation === "cell.work.accept" ? "ask" : "allow");
    await a.ask("r1");
    const [asked] = await items(plant);
    await answer(plant, asked!, "allow");
    // Between the yes and its use, somebody else is put in charge of settling.
    await go(plant, "institution.rebind", { institutionId: supplier, role: "Manager", binding: holds("Manager", "person", "Nobody in particular"), expectedRevision: 1 });
    expect(await a.ask("r1")).toMatchObject({ ok: false, refused: expect.stringContaining("not what SEA-Forge was asked about") });
    expect(await casesOf(plant, supplier)).toEqual([]);
    book.policy = () => "allow";
    await a.ask("r2"); await turn();
    const [c] = await casesOf(plant, supplier), said = structuredClone(book.allowed("cell.work.accept").at(-1)!), { team } = said.claims;
    expect(said.claims).toMatchObject({ revision: 2, case: c!.caseId, permission: id, team: expect.stringMatching(/^sha256:/), expires: expect.any(String), expects: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await caseIn(plant, c!.caseId)).permits.accept.held.expected).toContain(`team ${team}`);
  });
}, 60_000);

test("J-CELL-GATE: work handed on stays under the very permission it came in by, and ends with it", async () => {
  await host(async ({ plant, book, supplier, invite, turn }) => {
    const front = await start(plant, "Front", { ...manifest([step("deliver", "Supplier"), step("settle", "Manager", { kind: "settlement", after: ["deliver"], requires_person: true })]), namespace: "front" }, [holds("Supplier", "institution", supplier), holds("Manager", "person", "Nora")]);
    const shop = handmade("shop"), direct = await shop.join((await invite()).code), { code, id } = await invite({ institutionId: front }), through = await shop.join(code);
    book.policy = (q) => (q.claims.step === "settle" && q.resource.endsWith(supplier) ? "ask" : "allow");
    await through.ask("r1"); await turn(); await turn();
    const child = async () => (await casesOf(plant, supplier))[0]!;
    expect((await child()).reason).toBe("Waiting for a person to allow this");
    // The permission it came by runs out. The same machine has another one, for something else, and that one is no help.
    await cellsIn(plant, (r) => { r.guests[id].expiresAt = new Date(Date.now() - 1_000).toISOString(); });
    book.policy = () => "allow";
    await answer(plant, (await items(plant)).find((i) => i.kind === "authority")!, "allow"); await turn(); await turn();
    expect(await child()).toMatchObject({ status: "stopped", reason: expect.stringContaining("ran out") });
    // Taken back, everything under it ends, and nothing else does.
    await direct.ask("d1");
    await go(plant, "cell.withdraw", { id });
    const all = await casesOf(plant, supplier);
    expect(all.find((c) => c.origin.kind === "institution")).toMatchObject({ closed: true });
    expect(all.find((c) => c.origin.kind === "cell")).toMatchObject({ closed: false, status: "waiting" });
  });
}, 60_000);

test("J-CELL-GATE: what waits for a yes takes up room like what runs, so nobody can pile it up", async () => {
  await host(async ({ plant, book, invite }) => {
    const a = await handmade("shop").join((await invite({ limits: { open: 2, perDay: 20 } })).code);
    book.policy = () => "ask";
    for (const r of ["r1", "r2", "r3", "r4"]) await a.ask(r);
    expect((await items(plant)).map((i) => i.title)).toEqual(["Fill r1", "Fill r2"]);
    expect(await a.ask("r3")).toMatchObject({ ok: false, later: true, refused: expect.stringContaining("as much open from here") });
    expect(Object.keys((await cellsIn(plant)).waits)).toHaveLength(2);
    await answer(plant, (await items(plant))[0]!, "refuse"); await a.ask("r1");
    expect(await a.ask("r3")).toMatchObject({ refused: "Waiting for a person to allow this" });
  });
}, 60_000);

test("J-CELL-GATE: the other machine's rules are those it joined or renewed under; an answer of it never adds to them", async () => {
  await two(async ({ shop, plant, mine, turn, books }) => {
    const other = `world:other@sha256:${"b".repeat(64)}`, rule = books.plant.port.rule;
    (books.plant.port as Any).worldRef = other;
    (books.plant.port as Any).rule = async (...x: Parameters<typeof rule>) => { const said = await rule(...x) as Any; return "allowed" in said ? { allowed: { ...said.allowed, worldRef: other } } : said; };
    await fill(shop, mine); await until(async () => (await items(plant)).length === 1, turn);
    await answer(plant, (await items(plant))[0]!, "done", "Fine");
    await until(async () => (await stepOf(shop, mine)).status === "failed", turn);
    expect((await stepOf(shop, mine)).note).toContain("under other rules");
  });
}, 60_000);

test("J-CELL-GATE: which turn a question is at outlives the slot, so an old turn is not asked again", async () => {
  await host(async ({ plant, book, supplier }) => {
    const l = loop(plant), rule = book.port.rule, asked: string[] = [];
    (book.port as Any).rule = async (q: Parameters<typeof rule>[0], approval?: string) => { asked.push(q.id); return rule(q, approval); };
    let ahead = 0;
    const cells = new Cells(l.institutions, { get: async () => undefined, put: async () => {}, delete: async () => {} }, "local", book.port, () => Date.now() + ahead);
    const { record } = await l.institutions.institution("local", supplier), { q } = cells.accepting("cell_x", ["r1"], record, "case-x", "request"), about = { title: "t", asks: "?", institutionId: supplier, caseId: null };
    expect(await cells.use({}, q, about)).toHaveProperty("allowed");
    // The yes is old by now. The next turn is asked, and gets no answer; the slot is thrown away each time.
    ahead = LONG; book.age(LONG);
    const second = async () => cells.use({}, q, about);
    (book.port as Any).rule = async (x: Parameters<typeof rule>[0]) => { asked.push(x.id); return x.id === q.id ? rule(x) : { silent: "unreachable" }; };
    expect(await second()).toHaveProperty("waiting");
    asked.length = 0; ahead += LONG;
    expect(await second()).toHaveProperty("waiting");
    // A name SEA-Forge was asked about and did not answer is not used again: it may have decided it, and would repeat that.
    expect(asked).toEqual([`${q.id}-3`]);
    await cells.stop();
  });
}, 60_000);

test("J-CELL-GATE: a permit replaced after the work was sent under it is still settled", async () => {
  await two(async ({ shop, plant, wire, mine, turn, books }) => {
    wire.state.mode = "cut";
    await fill(shop, mine); await turn();
    await later(shop, books.shop, (await casesOf(shop, mine))[0]!.caseId);
    wire.state.mode = "open"; await shop.restart();
    await until(async () => (await items(plant)).length === 1, turn);
    await answer(plant, (await items(plant))[0]!, "done", "Fine");
    await until(async () => books.shop.settlements.length === 2, turn);
    expect(books.shop.allowed("cell.work.send")).toHaveLength(2);
  });
}, 90_000);

for (const by of ["rule", "person"] as const) test(`J-CELL-GATE: while the other machine takes nothing, each try ${by === "rule" ? "is allowed anew, and the record stays small" : "counts on what the person said, who is asked once"}`, async () => {
  await two(async ({ shop, plant, mine, turn, books }) => {
    const sends = () => books.shop.log.filter((l) => l.op === "cell.work.send").length;
    books.plant.policy = () => "ask";
    if (by === "person") books.shop.policy = (q) => (q.operation === "cell.work.send" ? "ask" : "allow");
    await fill(shop, mine);
    if (by === "person") { await until(async () => (await items(shop)).length === 1, turn); await answer(shop, (await items(shop))[0]!, "allow"); }
    const kept = async () => Object.values<Any>((await caseIn(shop, (await casesOf(shop, mine))[0]!.caseId)).permits).filter((p) => p.held).length, from = Date.now();
    await until(async () => (by === "rule" ? sends() >= 4 : Date.now() - from > 9_000), turn);
    expect(await kept()).toBeLessThanOrEqual(2);
    if (by === "person") { expect(await items(shop)).toEqual([]); expect(books.shop.allowed("cell.work.send")).toHaveLength(1); }
    const asked = (await items(plant))[0]!;
    await answer(plant, asked, "allow");
    // Once it is allowed there, the next try is taken on.
    await until(async () => (await items(plant)).some((i) => i.id !== asked.id), turn);
  });
}, 90_000);

test("J-CELL-GATE: what the other machine says in its refusal decides nothing here: its SEA-Forge is down, and the person is still asked once", async () => {
  await two(async ({ shop, plant, mine, turn, books }) => {
    books.plant.up = false; books.shop.policy = (q) => (q.operation === "cell.work.send" ? "ask" : "allow");
    await fill(shop, mine); await until(async () => (await items(shop)).length === 1, turn); await answer(shop, (await items(shop))[0]!, "allow");
    const note = async () => String((await stepOf(shop, mine)).note);
    await until(async () => /not taking it now.*cannot be reached/.test(await note()), turn);
    const from = Date.now(); await until(async () => Date.now() - from > 9_000, turn);
    expect(await items(shop)).toEqual([]); expect(books.shop.allowed("cell.work.send")).toHaveLength(1);
    books.plant.up = true; await until(async () => (await items(plant)).length === 1, turn);
  });
}, 90_000);

test("J-CELL-GATE: ARCH-3 with SEA-Forge switched off new work is refused on either side; what was taken on before stands still and goes on afterwards", async () => {
  await two(async ({ shop, plant, wire, supplier, mine, turn, books }) => {
    await fill(shop, mine, "before"); await until(async () => (await items(plant)).length === 1, turn);
    const off = async (app: ExpertTestApp) => { // the same machine, without SEA-Forge
      const { institutions } = loop(app); return institutions.cells = new Cells(institutions, (await openSecretStore(app.home)).store, "local", undefined);
    };
    const record = async () => (await caseIn(shop, (await casesOf(shop, mine))[0]!.caseId)), run = (await record()).runs["0"] as Any, sent = (await record()).permits["send:0:1"]!.held!, to = run.cell as string;
    const ask = { requestId: "x:0:1", text: "Fill x", facts: { shelf: "x" }, doneWhen: [], chain: [] }, since = new Date().toISOString(), about = { title: "x", institutionId: mine, caseId: "x" } as never;
    const here = await off(shop);
    expect(await here.maySend(to, ask, "order", since, {}, about)).toEqual({ refused: expect.stringContaining("needs SEA-Forge") }); // new
    expect(await here.maySend(to, ask, "order", since, { held: sent }, about)).toEqual({ waiting: expect.stringContaining("switched off") }); // may be there already
    expect(await here.ask(to, ask, sent, run.childId)).toEqual({ waiting: expect.stringContaining("switched off") }); // taken on
    await here.stop();
    // The other side, asked while its own is off: it takes on nothing new, and keeps what it has.
    const cells = await off(plant), server = serveCells(cells, 0), asked = books.plant.tried.length;
    wire.state.target = server.port;
    try {
      await fill(shop, mine, "during");
      await until(async () => (await casesOf(shop, mine)).some((c) => c.facts.shelf === "during" && c.status === "stopped" && /switched off there/.test(c.reason)), turn);
      expect((await casesOf(plant, supplier)).map((c) => c.facts.shelf)).toEqual(["before"]);
      expect(books.plant.tried.length).toBe(asked);
    } finally { await server.stop(); await cells.stop(); wire.state.target = plant.app.cellPort!; }
    expect((await casesOf(shop, mine)).find((c) => c.facts.shelf === "before")!.status).not.toBe("stopped");
    await answer(plant, (await items(plant))[0]!, "done", "Full");
    await until(async () => (await casesOf(shop, mine)).find((c) => c.facts.shelf === "before")!.steps[0].status === "done", turn);
  });
}, 90_000);
