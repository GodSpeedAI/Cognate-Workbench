// Work between two machines with a real SEA-Forge, a real RealityTrace and real containment on BOTH sides. What each decided and how
// each settled is read back from its own ledger, not from what Workbench says about it.
import { expect } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { shopModel, stepOf, tick } from "./cell-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { liveSettlementTest, startLiveCell, until, type LiveCell } from "./liveSettlement.ts";
import { answer, DAY, go, items, loop, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";

/** As `docs/how-to/connect-two-machines.md` gives it: Workbench's own work by name, work with other machines only where it is written down. */
const policy = (cells: readonly { readonly resource: string; readonly ask?: true }[]): string => `version: "0.1"
rules:
${cells.map((c, n) => `  - { name: cell-${n}, verdict: allow, ${c.ask ? "requires_approval: true, " : ""}actor_role: service, operation_kind: cognate_capability, resources: ["${c.resource}"] }`).join("\n")}
  - { name: workbench-capabilities, verdict: allow, actor_role: service, operation_kind: cognate_capability, subjects: ["actor:local/operator", "actor:local/system"] }
  - { name: workbench-actions, verdict: allow, actor_role: service, operation_kind: cognate_action }
  - { name: evidence, verdict: allow, actor_role: service, operation_kind: evidence_mutation }
  - { name: settlement, verdict: allow, actor_role: service, operation_kind: settlement_declaration }
  - { name: operator-approves, verdict: allow, actor_role: operator, operation_kind: approval_resolution }
`;
/** Every ledger line of a cell, wherever its server keeps them. */
async function ledger(cell: LiveCell): Promise<Any[]> {
  const files = (await readdir(cell.root, { recursive: true })).filter((f) => f.endsWith(".jsonl"));
  return (await Promise.all(files.map(async (f) => (await readFile(join(cell.root, f), "utf8")).split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as Any] : []; } catch { return []; } })))).flat();
}
const about = async (cell: LiveCell, operation: string): Promise<string[]> => (await ledger(cell)).map((l) => JSON.stringify(l)).filter((l) => l.includes(operation));

async function live(run: (x: { shop: ExpertTestApp; plant: ExpertTestApp; far: LiveCell; near: LiveCell; supplier: string; mine: string; guest: string; allow: { send: (on: boolean) => Promise<void>; take: (how: "no" | "yes" | "ask") => Promise<void> }; when: (what: () => Promise<boolean>, said: string) => Promise<unknown> }) => Promise<void>): Promise<void> {
  const far = await startLiveCell("wb-far", { policy: policy([]) }), near = await startLiveCell("wb-near", { policy: policy([]) });
  const under = (c: LiveCell) => ({ cellPort: 0, executionPosture: "contained" as const, externalAuthority: c.externalAuthority, realitytrace: c.realitytrace, containmentConfig: c.containmentConfig });
  try {
    await withExpertApp(quiet, (plant) => withExpertApp(quiet, async (shop) => {
      const supplier = await start(plant, "Supplier", office("supplier"), officeHeld), url = `http://127.0.0.1:${plant.app.cellPort}`;
      const { code, id: guest } = await go(plant, "cell.invite", { institutionId: supplier, name: "The shop", url, workspaceId: plant.workspaceId, limits: { open: 3, perDay: 9 }, expiresAt: new Date(Date.now() + DAY).toISOString() });
      const joined = await go(shop, "cell.join", { code, name: "Shop cell", url: `http://127.0.0.1:${shop.app.cellPort}` }), mine = await start(shop, "Shop", shopModel, [holds("Supplier", "institution", joined.participant), holds("Manager", "person", "Theo")]);
      const me = (await go(shop, "cell.list", {})).cellId as string, there = (await go(plant, "cell.list", {})).cellId as string, taking = `cell:${me}/institution:${supplier}`;
      const allow = {
        send: (on: boolean) => writeFile(join(near.root, "policy.yaml"), policy(on ? [{ resource: `cell:${there}` }] : [])),
        take: (how: "no" | "yes" | "ask") => writeFile(join(far.root, "policy.yaml"), policy(how === "no" ? [] : [{ resource: taking, ...(how === "ask" ? { ask: true as const } : {}) }])),
      };
      const when = (what: () => Promise<boolean>, said: string) => until(async () => { await tick(shop); await tick(plant); return what(); }, Boolean, said);
      await run({ shop, plant, far, near, supplier, mine, guest, allow, when });
    }, under(near)), under(far));
  } finally { await near.stop(); await far.stop(); }
}
const fill = (app: ExpertTestApp, id: string, shelf: string) => go(app, "institution.open_case", { institutionId: id, facts: { shelf }, text: `Fill ${shelf}` });
const casesOf = async (app: ExpertTestApp, id: string): Promise<Any[]> => (await go(app, "institution.read", { institutionId: id })).cases;
const last = async (app: ExpertTestApp, id: string, shelf: string): Promise<Any> => (await casesOf(app, id)).find((c) => c.facts.shelf === shelf)!;
const record = async (app: ExpertTestApp, caseId: string): Promise<Any> => (await loop(app).institutions.read<Any>("local", `institutions:case:${caseId}`)).record!;

liveSettlementTest("J-CELL-AUTHORITY: refused, asked, approved once, done and settled: both real ledgers hold it, and the answer cites the other one's", async () => {
  await live(async ({ shop, plant, far, near, supplier, mine, allow, when }) => {
    // Neither policy names the other machine. The asking side's own SEA-Forge refuses first, and nothing leaves.
    await fill(shop, mine, "A");
    await when(async () => (await stepOf(shop, mine)).status === "failed", "refused at the sender");
    expect((await stepOf(shop, mine)).note).toBe("deliver was not sent: SEA-Forge does not allow it");
    // Allowed here, and still nothing starts there: that side's own SEA-Forge has the say over it.
    await allow.send(true);
    await answer(shop, (await items(shop))[0]!, "again");
    await when(async () => (await stepOf(shop, mine)).status === "failed", "refused at the receiver");
    expect((await stepOf(shop, mine)).note).toBe("deliver was refused: SEA-Forge does not allow it");
    expect(await casesOf(plant, supplier)).toEqual([]);
    expect((await about(far, "op-cell-work-accept")).some((l) => l.includes('"deny"'))).toBe(true);

    // Now a person there has to say yes. It waits, also over a stop of SEA-Forge, and one yes lets one request through.
    await allow.take("ask");
    await answer(shop, (await items(shop))[0]!, "again");
    await when(async () => (await items(plant)).some((i) => i.kind === "authority"), "asked of a person");
    await far.down(); await far.up();
    const asked = await items(plant);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "authority", asks: "May Supplier take this on for Shop cell, on another machine?" });
    expect(await casesOf(plant, supplier)).toEqual([]);
    await answer(plant, asked[0]!, "allow");
    await allow.take("yes");
    await when(async () => (await items(plant)).some((i) => i.step === "settle"), "taken on");
    expect(await casesOf(plant, supplier)).toHaveLength(1);

    // SEA-Forge is away when the person answers. Nothing is taken on trust, and nothing is lost.
    const [settle] = await items(plant);
    await far.down();
    await expect(answer(plant, settle!, "done", "Two boxes sent")).rejects.toThrow(/unreachable|cannot be reached/);
    await far.up();
    await answer(plant, settle!, "done", "Two boxes sent");
    await when(async () => (await stepOf(shop, mine)).status === "done", "done and settled there");
    const { caseId } = await last(shop, mine, "A"), refs = (await stepOf(shop, mine)).receipt.envelope.body.references as Any;
    // Everything the answer cites is on record in the other cell's own ledger, about this very operation.
    const held = await ledger(far), entry = (id: string) => held.map((l) => JSON.stringify(l)).find((l) => l.includes(id));
    for (const id of [refs.decision.ledgerEntry, refs.evidence.ledgerEntry, refs.settlement.ledgerEntry, ...refs.steps.map((s: Any) => s.ledgerEntry)]) expect([id, entry(id) !== undefined]).toEqual([id, true]);
    expect(entry(refs.settlement.ledgerEntry)).toContain(refs.decision.operationId.replace(/-approved$/, ""));
    expect(refs.steps.map((s: Any) => s.step)).toEqual(["look", "settle"]);
    // The asking side settles its own part, on what RealityTrace saw of the signed answer.
    const sends = async () => Object.values<Any>((await record(shop, caseId)).permits).flatMap((p) => (p.held?.settlement ? [p.held] : []));
    await when(async () => (await sends()).length === 2, "settled here");
    // What was sent and refused is settled as not done; what was sent and done, as done.
    expect((await sends()).map((h) => h.settlement.status)).toEqual(["rejected", "settled"]);
    const sent = (await sends())[1]!;
    expect((await about(near, sent.settlement.ledgerEntry)).length).toBeGreaterThan(0);
    const kept = (await readdir(near.rtData, { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
    expect((await Promise.all(kept.map(async (f) => (await readFile(join(f.parentPath, f.name))).includes(sent.evidence.evidenceId)))).some(Boolean)).toBe(true);
    // Both decided about the same request.
    const there = await record(plant, (await casesOf(plant, supplier))[0]!.caseId);
    expect(there.permits.accept.held.question.claims.request).toBe(sent.question.claims.request);

    // What was seen is RealityTrace's to say. One word changed in the copy kept with the case, and it is not handed in as evidence.
    await fill(shop, mine, "C");
    await when(async () => (await items(plant)).some((i) => i.facts.shelf === "C"), "the next one taken on");
    const c = (await last(plant, supplier, "C")).caseId as string, { institutions } = loop(plant);
    // Held back at the door, so that what was seen is on record and not yet handed in. A stopped SEA-Forge would not do: that
    // side then reads nothing at all, so nothing is looked at either.
    const client = far.externalAuthority.client as Any, submit = client.submitEvidence;
    client.submitEvidence = async () => ({ ok: false, errorClass: "unreachable", error: "held back" });
    await answer(plant, (await items(plant)).find((i) => i.facts.shelf === "C")!, "done", "Sent");
    await when(async () => (await record(plant, c)).permits.accept.held.trouble !== undefined, "seen, and not handed in yet");
    const got = await institutions.read<Any>("local", `institutions:case:${c}`), mine_ = got.record!.permits.accept.held as Any, changed = { ...mine_.seen, row: { ...mine_.seen.row, evidence: { ...mine_.seen.row.evidence, direction: "contradicts" } } } as Any;
    expect(changed).not.toEqual(mine_.seen);
    mine_.seen = changed; await institutions.write("local", `institutions:case:${c}`, got.record, got.version);
    client.submitEvidence = submit;
    await when(async () => /not what RealityTrace recorded/.test(String((await record(plant, c)).permits.accept.held.trouble)), "not taken for evidence");
    expect((await record(plant, c)).permits.accept.held.settlement).toBeUndefined();
    expect((await last(shop, mine, "C")).steps[0].status).toBe("working");
  });
}, 280_000);

liveSettlementTest("J-CELL-AUTHORITY: taken back in SEA-Forge, the next step does not start and both sides say so; what was expected cannot be changed afterwards", async () => {
  await live(async ({ shop, plant, far, supplier, mine, allow, when }) => {
    await allow.send(true); await allow.take("yes");
    await fill(shop, mine, "A"); await fill(shop, mine, "B");
    await when(async () => (await items(plant)).length === 2, "both taken on");
    const waiting = async (shelf: string) => (await items(plant)).find((i) => i.facts.shelf === shelf)!;
    // B: what was expected is made easier after it was allowed. SEA-Forge holds the first, so it is never settled or told as done.
    const b = (await last(plant, supplier, "B")).caseId as string, { institutions } = loop(plant), got = await institutions.read<Any>("local", `institutions:case:${b}`);
    got.record!.permits.accept.held.expected = "ended done\n"; await institutions.write("local", `institutions:case:${b}`, got.record, got.version);
    await answer(plant, await waiting("B"), "done", "Sent");
    // A: the permission is taken out of the policy while a person works on it.
    await allow.take("no");
    expect(await answer(plant, await waiting("A"), "done", "Sent")).toMatchObject({ status: "stopped", reason: expect.stringContaining("no longer allows") });
    await when(async () => String((await last(shop, mine, "A")).steps[0].note).includes("no longer allows"), "the asking side says so");
    for (let n = 0; n < 10; n++) { await tick(plant); await tick(shop); await Bun.sleep(300); }
    expect((await record(plant, b)).permits.accept.held.settlement).toBeUndefined();
    expect((await last(shop, mine, "B")).steps[0].status).toBe("working");
    // Given up there, told here, and settled as not done on both sides.
    await answer(plant, (await items(plant)).find((i) => i.kind === "stopped")!, "close");
    await when(async () => (await last(shop, mine, "A")).steps[0].status === "failed", "told");
    const a = await last(plant, supplier, "A");
    await when(async () => (await record(plant, a.caseId)).permits.accept.held.settlement?.status === "rejected", "settled as not done");
    expect((await about(far, (await record(plant, a.caseId)).permits.accept.held.settlement.ledgerEntry)).length).toBeGreaterThan(0);
  });
}, 280_000);
