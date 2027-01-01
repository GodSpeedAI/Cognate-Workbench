// FED-7: results the executing cell has properly signed, carried by the ordinary exchange, are refused before acceptance when a record
// is missing or when the records are genuine ones of another request. The only thing meddled with is what the executing cell puts in
// its answer before signing it. SEA-Forge is the one kept in memory, as in J-CELL-BOUNDARY.
import { expect, test } from "bun:test";
import { Cells } from "../src/institutions/cells.ts";
import { stepOf, two, until } from "./cell-helpers.ts";
import { type Any, answer, go, items } from "./standing-helpers.ts";

test("J-CELL-ORIGIN: a signed result with missing records, or with another request's records, is refused before it is accepted", async () => {
  const proto = Cells.prototype as unknown as { key(): Promise<{ sign(e: Any): unknown }> }, real = proto.key;
  let meddle: ((body: Any) => Any) | undefined, meddled = 0;
  proto.key = async function (this: Cells) {
    const me = await real.call(this);
    return { ...me, sign: (e: Any) => {
      if (meddle && e.kind === "answer" && e.body?.status === "done" && e.body.references) { meddled++; return me.sign({ ...e, body: meddle(e.body) }); }
      return me.sign(e);
    } };
  };
  try {
    await two(async ({ shop, plant, mine, turn, books }) => {
      const cases = async (): Promise<Any[]> => (await go(shop, "institution.read", { institutionId: mine })).cases;
      const ask = async (shelf: string) => {
        await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf }, text: `Fill ${shelf}` });
        await until(async () => (await items(plant)).length === 1, turn);
        await answer(plant, (await items(plant))[0]!, "done", "Sent");
        const step = async () => (await cases()).find((c) => c.facts.shelf === shelf)!.steps[0];
        await until(async () => ["done", "failed"].includes((await step()).status), turn);
        return step();
      };

      expect((await ask("A")).status).toBe("done");
      const other = (await stepOf(shop, mine)).receipt.envelope.body as Any;

      const attempts: readonly [string, string, (b: Any) => Any][] = [
        ["no records at all", "B", (b) => ({ ...b, references: {} })],
        ["no evidence record", "C", (b) => ({ ...b, references: { ...b.references, evidence: undefined } })],
        ["no settlement record", "D", (b) => ({ ...b, references: { ...b.references, settlement: undefined } })],
        ["every record of another request", "E", (b) => ({ ...b, references: other.references })],
        ["another request's records under this request's name", "F", (b) => ({ ...b, references: { ...other.references, request: b.references.request } })],
        ["another request's settlement among its own", "G", (b) => ({ ...b, references: { ...b.references, settlement: other.references.settlement } })],
      ];
      for (const [what, shelf, change] of attempts) {
        meddle = change;
        const before = meddled, step = await ask(shelf);
        expect(meddled, what).toBeGreaterThan(before);
        expect([what, step.status]).toEqual([what, "failed"]);
        expect(step.note, what).toContain("cannot be accepted");
      }
      // The asking side settled the first as done, and each of the others as not done.
      await until(async () => books.shop.settlements.length === attempts.length + 1, turn);
      expect(books.shop.settlements.map((s) => s.status)).toEqual(["settled", ...attempts.map(() => "rejected")]);
    }, { open: 10, perDay: 20 });
  } finally { proto.key = real; }
}, 100_000);
