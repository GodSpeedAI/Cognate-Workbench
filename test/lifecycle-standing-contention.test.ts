import { expect, test } from "bun:test";
import { deriveTeamObservedFacts } from "../src/institutions/overview.ts";
import { Conflicts, NEGOTIATION_TIMEOUT_MS, stepBoundedNegotiation, type Conflict } from "../src/institutions/conflicts.ts";
import { give, go, loop, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";
import { withExpertApp } from "./expert-helpers.ts";
import { manifest, step, holds } from "./institution-fixtures.ts";

test("EVID-3: deriveTeamObservedFacts separates completed (done) from settled", () => {
  const m = manifest([step("do", "Clerk"), step("check", "Gate", { kind: "settlement", reviews: "do", after: ["do"] })]);
  const team = { institutionId: "inst-evid3", title: "EvidTeam", manifest: m };
  const doneUnsettled = {
    caseId: "case-1", status: "done", closed: false, openedAt: "2026-12-30T00:00:00Z", earlierTokens: 10,
    steps: {
      do: { status: "done", tokens: 5 },
      check: { status: "pending", tokens: 0 },
    },
    runs: {}, claims: [],
  } as Any;
  const doneSettled = {
    caseId: "case-2", status: "done", closed: false, openedAt: "2026-12-30T01:00:00Z", earlierTokens: 0,
    steps: {
      do: { status: "done", tokens: 5 },
      check: { status: "done", verdict: "holds", tokens: 2 },
    },
    runs: {}, claims: [],
  } as Any;
  const out = deriveTeamObservedFacts(team, [doneUnsettled, doneSettled] as never);
  // Once its settled record is in doubt it is not counted or listed as settled.
  const doubted = deriveTeamObservedFacts(team, [doneUnsettled, doneSettled] as never, [], new Map([[(doneSettled as { caseId: string }).caseId, { state: "rejected", reason: "changed" }]]));
  expect([out.observedState.settled, doubted.observedState.settled, doubted.settlements]).toEqual([1, 0, []]);
  expect(out.observedState.completed).toBe(2);
  expect(out.observedState.settled).toBe(1);
});

test("MAND-4: syncCaseTerms propagates revised workspaceId to open case", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "SyncTeam", office("sync"), officeHeld);
    const l = loop(app);
    const mandateId = await give(app, id, { title: "Watch ws", direction: "Old dir", owner: "Manager" });
    const raw = await l.institutions.read<Any>("local", `institutions:mandate:${mandateId}`);
    const revised = { ...raw.record!, revision: 2, terms: { ...raw.record!.terms, direction: "New dir", workspaceId: "ws-revised-2" } };
    await l.institutions.write("local", `institutions:mandate:${mandateId}`, revised, raw.version);
    const c: Any = { caseId: "c1", origin: { kind: "mandate", id: mandateId }, duty: 1, workspaceId: app.workspaceId, doneWhen: [], evidence: "", text: "Old dir" };
    await l.institutions.standing.syncCaseTerms("local", c as never);
    expect(c.duty).toBe(2);
    expect(c.workspaceId).toBe("ws-revised-2");
    expect(c.text).toBe("New dir");
  });
});

test("MAND-7: >50 distinct citations are refused instead of silently truncating the 51st nonexistent citation", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "CiteTeam", office("cite"), officeHeld);
    const l = loop(app);
    const inst = (await l.institutions.institution("local", id)).record;
    const evidence = Array.from({ length: 51 }, (_, i) => `case-nonexistent-${i}`);
    const ch = await l.institutions.standing.changes.propose("local", "chg-51-cites", {
      kind: "duty.new",
      reason: "Test >50 citations",
      shows: "shelf = A",
      evidence,
      terms: { title: "Many", direction: "d", serves: { kind: "step", name: "look" }, owner: "Manager", watches: [{ kind: "event", source: "s", type: "t" }], doneWhen: ["ok"] },
    }, { record: inst, holder: "Clerk" });
    expect(ch.status).toBe("refused");
    expect(ch.because).toContain("At most 50 distinct citations");
  });
});

test("NERV-2: ending a mandate with 500 pending events retains all 500 terminal dispositions", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "QueueTeam", office("queue"), officeHeld);
    const l = loop(app);
    const mandateId = await give(app, id, { title: "Full queue", direction: "d", owner: "Manager" });
    const raw = await l.institutions.read<Any>("local", `institutions:mandate:${mandateId}`);
    const pending = Array.from({ length: 500 }, (_, i) => ({ key: `sig-${i}`, why: `w-${i}`, facts: {}, chain: [], since: "2026-12-30T00:00:00Z" }));
    await l.institutions.write("local", `institutions:mandate:${mandateId}`, { ...raw.record!, status: "active", pending }, raw.version);
    await go(app, "mandate.manage", { mandateId, action: "end" });
    const after = (await l.institutions.read<Any>("local", `institutions:mandate:${mandateId}`)).record!;
    expect(after.pending).toHaveLength(0);
    const cancelled = (after.dispositions ?? []).filter((d: Any) => d.outcome === "cancelled_mandate_ended");
    expect(cancelled).toHaveLength(500);
    expect(new Set(cancelled.map((d: Any) => d.key)).size).toBe(500);
  });
});

test("TWIN-3: institution.list returns standing=declared and answering an inferred conflict records acknowledged, never settled", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "StandTeam", office("stand"), officeHeld);
    const listed = await go(app, "institution.list", {});
    expect(listed.institutions.find((i: Any) => i.institutionId === id)?.standing).toBe("declared");

    const l = loop(app);
    const conflictId = "conflict-twin3-inferred";
    const c: Conflict = {
      schema: 1, id: conflictId, class: "downstream-effect", standing: "inferred",
      between: [{ kind: "team", id, title: "StandTeam", institution: id }],
      subject: "disk", because: "Suspected clash", evidence: [], certainty: 0.6,
      at: new Date().toISOString(), status: "open", talk: [],
      decidedBy: { institution: "StandTeam", institutionId: id, role: "Manager", holder: "Mara" },
      recommend: null,
    };
    await l.institutions.write("local", `institutions:conflict:${conflictId}`, c, 0);
    const res = await l.institutions.standing.conflicts.answer("local", conflictId, "accept", "operator") as Any;
    expect(res.status).toBe("acknowledged");
    expect(res.standing).toBe("inferred");
    const saved = (await l.institutions.read<Conflict>("local", `institutions:conflict:${conflictId}`)).record!;
    expect(saved.status).toBe("acknowledged");
    expect(saved.standing).toBe("inferred");
  });
});

test("CONF-6: Conflicts.item suppresses human Needs You item while bounded negotiation is negotiating, emits once escalated", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app);
    const base: Conflict = {
      schema: 1, id: "conflict-conf6", class: "downstream-effect", standing: "inferred",
      between: [{ kind: "team", id: "inst-1", title: "T1", institution: "inst-1" }],
      subject: "disk", because: "Suspected", evidence: [], certainty: 0.5,
      at: "2026-12-30T00:00:00Z", status: "open", talk: [], talkLimit: 4, negotiation: "negotiating",
      decidedBy: { institution: "T1", role: "Manager", holder: "Mara" },
      recommend: null,
    };
    let cur = base;
    const baseMs = Date.parse(base.at);
    for (let i = 1; i <= 3; i++) {
      const stepped = stepBoundedNegotiation(cur, { by: "A", position: "insist", words: `msg ${i}`, about: "disk", at: `2026-12-30T00:0${i}:00Z` }, "disk", `2026-12-30T00:0${i}:00Z`, 4);
      cur = { ...cur, talk: [...stepped.talk], negotiation: stepped.negotiation };
      expect(l.institutions.standing.conflicts.item(cur, baseMs + i * 60_000)).toBeNull();
    }
    // Bounded timeout fallback escalates a stalled negotiation without requiring more Expert reports.
    expect(l.institutions.standing.conflicts.item(cur, baseMs + NEGOTIATION_TIMEOUT_MS)).not.toBeNull();
    const finalStep = stepBoundedNegotiation(cur, { by: "A", position: "insist", words: "msg 4", about: "disk", at: "2026-12-30T00:04:00Z" }, "disk", "2026-12-30T00:04:00Z", 4);
    cur = { ...cur, talk: [...finalStep.talk], negotiation: finalStep.negotiation, escalatedAt: finalStep.escalatedAt };
    expect(cur.negotiation).toBe("escalated");
    expect(l.institutions.standing.conflicts.item(cur, baseMs + 4 * 60_000)).not.toBeNull();
  });
});

test("CONF-1: three equal-priority duties contending for one unit surface as ONE aggregated resource matter", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "ContendTeam", office("contend"), officeHeld);
    await go(app, "resource.set", { resource: "bay", amount: 1, why: "One bay" });
    const l = loop(app);
    const ids: string[] = [];
    for (let n = 1; n <= 3; n++) {
      const teamId = await start(app, `ContendTeam ${n}`, office(`contend-${n}`), officeHeld);
      const mid = await give(app, teamId, {
        title: `Duty ${n}`, direction: `d ${n}`, owner: "Manager",
        watches: [{ kind: "event", source: "s", type: `t${n}`, when: null }],
        claims: [{ resource: "bay", amount: 1 }],
        priority: 5,
      });
      ids.push(mid);
    }
    // Activate and mark all 3 waiting on contested "bay".
    await l.institutions.standing.index("local", (w) => {
      for (const mid of ids) w.asks[mid] = true;
    });
    for (const [idx, mid] of ids.entries()) {
      const raw = await l.institutions.read<Any>("local", `institutions:mandate:${mid}`);
      // First mandate initially recorded only the second contender; aggregation merges the third.
      const others = idx === 0 ? [ids[1]!] : ids.filter((x) => x !== mid);
      await l.institutions.write("local", `institutions:mandate:${mid}`, {
        ...raw.record!, status: "active", wait: { kind: "contested", resource: "bay", amount: 1, others, at: new Date().toISOString() },
      }, raw.version);
    }
    const attn = await l.institutions.standing.attention("local");
    const resourceItems = attn.items.filter((i) => i.kind === "resource");
    expect(resourceItems).toHaveLength(1);
    for (const n of [1, 2, 3]) {
      expect(resourceItems[0]!.asks + " " + resourceItems[0]!.because).toContain(`Duty ${n}`);
    }
    // Answering "first" on the aggregated item must apply to all displayed contenders, not only wait.others.
    const item = resourceItems[0]!;
    const expectedOthers = ids.filter((x) => x !== item.mandateId).sort();
    expect(item.contenders).toEqual(expectedOthers);
    await l.institutions.standing.answer({ item: item.id, choice: "first", expectedDigest: item.digest }, { tenant: "local", actor: { id: "operator", kind: "user" } } as never);
    const updatedLead = (await l.institutions.read<Any>("local", `institutions:mandate:${item.mandateId}`)).record!;
    expect(updatedLead.before).toContain(`${expectedOthers[0]!}\nresource:bay`);
    expect(updatedLead.before).toContain(`${expectedOthers[1]!}\nresource:bay`);
  });
});

test("review fixes: lone inferred conflict stays answerable and mayGo refreshes workspaceId on revision advance", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app);
    const instId = await start(app, "SoloOps", office("solo"), officeHeld);
    const opened = await go(app, "institution.open_case", { institutionId: instId, facts: { shelf: "A" }, text: "Manual case" });
    const inst = (await l.institutions.institution("local", instId)).record;
    const c = (await l.institutions.read<Any>("local", `institutions:case:${opened.caseId}`)).record!;
    // Lone inferred conflict without a counterpart or negotiation position must be immediately answerable.
    await l.institutions.standing.conflicts.heard("local", {
      class: "local-gain-global-loss",
      subject: "cache ttl",
      because: "Manual observation with no counterpart",
      evidence: [opened.caseId],
      certainty: 0.7,
    }, { record: inst, c: c as never, step: "look", holder: "Mara" });
    const attn = await l.institutions.standing.attention("local");
    const conflictItems = attn.items.filter((i) => i.kind === "conflict");
    expect(conflictItems).toHaveLength(1);
    const ans = await l.institutions.standing.answer({ item: conflictItems[0]!.id, choice: "accept", expectedDigest: conflictItems[0]!.digest }, { tenant: "local", actor: { id: "operator", kind: "user" } } as never);
    expect(ans).toMatchObject({ status: "acknowledged", standing: "inferred" });

    // mayGo must refresh workspaceId when advancing c.duty to a newer mandate revision.
    const mid = await give(app, instId, { title: "RevDuty", direction: "d1", owner: "Manager", watches: [{ kind: "event", source: "s", type: "t", when: null }] });
    const mRaw = await l.institutions.read<Any>("local", `institutions:mandate:${mid}`);
    await l.institutions.write("local", `institutions:mandate:${mid}`, {
      ...mRaw.record!, revision: 2, terms: { ...mRaw.record!.terms, workspaceId: "ws-revised" },
    }, mRaw.version);
    const revCase: Any = { ...c, origin: { kind: "mandate", id: mid, chain: [mid] }, duty: 1, workspaceId: "ws-old" };
    await l.institutions.standing.mayGo("local", revCase as never);
    expect(revCase.duty).toBe(2);
    expect(revCase.workspaceId).toBe("ws-revised");
  });
});

test("VER-1-04: conflicts.answer and resource decisions enforce current-binding decider and refuse unresolved deciders", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app);
    await go(app, "resource.set", { resource: "bay", amount: 1, why: "One bay" });
    const teamA = await start(app, "AuthTeam A", office("auth-a"), officeHeld);
    const teamB = await start(app, "AuthTeam B", office("auth-b"), [holds("Clerk", "program", "facts.present", "shelf"), holds("Manager", "person", "Bess", "", "bess")]);
    const mA = await give(app, teamA, { title: "Duty A", direction: "dA", owner: "Manager", watches: [{ kind: "event", source: "s", type: "ta", when: null }], claims: [{ resource: "bay", amount: 1 }], priority: 5 });
    const mB = await give(app, teamB, { title: "Duty B", direction: "dB", owner: "Manager", watches: [{ kind: "event", source: "s", type: "tb", when: null }], claims: [{ resource: "bay", amount: 1 }], priority: 5 });
    await l.institutions.standing.index("local", (w) => { w.asks[mA] = true; w.asks[mB] = true; });
    for (const [mid, other] of [[mA, mB], [mB, mA]] as const) {
      const raw = await l.institutions.read<Any>("local", `institutions:mandate:${mid}`);
      await l.institutions.write("local", `institutions:mandate:${mid}`, {
        ...raw.record!, status: "active", wait: { kind: "contested", resource: "bay", amount: 1, others: [other], at: new Date().toISOString() },
      }, raw.version);
    }
    const attn = await l.institutions.standing.attention("local");
    const resItem = attn.items.find((i) => i.kind === "resource")!;
    expect(resItem.who.institution).toBe("No team above both");
    // Nobody may decide: no choice is offered, and one that is sent all the same is refused.
    expect(resItem.choices).toEqual([]);
    expect(resItem.ifNothing).toContain("Nobody can answer alone: let one person decide in each of these teams");
    for (const choice of ["first", "after"]) {
      await expect(
        l.institutions.standing.answer({ item: resItem.id, choice, expectedDigest: resItem.digest }, { tenant: "local", actor: { id: "operator", kind: "user" } } as never),
      ).rejects.toThrow(/No authorized decider/);
    }

    // Rebind teamB Manager to Mara/operator so a common decider exists, then verify intruder and rebound former steward are refused.
    const revB = (await go(app, "institution.read", { institutionId: teamB })).institution.revision;
    await go(app, "institution.rebind", { institutionId: teamB, expectedRevision: revB, role: "Manager", binding: holds("Manager", "person", "Mara", "", "operator") });
    const attn2 = await l.institutions.standing.attention("local");
    const resItem2 = attn2.items.find((i) => i.kind === "resource")!;
    await expect(
      l.institutions.standing.answer({ item: resItem2.id, choice: "first", expectedDigest: resItem2.digest }, { tenant: "local", actor: { id: "intruder", kind: "user" } } as never),
    ).rejects.toThrow(/not authorized/);

    // Verify an initially unresolved ("No team above both") conflict can be answered once rebinding creates a common decider.
    const cUnres = await l.institutions.standing.conflicts.raise("local", {
      class: "incompatible-state",
      between: [{ kind: "duty", id: mA, title: "Duty A", institution: "AuthTeam A" }, { kind: "duty", id: mB, title: "Duty B", institution: "AuthTeam B" }],
      subject: "shared-gate",
      because: "Initially no common decider",
      evidence: [],
    });
    const curUnres = await l.institutions.read<Any>("local", `institutions:conflict:${cUnres!.id}`);
    await l.institutions.write("local", `institutions:conflict:${cUnres!.id}`, {
      ...curUnres.record!, decidedBy: { institution: "No team above both", role: "", holder: "" },
    }, curUnres.version);
    await expect(l.institutions.standing.conflicts.answer("local", cUnres!.id, "both", "operator")).resolves.toMatchObject({ conflictId: cUnres!.id, status: "settled" });

    // Verify unset resource items also refuse unauthorized raise and pause choices.
    const rawA = await l.institutions.read<Any>("local", `institutions:mandate:${mA}`);
    await l.institutions.write("local", `institutions:mandate:${mA}`, {
      ...rawA.record!, status: "active", wait: { kind: "unset", resource: "dock", amount: 1, others: [], at: new Date().toISOString() },
    }, rawA.version);
    const unsetItem = (await l.institutions.standing.attention("local")).items.find((i) => i.kind === "resource" && i.mandateId === mA)!;
    for (const choice of ["raise", "pause"]) {
      await expect(
        l.institutions.standing.answer({ item: unsetItem.id, choice, expectedDigest: unsetItem.digest }, { tenant: "local", actor: { id: "intruder", kind: "user" } } as never),
      ).rejects.toThrow(/not authorized/);
    }

    // Same for conflicts.answer: wrong actor and former steward after rebind are refused.
    const opened = await go(app, "institution.open_case", { institutionId: teamA, facts: { shelf: "A" }, text: "Conflict case" });
    const instA = (await l.institutions.institution("local", teamA)).record;
    const cRec = (await l.institutions.read<Any>("local", `institutions:case:${opened.caseId}`)).record!;
    await l.institutions.standing.conflicts.heard("local", {
      class: "local-gain-global-loss", subject: "ttl", because: "Check auth", evidence: [opened.caseId], certainty: 0.6,
    }, { record: instA, c: cRec as never, step: "look", holder: "Mara" });
    const conflictId = (await l.institutions.standing.attention("local")).items.find((i) => i.kind === "conflict")!.id.slice("conflict:".length);
    await expect(l.institutions.standing.conflicts.answer("local", conflictId, "accept", "intruder")).rejects.toThrow(/not authorized/);
    const revA = (await go(app, "institution.read", { institutionId: teamA })).institution.revision;
    await go(app, "institution.rebind", { institutionId: teamA, expectedRevision: revA, role: "Manager", binding: holds("Manager", "person", "Mara", "", "mara-new") });
    await expect(l.institutions.standing.conflicts.answer("local", conflictId, "accept", "operator")).rejects.toThrow(/not authorized/);
    // After rebind, the new bound successor MUST be able to answer while the former actor remains refused.
    await expect(l.institutions.standing.conflicts.answer("local", conflictId, "accept", "mara-new")).resolves.toMatchObject({ conflictId, status: "acknowledged" });
  });
});

test("VER-1-05: pendingResolution replays after crash and MAX_BEFORE overflow throws without truncating", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app);
    await go(app, "resource.set", { resource: "bay", amount: 1, why: "One bay" });
    const t1 = await start(app, "ResTeam 1", office("res-1"), officeHeld);
    const t2 = await start(app, "ResTeam 2", office("res-2"), officeHeld);
    const t3 = await start(app, "ResTeam 3", office("res-3"), officeHeld);
    const m1 = await give(app, t1, { title: "R1", direction: "d1", owner: "Manager", watches: [{ kind: "event", source: "s", type: "r1", when: null }], claims: [{ resource: "bay", amount: 1 }], priority: 5 });
    const m2 = await give(app, t2, { title: "R2", direction: "d2", owner: "Manager", watches: [{ kind: "event", source: "s", type: "r2", when: null }], claims: [{ resource: "bay", amount: 1 }], priority: 5 });
    const m3 = await give(app, t3, { title: "R3", direction: "d3", owner: "Manager", watches: [{ kind: "event", source: "s", type: "r3", when: null }], claims: [{ resource: "bay", amount: 1 }], priority: 5 });
    await l.institutions.standing.index("local", (w) => { w.asks[m1] = true; w.asks[m2] = true; w.asks[m3] = true; (w.dirtyMandates ??= {})[m1] = true; });

    // Simulate crash mid-"after": m1 has pendingResolution, only m2 received the entry, m3 did not.
    const r1 = await l.institutions.read<Any>("local", `institutions:mandate:${m1}`);
    const r2 = await l.institutions.read<Any>("local", `institutions:mandate:${m2}`);
    await l.institutions.write("local", `institutions:mandate:${m1}`, {
      ...r1.record!, status: "active", wait: { kind: "contested", resource: "bay", amount: 1, others: [m2, m3], at: new Date().toISOString() },
      pendingResolution: { kind: "after", resource: "bay", others: [m2, m3] },
    }, r1.version);
    await l.institutions.write("local", `institutions:mandate:${m2}`, {
      ...r2.record!, status: "active", before: [`${m1}\nresource:bay`],
    }, r2.version);
    // Attempting "first" while an "after" pendingResolution is interrupted must replay "after" and refuse "first" (no dual precedence).
    const preAttn = await l.institutions.standing.attention("local");
    const preItem = preAttn.items.find((i) => i.kind === "resource" && i.mandateId === m1)!;
    await expect(
      l.institutions.standing.answer({ item: preItem.id, choice: "first", expectedDigest: preItem.digest }, { tenant: "local", actor: { id: "operator", kind: "user" } } as never),
    ).rejects.toThrow(/settled already/i);
    const a1 = (await l.institutions.read<Any>("local", `institutions:mandate:${m1}`)).record!;
    const a2 = (await l.institutions.read<Any>("local", `institutions:mandate:${m2}`)).record!;
    const a3 = (await l.institutions.read<Any>("local", `institutions:mandate:${m3}`)).record!;
    expect(a1.pendingResolution).toBeNull();
    expect(a1.wait).toBeNull();
    expect(a1.before).toEqual([]);
    expect(a2.before).toEqual([`${m1}\nresource:bay`]);
    expect(a3.before).toEqual([`${m1}\nresource:bay`]);

    // MAX_BEFORE overflow on rival must refuse without mutating either mandate.
    const fullBefore = Array.from({ length: 1_000 }, (_, i) => `mandate-old-${i}\nresource:bay`);
    const cur1 = await l.institutions.read<Any>("local", `institutions:mandate:${m1}`);
    const cur3 = await l.institutions.read<Any>("local", `institutions:mandate:${m3}`);
    await l.institutions.write("local", `institutions:mandate:${m1}`, {
      ...cur1.record!, status: "active", wait: { kind: "contested", resource: "bay", amount: 1, others: [m3], at: new Date().toISOString() },
    }, cur1.version);
    await l.institutions.write("local", `institutions:mandate:${m3}`, {
      ...cur3.record!, status: "active", before: fullBefore,
    }, cur3.version);
    await l.institutions.standing.index("local", (w) => { w.asks[m1] = true; });
    const attn = await l.institutions.standing.attention("local");
    const item = attn.items.find((i) => i.kind === "resource" && i.mandateId === m1)!;
    await expect(
      l.institutions.standing.answer({ item: item.id, choice: "after", expectedDigest: item.digest }, { tenant: "local", actor: { id: "operator", kind: "user" } } as never),
    ).rejects.toThrow(/Too many competing duties/);
    expect((await l.institutions.read<Any>("local", `institutions:mandate:${m3}`)).record!.before).toHaveLength(1_000);
    expect((await l.institutions.read<Any>("local", `institutions:mandate:${m1}`)).record!.pendingResolution).toBeNull();

    // Revising m1's claims clears a stale pendingResolution so recovery never replays obsolete precedence.
    const preRev = await l.institutions.read<Any>("local", `institutions:mandate:${m1}`);
    await l.institutions.write("local", `institutions:mandate:${m1}`, {
      ...preRev.record!, status: "active", pendingResolution: { kind: "after", resource: "bay", others: [m2], revision: preRev.record!.revision ?? 1, rivalRevisions: { [m2]: 1 } },
    }, preRev.version);
    await go(app, "mandate.manage", { mandateId: m1, action: "revise", terms: { claims: [{ resource: "bay", amount: 2 }] }, why: "Changed claim" });
    const postRev = (await l.institutions.read<Any>("local", `institutions:mandate:${m1}`)).record!;
    expect(postRev.pendingResolution).toBeNull();
  });
});

test("VER-1-10: concurrent mandate cases persist claims and overview sums without double-counting", async () => {
  await withExpertApp(quiet, async (app) => {
    const l = loop(app);
    await go(app, "resource.set", { resource: "van", amount: 4, why: "Fleet" });
    const teamId = await start(app, "FleetOps", office("fleet"), officeHeld);
    await give(app, teamId, {
      title: "Deliver", direction: "Run deliveries", owner: "Manager",
      watches: [{ kind: "event", source: "fleet", type: "go", when: null }],
      claims: [{ resource: "van", amount: 1 }],
      limits: { open: 3, perDay: 10, tokens: 100_000, payment: 0 },
    });
    await go(app, "mandate.observe", { source: "fleet", type: "go", eventId: "e1", facts: { shelf: "1" } });
    await go(app, "mandate.observe", { source: "fleet", type: "go", eventId: "e2", facts: { shelf: "2" } });
    await l.turn();
    await l.turn();
    const readOpen = await go(app, "institution.read", { institutionId: teamId });
    expect(readOpen.cases).toHaveLength(2);
    expect(readOpen.derived.resourceUse.resources).toEqual([{ resource: "van", amount: 2, standing: "observed" }]);
    const rawInst = (await l.institutions.institution("local", teamId)).record;
    const rawCases = await Promise.all(readOpen.cases.map(async (c: Any) => (await l.institutions.read<Any>("local", `institutions:case:${c.caseId}`)).record!));
    for (const rc of rawCases) expect(rc.claims).toEqual([{ resource: "van", amount: 1 }]);
    const work = await l.institutions.standing.work("local");
    const openEntries = Object.entries(work.open).map(([caseId, o]) => ({ caseId, ...o }));
    expect(deriveTeamObservedFacts(rawInst, rawCases, openEntries).resourceUse.resources).toEqual([{ resource: "van", amount: 2, standing: "observed" }]);

    // After settlement, cases leave openIndex but persisted claims keep exact sum of 2.
    for (const c of readOpen.cases) {
      await go(app, "institution.decide", { institutionId: teamId, caseId: c.caseId, interaction: "settle", decision: "done", note: "done", expectedDigest: c.steps.find((s: Any) => s.interaction === "settle").digest });
    }
    const afterCases = await Promise.all(readOpen.cases.map(async (c: Any) => (await l.institutions.read<Any>("local", `institutions:case:${c.caseId}`)).record!));
    expect(deriveTeamObservedFacts(rawInst, afterCases, []).resourceUse.resources).toEqual([{ resource: "van", amount: 2, standing: "observed" }]);
  });
});
