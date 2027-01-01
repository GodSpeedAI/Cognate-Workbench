// CONF-6 along the path production takes: two teams' Experts report the clash in their returns, until one person is asked. Every case
// starts exactly the agents an ordinary case starts, so the conflict itself starts none: not while it is talked over, not when it is
// passed to a person, and not when the same report comes again.
import { expect, test } from "bun:test";
import { withExpertApp } from "./expert-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { type Any, crew, give, go, hear, items, loop, machine, machineHeld, start } from "./standing-helpers.ts";

test("CONF-6: reporting, escalating and repeating a conflict starts no agent beyond the ordinary work", async () => {
  const w = crew(() => ({}));
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const l = loop(app), held = [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)];
    const shop = (name: string) => ({ ...machine(name), policies: [{ name: "Keep the shelves full" }, { name: "Keep it clean" }] });
    const a = await start(app, "Alpha", shop("alpha"), held), b = await start(app, "Beta", shop("beta"), held), past = await start(app, "Past", shop("past"), machineHeld);
    const old = (await go(app, "institution.open_case", { institutionId: past, facts: { stock: 1, shelf: "A" }, text: "x" })).caseId;
    const more = { limits: { open: 5, perDay: 50, tokens: 1_000_000, payment: 0 }, facts: { stock: 1, shelf: "A" } };
    const da = await give(app, a, { ...more, title: "Alpha duty", watches: [{ kind: "event", source: "shop", type: "a" }] });
    const db = await give(app, b, { ...more, title: "Beta duty", serves: { kind: "policy", name: "Keep it clean" }, watches: [{ kind: "event", source: "shop", type: "b" }] });

    let n = 0;
    const started = async () => Object.keys((await app.state()).assignments).length;
    /** One piece of ordinary work for a team; returns how many agents it started. */
    const run = async (type: "a" | "b", because: string | null): Promise<number> => {
      const before = await started(), calls = app.providerCalls.length;
      w.says = () => (because === null ? {} : { conflict: { class: "local-gain-global-loss", with: type === "a" ? db : da, subject: "mails", because, evidence: [old], certainty: 0.6, position: "insist" } });
      await hear(app, `${++n}`, {}, { type }); await l.turn(); await w.idle(app); await l.turn(); await w.idle(app);
      expect(app.providerCalls.length).toBeGreaterThan(calls);
      return (await started()) - before;
    };
    const asked = async () => ((await items(app)) as Any[]).filter((i) => i.kind === "conflict");

    const ordinary = { a: await run("a", null), b: await run("b", null) };
    expect(ordinary.a).toBeGreaterThan(0);
    expect(await asked()).toEqual([]);

    const seen: number[] = [];
    for (const [type, because] of [["a", "Alpha turn 1"], ["b", "Beta turn 1"], ["a", "Alpha turn 2"], ["b", "Beta turn 2"]] as const) seen.push(await run(type, because));
    expect(seen).toEqual([ordinary.a, ordinary.b, ordinary.a, ordinary.b]);
    expect(await asked()).toHaveLength(1); // passed to a person, once

    expect([await run("b", "Beta turn 2"), await run("a", "Alpha turn 2")]).toEqual([ordinary.b, ordinary.a]);
    expect(await asked()).toHaveLength(1);
    // Nothing goes on starting by itself afterwards.
    const total = await started();
    for (let i = 0; i < 4; i++) await l.turn();
    expect(await started()).toBe(total);
  });
}, 110_000);
