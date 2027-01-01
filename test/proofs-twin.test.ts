// TWIN-2: what is served for a team equals what its case records say, before and after a delegated case that holds a resource reaches
// settlement; a refused settlement is not listed as one; and the overview says how many older cases its counts leave out.
import { expect, test } from "bun:test";
import { caseThread } from "../src/institutions/store.ts";
import type { InstitutionCase } from "../src/institutions/types.ts";
import { type ExpertTestApp, withExpertApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { answer, type Any, give, items, go, hear, loop, machine, machineHeld, quiet, start } from "./standing-helpers.ts";

const shelves = { policies: [{ name: "Keep the shelves full" }] };

test("TWIN-2: the five served categories follow the underlying records through delegation, refusal and a long history", async () => {
  await withExpertApp(quiet, async (app: ExpertTestApp) => {
    const l = loop(app);
    const mill = await start(app, "Mill", { ...machine("mill"), ...shelves }, machineHeld);
    const desk = await start(app, "Desk", { ...machine("desk"), ...shelves, roles: [{ name: "Clerk" }, { name: "Supplier" }, { name: "Manager" }], interactions: [step("look", "Clerk"), step("grind", "Supplier", { after: ["look"] }), step("settle", "Manager", { kind: "settlement", after: ["grind"], requires_person: true })] },
      [machineHeld[0]!, machineHeld[2]!, holds("Supplier", "institution", mill)]);
    await go(app, "resource.set", { resource: "press", amount: 2, why: "two presses" });
    await give(app, desk, { claims: [{ resource: "press", amount: 1 }], limits: { open: 1, perDay: 5, tokens: 100_000, payment: 0 } });

    const served = async (team: string) => (await go(app, "institution.read", { institutionId: team })).derived as Any;
    const overview = async (team: string) => ((await go(app, "organization.overview", {})).derived as Any[]).find((d) => d.team === team)!;
    const records = async (team: string): Promise<InstitutionCase[]> => {
      const ids = (await l.institutions.institution("local", team)).record.caseIds;
      return Promise.all(ids.map(async (id) => (await l.institutions.read<InstitutionCase>("local", caseThread(id))).record!));
    };
    const matches = async (team: string) => {
      const kept = await records(team);
      for (const view of [await served(team), await overview(team)]) {
        expect(view.observedState).toMatchObject({ totalCases: kept.length, completed: kept.filter((c) => c.status === "done").length, stopped: kept.filter((c) => c.status === "stopped").length });
        expect(view.history.map((h: Any) => [h.caseId, h.status, h.openedAt])).toEqual(kept.map((c) => [c.caseId, c.status, c.openedAt]));
        expect(view.resourceUse.resources.map((r: Any) => [r.resource, r.amount])).toEqual(kept.some((c) => c.claims?.length) ? [["press", kept.flatMap((c) => c.claims ?? []).reduce((n, x) => n + x.amount, 0)]] : []);
        expect(view.resourceUse.tokens).toBe(kept.reduce((n, c) => n + Object.values(c.steps).reduce((t, s) => t + (s.tokens ?? 0), c.earlierTokens ?? 0), 0));
      }
      return { kept, view: await served(team) };
    };

    const before = await matches(desk);
    expect(before.view).toMatchObject({ commitments: [], settlements: [], history: [], resourceUse: { resources: [] }, observedState: { totalCases: 0, settled: 0 } });

    await hear(app, "one");
    for (let n = 0; n < 6; n++) await l.turn();
    // It waits for the person who settles: the resource is held and nothing is settled yet.
    const waiting = await matches(desk);
    expect(waiting.view).toMatchObject({ settlements: [], observedState: { totalCases: 1, completed: 0, settled: 0 }, resourceUse: { resources: [{ resource: "press", amount: 1 }] } });
    expect(waiting.view.commitments).toMatchObject([{ status: "open" }]);
    const ask = (await items(app)).find((i) => i.kind === "step")!;
    await answer(app, ask, "done", "counted");
    for (let n = 0; n < 6; n++) await l.turn();
    const after = await matches(desk);
    const [done] = after.kept;
    expect(done!.status).toBe("done");
    expect(after.view.observedState).toMatchObject({ totalCases: 1, completed: 1, settled: 1 });
    expect(after.view.resourceUse.resources).toMatchObject([{ resource: "press", amount: 1 }]);
    expect(after.view.settlements).toEqual([{ caseId: done!.caseId, interaction: "settle", status: "done", settledAt: done!.steps.settle!.endedAt!, standing: "observed" }]);
    const handed = Object.values(done!.runs).find((r) => r.childId)!;
    expect(after.view.commitments).toEqual([{ caseId: done!.caseId, target: handed.to ?? handed.childId!, status: "fulfilled", standing: "observed" }]);
    expect((await overview(desk)).settlements).toEqual(after.view.settlements);

    // A settlement that is refused is history, not a settlement.
    const refused = (await go(app, "institution.open_case", { institutionId: mill, facts: { stock: -1, shelf: "A" }, text: "short" })).caseId as string;
    for (let n = 0; n < 6; n++) await l.turn();
    const afterRefusal = await matches(mill);
    expect(afterRefusal.kept.find((c) => c.caseId === refused)!.status).not.toBe("done");
    expect(afterRefusal.view.history.map((h: Any) => h.caseId)).toContain(refused);
    expect(afterRefusal.view.settlements.map((s: Any) => s.caseId)).not.toContain(refused);

    // Past the overview's window it says what it left out; the team's own page counts everything.
    for (let n = (await records(mill)).length; n < 22; n++) await go(app, "institution.open_case", { institutionId: mill, facts: { stock: 1, shelf: "A" }, text: `case ${n}` });
    const own = await served(mill), wide = await overview(mill);
    expect([own.observedState.totalCases, own.history.length]).toEqual([22, 22]);
    expect([wide.observedState.totalCases, wide.notCounted]).toEqual([20, 2]);
  });
}, 100_000);
