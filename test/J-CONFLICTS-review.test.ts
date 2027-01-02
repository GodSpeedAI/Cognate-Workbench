// What the second review of the conflicts and standing work found, one case each.
import { wayOut } from "../src/institutions/conflicts.ts";
import { changeLeave } from "../src/institutions/rights.ts";
import { expect, test } from "bun:test";
import type { Manifest } from "../src/institutions/types.ts";
import { type ExpertTestApp, withExpertApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { answer, type Any, DAY, give, go, hear, items, loop, machine, machineHeld, mandateOf, mandates, office, officeHeld, quiet, start } from "./standing-helpers.ts";

const T = 280_000;
const shop = (name: string, more: Partial<Manifest> = {}): Manifest => ({ ...machine(name), ...more });
const listens = (type: string) => [{ kind: "event", source: "shop", type }];
const matters = async (app: ExpertTestApp) => (await items(app)).filter((i) => i.kind === "conflict");
const team = (app: ExpertTestApp, name: string, who = "Mara") => start(app, name, shop(name.toLowerCase(), { policies: [{ name: `Purpose of ${name}` }] }), [...machineHeld.slice(0, 2), holds("Manager", "person", who, "", who === "Mara" ? "operator" : who.toLowerCase())]);
const duty = (name: string, more: Any = {}) => ({ title: name, serves: { kind: "policy", name: `Purpose of ${name}` }, watches: listens(name.toLowerCase()), ...more });
const moves = (change: string, ...subjects: string[]) => subjects.map((subject) => ({ subject, change }));
const revise = (app: ExpertTestApp, mandateId: string, patch: Any) => go(app, "mandate.manage", { mandateId, action: "revise", terms: patch, why: "Changed" });

test("J-CONFLICTS review: neither side decides for the other", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A", "Ann"), b = await team(app, "B", "Bo");
    await give(app, a, duty("A", { effects: moves("raise", "stock") }));
    await give(app, b, duty("B", { effects: moves("lower", "stock") }));
    const [ask] = await matters(app);
    expect(ask!.who).toEqual({ institution: "No team above both", holder: "" });
  });
}, T);

test("J-CONFLICTS review: an answer about one matter orders nothing about the next", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), b = await team(app, "B");
    const one = await give(app, a, duty("A", { effects: moves("raise", "stock") })), two = await give(app, b, duty("B", { effects: moves("lower", "stock") }));
    await answer(app, (await matters(app))[0]!, "first");
    await revise(app, one, { effects: moves("raise", "stock", "price") });
    await revise(app, two, { effects: moves("lower", "stock", "price") });
    expect((await matters(app)).map((i) => i.asks)).toEqual(["Who goes first on price?"]);
  });
}, T);

test("J-CONFLICTS review: an answer on record before a stop is carried out after it", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), b = await team(app, "B"), l = loop(app);
    const one = await give(app, a, duty("A", { effects: moves("raise", "stock") })), two = await give(app, b, duty("B", { effects: moves("lower", "stock") }));
    const id = (await matters(app))[0]!.id.slice("conflict:".length), standing = l.institutions.standing;
    // The answer is written and the process ends there.
    await l.institutions.exclusive(async () => {
      const thread = `institutions:conflict:${id}`, got = await l.institutions.read<Any>("local", thread);
      await l.institutions.write("local", thread, { ...got.record!, status: "settled", answer: { choice: "first", by: "operator", at: standing.iso() } }, got.version);
    });
    l.again(); await l.turn();
    const waits = [(await mandateOf(app, one)).against, (await mandateOf(app, two)).against];
    // The duty that came last is the first named in the question, so it is the one that goes first.
    expect(waits[0]![two]).toMatchObject({ how: "behind" });
    expect(waits[1]![one]).toBeUndefined();
  });
}, T);

test("J-CONFLICTS review: a finding about one duty goes when its words no longer say it", async () => {
  await withExpertApp(quiet, async (app) => {
    const open = await start(app, "Open", shop("open", { policies: [{ name: "Purpose of Open" }], roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }, { name: "Buyer" }], interactions: [step("look", "Clerk"), step("price", "Buyer", { kind: "decision", resource: "Price", when: "big = yes" }), step("settle", "Gate", { kind: "settlement", after: ["look"] })] }), [...machineHeld, holds("Buyer", "unassigned")]);
    const id = await give(app, open, duty("Open", { effects: moves("raise", "Price") }));
    expect(await matters(app)).toHaveLength(1);
    await revise(app, id, { effects: [] });
    expect(await matters(app)).toEqual([]);
  });
}, T);

test("J-CONFLICTS review: every way of opening a case under a duty meets the same limits", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), l = loop(app), id = await give(app, a, duty("A", { limits: { open: 1, perDay: 5, tokens: 100_000 } }));
    const open = (key: string, facts: Any = {}) => l.institutions.exclusive(() => l.institutions.standing.openUnder("local", id, a, key, "Once more", facts, { tenant: "local", actor: { id: "operator", kind: "user" } } as never));
    await expect(open("paid", { payment: 5 })).rejects.toThrow("is to pay 5");
    await go(app, "mandate.manage", { mandateId: id, action: "pause" });
    await expect(open("paused")).rejects.toThrow("not at work");
    expect((await mandateOf(app, id)).episodes).toEqual([]);
    await go(app, "mandate.manage", { mandateId: id, action: "resume" });
    await go(app, "resource.set", { resource: "bench", amount: 1, why: "There is one" });
    await revise(app, id, { claims: [{ resource: "bench", amount: 2 }] });
    await expect(open("big")).rejects.toThrow("is not free");
  });
}, T);

test("J-CONFLICTS review: a missed promise nobody waits for is not counted as taken up", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), b = await team(app, "B"), l = loop(app);
    await give(app, b, duty("B", { watches: [{ kind: "event", source: `institution:${a}`, type: "commitment.missed", when: 'step = "deploy"' }] }));
    const sensed = (name: string) => l.institutions.exclusive(async () => {
      const { record } = await l.institutions.institution("local", a);
      return l.institutions.standing.sense("local", record, "commitment.missed", { step: name }, { step: name });
    });
    expect(await sensed("review")).toBe(false);
    expect(await sensed("deploy")).toBe(true);
  });
}, T);

test("J-CONFLICTS review: ended responsibilities are listed only when asked for", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), id = await give(app, a, duty("A", { expiresAt: new Date(Date.now() + DAY).toISOString() }));
    await go(app, "mandate.manage", { mandateId: id, action: "end" });
    expect(await mandates(app)).toEqual([]);
    expect((await go(app, "mandate.list", { includeEnded: true })).mandates.map((m: Any) => [m.mandateId, m.status])).toEqual([[id, "ended"]]);
  });
}, T);

test("J-CONFLICTS review: what was answered or seen about a duty lasts only as long as it holds", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), b = await team(app, "B"), l = loop(app), standing = l.institutions.standing, conflicts = standing.conflicts;
    const record = async (id: string) => (await l.institutions.read<Any>("local", `institutions:mandate:${id}`)).record! as never as Any;
    await go(app, "resource.set", { resource: "Bench", amount: 5, why: "Five" });
    const one = await give(app, a, duty("A", { effects: moves("keep", "stock"), claims: [{ resource: "Bench", amount: 1 }] }));
    const two = await give(app, b, duty("B", { priority: 3, claims: [{ resource: "Bench", amount: 1 }] }));
    const party = (id: string, title: string) => ({ kind: "duty" as const, id, title, institution: title });

    // A person's order against the numbers is nothing to ask about while there is room for both, however the name is written.
    await standing.goesBefore("local", one, two, "resource:bench");
    expect((await conflicts.find("local", await record(one) as never)).map((f) => f.class)).not.toContain("inconsistent-priority");

    // Changed words take back what was said about them, on both sides, also when a stop came in between.
    await standing.goesBefore("local", two, one, "resource:bench");
    await revise(app, one, { claims: [{ resource: "Bench", amount: 2 }] });
    expect([(await record(one)).before, (await record(two)).before]).toEqual([[], []]);
    await standing.goesBefore("local", two, one, "resource:bench");
    const got = await l.institutions.read<Any>("local", `institutions:mandate:${one}`);
    got.record!.revision++; got.record!.history.push({ revision: got.record!.revision - 1, terms: { ...got.record!.terms, claims: [{ resource: "Bench", amount: 1 }] }, until: new Date().toISOString(), by: "operator", why: "Stopped here" });
    await l.institutions.write("local", `institutions:mandate:${one}`, got.record, got.version);
    await standing.settled("local", await record(one) as never);
    expect((await record(two)).before).toEqual([]);

    // What was seen about one duty is not lifted because a look at its terms cannot find it.
    const seen = { class: "unintended-change" as const, between: [party(one, "A")], subject: "stock", because: "It changed", evidence: [] };
    const raised = await conflicts.raise("local", seen);
    await standing.check("local", one);
    expect((await conflicts.read("local", raised!.id))!.status).toBe("open");

    // An answer about a suspicion does not swallow what is then seen.
    const f = { class: "incompatible-state" as const, between: [party(one, "A"), party(two, "B")], subject: "till", because: "Both", evidence: [] };
    const suspected = await conflicts.raise("local", f, { standing: "inferred", certainty: 0.5 });
    await conflicts.answer("local", suspected!.id, "both", "operator");
    expect((await conflicts.raise("local", f))!.standing).toBe("observed");

    // Two roles that nobody holds do not agree.
    const sides = await Promise.all([a, b].map(async (id) => (await l.institutions.institution("local", id)).record));
    expect((await conflicts.decider("local", sides, "x", sides.map((i) => ({ i, role: "Nobody" })))).institution).toBe("No team above both");
  });
}, T);

test("J-CONFLICTS review: a successor is there before the old one ends, and an ended one gets nothing beyond its limits", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), b = await team(app, "B"), l = loop(app), standing = l.institutions.standing, ctx = { tenant: "local", actor: { id: "operator", kind: "user" } } as never;
    const old = await give(app, a, duty("A")), next = await give(app, b, duty("B"));
    // Stopped after the successor was written and before the old one was ended.
    await standing.begins("local", { institutionId: b, mandateId: next, terms: {}, by: "operator", follows: old }, changeLeave({ status: "approved" }), ctx);
    expect((await l.institutions.read<Any>("local", `institutions:mandate:${old}`)).record!.status).toBe("ended");
    await expect(l.institutions.exclusive(() => standing.openUnder("local", old, a, "k", "Once more", { payment: 5 }, ctx))).rejects.toThrow("is not at work");
    // An active mandate still enforces its payment ceiling.
    await expect(l.institutions.exclusive(() => standing.openUnder("local", next, b, "k-pay", "Over limit", { payment: 5 }, ctx))).rejects.toThrow("is to pay 5");
  });
}, T);

test("J-CONFLICTS review: half a minute is not a whole day", async () => {
  await withExpertApp(quiet, async (app) => {
    const a = await team(app, "A"), b = await team(app, "B");
    await give(app, a, duty("A", { windows: [{ subject: "db", from: "2026-05-01T14:00:00Z", to: "2026-05-01T14:00:30Z", use: "blocks" }] }));
    await give(app, b, duty("B", { windows: [{ subject: "db", from: "02:00", to: "03:00", use: "needs" }] }));
    expect(await matters(app)).toEqual([]);
  });
}, T);

test("J-CONFLICTS review: a clash with a whole team or with a role is put to the one person who answers for both, and to nobody otherwise", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), { conflicts } = l.institutions.standing;
    const mine = await team(app, "Mine"), same = await team(app, "Same"), other = await team(app, "Other", "Bo");
    const id = await give(app, mine, duty("Mine"));
    const against = async (kind: "team" | "role", institutionId: string, subject: string) => (await conflicts.raise("local", {
      class: "authority-conflict", between: [{ kind: "duty", id, title: "Mine", institution: "Mine" }, { kind, id: kind === "team" ? institutionId : `${institutionId}/Manager`, title: "Them", institution: "Them" }], subject, because: "It reroutes their step", evidence: [],
    }, { standing: "inferred", certainty: 0.4 }))!.id;
    for (const kind of ["team", "role"] as const) {
      const ask = await against(kind, same, `their step, a ${kind}`).then(async (c) => (await matters(app)).find((i) => i.id === `conflict:${c}`));
      expect(ask!.who.holder).toBe("Mara");
      expect(ask!.choices.map((c: Any) => c.id)).toContain("accept");
      await answer(app, ask!, "accept");
      expect((await matters(app)).some((i) => i.id === ask!.id)).toBe(false);
    }
    // Two people: neither decides for the other, so nothing is offered, and an answer sent all the same is refused.
    const c = await against("team", other, "the step of the others"), ask = (await matters(app)).find((i) => i.id === `conflict:${c}`)!;
    expect(ask.who.holder).toBe("");
    expect(ask.choices).toEqual([]);
    expect(ask.ifNothing).toContain("Nobody can answer alone: let one person decide in each of these teams");
    await expect(conflicts.answer("local", c, "accept", "operator")).rejects.toThrow(/No authorized decider/);
    // A program settles there, and two people are in the team: it is not said who of them answers for it.
    const several = await start(app, "Several", shop("several", { policies: [{ name: "Purpose of Several" }], roles: [...machine().roles, { name: "Helper" }] }), [...machineHeld, holds("Helper", "person", "Bo", "", "bo")]);
    await expect(conflicts.answer("local", await against("team", several, "the step of several"), "accept", "operator")).rejects.toThrow(/No authorized decider/);
    // The same name on two accounts is not one person.
    const twin = await start(app, "Twin", shop("twin", { policies: [{ name: "Purpose of Twin" }] }), [...machineHeld.slice(0, 2), holds("Manager", "person", "Mara", "", "another-mara")]);
    const t = await against("team", twin, "the step of the twin");
    await expect(conflicts.answer("local", t, "accept", "operator")).rejects.toThrow(/No authorized decider/);
    // Once one person answers for both, the same matter can be answered, and is shown so.
    const revision = (await go(app, "institution.read", { institutionId: other })).institution.revision;
    await go(app, "institution.rebind", { institutionId: other, expectedRevision: revision, role: "Manager", binding: holds("Manager", "person", "Mara", "", "operator") });
    const now = (await matters(app)).find((i) => i.id === `conflict:${c}`)!;
    expect(now.who.holder).toBe("Mara");
    expect(now.choices.length).toBeGreaterThan(0);
    // And once the other side is somebody else's again, she no longer can, although she was written down as the one who may.
    const rebind = async (institutionId: string, who: string, account: string) => go(app, "institution.rebind", { institutionId, expectedRevision: (await go(app, "institution.read", { institutionId })).institution.revision, role: "Manager", binding: holds("Manager", "person", who, "", account) });
    const written = await against("team", same, "written down while she could"), shownNow = async () => (await matters(app)).find((i) => i.id === `conflict:${written}`)!;
    expect((await shownNow()).choices.length).toBeGreaterThan(0);
    const looked = async () => (await go(app, "organization.overview", {})).conflicts.find((x: Any) => x.id === written).decidedBy.holder;
    expect(await looked()).toBe("Mara");
    await rebind(same, "Bo", "bo");
    expect((await shownNow()).choices).toEqual([]);
    expect(await looked()).toBe("");
    await expect(conflicts.answer("local", written, "accept", "operator")).rejects.toThrow(/No authorized decider/);
    await rebind(same, "Mara", "operator"); await rebind(mine, "Bo", "bo");
    for (const who of ["operator", "bo"]) await expect(conflicts.answer("local", written, "accept", who)).rejects.toThrow(/No authorized decider/);
    // One side has her account and the other only her name: she can answer. With neither, no button, and it says why.
    await rebind(mine, "Mara", "");
    expect((await shownNow()).choices.length).toBeGreaterThan(0);
    await rebind(same, "Mara", "");
    expect((await shownNow()).choices).toEqual([]);
    expect((await shownNow()).ifNothing).toContain("Only Mara");
  });
}, T);

test("J-CONFLICTS review: what lacks one number is one matter only where one person gives it", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), { standing } = l.institutions, by = { tenant: "local", actor: { id: "operator", kind: "user" } } as never;
    for (const [n, who] of ["Bo", "Mara", "Mara", "Mara"].entries()) {
      const id = await give(app, await team(app, `T${n}`, who), duty(`T${n}`)), raw = await l.institutions.read<Any>("local", `institutions:mandate:${id}`);
      await l.institutions.write("local", `institutions:mandate:${id}`, { ...raw.record!, wait: { kind: "unset", resource: "dock", amount: 1, others: [], at: new Date().toISOString() } }, raw.version);
      await standing.index("local", (w) => { w.asks[id] = true; });
    }
    const asked = (await standing.attention("local", "operator")).items.filter((i) => i.kind === "resource");
    expect(asked.map((i) => [i.who?.holder, i.count ?? 1, i.choices.length > 0]).sort()).toEqual([["Bo", 1, false], ["Mara", 3, true]]);
    const mine = asked.find((i) => i.count === 3)!;
    await expect(standing.answer({ item: mine.id, choice: "raise", expectedDigest: mine.digest }, by)).resolves.toEqual({ settled: 3 });
  });
}, T);

test("J-CONFLICTS review: the order in which roles are declared decides nothing", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), { conflicts } = l.institutions.standing;
    const base = (await l.institutions.institution("local", await team(app, "Base", "Mara"))).record;
    const made = (n: string, kind: string, held: readonly (readonly [string, string?])[]) => {
      const like = base.manifest.interactions[0]!;
      return { ...base, institutionId: `inst-${n}`, title: n, manifest: { ...base.manifest, interactions: held.map((_, k) => ({ ...like, id: `s${k}`, kind, performed_by: `R${k}` })) },
        revisions: [{ ...base.revisions.at(-1)!, bindings: held.map(([participant, actorId], k) => ({ role: `R${k}`, substrate: "person", participant, ...(actorId ? { actorId } : {}) })) }] } as unknown as typeof base;
    };
    const asked = async (kind: string, a: readonly (readonly [string, string?])[], b: readonly (readonly [string, string?])[]) => { const d = await conflicts.decider("local", [made("a", kind, a), made("b", kind, b)], "something else"); return [d.holder, d.actorId]; };
    const nobody = ["", undefined], mara = ["Mara", "operator"];
    for (const kind of ["decision", "settlement", "work"]) for (const turned of [false, true]) {
      const t = <X,>(x: readonly X[]) => (turned ? [...x].reverse() : x);
      // Two people qualify.
      expect(await asked(kind, t([["Mara", "operator"], ["Bo", "bo"]]), [["Mara", "operator"]])).toEqual(nobody);
      // One name, and two accounts behind it.
      expect(await asked(kind, t([["Mara"], ["Mara", "operator"], ["Mara", "another"]]), [["Mara", "operator"]])).toEqual(nobody);
      // One person in several roles, who has an account in one of them only.
      expect(await asked(kind, t([["Mara"], ["Mara", "operator"]]), t([["mara "], ["Mara", "operator"]]))).toEqual(mara);
      // Nobody who only settles steps in for two who decide.
      if (kind === "decision") {
        const two = made("a", kind, t([["Mara", "operator"], ["Bo", "bo"]])), like = two.manifest.interactions[0]!;
        const more = { ...two, manifest: { ...two.manifest, interactions: [{ ...like, id: "end", kind: "settlement", performed_by: "R9" }, ...two.manifest.interactions] }, revisions: [{ ...two.revisions[0]!, bindings: [...two.revisions[0]!.bindings, { role: "R9", substrate: "person", participant: "Cy", actorId: "cy" }] }] } as unknown as typeof base;
        for (const subject of ["something else", "s0"]) expect((await conflicts.decider("local", [more], subject)).holder).toBe(subject === "s0" ? (turned ? "Bo" : "Mara") : "");
        expect((await conflicts.decider("local", [more], "", [{ i: more, role: "R9" }])).holder).toBe("Cy");
      }
      const d = await conflicts.decider("local", [made("a", kind, t([["Mara"], ["Mara", "operator"]]))], "something else");
      expect([d.holder, d.actorId]).toEqual(mara);
    }
  });
}, T);

test("J-CONFLICTS review: of two who decide, neither says yes to a change alone; once it is one person, that person can", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), ran: string[] = [], roles = ["Clerk", "Gate", "First", "Second"];
    const form = { ...machine("two"), roles: roles.map((name) => ({ name })), interactions: [...machine("two").interactions, step("one", "First", { kind: "decision", after: ["settle"], when: "risk = high" }), step("two", "Second", { kind: "decision", after: ["settle"], when: "risk = low" })] } as Manifest;
    for (const turned of [false, true]) {
      const id = await start(app, `Two ${turned}`, { ...form, namespace: `two${turned}`, world_ref: `world:two${turned}@sha256:1`, interactions: turned ? [...form.interactions.slice(0, 2), form.interactions[3]!, form.interactions[2]!] : form.interactions }, [...machineHeld.slice(0, 2), holds("First", "person", "Mara", "", "operator"), holds("Second", "person", "Bo", "", "bo")]);
      for (const shelf of ["A", "B", "C"]) ran.push((await go(app, "institution.open_case", { institutionId: id, facts: { stock: 1, shelf, risk: "none" }, text: "x" })).caseId);
      const { record } = await l.institutions.institution("local", id);
      await l.institutions.exclusive(() => l.institutions.standing.changes.propose("local", `change-two-${turned}`, { kind: "resource.change", target: `crane${turned}`, terms: { amount: 2 }, reason: "It is better", shows: "stock = 1", evidence: ran.slice(-3) }, { record, holder: "Ann", step: "look" }));
      const shown = async () => (await items(app)).find((i) => i.id === `change:change-two-${turned}`)!;
      const before = await shown(), listed = async () => (await go(app, "change.list", {})).changes.find((c: Any) => c.id === `change-two-${turned}`);
      expect(before).toMatchObject({ choices: [], who: { holder: "" }, ifNothing: expect.stringContaining("let one person decide") });
      await expect(answer(app, before, "approve")).rejects.toThrow();
      const { institution } = await go(app, "institution.read", { institutionId: id });
      await go(app, "institution.rebind", { institutionId: id, expectedRevision: institution.revision, role: "Second", binding: holds("Second", "person", "Mara", "", "operator") });
      const after = await shown();
      expect(after.who.holder).toBe("Mara");
      expect(after.choices.map((c: Any) => c.id)).toEqual(["approve", "decline"]);
      // By either way of answering: the list shows the digest that is asked for.
      if (turned) await answer(app, after, "approve"); else await go(app, "change.answer", { changeId: "change-two-false", choice: "approve", expectedDigest: (await listed()).digest });
      expect((await l.institutions.standing.resources("local"))[`crane${turned}`]?.amount).toBe(2);
    }
  });
}, T);

test("J-CONFLICTS review: whoever owns a duty does not say yes for two who decide on what it serves", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), form = shop("serves", { policies: [{ name: "P" }], roles: ["Clerk", "Gate", "Manager", "First", "Second"].map((name) => ({ name })) });
    const decides = (id: string, role: string) => step(id, role, { kind: "decision", after: ["settle"], when: "risk = high", resource: "P" } as never);
    const id = await start(app, "Serves", { ...form, interactions: [...form.interactions, decides("one", "First"), decides("two", "Second")] }, [...machineHeld.slice(0, 2), holds("Manager", "person", "Cy", "", "cy"), holds("First", "person", "Mara", "", "operator"), holds("Second", "person", "Bo", "", "bo")]);
    const mandateId = await give(app, id, { serves: { kind: "policy", name: "P" } }), cases: string[] = [];
    for (const shelf of ["A", "B", "C"]) cases.push((await go(app, "institution.open_case", { institutionId: id, facts: { stock: 1, shelf, risk: "none" }, text: "x" })).caseId);
    const { record } = await l.institutions.institution("local", id);
    const c = await l.institutions.exclusive(() => l.institutions.standing.changes.propose("local", "change-owned", { kind: "duty.revise", target: mandateId, terms: { direction: "Look twice" }, reason: "It is better", shows: "stock = 1", evidence: cases }, { record, holder: "Ann", step: "look" }));
    expect(c).toMatchObject({ status: "waiting", decidedBy: { role: "", holder: "" } });
    expect((await items(app)).find((i) => i.id === "change:change-owned")).toMatchObject({ choices: [], who: { holder: "" } });
  });
}, T);

test("J-CONFLICTS review: a change put to nobody stays a question for a person, also where a permission would cover it by then", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), base = shop("full", { roles: ["Clerk", "Gate", "First", "Second"].map((name) => ({ name })) }), cases: string[] = [];
    const decides = (id: string, role: string, risk: string) => step(id, role, { kind: "decision", after: ["settle"], when: `risk = ${risk}` });
    const id = await start(app, "Full", { ...base, interactions: [...base.interactions, decides("one", "First", "high"), decides("two", "Second", "low")] }, [...machineHeld.slice(0, 2), holds("First", "person", "Mara", "", "operator"), holds("Second", "person", "Bo", "", "bo")]);
    await give(app, id, { owner: "First", allows: ["team.form"], limits: { open: 5, perDay: 1, tokens: 100_000 }, watches: listens("full"), facts: { stock: 1, shelf: "A", risk: "none" } });
    for (const shelf of ["A", "B", "C"]) cases.push((await go(app, "institution.open_case", { institutionId: id, facts: { stock: 1, shelf, risk: "none" }, text: "x" })).caseId);
    await hear(app, "one", {}, { type: "full" }); await l.turn();
    const { record } = await l.institutions.institution("local", id), mine = (await go(app, "institution.read", { institutionId: id })).cases.find((c: Any) => c.origin?.kind === "mandate").caseId;
    const c = (await l.institutions.caseOf("local", record, mine)).record;
    const made = await l.institutions.exclusive(() => l.institutions.standing.changes.propose("local", "change-full", { kind: "team.form", terms: { title: "For a while", steps: ["look", "settle", "one", "two"] }, reason: "It is better", shows: "stock = 1", evidence: cases }, { record, c, step: "look", holder: "Ann" }));
    expect(made).toMatchObject({ status: "waiting", decidedBy: { holder: "" } });
    l.clock.now += 2 * DAY; // There is room again, so the permission would cover it.
    const shown = async () => (await items(app)).find((i) => i.id === "change:change-full")!;
    expect((await shown()).choices).toEqual([]);
    await go(app, "institution.rebind", { institutionId: id, expectedRevision: (await go(app, "institution.read", { institutionId: id })).institution.revision, role: "Second", binding: holds("Second", "person", "Mara", "", "operator") });
    expect(await shown()).toMatchObject({ who: { holder: "Mara" }, choices: [{ id: "approve" }, { id: "decline" }] });
  });
}, T);

test("J-CONFLICTS review: of teams equally near above, neither is picked for the other, and a nearer one comes first", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), { standing } = l.institutions, over = (n: string, who: string) => start(app, n, office(n.toLowerCase()), [officeHeld[0]!, holds("Manager", "person", who, "", who === "Mara" ? "operator" : "bo")]);
    const a = await team(app, "A", "Ann"), b = await team(app, "B", "Cy"), x = await over("X", "Mara"), y = await over("Y", "Bo"), z = await over("Z", "Mara");
    let gives: Record<string, string[]> = {};
    standing.listed = async (_t: string, key: string) => gives[key.slice("gives\n".length)] ?? [];
    const sides = await Promise.all([a, b].map(async (id) => (await l.institutions.institution("local", id)).record)), asked = async (g: typeof gives) => { gives = g; return (await standing.conflicts.decider("local", sides, "x")).holder; };
    for (const [one, two] of [[x, y], [y, x]] as const) {
      expect(await asked({ [a]: [one, two], [b]: [one, two] })).toBe("");
      // What to do about it names the teams where it is undecided, not those below.
      expect(wayOut(await standing.conflicts.decider("local", sides, "x"))).toBe(`let one person decide in ${one === x ? "X and Y" : "Y and X"}`);
    }
    expect(await asked({ [a]: [x, z], [b]: [z, x] })).toBe("Mara");
    expect(await asked({ [a]: [y], [b]: [y], [y]: [x] })).toBe("Bo");
    expect(await asked({ [a]: [x, y], [b]: [x], [x]: [y] })).toBe("Mara");
  });
}, T);

test("J-CONFLICTS review: where nobody decides or settles, whoever owns the duty answers for a change to it", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app), form = shop("owned", { roles: ["Clerk", "Gate", "Manager", "Helper"].map((name) => ({ name })) });
    const id = await start(app, "Owned", form, [...machineHeld, holds("Helper", "person", "Bo", "", "bo")]), cases: string[] = [];
    for (const shelf of ["A", "B", "C"]) cases.push((await go(app, "institution.open_case", { institutionId: id, facts: { stock: 1, shelf }, text: "x" })).caseId);
    const { record } = await l.institutions.institution("local", id);
    for (const [owner, holder] of [["Manager", "Mara"], ["Helper", "Bo"]] as const) {
      const mandateId = await give(app, id, { title: `Of ${owner}`, owner, watches: listens(owner) }, true);
      await l.institutions.exclusive(() => l.institutions.standing.changes.propose("local", `change-${owner}`, { kind: "duty.revise", target: mandateId, terms: { direction: "Look twice" }, reason: "It is better", shows: "stock = 1", evidence: cases }, { record, holder: "Ann", step: "look" }));
      expect((await items(app)).find((i) => i.id === `change:change-${owner}`)).toMatchObject({ who: { holder } });
    }
    // What is no duty's has nobody, as neither of the two decides.
    expect((await l.institutions.standing.conflicts.decider("local", [record], "x")).holder).toBe("");
  });
}, T);
