// A stop between any two writes. Whatever was half done is finished or done again, once, inside what a person allowed.
import { expect, test } from "bun:test";
import { withExpertApp } from "./expert-helpers.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headIn } from "../src/institutions/mandates.ts";
import { containedLocalWorld } from "../src/localContainment.ts";
import { selfSettled } from "../src/institutions/service.ts";
import { holds } from "./institution-fixtures.ts";
import { answer, give, go, items, loop, machine, machineHeld, mandateOf, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";

const person = { tenant: "local", actor: { id: "operator", kind: "user" } } as never;

/** Counts the writes, and from the chosen one on refuses them all, before or after it took effect, until the next start. */
function breaker(service: { updateSharedState: (...a: never[]) => Promise<unknown> }) {
  const write = service.updateSharedState.bind(service) as (...a: unknown[]) => Promise<unknown>, at = { left: Infinity, after: false, down: false, seen: 0 };
  service.updateSharedState = (async (caller: unknown, input: { threadId: string }) => {
    if (!input.threadId.startsWith("institutions:")) return write(caller, input);
    at.seen++;
    if (at.down) throw new Error("stopped");
    if (--at.left > 0) return write(caller, input);
    at.down = true;
    if (at.after) await write(caller, input);
    throw new Error("stopped");
  }) as never;
  return at;
}

for (const after of [false, true]) test(`J-STOPS: an event is worked once, and who waits for its end hears of it once, wherever Workbench stops, ${after ? "after" : "before"} a write took effect`, async () => {
  await withExpertApp(quiet, async (app) => {
    const warn = console.warn; console.warn = () => {};
    try {
      const l = loop(app), at = breaker(app.app.runtime.service as never);
      await go(app, "resource.set", { resource: "gpu", amount: 1, why: "One card" });
      const round = async (n: number, k: number): Promise<number> => {
        const a = await start(app, `A${n}`, machine(`a${n}`), machineHeld), b = await start(app, `B${n}`, machine(`b${n}`), machineHeld), gpu = { claims: [{ resource: "gpu", amount: 1 }], facts: { stock: 1, shelf: "A" } };
        const first = await give(app, a, { ...gpu, watches: [{ kind: "event", source: `s${n}`, type: "x" }] }), next = await give(app, b, { ...gpu, watches: [{ kind: "event", source: `institution:${a}`, type: "settled" }] });
        l.again(); await l.turn();
        at.seen = 0; at.left = k; at.after = after; at.down = false;
        const send = () => l.institutions.command("mandate.observe", { source: `s${n}`, type: "x", eventId: "e", facts: {} }, person);
        const taken = await send().then(() => true, () => false);
        if (taken) await l.turn().catch(() => {});
        const seen = at.seen;
        at.left = Infinity; at.down = false; l.again();
        if (!taken) await send();
        for (let i = 0; i < 4; i++) { l.clock.now += 1_000; await l.turn(); }
        const [x, y] = [await mandateOf(app, first), await mandateOf(app, next)], cases = async (id: string) => (await go(app, "institution.read", { institutionId: id })).cases.map((c: Any) => c.status);
        expect({ k, after, x: [x.settled, x.state, x.episodes.length], y: [y.settled, y.state, y.episodes.length], a: await cases(a), b: await cases(b) })
          .toEqual({ k, after, x: [1, "dormant", 1], y: [1, "dormant", 1], a: ["done"], b: ["done"] });
        return seen;
      };
      const writes = await round(0, Infinity);
      expect(writes).toBeGreaterThan(10);
      let n = 1;
      for (let k = 1; k <= writes; k++) await round(n++, k);
      expect((await go(app, "mandate.list", {})).resources).toMatchObject([{ resource: "gpu", used: 0 }]);
    } finally { console.warn = warn; }
  });
}, 110_000);

test("J-STOPS: a responsibility approved just before a stop still hears, and one bad matter never holds up the others", async () => {
  await withExpertApp(quiet, async (app) => {
    const warn = console.warn; console.warn = () => {};
    try {
      const l = loop(app), at = breaker(app.app.runtime.service as never), inst = await start(app, "Machine", machine(), machineHeld);
      let postCommitRecovered = 0;
      for (let k = 1; k <= 7; k++) {
        const source = `src${k}`, p = await go(app, "mandate.propose", { institutionId: inst, title: source, direction: "Keep going", serves: { kind: "policy", name: "Keep the shelves full" }, owner: "Manager", watches: [{ kind: "event", source, type: "x" }], doneWhen: ["It was looked at"], facts: { stock: 1, shelf: "A" }, workspaceId: app.workspaceId, limits: { open: 1, perDay: 5, tokens: 100_000, payment: 0 }, intervene: "risk = high", endWhen: "settled >= 1000", evidence: "evidence_recorded = true", expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
        l.again(); await l.turn();
        at.left = k; at.after = true; at.down = false;
        await l.institutions.command("mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest, alongside: true }, person).catch(() => {});
        at.left = Infinity; at.down = false; l.again();
        const afterCrash = await mandateOf(app, p.mandateId);
        if (afterCrash.status === "proposed") {
          // Crash occurred after write-ahead dirty marker and before activation committed: must stay inactive and clear dirtyMandates.
          await l.turn();
          expect([k, (await mandateOf(app, p.mandateId)).settled]).toEqual([k, 0]);
          const w = (await l.institutions.read<Any>("local", "institutions:work")).record!;
          expect(w.dirtyMandates?.[p.mandateId]).toBeUndefined();
          await l.institutions.command("mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest, alongside: true }, person);
        } else {
          expect(afterCrash.status).toBe("active");
          postCommitRecovered++;
        }
        await l.institutions.command("mandate.observe", { source, type: "x", eventId: "e", facts: {} }, person);
        await l.turn(); await l.turn();
        expect([k, (await mandateOf(app, p.mandateId)).settled]).toEqual([k, 1]);
      }
      expect(postCommitRecovered).toBeGreaterThanOrEqual(6);
      const ids = [await give(app, inst, { title: "one", watches: [{ kind: "event", source: "both", type: "x" }] }, true), await give(app, inst, { title: "two", watches: [{ kind: "event", source: "both", type: "x" }] }, true)];
      const read = l.institutions.read.bind(l.institutions);
      l.institutions.read = (async (tenant: string, thread: string) => { if (thread.includes(ids[0]!) && l.clock.commit === "bad") throw new Error("cannot be read"); return read(tenant, thread); }) as never;
      await l.institutions.command("mandate.observe", { source: "both", type: "x", eventId: "e", facts: { shelf: "A" } }, person);
      l.clock.commit = "bad"; await l.turn(); l.clock.commit = "a".repeat(40);
      expect((await mandateOf(app, ids[1]!)).settled).toBe(1);
      await l.turn();
      expect((await mandateOf(app, ids[0]!)).settled).toBe(1);
    } finally { console.warn = warn; }
  });
}, 90_000);

test("J-STOPS: trying again keeps to what was allowed, and giving up a case gives up what was asked of others for it", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), inst = await start(app, "Machine", machine(), machineHeld), id = await give(app, inst, { failuresBeforePause: 9, watches: [{ kind: "event", source: "shop", type: "shelf.empty" }] });
    const send = (eventId: string, facts: Any) => go(app, "mandate.observe", { source: "shop", type: "shelf.empty", eventId, facts });
    for (const n of [1, 2]) { await send(`bad${n}`, { stock: 1 }); await l.turn(); }
    const stopped = (await items(app)).filter((i) => i.kind === "stopped");
    expect(stopped).toHaveLength(2);
    // No shelf is on record, so the same try stops again: that is one more case that did not pass, not the same one unseen.
    await answer(app, stopped[0]!, "again");
    expect(await mandateOf(app, id)).toMatchObject({ stopped: 2, state: "dormant" });

    const other = await start(app, "Desk", { ...machine("desk"), interactions: machine().interactions.map((i) => (i.id === "settle" ? { ...i, performed_by: "Manager", requires_person: true } : i)) } as never, [holds("Clerk", "program", "facts.present", "shelf"), holds("Gate", "program", "facts.compare", "stock >= 0"), holds("Manager", "person", "Mara")]);
    const asks = await start(app, "Asker", machine("asker"), [holds("Clerk", "institution", other), holds("Gate", "program", "facts.compare", "stock >= 0"), holds("Manager", "person", "Mara")]);
    const { caseId } = await go(app, "institution.open_case", { institutionId: asks, facts: { shelf: "A", stock: 1 }, text: "Look" });
    await l.turn();
    const open = async () => (await go(app, "institution.read", { institutionId: other })).cases.map((c: Any) => [c.status, c.closed]);
    expect(await open()).toEqual([["waiting", false]]);
    await l.institutions.exclusive(() => l.institutions.standing.close("local", caseId, "Not needed", person));
    expect(await open()).toEqual([["stopped", true]]);
  });
}, 60_000);

test("J-STOPS: a case tried again takes no place beyond the ones allowed", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), id = await give(app, await start(app, "Office", office(), officeHeld), { failuresBeforePause: 9 });
    await go(app, "mandate.observe", { source: "shop", type: "shelf.empty", eventId: "bad", facts: {} }); await l.turn();
    await go(app, "mandate.observe", { source: "shop", type: "shelf.empty", eventId: "good", facts: { shelf: "A" } }); await l.turn();
    const [first] = (await items(app)).filter((i) => i.kind === "stopped");
    await expect(answer(app, first!, "again")).rejects.toThrow("as many cases open as you allowed");
    expect((await mandateOf(app, id)).episodes.map((e: Any) => e.status).sort()).toEqual(["open", "stopped"]);
  });
}, 60_000);

test("J-STOPS: an activation that fails half way, with no restart, never makes an event unheard without a word", async () => {
  await withExpertApp(quiet, async (app) => {
    const warn = console.warn; console.warn = () => {};
    try {
      const l = loop(app), at = breaker(app.app.runtime.service as never), inst = await start(app, "Machine", machine(), machineHeld); await l.turn();
      const p = await go(app, "mandate.propose", { institutionId: inst, title: "t", direction: "Keep going", serves: { kind: "policy", name: "Keep the shelves full" }, owner: "Manager", watches: [{ kind: "event", source: "s", type: "x" }], doneWhen: ["It was looked at"], facts: { stock: 1, shelf: "A" }, workspaceId: app.workspaceId, limits: { open: 1, perDay: 5, tokens: 100_000, payment: 0 }, intervene: "risk = high", endWhen: "settled >= 1000", evidence: "evidence_recorded = true", expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
      at.left = 2; at.after = true;
      await expect(l.institutions.command("mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest }, person)).rejects.toThrow();
      const send = () => l.institutions.command("mandate.observe", { source: "s", type: "x", eventId: "e", facts: {} }, person);
      await expect(send()).rejects.toThrow(); // still down: refused, so the sender keeps it
      at.left = Infinity; at.down = false;
      expect(await send()).toMatchObject({ heardBy: 1 });
      await l.turn();
      expect((await mandateOf(app, p.mandateId)).settled).toBe(1);
    } finally { console.warn = warn; }
  });
}, 60_000);

test("J-STOPS: with the tokens used up no further work is given out, whoever moves the case, and a person is asked", async () => {
  await withExpertApp(quiet, async (app) => {
    const other = await start(app, "Helper", machine("helper"), machineHeld), l = loop(app);
    const two = { ...office("two"), roles: [{ name: "Clerk" }, { name: "Lead" }, { name: "Manager" }], interactions: [{ ...office().interactions[1]!, id: "allow", kind: "work", performed_by: "Lead", after: [] }, { ...office().interactions[0]!, id: "make", after: ["allow"] }, { ...office().interactions[1]!, id: "settle", after: ["make"] }] };
    const inst = await start(app, "Two", two as never, [holds("Clerk", "institution", other), holds("Lead", "person", "Ana"), holds("Manager", "person", "Mara")]);
    const id = await give(app, inst, { facts: { shelf: "A", stock: 1 }, startNow: true }); await l.turn();
    const thread = `institutions:mandate:${id}`, got = await l.institutions.read<Any>("local", thread);
    expect(got.record).toBeDefined();
    await l.institutions.write("local", thread, { ...got.record, used: 100_000 }, got.version);
    const [step] = await items(app);
    await answer(app, step!, "done");
    expect((await go(app, "institution.read", { institutionId: other })).cases).toEqual([]);
    const now = await items(app);
    expect(now.map((i) => i.kind).sort()).toEqual(["paused", "stopped"]);
    await expect(answer(app, now.find((i) => i.kind === "stopped")!, "again")).rejects.toThrow("Allow more first");
    await answer(app, now.find((i) => i.kind === "paused")!, "more");
    await answer(app, (await items(app)).find((i) => i.kind === "stopped")!, "again"); await l.turn(); await l.turn();
    expect((await go(app, "institution.read", { institutionId: other })).cases).toHaveLength(1);
  });
}, 60_000);

test("a check another team made does not count when someone there did the work", () => {
  const m = machine("m"), done = (more: object = {}) => ({ status: "done", ...more }), held = [holds("Clerk", "person", "Mara"), holds("Gate", "institution", "inst-2")];
  const m2 = { ...m, interactions: m.interactions } as never;
  expect(selfSettled(m2, held, { steps: { look: done(), settle: done({ workers: ["theo"] }) } } as never)).toBeUndefined();
  expect(selfSettled(m2, held, { steps: { look: done(), settle: done({ workers: ["theo", "mara"] }) } } as never)).toContain("someone who did the work");
});

test("a commit is read from a real folder, and a folder without one says so", async () => {
  const folder = mkdtempSync(join(tmpdir(), "standing-head-")), git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args]).stdout.toString().trim();
  try {
    const head = headIn(containedLocalWorld());
    expect(await head(folder)).toBeNull();
    git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "one");
    expect(await head(folder)).toBe(git("rev-parse", "HEAD"));
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("J-STOPS: what a failed try cost stays counted when it is tried again, and a case closed half way leaves the list", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), inst = await start(app, "Machine", machine(), machineHeld), id = await give(app, inst, { failuresBeforePause: 9 });
    await go(app, "mandate.observe", { source: "shop", type: "shelf.empty", eventId: "bad", facts: {} }); await l.turn();
    const [stopped] = await items(app), at = `institutions:case:${stopped!.caseId}`, edit = async (thread: string, change: (r: Any) => void) => { const got = await l.institutions.read<Any>("local", thread); change(got.record!); await l.institutions.write("local", thread, got.record, got.version); };
    // As if the failed step had been the work of an Expert.
    await edit(at, (c) => { c.steps.look.tokens = 1_000; });
    await edit(`institutions:mandate:${id}`, (m) => { m.used = 1_000; m.episodes[0].tokens = 1_000; });
    await answer(app, (await items(app))[0]!, "again");
    expect(await mandateOf(app, id)).toMatchObject({ used: 1_000, stopped: 1 });
    await edit(at, (c) => { c.closed = true; });
    expect((await l.institutions.standing.openCases("local")).size).toBe(1);
    await l.institutions.exclusive(() => l.institutions.standing.close("local", stopped!.caseId, "x", person));
    expect((await l.institutions.standing.openCases("local")).size).toBe(0);
  });
}, 60_000);

test("J-STOPS: a full team makes room by itself; only the teams it cannot hear wait for that, and nobody hears twice", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), team = (t: string) => start(app, t, machine(), machineHeld), edit = async (thread: string, change: (r: Any) => void) => { const got = await l.institutions.read<Any>("local", thread); change(got.record!); await l.institutions.write("local", thread, got.record, got.version); };
    const [a, b, c, d] = [await team("A"), await team("B"), await team("C"), await team("D")], many = { open: 1, perDay: 200, tokens: 1_000_000 }, hears = [{ kind: "event", source: `institution:${a}`, type: "settled" }];
    const from = await give(app, a, { limits: many, watches: [{ kind: "event", source: "one", type: "x" }] }), slow = await give(app, b, { limits: { ...many, perDay: 1 }, watches: hears }, true);
    const other = await give(app, c, { limits: many, watches: [{ kind: "event", source: "two", type: "x" }] }, true), also = await give(app, d, { limits: { ...many, perDay: 1 }, watches: hears }, true);
    // B is full, and more of A's ends wait for it than are ever allowed to wait.
    const at = new Date(l.clock.now).toISOString();
    await edit(`institutions:mandate:${slow}`, (m) => { m.pending = Array.from({ length: 500 }, (_, n) => ({ key: `p${n}`, why: "x", facts: { shelf: "A", stock: 1 }, chain: [], since: at })); });
    await edit("institutions:work", (w) => { for (let n = 0; n < 120; n++) w.signals[`s${n}`] = { key: `s${n}`, source: `institution:${a}`, type: "settled", facts: { shelf: "A", stock: 1 }, chain: [], at }; });
    l.institutions.standing.doubt("local");
    for (const [source, type] of [["one", "x"], ["two", "x"]]) await edit(`institutions:mandate:${source === "one" ? from : other}`, (m) => { m.pending = [{ key: "new", why: type, facts: { shelf: "A", stock: 1 }, chain: [], since: at }]; });
    const turns = async (n: number) => { for (let i = 0; i < n; i++) { l.clock.now += 61_000; l.institutions.standing.doubt("local"); await l.turn(); } };
    await turns(1);
    expect((await mandateOf(app, slow)).settled).toBeGreaterThan(0);
    expect((await mandateOf(app, other)).settled).toBe(1);
    expect(await mandateOf(app, from)).toMatchObject({ settled: 0, waiting: 1 });
    // D had all of them. Even when it no longer remembers their names it is not given them again.
    const all = async () => { const m = await mandateOf(app, also); return m.settled + m.waiting + m.episodes.filter((e: Any) => e.status === "open").length; };
    expect(await all()).toBe(120);
    await edit(`institutions:mandate:${also}`, (m) => { m.heard = []; });
    await turns(1);
    expect(await all()).toBe(120);
    // Room again: what waited is heard, and A goes on.
    await edit(`institutions:mandate:${slow}`, (m) => { m.pending = m.pending.slice(0, 1); });
    await turns(2);
    expect(Object.keys((await l.institutions.read<Any>("local", "institutions:work")).record!.signals)).toEqual([]);
    expect((await mandateOf(app, from)).settled).toBe(1);
  });
}, 90_000);
