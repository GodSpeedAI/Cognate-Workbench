// On a running Workbench: each event has its case and its own settlement, and nobody settles what they did themselves.
import { expect, test } from "bun:test";
import { type ExpertTestApp, withExpertApp } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { type Any, decide, give, go, hear, loop, office, officeHeld, quiet, start } from "./standing-helpers.ts";

const casesOf = async (app: ExpertTestApp, institutionId: string): Promise<Any[]> => (await go(app, "institution.read", { institutionId })).cases;
const stepIn = (c: Any, id: string): Any => c.steps.find((s: Any) => s.interaction === id);

test("J-OWN-SETTLEMENT: MAND-2 two events are two cases, and each is settled by an answer of its own", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Shop", office("shop"), officeHeld), duty = await give(app, id, { limits: { open: 3, perDay: 9 } });
    await hear(app, "one", { shelf: "A" }); await hear(app, "two", { shelf: "B" }); await hear(app, "two", { shelf: "B" }); await loop(app).turn();
    const at = async (shelf: string) => (await casesOf(app, id)).find((c) => c.facts.shelf === shelf)!, [a, b] = [await at("A"), await at("B")];
    expect((await casesOf(app, id)).length).toBe(2);
    expect([a.caseId === b.caseId, a.origin.id, b.origin.id]).toEqual([false, duty, duty]);
    await decide(app, { institutionId: id, caseId: a.caseId, interaction: "settle", decision: "done", note: "A is full" });
    expect([(await at("A")).status, stepIn(await at("A"), "settle")]).toMatchObject(["done", { status: "done", output: "A is full" }]);
    expect([(await at("B")).status, stepIn(await at("B"), "settle").status]).toEqual(["waiting", "waiting"]);
    await decide(app, { institutionId: id, caseId: b.caseId, interaction: "settle", decision: "refused", note: "B is empty" });
    expect([(await at("B")).status, stepIn(await at("B"), "settle")]).toMatchObject(["stopped", { status: "failed" }]);
    expect(stepIn(await at("A"), "settle")).toMatchObject({ status: "done", output: "A is full" });
  });
}, 60_000);

test("J-OWN-SETTLEMENT: EVID-1 in one team the account that did the work cannot settle it under another name, and that stays on record over a restart", async () => {
  await withExpertApp(quiet, async (app) => {
    const made = { ...manifest([step("make", "Maker"), step("settle", "Judge", { kind: "settlement", after: ["make"] })]), roles: [{ name: "Maker" }, { name: "Judge" }], namespace: "own" }, maker = holds("Maker", "person", "Mara", "", "operator");
    // One account under two names: the team is never put to work.
    const twice = await go(app, "institution.propose", { title: "Twice", manifest: { ...made, namespace: "twice" }, bindings: [maker, holds("Judge", "person", "Somebody else", "", "operator")] });
    await expect(go(app, "institution.activate", { institutionId: twice.institutionId, expectedDigest: twice.digest })).rejects.toThrow("settlement needs someone else");
    // Two people: whoever did the work tries to settle it, and the record stays as it was.
    const own = await start(app, "Own", made, [maker, holds("Judge", "person", "Ana", "", "ana")]), { caseId } = await go(app, "institution.open_case", { institutionId: own, facts: { shelf: "A" }, text: "Make it" });
    const now = async () => (await casesOf(app, own)).find((c) => c.caseId === caseId)!, settle = () => decide(app, { institutionId: own, caseId, interaction: "settle", decision: "done" });
    await decide(app, { institutionId: own, caseId, interaction: "make", decision: "done" });
    await expect(settle()).rejects.toThrow("not authorized");
    // Nor by being named for it once the work is done.
    await go(app, "institution.rebind", { institutionId: own, expectedRevision: 1, role: "Judge", binding: holds("Judge", "person", "Somebody else", "", "operator"), openCases: "move" }).catch(() => {});
    await expect(settle()).rejects.toThrow();
    const before = await now();
    expect([before.status, stepIn(before, "make").status, stepIn(before, "settle").status]).toEqual(["waiting", "done", "waiting"]);
    await app.restart();
    expect([(await now()).status, stepIn(await now(), "settle").status]).toEqual(["waiting", "waiting"]);
    await expect(settle()).rejects.toThrow();
    expect((await go(app, "institution.list", {})).institutions.find((i: Any) => i.institutionId === twice.institutionId).status).toBe("proposed");
  });
}, 60_000);
