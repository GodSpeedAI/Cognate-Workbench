// Work given to Experts is followed until it ends, also when nobody happens to be on a step at the moment it is looked at.
import { expect, test } from "bun:test";
import { withExpertApp } from "./expert-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { crew, give, go, hear, loop, machine, machineHeld, start } from "./standing-helpers.ts";

test("J-CASE-FOLLOWED: a stage looked at before its first step was given out still comes to its end", async () => {
  const w = crew(() => ({}));
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const id = await start(app, "Store", machine("store"), [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)]), l = loop(app);
    await give(app, id);
    await hear(app, "one");
    const read = async () => (await go(app, "institution.read", { institutionId: id })).cases[0];
    await l.turn();
    expect((await read()).status).toBe("running");
    // The moment between: the Team has the stage, and its coordinator has given nothing out yet.
    const experts = l.institutions.experts, real = experts.state.bind(experts);
    experts.state = async (tenant) => {
      const s = structuredClone(await real(tenant)) as Awaited<ReturnType<typeof real>>, all = s.assignments as Record<string, any>;
      for (const [at, a] of Object.entries(all)) if (a.arrangement) { a.status = "running"; delete a.handoff; } else delete all[at];
      return s;
    };
    await l.turn();
    experts.state = real;
    await w.idle(app);
    for (let n = 0; n < 5; n++) await l.turn();
    expect(await read()).toMatchObject({ status: "done" });
  });
}, 60_000);

test("J-CASE-FOLLOWED: a case a person opened goes on when its Experts are done, and nobody has to come back for it", async () => {
  const w = crew(() => ({}));
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const id = await start(app, "Store", machine("store"), [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)]), l = loop(app);
    await go(app, "institution.open_case", { institutionId: id, facts: { shelf: "A", stock: 1 }, text: "Look at it" });
    await w.idle(app);
    for (let n = 0; n < 3; n++) await l.turn();
    expect((await go(app, "institution.read", { institutionId: id })).cases[0]).toMatchObject({ status: "done" });
  });
}, 60_000);
