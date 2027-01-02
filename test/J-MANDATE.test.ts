// A standing responsibility: one approval, then cases by themselves inside it.
import { expect, test } from "bun:test";
import { withExpertApp, waitForState } from "./expert-helpers.ts";
import { holds, plant, plantBindings } from "./institution-fixtures.ts";
import { answer, DAY, give, go, hear, items, loop, machine, machineHeld, mandateOf, office, officeHeld, quiet, start, team, terms } from "./standing-helpers.ts";

test("J-MANDATE: it is approved as shown, sleeps, wakes for an event, a person settles, and it sleeps again, across a restart", async () => {
  await withExpertApp(quiet, async (app) => {
    const inst = await start(app, "Shop", office(), officeHeld), l = loop(app);
    for (const [more, why] of [[{ serves: { kind: "policy", name: "Win" } }, "no policy called Win"], [{ watches: [] }, "set this off"], [{ doneWhen: [] }, "went well"], [{ expiresAt: "2020-01-01T00:00:00Z" }, "at most a year"], [{ limits: { open: 9, perDay: 1, tokens: 1000 } }, "1 to 5"]] as const)
      await expect(go(app, "mandate.propose", { institutionId: inst, ...terms(app, more) })).rejects.toThrow(why);
    const p = await go(app, "mandate.propose", { institutionId: inst, ...terms(app) });
    expect((await hear(app, "too-early")).heardBy).toBe(0);
    await expect(go(app, "mandate.activate", { mandateId: p.mandateId, expectedDigest: "sha256:other" })).rejects.toThrow("not what you were shown");
    await go(app, "mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest });
    await l.turn();
    expect(await mandateOf(app, p.mandateId)).toMatchObject({ state: "dormant", episodes: [] });

    expect(await hear(app, "e1")).toMatchObject({ heardBy: 1, repeated: false });
    expect(await hear(app, "e1")).toMatchObject({ heardBy: 0, repeated: true });
    await app.restart(); l.again();
    await l.turn(); await l.turn();
    const [item, ...rest] = await items(app);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ kind: "step", step: "settle", mandateId: p.mandateId, institution: "Shop" });
    expect(await mandateOf(app, p.mandateId)).toMatchObject({ state: "working" });
    await expect(answer(app, { ...item, digest: "sha256:old" }, "done")).rejects.toThrow("changed since it was shown");
    await expect(go(app, "institution.decide", { institutionId: inst, caseId: item!.caseId, interaction: "settle", decision: "done" })).rejects.toThrow("changed since it was shown");
    await answer(app, item!, "done", "Filled");
    expect(await mandateOf(app, p.mandateId)).toMatchObject({ state: "dormant", settled: 1, stopped: 0 });
    await expect(answer(app, item!, "done")).rejects.toThrow("settled already");
    await hear(app, "e2"); await l.turn();
    expect((await mandateOf(app, p.mandateId)).episodes).toHaveLength(2);
    expect(app.providerCalls).toEqual([]);
  });
}, 60_000);

test("J-MANDATE: a sleeping responsibility writes nothing, whatever the loop does", async () => {
  await withExpertApp(quiet, async (app) => {
    await give(app, await start(app, "Shop", office(), officeHeld));
    const l = loop(app), service = app.app.runtime.service, write = service.updateSharedState.bind(service); let writes = 0;
    service.updateSharedState = async (caller, input) => { if (input.threadId.startsWith("institutions:")) writes++; return write(caller, input); };
    for (let n = 0; n < 20; n++) { l.clock.now += 1_000; await l.turn(); }
    expect(writes).toBe(0);
    await hear(app, "e1"); await l.turn(); writes = 0;
    for (let n = 0; n < 20; n++) { l.clock.now += 1_000; await l.turn(); }
    expect(writes).toBe(0); // waiting for a person costs nothing either
  });
}, 60_000);

test("J-MANDATE: MAND-3 model-capable team makes zero model calls over a measured dormant interval, ignores non-matching events, and wakes on matching event", async () => {
  const t = team();
  await withExpertApp(t.responder, async (app) => {
    await t.attach(app);
    const id = await start(app, "Plant", { ...plant, policies: [...plant.policies, { name: "Keep the shelves full" }] }, plantBindings);
    const duty = await give(app, id, {
      title: "Plant watch", direction: "Handle empty shelf", serves: { kind: "policy", name: "Keep the shelves full" }, owner: "Manager",
      watches: [{ kind: "event", source: "shop", type: "shelf.empty", when: "stock = 0" }],
      facts: { lot: "L1", risk: "low" },
    });
    const l = loop(app);
    await l.turn();
    expect(await mandateOf(app, duty)).toMatchObject({ state: "dormant" });
    // Measure real wall-clock dormant interval (>= 1500ms) with repeated scheduler ticks.
    const dormantStart = Date.now();
    const callsAtStart = app.providerCalls.length;
    for (let i = 0; i < 6; i++) { await Bun.sleep(260); await l.turn(); }
    const dormantEnd = Date.now();
    expect(dormantEnd - dormantStart).toBeGreaterThanOrEqual(1_500);
    expect(app.providerCalls.length - callsAtStart).toBe(0);
    // Non-matching event (wrong fact value) does not wake the team or call any model.
    await hear(app, "ignore-1", { shelf: "A", stock: 5 });
    await l.turn();
    await Bun.sleep(300);
    await l.turn();
    expect(app.providerCalls.length - callsAtStart).toBe(0);
    expect((await go(app, "institution.read", { institutionId: id })).cases).toHaveLength(0);
    // Matching event wakes the SAME model-capable team and invokes the model.
    await hear(app, "wake-1", { shelf: "A", stock: 0 });
    await l.turn();
    await waitForState(app, (s) => Object.values(s.assignments).some((a) => !a.parentId && !!a.handoff && !["queued", "running", "waiting"].includes(a.status)), "model-capable team wakes and finishes", 30_000);
    await l.turn();
    expect(app.providerCalls.length - callsAtStart).toBeGreaterThan(0);
    expect((await go(app, "institution.read", { institutionId: id })).cases).toHaveLength(1);
  });
}, 90_000);

test("J-MANDATE: a flood makes as many cases as allowed; the rest waits, and a day later goes on", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await give(app, await start(app, "Machine", machine(), machineHeld), { limits: { open: 1, perDay: 3, tokens: 100_000 } }), l = loop(app);
    for (let n = 0; n < 30; n++) await hear(app, `e${n}`);
    for (let n = 0; n < 5; n++) await l.turn();
    const m = await mandateOf(app, id);
    expect([m.settled, m.waiting, m.state]).toEqual([3, 27, "held"]);
    l.clock.now += DAY; await l.turn();
    expect((await mandateOf(app, id)).settled).toBe(6);
  });
}, 60_000);

test("J-MANDATE: cases that keep failing pause it and ask once; time running out ends the permission", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await give(app, await start(app, "Machine", machine(), machineHeld), { failuresBeforePause: 2 }), l = loop(app);
    for (const e of ["a", "b", "c"]) { await hear(app, e, {}); await l.turn(); } // no shelf: the program refuses
    const m = await mandateOf(app, id);
    expect([m.status, m.stopped, m.paused.why]).toEqual(["paused", 2, "failures"]);
    const asked = (await items(app)).filter((i) => i.kind === "paused");
    expect(asked).toHaveLength(1);
    await answer(app, asked[0]!, "resume");
    l.clock.now += 31 * DAY; await l.turn();
    expect((await mandateOf(app, id)).paused.why).toBe("expired");
    expect((await hear(app, "late")).heardBy).toBe(0);
    const [ran] = (await items(app)).filter((i) => i.kind === "paused");
    expect(ran!.recommend.choice).toBe("end");
    await answer(app, ran!, "end");
    expect(await mandateOf(app, id)).toBeUndefined();
  });
}, 60_000);

test("J-MANDATE: a new commit and a daily time set it off, each once however late", async () => {
  await withExpertApp(quiet, async (app) => {
    const inst = await start(app, "Machine", machine(), machineHeld);
    const id = await give(app, inst, { facts: { shelf: "A", stock: 1 }, watches: [{ kind: "repository", everyMinutes: 5 }, { kind: "calendar", recurrence: { kind: "daily", time: new Date(Date.now() + DAY / 2).toISOString().slice(11, 16), timezone: "UTC" } }] }), l = loop(app);
    l.clock.now += 6 * 60_000; await l.turn();
    const first = (await mandateOf(app, id)).settled; // the folder is no repository at activation, so the first commit seen is new
    l.clock.now += 6 * 60_000; await l.turn();
    expect((await mandateOf(app, id)).settled).toBe(first);
    l.clock.commit = "b".repeat(40); l.clock.now += 6 * 60_000; await l.turn();
    const now = await mandateOf(app, id);
    expect(now.settled).toBe(first + 1);
    expect(now.episodes[0].why).toBe("New commit bbbbbbbbbb");
    l.clock.now += 3 * DAY; await l.turn(); await l.turn();
    expect((await mandateOf(app, id)).settled).toBe(first + 2);
  });
}, 60_000);

test("J-MANDATE: Experts do the work and another Expert checks it, without a person moving the case", async () => {
  const w = team();
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const inst = await start(app, "Plant", { ...plant, policies: [...plant.policies, { name: "Keep the shelves full" }] }, plantBindings), l = loop(app);
    const id = await give(app, inst, { facts: { lot: "L1", risk: "low" }, startNow: true });
    await l.turn();
    await waitForState(app, (s) => Object.values(s.assignments).some((a) => !a.parentId && !!a.handoff && !["queued", "running", "waiting"].includes(a.status)), "the stage", 30_000);
    await l.turn();
    const [item] = await items(app);
    expect(item).toMatchObject({ kind: "step", step: "approve", recommend: { choice: "done" } });
    expect(item!.evidence.map((e: { step: string }) => e.step)).toEqual(["receive", "inspect", "check"]);
    await answer(app, item!, "done");
    const [settle] = await items(app);
    await answer(app, settle!, "done");
    expect((await mandateOf(app, id)).settled).toBe(1);
  });
}, 90_000);

test("J-MANDATE: a role nobody answers for stops it before a case is opened; agents may do none of this", async () => {
  await withExpertApp(quiet, async (app) => {
    const inst = await start(app, "Machine", machine(), machineHeld), l = loop(app), id = await give(app, inst);
    await go(app, "institution.rebind", { institutionId: inst, role: "Manager", binding: holds("Manager", "program", "facts.present", "x"), expectedRevision: 1 });
    await hear(app, "e1"); await l.turn();
    expect(await mandateOf(app, id)).toMatchObject({ status: "paused", paused: { why: "owner" }, episodes: [] });
    const agent = { actor: { id: "wb-agent:builder", kind: "agent" as const }, tenant: "local" };
    for (const capability of ["mandate.propose", "mandate.activate", "mandate.manage", "mandate.observe", "institution.answer", "institution.attention", "resource.set"])
      await expect(app.app.runtime.service.invoke(agent, { capability, input: { mandateId: id } })).rejects.toThrow();
  });
}, 60_000);

test("J-MANDATE: a flood loses nothing: every event is worked with its own facts, and one too many is refused to its sender", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), id = await start(app, "Machine", machine(), machineHeld), duty = await give(app, id, { limits: { open: 1, perDay: 200, tokens: 1_000_000 } });
    for (let n = 0; n < 30; n++) await hear(app, `flood-${n}`, { shelf: `S${n}`, stock: n });
    for (const end = Date.now() + 40_000; Date.now() < end && (await mandateOf(app, duty)).settled < 30; ) { l.clock.now += 1_000; await l.turn(); }
    const cases = (await go(app, "institution.read", { institutionId: id })).cases as { facts: { shelf: string } }[];
    expect(cases.map((c) => c.facts.shelf).sort()).toEqual(Array.from({ length: 30 }, (_, n) => `S${n}`).sort());
    // Fill it while nothing is worked: the sender of the one that does not fit is told, and can send it again later.
    // Most of it is put there at once; sending each one makes this test too slow for a busy machine.
    const at = `institutions:mandate:${duty}`, got = await l.institutions.read<any>("local", at), since = new Date().toISOString();
    got.record!.pending = Array.from({ length: 490 }, (_, n) => ({ key: `full-${n}`, why: "x", facts: { shelf: "A", stock: 1 }, chain: [], since }));
    await l.institutions.write("local", at, got.record, got.version);
    for (let n = 490; n < 500; n++) await hear(app, `full-${n}`, { shelf: "A", stock: 1 });
    await expect(hear(app, "one-more", { shelf: "B", stock: 1 })).rejects.toThrow("was not taken");
    expect((await mandateOf(app, duty)).waiting).toBe(500);
  });
}, 90_000);
