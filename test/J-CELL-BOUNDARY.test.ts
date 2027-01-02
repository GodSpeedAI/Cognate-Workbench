// SEA-Forge is in charge of work between machines, on each side its own. Here it is the one kept in memory; everything else is real:
// the apps, their stores, their signatures and the line between them. `J-CELL-AUTHORITY` does the main paths with the real one.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Cells, LOST_MS, wrongReferences } from "../src/institutions/cells.ts";
import { heldOf } from "../src/institutions/mandates.ts";
import { sha256 } from "../src/institutions/manifest.ts";
import { schemaFor, sqlitePathFor } from "../src/store.ts";
import { withExpertApp } from "./expert-helpers.ts";
import { handmade, host, shopModel, stepOf, tick, two, until } from "./cell-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { answer, DAY, give, go, hear, items, loop, machine, machineHeld, mandateOf, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";
import { seaForgeBook } from "./support/seaForgeBook.ts";

const casesOf = async (app: Parameters<typeof go>[0], id: string): Promise<Any[]> => (await go(app, "institution.read", { institutionId: id })).cases;
const fill = (app: Parameters<typeof go>[0], id: string, shelf = "A") => go(app, "institution.open_case", { institutionId: id, facts: { shelf }, text: `Fill ${shelf}` });

/** Actually removes a previously accepted case record from the underlying SQLite or PostgreSQL store (FED-11 fault injection). */
async function eraseCaseRecord(app: { home: string }, caseId: string): Promise<void> {
  const streamId = `thread-state:local:${encodeURIComponent(`institutions:case:${caseId}`)}`;
  if (process.env.COGNATE_POSTGRES_URL) {
    const schema = schemaFor(app.home, "harness");
    const sql = new Bun.SQL(process.env.COGNATE_POSTGRES_URL, { max: 1 });
    try {
      await sql.unsafe(`DROP TRIGGER IF EXISTS events_append_only_delete ON "${schema}".events`);
      await sql.unsafe(`DELETE FROM "${schema}".payloads WHERE event_id IN (SELECT event_id FROM "${schema}".events WHERE stream_id = $1)`, [streamId]);
      await sql.unsafe(`DELETE FROM "${schema}".events WHERE stream_id = $1`, [streamId]);
      await sql.unsafe(`DELETE FROM "${schema}".streams WHERE stream_id = $1`, [streamId]);
    } finally { await sql.close(); }
  } else {
    const db = new Database(sqlitePathFor(app.home));
    try {
      db.exec("DROP TRIGGER IF EXISTS events_append_only_delete");
      db.query("DELETE FROM payloads WHERE event_id IN (SELECT event_id FROM events WHERE stream_id = ?)").run(streamId);
      db.query("DELETE FROM events WHERE stream_id = ?").run(streamId);
      db.query("DELETE FROM event_streams WHERE stream_id = ?").run(streamId);
    } finally { db.close(); }
  }
}

test("J-CELL-BOUNDARY: without SEA-Forge no machine is invited or joined, and it says how to turn it on; one machine alone goes on", async () => {
  await withExpertApp(quiet, async (app) => {
    const supplier = await start(app, "Supplier", office("supplier"), officeHeld);
    const invite = go(app, "cell.invite", { institutionId: supplier, name: "x", url: "http://127.0.0.1:1", workspaceId: app.workspaceId, limits: { open: 1, perDay: 1 }, expiresAt: new Date(Date.now() + DAY).toISOString() });
    await expect(invite).rejects.toThrow("COGNATE_GOVERNANCE=sea-forge");
    await expect(go(app, "cell.join", { code: "abc", name: "x" })).rejects.toThrow("COGNATE_REALITYTRACE_");
    expect(await go(app, "cell.list", {})).toMatchObject({ ready: false, because: expect.stringContaining("SEA-Forge"), mayAskUs: [], weMayAsk: [] });
    await fill(app, supplier); await answer(app, (await items(app))[0]!, "done");
    expect((await casesOf(app, supplier))[0]!.status).toBe("done");
  });
}, 60_000);

test("J-CELL-BOUNDARY: what the asking side may not send never leaves; what the working side does not allow starts nothing, though the other side did", async () => {
  await two(async ({ shop, plant, wire, supplier, mine, turn, books }) => {
    const before = wire.state.asked;
    books.shop.policy = () => "deny";
    await fill(shop, mine);
    await until(async () => (await stepOf(shop, mine)).status === "failed", turn);
    expect((await stepOf(shop, mine)).note).toContain("was not sent: SEA-Forge does not allow it");
    expect(wire.state.asked).toBe(before);
    // Allowed here now, and refused there.
    books.shop.policy = () => "allow"; books.plant.policy = () => "deny";
    await answer(shop, (await items(shop))[0]!, "again");
    await until(async () => (await stepOf(shop, mine)).status === "failed", turn);
    expect((await stepOf(shop, mine)).note).toContain("was refused: SEA-Forge does not allow it");
    expect([books.shop.allowed("cell.work.send").length, books.plant.denied("cell.work.accept").length]).toEqual([1, 1]);
    expect(await casesOf(plant, supplier)).toEqual([]);
    // Trying again is a new question on both sides, and only then is it done.
    books.plant.policy = () => "allow";
    await answer(shop, (await items(shop))[0]!, "again");
    await until(async () => (await items(plant)).length === 1, turn);
    expect(await casesOf(plant, supplier)).toHaveLength(1);
  });
}, 90_000);

test("J-CELL-BOUNDARY: another team, other words under the same name, or more than allowed: refused, and nothing gains by being handed on", async () => {
  await host(async ({ plant, book, supplier, invite, turn }) => {
    const other = await start(plant, "Other", office("other"), officeHeld), shop = handmade("shop"), a = await shop.join((await invite()).code);
    expect((await a.ask("r1")).status).toBe("waiting");
    expect(await a.ask("r1", { text: "Empty the shelf" })).toMatchObject({ ok: false, refused: expect.stringContaining("something else was asked under the same name") });
    // It names another team -> explicitly refused WITHOUT opening any case on either team (FED-4).
    expect(await a.ask("r2", { institutionId: other })).toMatchObject({ ok: false, refused: expect.stringContaining("not for that team") });
    expect(await a.ask("r2b", { institution: "Other" })).toMatchObject({ ok: false, refused: expect.stringContaining("not for that team") });
    expect([(await casesOf(plant, other)).length, (await casesOf(plant, supplier)).length]).toEqual([0, 1]);
    // A stranger with a key of its own learns nothing at all.
    expect(await handmade("stranger").tell(a.to, "ask", { requestId: "r1" })).toEqual({ http: 403 });
    expect(await handmade("stranger").tell(a.to, "offers", {})).toEqual({ http: 403 });

    // A team that hands the work on to another team here asks again, for that team, and still in the name of the cell it is for.
    const front = await start(plant, "Front", { ...manifest([step("deliver", "Supplier"), step("settle", "Manager", { kind: "settlement", after: ["deliver"], requires_person: true })]), namespace: "front" }, [holds("Supplier", "institution", supplier), holds("Manager", "person", "Nora")]);
    book.policy = (q) => (q.resource.endsWith(supplier) && q.claims.handed_on_from ? "deny" : "allow");
    const second = handmade("second"), b = await second.join((await invite({ institutionId: front })).code);
    await b.ask("r3"); await turn(); await turn();
    expect((await casesOf(plant, front))[0]).toMatchObject({ status: "stopped", reason: expect.stringContaining("was not handed on") });
    expect(await casesOf(plant, supplier)).toHaveLength(1);
    book.policy = () => "allow";
    await b.ask("r4"); await turn(); await turn();
    expect(await casesOf(plant, supplier)).toHaveLength(2);
    const steps = book.allowed("cell.work.step").filter((l) => l.resource === `cell:${second.cellId}/institution:${supplier}`);
    expect(steps.map((l) => l.claims.step)).toEqual(["look", "settle"]);
  });
}, 90_000);

test("J-CELL-BOUNDARY: once SEA-Forge or the permission says no, the next step does not start, and both sides say so", async () => {
  const long = { ...manifest([step("look", "Clerk"), step("pack", "Packer", { after: ["look"] }), step("settle", "Manager", { kind: "settlement", after: ["pack"], requires_person: true })]), namespace: "supplier" };
  const held = [holds("Clerk", "program", "facts.present", "shelf"), holds("Packer", "person", "Pia"), holds("Manager", "person", "Mara")];
  await host(async ({ plant, book, supplier, invite, turn }) => {
    const { code, id } = await invite(), a = await handmade("shop").join(code);
    await a.ask("r1"); await a.ask("r2"); await a.ask("r3");
    const packing = async (shelf: string) => (await items(plant)).find((i) => i.step === "pack" && i.title.includes(shelf))!;
    // Taken back while a person works on it: what they answer is not taken as done.
    book.policy = () => "deny";
    expect(await answer(plant, await packing("r1"), "done")).toMatchObject({ status: "stopped", reason: expect.stringContaining("no longer allows") });
    expect(await a.ask("r1")).toMatchObject({ status: "stopped", reason: expect.stringContaining("SEA-Forge no longer allows") });
    // Nobody can tell: the answer is not taken, and nothing is lost.
    book.up = false;
    await expect(answer(plant, await packing("r2"), "done")).rejects.toThrow("cannot be reached");
    expect((await packing("r2")).kind).toBe("step");
    // Taken back right after: the step that follows is refused.
    book.up = true; book.policy = (q) => (q.claims.step === "settle" ? "deny" : "allow");
    await answer(plant, await packing("r2"), "done"); await turn();
    expect(await a.ask("r2")).toMatchObject({ status: "stopped", reason: "settle did not start: SEA-Forge does not allow it" });
    // The permission itself runs out in between. Renewed, the same case goes on, under the same names.
    book.policy = () => "allow";
    const { institutions } = loop(plant), got = await institutions.read<Any>("local", "institutions:cells"), first = await packing("r3");
    got.record!.guests[id].expiresAt = new Date(Date.now() - 1_000).toISOString(); await institutions.write("local", "institutions:cells", got.record, got.version);
    await answer(plant, first, "done"); await turn();
    expect(await a.ask("r3")).toMatchObject({ ok: false, refused: "the permission to ask has run out" });
    expect(await a.ask("r4")).toMatchObject({ ok: false, refused: "the permission to ask has run out" });
    await go(plant, "cell.renew", { id, expiresAt: new Date(Date.now() + DAY).toISOString() });
    await answer(plant, (await items(plant)).find((i) => i.kind === "stopped" && i.title.includes("r3"))!, "again");
    expect((await a.ask("r3")).status).toBe("waiting");
    expect((await a.ask("r4")).status).toBe("waiting");
    expect((await casesOf(plant, supplier)).filter((c) => c.origin.id !== undefined)).toHaveLength(4);
    await go(plant, "cell.withdraw", { id });
    await expect(go(plant, "cell.renew", { id, expiresAt: new Date(Date.now() + DAY).toISOString() })).rejects.toThrow("was withdrawn");
    expect(await a.ask("r5")).toMatchObject({ ok: false, refused: expect.stringContaining("withdrawn") });
  }, held, long);
}, 90_000);

test("J-CELL-BOUNDARY: what SEA-Forge wants a person to decide waits in the one list, and a yes is for that request, once", async () => {
  await host(async ({ plant, book, supplier, invite, turn }) => {
    const a = await handmade("shop").join((await invite()).code);
    book.policy = (q) => (q.operation === "cell.work.accept" ? "ask" : "allow");
    expect(await a.ask("r1")).toMatchObject({ ok: false, later: true, refused: "Waiting for a person to allow this" });
    await a.ask("r1"); await a.ask("r2");
    const asked = await items(plant);
    expect(asked.map((i) => [i.kind, i.title, i.institution])).toEqual([["authority", "Fill r1", "Supplier"], ["authority", "Fill r2", "Supplier"]]);
    expect(await casesOf(plant, supplier)).toEqual([]);
    await expect(go(plant, "institution.answer", { item: asked[0]!.id, choice: "allow", expectedDigest: asked[1]!.digest })).rejects.toThrow("has changed");
    await answer(plant, asked[0]!, "allow"); await answer(plant, asked[1]!, "refuse");
    await expect(answer(plant, asked[0]!, "allow")).rejects.toThrow("settled already");
    // A stop in between loses neither the yes nor the no.
    await plant.restart();
    const again = await handmade("other").join((await invite({ name: "Other" })).code);
    const port = { url: `http://127.0.0.1:${plant.app.cellPort}`, cellId: a.to.cellId }; a.to.url = port.url;
    await until(async () => (await a.ask("r1")).ok === true, turn);
    await a.ask("r1");
    expect(await a.ask("r2")).toMatchObject({ ok: false, refused: "The person SEA-Forge asked did not allow it" });
    expect((await casesOf(plant, supplier)).map((c) => c.facts.shelf)).toEqual(["r1"]);
    expect([...book.approvals.values()].map((x) => x.state).sort()).toEqual(["rejected", "used"]);
    // The next one asks for itself: the yes to the first is no good for it. Nobody answers, and that is a no.
    expect(await again.ask("r1")).toMatchObject({ later: true });
    book.expire();
    await until(async () => String((await again.ask("r1")).refused).includes("Nobody answered"), turn);
    expect(await casesOf(plant, supplier)).toHaveLength(1);

    // Also in the middle: the step waits visibly, and starts when it is allowed.
    book.policy = (q) => (q.claims.step === "settle" ? "ask" : "allow");
    await a.ask("r9"); await turn();
    const view = (await casesOf(plant, supplier)).find((c) => c.facts.shelf === "r9")!;
    expect([view.status, view.reason]).toEqual(["running", "Waiting for a person to allow this"]);
    expect(await a.ask("r9")).toMatchObject({ status: "running", reason: "Waiting for a person to allow this" });
    const step9 = (await items(plant)).find((i) => i.kind === "authority")!;
    expect(step9.asks).toContain("May settle go ahead");
    await answer(plant, step9, "allow");
    await until(async () => (await items(plant)).some((i) => i.kind === "step" && i.title.includes("r9")), turn);
  });
}, 90_000);

test("J-CELL-BOUNDARY: SEA-Forge stopped on either side: nothing starts, it says what it waits for, and goes on by itself", async () => {
  await two(async ({ shop, plant, wire, supplier, mine, turn, books }) => {
    const before = wire.state.asked;
    books.shop.up = false;
    await fill(shop, mine); await turn();
    expect(await stepOf(shop, mine)).toMatchObject({ status: "working", note: expect.stringContaining("SEA-Forge cannot be reached") });
    expect(wire.state.asked).toBe(before);
    books.plant.up = false; books.shop.up = true;
    await until(async () => String((await stepOf(shop, mine)).note).includes("is not taking it now: Waiting: SEA-Forge cannot be reached"), turn);
    expect(await casesOf(plant, supplier)).toEqual([]);
    // It comes back, and goes away again before the next step.
    books.plant.up = true;
    await until(async () => (await items(plant)).length === 1, turn);
    await answer(plant, (await items(plant))[0]!, "done", "Sent");
    books.plant.up = false;
    await turn(); await turn();
    expect((await stepOf(shop, mine)).status).toBe("working");
    books.plant.up = true;
    await until(async () => (await stepOf(shop, mine)).status === "done", turn);
    expect(books.plant.settlements).toHaveLength(1);
  });
}, 120_000);

test("J-CELL-BOUNDARY: each side stopped before the start, during the work and before the answer: one case, one act, one settlement", async () => {
  await two(async ({ shop, plant, wire, supplier, mine, turn, books }) => {
    const back = async (side: "shop" | "plant") => { if (side === "shop") return shop.restart(); await plant.restart(); wire.state.target = plant.app.cellPort!; };
    wire.state.mode = "cut"; await fill(shop, mine); await turn();
    await back("shop"); await back("plant"); wire.state.mode = "open";
    await until(async () => (await items(plant)).length === 1, turn);
    await back("plant"); await back("shop"); await turn(); await turn();
    expect(await items(plant)).toHaveLength(1);
    wire.state.mode = "cut";
    await answer(plant, (await items(plant))[0]!, "done", "Sent");
    await back("plant"); await back("shop"); wire.state.mode = "open";
    await until(async () => (await stepOf(shop, mine)).status === "done", turn);
    await until(async () => books.shop.settlements.length >= 1 && books.plant.settlements.length === 1, turn);
    await back("shop"); await back("plant"); await turn(); await turn();
    // The very message that asked, sent again: the same answer, and nothing new.
    const again = JSON.parse(wire.state.last!) as Any;
    expect((await fetch(`http://127.0.0.1:${plant.app.cellPort}/cell/v1`, { method: "POST", body: JSON.stringify(again) })).status).toBe(200);
    expect(await casesOf(plant, supplier)).toHaveLength(1);
    expect([books.plant.allowed("cell.work.accept").length, books.plant.allowed("cell.work.step").length]).toEqual([1, 3]); // two steps, and the answer to one of them
    expect(books.plant.settlements).toHaveLength(1);
    // Asking side re-asked SEA-Forge fresh after restarting before transmission (FED-5), and settled every issued send permit cleanly.
    expect(books.shop.settlements).toHaveLength(books.shop.allowed("cell.work.send").length);
  });
}, 150_000);

test("J-CELL-BOUNDARY: an answer is accepted only with whole references to this very request", async () => {
  await two(async ({ shop, mine, plant, turn, books }) => {
    await fill(shop, mine);
    await until(async () => (await items(plant)).length === 1, turn);
    await answer(plant, (await items(plant))[0]!, "done", "Sent");
    await until(async () => (await stepOf(shop, mine)).status === "done", turn);
    const body = (await stepOf(shop, mine)).receipt.envelope.body as Any, good = body.references as Any, wanted = { request: good.request as string, accept: good.decision.operationId as string, caseId: body.childId as string, worlds: [books.plant.port.worldRef], ledgerTrust: books.plant.ledgerTrust };
    expect(wrongReferences(body, wanted)).toBeUndefined();
    expect(good.steps.map((s: Any) => s.step)).toEqual(["look", "settle"]);
    const bad = (more: Any) => wrongReferences({ ...body, references: { ...good, ...more } }, wanted), first = good.steps[0] as Any;
    for (const [what, more] of Object.entries<Any>({
      "nothing at all": { decision: undefined }, "no evidence": { evidence: undefined }, "no settlement": { settlement: undefined }, "another request": { request: "sha256:0" },
      "another decision": { decision: { ...good.decision, operationId: "op-cell-work-accept-0" } }, "a broken ledger entry": { settlement: { ...good.settlement, ledgerEntry: "01K" } }, "one entry twice": { settlement: { ...good.settlement, ledgerEntry: good.evidence.ledgerEntry } },
      "evidence of something else": { evidence: { ...good.evidence, envelopeId: "env-evidence_packet-op-x-1" } }, "not settled": { settlement: { ...good.settlement, status: "rejected" } }, "no steps": { steps: undefined }, "a step nobody allowed": { steps: [{ step: "look" }] },
      "steps that are none": { steps: [] }, "a step left out": { steps: [first] }, "a step of another case": { steps: good.steps.map((s: Any) => ({ ...s, operationId: s.operationId.replace(/step-[0-9a-f]{40}/, `step-${"0".repeat(40)}`), decisionId: s.decisionId.replace(/step-[0-9a-f]{40}/, `step-${"0".repeat(40)}`) })) },
      "a decision under another name": { steps: good.steps.map((s: Any) => ({ ...s, decisionId: good.decision.decisionId })) }, "evidence in place of the settlement": { settlement: { ...good.settlement, envelopeId: good.evidence.envelopeId } },
      "the name only somewhere in it": { evidence: { ...good.evidence, envelopeId: `x-${good.evidence.envelopeId}` } }, "other rules": { decision: { ...good.decision, worldRef: `world:far@sha256:${"b".repeat(64)}` } },
      "syntactically valid nonexistent evidence ULID": { evidence: { ...good.evidence, ledgerEntry: "01KZZZZZZZZZZZZZZZZZZZZZZZ" } },
      "syntactically valid altered evidenceId": { evidence: { ...good.evidence, evidenceId: "sxr-forged" } },
      "missing decision proof": { decision: { ...good.decision, proof: undefined } },
      "missing settlement proof": { settlement: { ...good.settlement, proof: undefined } },
    })) expect([what, typeof bad(more)]).toEqual([what, "string"]);
    for (const more of [{ childId: "case-other" }, { evidence: [] }, { evidence: undefined }]) expect(typeof wrongReferences({ ...body, ...more }, wanted)).toBe("string");
    expect(typeof wrongReferences(body, { ...wanted, worlds: [] })).toBe("string");
    // Signed by the right cell and still not whole: the step fails in plain words, and what was sent is settled as not done.
    const submit = books.plant.port.submit;
    (books.plant.port as Any).submit = async (...x: Parameters<typeof submit>) => ({ ...(await submit(...x)), envelopeId: "env-evidence_packet-op-other-1" });
    await fill(shop, mine, "B");
    await until(async () => (await items(plant)).length === 1, turn);
    await answer(plant, (await items(plant))[0]!, "done", "Sent");
    const late = async () => (await casesOf(shop, mine)).find((c) => c.facts.shelf === "B")!.steps[0];
    await until(async () => (await late()).status === "failed", turn);
    expect((await late()).note).toContain("cannot be accepted: what it cites belongs to something else");
    await until(async () => books.shop.settlements.length === 2, turn);
    expect(books.shop.settlements.map((x) => x.status)).toEqual(["settled", "rejected"]);
  });
}, 90_000);

test("J-CELL-BOUNDARY: given up or lost on one side is told to the other, once or many times, and stays given up", async () => {
  await two(async ({ shop, plant, wire, supplier, mine, turn, books }) => {
    // The side that asked gives up. The other hears it when it can be reached, and stops.
    await fill(shop, mine); await until(async () => (await items(plant)).length === 1, turn);
    const close = async (app: typeof shop, id: string, why: string) => { const { institutions } = loop(app); institutions.cells = new Cells(institutions, { get: async () => undefined, put: async () => {}, delete: async () => {} }, "local", undefined); const c = (await casesOf(app, id))[0]!; await institutions.standing.close("local", c.caseId, why, { tenant: "local", actor: { id: "operator", kind: "user" } } as never); };
    wire.state.mode = "cut"; await close(shop, mine, "Not needed any more"); await turn();
    expect(await items(plant)).toHaveLength(1);
    wire.state.mode = "open"; await shop.restart();
    await until(async () => (await items(plant)).length === 0, turn);
    expect((await casesOf(plant, supplier))[0]!.reason).toContain("gave it up: Not needed any more");
    await until(async () => books.plant.settlements.length === 1 && books.shop.settlements.length === 1, turn);
    expect([books.plant.settlements[0]!.status, books.shop.settlements[0]!.status]).toEqual(["rejected", "rejected"]);
  }, undefined, { url: true });
  await two(async ({ shop, plant, supplier, mine, turn, books }) => {
    // The side that works gives up, and the line to the asking side carries it before it is asked again.
    await fill(shop, mine); await until(async () => (await items(plant)).length === 1 && (await stepOf(shop, mine)).status === "working", turn);
    await until(async () => /waiting/.test(String((await stepOf(shop, mine)).note)), turn);
    const { caseId } = (await casesOf(plant, supplier))[0]!, { institutions } = loop(plant);
    institutions.cells = new Cells(institutions, { get: async () => undefined, put: async () => {}, delete: async () => {} }, "local", undefined);
    await institutions.standing.close("local", caseId, "The van broke down", { tenant: "local", actor: { id: "operator", kind: "user" } } as never);
    await plant.restart().catch(() => undefined);
    await until(async () => (await stepOf(shop, mine)).status === "failed", turn);
    expect((await stepOf(shop, mine)).note).toBe("deliver was given up by the team that holds it: The van broke down");
    await until(async () => books.shop.settlements.length === 1, turn);
  }, undefined, { url: true });
  await host(async ({ plant, supplier, invite, turn }) => {
    const a = await handmade("shop").join((await invite()).code);
    await a.ask("r1");
    expect([await a.ended("r1", "No"), await a.ended("r1", "No")]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(await a.ask("r1")).toMatchObject({ status: "closed" });
    // Given up before it came: the request that was still on its way is too late.
    await a.ended("r2");
    expect(await a.ask("r2")).toMatchObject({ ok: false, refused: "it was given up by whoever asked" });
    // Taken on once and not on record any more: said, and never begun a second time.
    expect(await a.ask("r3", { had: "case-gone" })).toMatchObject({ status: "closed", childId: "case-gone", reason: expect.stringContaining("no record") });
    // Nobody but the two can end it.
    await a.ask("r4");
    expect(await handmade("stranger").tell(a.to, "ended", { requestId: "r4" })).toEqual({ http: 403 });
    const b = await handmade("other").join((await invite({ name: "Other" })).code);
    await b.ended("r4"); await turn();
    expect((await a.ask("r4")).status).toBe("waiting");
    expect((await casesOf(plant, supplier)).map((c) => c.facts.shelf).sort()).toEqual(["r1", "r4"]);
  });
  // FED-11: Actually delete previously accepted case records on EACH side and verify the peer Workbench durably records the loss.
  await two(async ({ shop, plant, wire, supplier, mine, turn }) => {
    // 1. Working side loses its accepted case record -> notifies asking side -> asking side durably records loss.
    await fill(shop, mine, "L1");
    await until(async () => (await items(plant)).length === 1 && /waiting/.test(String((await stepOf(shop, mine)).note)), turn);
    const workingCaseId = (await casesOf(plant, supplier))[0]!.caseId as string;
    await eraseCaseRecord(plant, workingCaseId);
    await plant.restart(); // restart triggers standing recheck over work.open -> detects missing record -> calls cells.lost()
    wire.state.target = plant.app.cellPort!;
    await until(async () => (await stepOf(shop, mine)).status === "failed", turn);
    // It hears this by being told or by asking, whichever comes first.
    expect((await stepOf(shop, mine)).note).toMatch(/lost its record of the case|has no record of it any more/);

    // 2. Asking side loses its accepted case record -> notifies working side -> working side durably closes and records loss.
    await fill(shop, mine, "L2");
    await until(async () => (await items(plant)).length === 1, turn);
    const askingCaseId = (await casesOf(shop, mine)).find((c) => c.facts.shelf === "L2")!.caseId as string;
    await eraseCaseRecord(shop, askingCaseId);
    await shop.restart(); // restart triggers standing recheck over work.open -> detects missing record -> notifies plant
    await until(async () => (await items(plant)).length === 0, turn);
    const closedThere = (await casesOf(plant, supplier)).find((c) => c.facts.shelf === "L2")!;
    expect(closedThere).toMatchObject({ closed: true, status: "stopped", reason: expect.stringContaining("lost its record of the case") });
  }, undefined, { url: true });
}, 180_000);

test("J-CELL-BOUNDARY: the last one of something goes to one cell only, and a lost cell gives it back after a day, never twice", async () => {
  await host(async ({ plant, book, supplier, invite, turn }) => {
    const uses = [{ resource: "van", amount: 1 }], a = await handmade("a").join((await invite({ name: "A", uses })).code), b = await handmade("b").join((await invite({ name: "B", uses })).code);
    expect(await a.ask("r0")).toMatchObject({ ok: false, later: true, refused: "van is all in use" }); // nobody has said how many there are
    await go(plant, "resource.set", { resource: "van", amount: 1, why: "One van" });
    const got = await Promise.all([a.ask("r1"), b.ask("r1")]);
    expect(got.filter((x) => x.ok === true)).toHaveLength(1);
    expect(got.find((x) => x.ok === false)).toMatchObject({ later: true, refused: "van is all in use" });
    // Work of this machine's own counts what the other cell holds, too.
    const mine = await start(plant, "Mine", machine("mine"), machineHeld), duty = await give(plant, mine, { claims: uses });
    await hear(plant, "e1"); await turn();
    expect((await mandateOf(plant, duty)).wait).toMatchObject({ resource: "van" });
    const winner = got[0]!.ok === true ? a : b, loser = winner === a ? b : a;
    const l = loop(plant), after = () => { l.institutions.cells = new Cells(l.institutions, { get: async () => undefined, put: async () => {}, delete: async () => {} }, "local", book.port, () => l.clock.now); };
    after();
    l.clock.now = Date.now() + LOST_MS - 60_000; await l.institutions.cells!.turn();
    expect((await winner.ask("r1")).status).toBe("waiting"); // not yet
    l.clock.now = Date.now() + LOST_MS + 60_000; await l.institutions.cells!.turn(); await l.institutions.cells!.stop();
    expect(await winner.ask("r1")).toMatchObject({ status: "closed", reason: expect.stringContaining("has not been heard from for a day") });
    await turn();
    // Free again, and again for one only: local duty took the van and completed, then competing reacquisition gives it to exactly one cell!
    expect((await mandateOf(plant, duty)).wait).toBeNull();
    // FED-12: Competing reacquisition between returning former holder (`winner`) and `loser` grants to AT MOST ONE, and total active holders across local + remote is strictly 1.
    const reacquired = await Promise.all([loser.ask("r1"), winner.ask("r2")]);
    expect(reacquired.filter((x) => x.ok === true)).toHaveLength(1);
    expect(reacquired.find((x) => x.ok === false)).toMatchObject({ later: true, refused: "van is all in use" });
    const remoteHolding = (await casesOf(plant, supplier)).filter((c) => !c.closed && c.status !== "stopped" && c.status !== "done").length;
    const localHolding = (await mandateOf(plant, duty)).episodes.filter((e: Any) => e.status === "open").length;
    expect(remoteHolding + localHolding).toBe(1); // never held twice across local + remote
    // A second request from the returning former holder is refused while the lease is held.
    expect(await winner.ask("r3")).toMatchObject({ ok: false, later: true, refused: "van is all in use" });
  });
}, 90_000);

test("J-CELL-BOUNDARY: one team on two machines, two teams on one, and a role moved to another machine without changing the model", async () => {
  await two(async ({ shop, plant, wire, mine, turn }) => {
    const packer = await start(plant, "Packer", office("packer"), officeHeld), expiresAt = new Date(Date.now() + DAY).toISOString();
    const second = await go(shop, "cell.join", { name: "Shop cell", code: (await go(plant, "cell.invite", { institutionId: packer, name: "The shop", url: wire.url, workspaceId: plant.workspaceId, limits: { open: 1, perDay: 5 }, expiresAt })).code });
    const { weMayAsk } = await go(shop, "cell.list", {});
    expect(weMayAsk.map((h: Any) => h.institution).sort()).toEqual(["Packer", "Supplier"]);
    expect(new Set(weMayAsk.map((h: Any) => h.participant)).size).toBe(2);
    await fill(shop, mine); await until(async () => (await items(plant)).length === 1, turn);
    // The next case goes to the other machine's other team. The model and the case under way stay as they are.
    const before = await go(shop, "institution.read", { institutionId: mine });
    expect(before.institution.worldRef).toMatch(/^world:[^\s@]+@sha256:/);
    expect(before.institution.manifestDigest).toMatch(/^sha256:/);
    await go(shop, "institution.rebind", { institutionId: mine, role: "Supplier", binding: holds("Supplier", "institution", second.participant), expectedRevision: 1 });
    await fill(shop, mine, "B"); await until(async () => (await items(plant)).length === 2, turn);
    expect((await items(plant)).map((i) => i.institution).sort()).toEqual(["Packer", "Supplier"]);
    const afterTwoTeams = await go(shop, "institution.read", { institutionId: mine });
    expect([afterTwoTeams.institution.worldRef, afterTwoTeams.institution.manifestDigest]).toEqual([before.institution.worldRef, before.institution.manifestDigest]);
    // FED-14: A real second executing Workbench cell hosting the same Supplier team; role moves to it and executes & settles there!
    const plant2Book = seaForgeBook("plant2");
    await withExpertApp(quiet, async (plant2) => {
      const sup2 = await start(plant2, "Supplier", office("supplier"), officeHeld);
      const inv2 = await go(plant2, "cell.invite", { institutionId: sup2, name: "The shop", url: `http://127.0.0.1:${plant2.app.cellPort}`, workspaceId: plant2.workspaceId, limits: { open: 2, perDay: 5 }, expiresAt });
      const third = await go(shop, "cell.join", { name: "Shop cell", code: inv2.code });
      await go(shop, "institution.rebind", { institutionId: mine, role: "Supplier", binding: holds("Supplier", "institution", third.participant), expectedRevision: 2 });
      const turnAll = async () => { await turn(); await tick(plant2); };
      await fill(shop, mine, "C");
      await until(async () => (await items(plant2)).length === 1, turnAll);
      await answer(plant2, (await items(plant2))[0]!, "done", "Sent from cell 2");
      await until(async () => (await casesOf(shop, mine)).find((c) => c.facts.shelf === "C")!.steps[0].status === "done", turnAll);
      expect((await casesOf(shop, mine)).find((c) => c.facts.shelf === "C")!.steps[0].output).toContain("Sent from cell 2");
      expect(await items(plant)).toHaveLength(2);
      const afterMove = await go(shop, "institution.read", { institutionId: mine });
      expect([afterMove.institution.worldRef, afterMove.institution.manifestDigest]).toEqual([before.institution.worldRef, before.institution.manifestDigest]);
    }, { cellPort: 0, workAuthority: plant2Book.port });
  });
}, 150_000);

test("J-CELL-BOUNDARY: work goes to a connected machine that offers it and has room; one that is full, gone or withdrawn is not used", async () => {
  await two(async ({ shop, plant, wire, guest, mine, turn, books }) => {
    const offered = async () => (await go(shop, "cell.list", {})).weMayAsk[0];
    expect((await offered()).offer).toMatchObject({ institution: "Supplier", steps: [{ id: "look", kind: "work" }, { id: "settle", kind: "settlement" }], open: 1, free: [{ resource: "van", needs: 1, free: 0 }], taking: true });
    await fill(shop, mine);
    await until(async () => String((await stepOf(shop, mine)).note).includes("No connected machine offers Supplier"), turn);
    expect(books.shop.log).toEqual([]); // nobody was asked, so nothing was allowed or sent
    await go(plant, "resource.set", { resource: "van", amount: 5, why: "Five vans" });
    // Live placement refreshes without restarting shop!
    await until(async () => (await items(plant)).length === 1, turn);
    expect((await stepOf(shop, mine)).status).toBe("working");
    await shop.restart(); await turn();
    expect(await items(plant)).toHaveLength(1);
    // It is full now, and then it is withdrawn: WITHOUT restarting shop, a second case cannot place on the withdrawn offer (FED-15)!
    expect((await offered()).offer).toMatchObject({ open: 0, free: [{ resource: "van", needs: 1, free: 4 }] });
    await go(plant, "cell.withdraw", { id: guest });
    const caseAId = (await casesOf(shop, mine)).find((c) => c.facts.shelf !== "B")!.caseId;
    await fill(shop, mine, "B");
    await until(async () => String((await casesOf(shop, mine)).find((c) => c.facts.shelf === "B")!.steps[0].note).includes("No connected machine offers Supplier"), turn);
    const caseBId = (await casesOf(shop, mine)).find((c) => c.facts.shelf === "B")!.caseId;
    const sentAfterB = books.shop.allowed("cell.work.send");
    expect(sentAfterB.filter((e) => e.claims.case === caseBId)).toHaveLength(0); // B never sent to withdrawn cell
    expect(sentAfterB.every((e) => e.claims.case === caseAId)).toBe(true); // only case A may ever have triggered cell.work.send
    wire.state.mode = "cut"; await shop.restart();
    expect((await offered()).offer).toBeNull();
  }, { open: 1, perDay: 3 }, { invite: { uses: [{ resource: "van", amount: 1 }] }, bindings: () => [holds("Supplier", "institution", "cell:any:Supplier"), holds("Manager", "person", "Theo")] });
}, 120_000);

test("J-CELL-BOUNDARY: a flood is held back; after a long break what waited on both sides comes through once, for three cells", async () => {
  await two(async ({ shop, plant, wire, supplier, mine, turn }) => {
    // FED-16: Real third running Workbench cell on real HTTP transport (in addition to shop and plant).
    const thirdBook = seaForgeBook("third");
    await withExpertApp(quiet, async (thirdApp) => {
      const inv3 = await go(plant, "cell.invite", { institutionId: supplier, name: "Third cell", url: wire.url, workspaceId: plant.workspaceId, limits: { open: 2, perDay: 9 }, expiresAt: new Date(Date.now() + DAY).toISOString() });
      const joined3 = await go(thirdApp, "cell.join", { code: inv3.code, name: "Third cell" });
      const thirdInst = await start(thirdApp, "ThirdShop", shopModel, [holds("Supplier", "institution", joined3.participant), holds("Manager", "person", "Nora")]);
      const turnAll = async () => { await turn(); await tick(thirdApp); };

      await fill(shop, mine, "A");
      await until(async () => (await items(plant)).length === 1, turnAll);
      // Sustained disconnection with independently verified queued work on BOTH sides before reconnecting.
      const cutStartedAt = Date.now();
      wire.state.mode = "cut";
      await fill(shop, mine, "B"); await fill(shop, mine, "C");
      await fill(thirdApp, thirdInst, "T");
      await answer(plant, (await items(plant))[0]!, "done", "Sent A");
      // Wait across a sustained cut (>= 2.5s elapsed, multiple retry ticks) while verifying queues on BOTH sides.
      while (Date.now() - cutStartedAt < 2_500) { await turnAll(); await Bun.sleep(200); }
      const cutElapsedMs = Date.now() - cutStartedAt;
      expect(cutElapsedMs).toBeGreaterThanOrEqual(2_500);
      // Asking queues: shop has A/B/C waiting (3), thirdApp has T waiting (1); working side has A done+settled awaiting delivery and B/C/T not yet arrived.
      expect((await casesOf(shop, mine)).map((c) => c.steps[0].status)).toEqual(["working", "working", "working"]);
      expect((await casesOf(thirdApp, thirdInst)).map((c) => c.steps[0].status)).toEqual(["working"]);
      expect((await casesOf(plant, supplier)).filter((c) => c.status === "done")).toHaveLength(1);
      expect(await casesOf(plant, supplier)).toHaveLength(1);

      wire.state.mode = "open";
      await until(async () => (await items(plant)).length === 3, turnAll);
      for (const i of await items(plant)) await answer(plant, i, "done", `Sent ${i.facts.shelf}`);
      await until(async () => (await casesOf(shop, mine)).every((c) => c.steps[0].status === "done") && (await stepOf(thirdApp, thirdInst)).status === "done", turnAll);
      for (const c of await casesOf(shop, mine)) expect(c.steps[0].output).toContain(`Sent ${c.facts.shelf}`);
      expect((await stepOf(thirdApp, thirdInst)).output).toContain("Sent T");
      expect((await casesOf(plant, supplier)).map((c) => c.facts.shelf).sort()).toEqual(["A", "B", "C", "T"]);

      // Backpressure flood: one peer flooding hits HTTP 429 while shop and thirdApp continue unaffected.
      const flooder = await handmade("flooder").join((await go(plant, "cell.invite", { institutionId: supplier, name: "Flooder", url: wire.url, workspaceId: plant.workspaceId, limits: { open: 2, perDay: 9 }, expiresAt: new Date(Date.now() + DAY).toISOString() })).code);
      let held = 0, minute = 0, got = 0;
      for (let n = 0; n < 1300 && !held; n++) {
        const now = Math.floor(Date.now() / 60_000); if (now !== minute) { minute = now; got = 0; }
        if ((await flooder.offers()).http === 429) held = got; else got++;
      }
      expect(held).toBeGreaterThan(500); expect(held).toBeLessThanOrEqual(601);
      await fill(shop, mine, "D"); await until(async () => (await items(plant)).length === 1, turnAll);
    }, { cellPort: 0, workAuthority: thirdBook.port });
  }, { open: 3, perDay: 9 });
}, 180_000);

test("J-CELL-BOUNDARY: what was expected is fixed when it is allowed; changed afterwards, it is not settled and the other side is not told it is done", async () => {
  await host(async ({ plant, book, supplier, invite, turn }) => {
    const a = await handmade("shop").join((await invite()).code);
    await a.ask("r1"); await a.ask("r2");
    const { institutions } = loop(plant);
    const change = async (shelf: string, how: (held: Any) => void) => { const { caseId } = (await casesOf(plant, supplier)).find((c) => c.facts.shelf === shelf)!, got = await institutions.read<Any>("local", `institutions:case:${caseId}`); how(got.record!.permits.accept.held); await institutions.write("local", `institutions:case:${caseId}`, got.record, got.version); };
    await change("r1", (h) => { h.expected = h.expected.replace("step settle over\n", ""); });
    for (const i of await items(plant)) await answer(plant, i, "done", "Sent");
    await until(async () => (await a.ask("r2")).status === "done", turn);
    for (let n = 0; n < 5; n++) await turn();
    expect(await a.ask("r1")).toMatchObject({ status: "running", reason: "It is done, and being settled" });
    expect(book.settlements).toHaveLength(1);
  });
}, 60_000);

test("J-CELL-BOUNDARY: at the moment a request leaves, SEA-Forge has already allowed exactly what is in it, every time it is sent", async () => {
  const real = globalThis.fetch;
  let book: ReturnType<typeof seaForgeBook> | undefined;
  const left: { envelope: string; request: string; decided: string; allowed: boolean }[] = [];
  // The cells take `fetch` when they are made, so this sees each request as the asking Workbench itself sends it.
  globalThis.fetch = Object.assign((async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof init?.body === "string" ? init.body : "";
    if (book && raw.includes('"kind":"ask"')) {
      const { envelope } = JSON.parse(raw) as Any, b = envelope.body;
      const request = sha256({ requestId: b.requestId, text: b.text, facts: b.facts, doneWhen: b.doneWhen, chain: b.chain });
      // The proxy in the middle sends it on; only what the asking side sends first is its departure.
      if (!left.some((l) => l.envelope === sha256(envelope))) left.push({ envelope: sha256(envelope), request, decided: b.decision.operationId, allowed: book.allowed("cell.work.send").some((a) => a.id === b.decision.operationId && a.claims.request === request) });
    }
    return real(input, init);
  }) as typeof fetch, { preconnect: real.preconnect });
  try {
    await two(async ({ plant, shop, wire, mine, turn, books }) => {
      book = books.shop;
      wire.state.mode = "cut"; await fill(shop, mine); await until(async () => left.length >= 2, turn);
      wire.state.mode = "open"; await until(async () => (await items(plant)).length === 1, turn);
    });
  } finally { globalThis.fetch = real; }
  expect(left.length).toBeGreaterThanOrEqual(2);
  expect(left.filter((l) => !l.allowed)).toEqual([]);
  // Each sending has its own envelope, so its own digest there; what is asked, and under which decision, stays one.
  expect(new Set(left.map((l) => l.envelope)).size).toBe(left.length);
  expect(new Set(left.map((l) => l.request)).size).toBe(1);
}, 90_000);

test("J-CELL-BOUNDARY: the same team, in the same model, does work on two machines", async () => {
  await two(async ({ shop, plant, supplier, mine, turn }) => {
    await withExpertApp(quiet, async (plant2) => {
      const again = await start(plant2, "Supplier", office("supplier"), officeHeld);
      const identity = async (app: Parameters<typeof go>[0], id: string) => { const { institution } = await go(app, "institution.read", { institutionId: id }); return [institution.worldRef, institution.manifestDigest]; };
      const team = await identity(plant, supplier);
      expect(team).toEqual(await identity(plant2, again));
      const model = await identity(shop, mine);
      const doneBy = async (app: Parameters<typeof go>[0], id: string, turnBoth: () => Promise<void>, shelf: string) => {
        await fill(shop, mine, shelf);
        await until(async () => (await items(app)).length === 1, turnBoth);
        await answer(app, (await items(app))[0]!, "done", `Sent ${shelf}`);
        await until(async () => (await casesOf(shop, mine)).find((c) => c.facts.shelf === shelf)!.steps[0].status === "done", turnBoth);
        expect((await casesOf(app, id)).map((c) => [c.facts.shelf, c.status])).toEqual([[shelf, "done"]]);
        expect(await identity(app, id)).toEqual(team);
      };
      await doneBy(plant, supplier, turn, "A");
      const invited = await go(plant2, "cell.invite", { institutionId: again, name: "The shop", url: `http://127.0.0.1:${plant2.app.cellPort}`, workspaceId: plant2.workspaceId, limits: { open: 2, perDay: 5 }, expiresAt: new Date(Date.now() + DAY).toISOString() });
      const joined = await go(shop, "cell.join", { name: "Shop cell", code: invited.code });
      await go(shop, "institution.rebind", { institutionId: mine, role: "Supplier", binding: holds("Supplier", "institution", joined.participant), expectedRevision: 1 });
      await doneBy(plant2, again, async () => { await turn(); await tick(plant2); }, "B");
      expect(await identity(shop, mine)).toEqual(model);
    }, { cellPort: 0, workAuthority: seaForgeBook("plant2").port });
  });
}, 150_000);

test("J-CELL-BOUNDARY: FED-11 a case lost before whoever asked ever heard that it was taken on is told of when it asks again, and is not begun anew", async () => {
  await host(async ({ plant, supplier, invite, turn }) => {
    const a = await handmade("shop").join((await invite()).code); // No address of its own: nobody can call it back.
    await a.ask("r1"); // Its answer never arrives, so the asker knows no case by name.
    await eraseCaseRecord(plant, (await casesOf(plant, supplier))[0]!.caseId);
    const lost = { ok: false, refused: "it took this on and lost its record of the case" };
    expect(await a.ask("r1")).toMatchObject(lost); // before this machine noticed by itself
    await plant.restart(); await turn();
    await until(async () => JSON.stringify((await loop(plant).institutions.read<Any>("local", "institutions:cells")).record!.guests).includes('"lost":["r1"]'), turn);
    a.to.url = `http://127.0.0.1:${plant.app.cellPort}`;
    const again = await a.ask("r1");
    expect(again).toMatchObject(lost); expect(again.later).not.toBe(true);
    expect(await casesOf(plant, supplier)).toEqual([]);
    expect((await a.ask("r2")).status).toBe("waiting");
  });
}, 90_000);

test("J-CELL-BOUNDARY: FED-12 finished work holds nothing while its settlement is awaited, and a new permission hides nothing from the one-day rule", async () => {
  for (const status of ["running", "waiting"] as const) expect(heldOf({ open: { c: { status, claims: [{ resource: "van", amount: 1 }] } } } as never).get("van")).toBe(1);
  for (const status of ["done", "stopped"] as const) expect(heldOf({ open: { c: { status, settlement: "pending", claims: [{ resource: "van", amount: 1 }] } } } as never).get("van")).toBeUndefined();
  await host(async ({ plant, book, invite }) => {
    await go(plant, "resource.set", { resource: "van", amount: 1, why: "One van" });
    const cell = handmade("a"), old = await cell.join((await invite({ name: "A", uses: [{ resource: "van", amount: 1 }] })).code);
    expect((await old.ask("r1")).status).toBe("waiting");
    await cell.join((await invite({ name: "A again" })).code); // Nothing is set aside under this one.
    const b = await handmade("b").join((await invite({ name: "B", uses: [{ resource: "van", amount: 1 }] })).code);
    expect(await b.ask("r1")).toMatchObject({ later: true, refused: "van is all in use" });
    const l = loop(plant); l.institutions.cells = new Cells(l.institutions, { get: async () => undefined, put: async () => {}, delete: async () => {} }, "local", book.port, () => l.clock.now);
    l.clock.now = Date.now() + LOST_MS + 60_000; await l.institutions.cells!.turn(); await l.institutions.cells!.stop();
    expect(heldOf((await l.institutions.read<Any>("local", "institutions:work")).record as never).get("van")).toBeUndefined();
  });
}, 90_000);

test("J-CELL-BOUNDARY: FED-13 a permission that ran out on both machines and is renewed: the same team, as it was, goes on", async () => {
  await two(async ({ shop, plant, guest, mine, turn }) => {
    const before = (await loop(shop).institutions.institution("local", mine)).record, past = new Date(Date.now() - 1_000).toISOString();
    for (const [app, kind] of [[plant, "guests"], [shop, "hosts"]] as const) { const { institutions } = loop(app), got = await institutions.read<Any>("local", "institutions:cells"); for (const x of Object.values<Any>(got.record![kind])) x.expiresAt = past; await institutions.write("local", "institutions:cells", got.record, got.version); }
    await fill(shop, mine, "X"); await turn();
    await until(async () => /ran out/.test(JSON.stringify(await casesOf(shop, mine))), turn);
    expect(await items(plant)).toEqual([]);
    await go(plant, "cell.renew", { id: guest, expiresAt: new Date(Date.now() + DAY).toISOString() });
    await until(async () => { const h = Object.values<Any>((await loop(shop).institutions.read<Any>("local", "institutions:cells")).record!.hosts)[0]; await go(shop, "cell.list", {}).catch(() => {}); return h!.expiresAt > new Date().toISOString(); }, turn);
    await fill(shop, mine, "Y");
    await until(async () => (await items(plant)).some((i) => i.title.includes("Y")), turn);
    const after = (await loop(shop).institutions.institution("local", mine)).record;
    expect([after.revision, after.manifest, after.worldRef]).toEqual([before.revision, before.manifest, before.worldRef]);
  });
}, 90_000);
