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
