import { expect, test } from "bun:test";
import { deriveTeamObservedFacts } from "../src/institutions/overview.ts";
import { Conflicts, stepBoundedNegotiation, type Conflict } from "../src/institutions/conflicts.ts";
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
    for (let i = 1; i <= 3; i++) {
      const stepped = stepBoundedNegotiation(cur, { by: "A", position: "insist", words: `msg ${i}`, about: "disk", at: `2026-12-30T00:0${i}:00Z` }, "disk", `2026-12-30T00:0${i}:00Z`, 4);
      cur = { ...cur, talk: [...stepped.talk], negotiation: stepped.negotiation };
      expect(l.institutions.standing.conflicts.item(cur)).toBeNull();
    }
    const finalStep = stepBoundedNegotiation(cur, { by: "A", position: "insist", words: "msg 4", about: "disk", at: "2026-12-30T00:04:00Z" }, "disk", "2026-12-30T00:04:00Z", 4);
    cur = { ...cur, talk: [...finalStep.talk], negotiation: finalStep.negotiation, escalatedAt: finalStep.escalatedAt };
    expect(cur.negotiation).toBe("escalated");
    expect(l.institutions.standing.conflicts.item(cur)).not.toBeNull();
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
    for (const mid of ids) {
      const raw = await l.institutions.read<Any>("local", `institutions:mandate:${mid}`);
      const others = ids.filter((x) => x !== mid);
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
  });
});
