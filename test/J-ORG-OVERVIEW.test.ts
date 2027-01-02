// TWIN-5: what a permitted Expert is given through the real organization_overview tool, and what it gets once the
// permission ends in the middle of its work.
import { expect, test } from "bun:test";
import { withExpertApp, type FakeResponder } from "./expert-helpers.ts";
import { atWork } from "../src/institutions/overview.ts";
import { holds } from "./institution-fixtures.ts";
import { crew, decide, give, go, hear, loop, machine, machineHeld, start, type Any } from "./standing-helpers.ts";

const T = 120_000;
const REFUSED = "Your team may not look at the organization. A person has to allow it";

test("TWIN-5: a permitted Expert receives teams, what they can do, duties and limits; the same work is refused when the permission ends while the Expert still holds the tool", async () => {
  const w = crew(() => ({}));
  let runsOut = 0;
  const offered: FakeResponder = async (route, request) => {
    // The Expert was handed the tool while it was allowed. The duty runs out before the call is made.
    if (runsOut && !request.messages.some((m: Any) => m.role === "tool")) await Bun.sleep(Math.max(0, runsOut - Date.now() + 100));
    return w.responder(route, request);
  };
  await withExpertApp(offered, async (app) => {
    await w.attach(app);
    const seer = await start(app, "Seer", machine("seer"), [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)]), l = loop(app);
    const duty = await give(app, seer, { title: "Watch the shelves", allows: ["organization.overview"] });
    await go(app, "resource.set", { resource: "bay", amount: 3, why: "Three loading bays" });
    w.first = "organization_overview";
    const look = async (n: string) => { w.saw.length = 0; await hear(app, n, { shelf: "A", stock: 1 }); await l.turn(); await w.idle(app); await l.turn(); return w.saw.join("\n"); };

    await look("1");
    const seen = JSON.parse(w.saw[0]!) as Any;
    const team = seen.teams.find((t: Any) => t.id === seer);
    expect([team.title, team.can.map((s: Any) => s.step)]).toEqual(["Seer", ["look", "settle"]]);
    expect(seen.duties.find((d: Any) => d.id === duty)).toMatchObject({ title: "Watch the shelves", team: seer, limits: { open: 1, perDay: 5, tokens: 100_000, payment: 0 } });
    expect(seen.limits).toContainEqual({ resource: "bay", amount: 3, why: "Three loading bays", standing: "declared" });

    // Only the allowance ends: nothing has looked at the duty yet, so the Team still has the tool.
    await go(app, "mandate.manage", { mandateId: duty, action: "end" });
    runsOut = Date.now() + 6_000;
    const brief = await give(app, seer, { title: "For a moment", allows: ["organization.overview"], expiresAt: new Date(runsOut).toISOString() });
    expect(brief).toBeTruthy();
    const refused = await look("2");
    expect(refused).toContain(REFUSED);
    expect(refused).not.toContain("Three loading bays");
  });
}, T);

test("TWIN-5: an Expert sees what another team is on now and has found so far, and not what a person opened", async () => {
  const w = crew((q) => ({ output: q.includes("Watch the door") ? "The hinge is loose" : "Looked at it." }));
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const held = [holds("Clerk", "expert", "Ann"), ...machineHeld.slice(1)], l = loop(app);
    const seer = await start(app, "Seer", machine("seer"), held), other = await start(app, "Porter", machine("porter"), [holds("Clerk", "expert", "Ann"), holds("Gate", "person", "Mara", "", "operator"), machineHeld[2]!]);
    const turn = async () => { await l.turn(); await w.idle(app); await l.turn(); };
    const duty = await give(app, other, { title: "Watch the door", direction: "Watch the door" });
    await hear(app, "1", { shelf: "A", stock: 1, note: "The door squeaks" }); await turn();
    await go(app, "institution.open_case", { institutionId: other, facts: { shelf: "B", stock: 1, note: "Between us" }, text: "Something private" }); await turn();
    await give(app, seer, { title: "Watch the shelves", allows: ["organization.overview"] }, true);
    w.first = "organization_overview"; w.saw.length = 0;
    await hear(app, "2", { shelf: "A", stock: 1 }); await turn();
    const seen = JSON.parse(w.saw[0]!) as Any;
    expect(seen.at_work.find((x: Any) => x.facts.note)).toMatchObject({ team: other, title: "Porter", duty, facts: { note: "The door squeaks" }, found: [{ step: "look", says: "The hinge is loose" }], standing: "observed" });
    expect(seen.at_work.some((x: Any) => x.team === seer)).toBe(false); // Its own cases stand elsewhere.
    expect(JSON.stringify(seen)).not.toContain("Between us");
    expect(JSON.stringify(seen)).not.toContain("Something private");
    // What a team is on is found by its words as well.
    const found = await go(app, "organization.overview", { about: "hinge" });
    expect(found.teams.map((t: Any) => t.id)).toEqual([other]);
  });
}, T);

test("TWIN-5: work for another machine, what another machine answered, and work that is over are not shown as current", () => {
  const step = { status: "done", output: "Found it", assignmentId: "a" }, i = { institutionId: "i", title: "Porter", manifest: { interactions: [{ id: "look", performed_by: "Clerk" }] } } as never;
  const c = (id: string, more: Any = {}) => ({ caseId: id, institutionId: "i", revision: 2, status: "waiting", text: "Look", facts: {}, openedAt: id, origin: { kind: "mandate", id: "m" }, steps: { look: step }, ...more }) as never;
  const shown = atWork(i, [c("cell", { origin: { kind: "cell", id: "x" } }), c("person", { origin: undefined }), c("done", { status: "done" }), c("closed", { closed: true }), c("elsewhere", { institutionId: "j" }), c("answered", { steps: { look: { status: "done", output: "A person said this" } } }), c("mine", { text: `${"y".repeat(500)}\nMore` })]);
  expect(shown.map((x) => [x.case, x.found.length])).toEqual([["answered", 0], ["mine", 1]]);
  expect(shown[1]!.for).toHaveLength(241);
});

test("TWIN-5: what a person answered stays theirs when an Expert takes over the role in the open case", async () => {
  const w = crew(() => ({}));
  await withExpertApp(w.responder, async (app) => {
    await w.attach(app);
    const person = (role: string) => holds(role, "person", "Mara", "", "operator"), other = await start(app, "Porter", machine("porter"), [person("Clerk"), holds("Gate", "person", "Nils", "", "nils"), machineHeld[2]!]), l = loop(app);
    await give(app, other, { title: "Watch the door", direction: "Watch the door" });
    await hear(app, "1", { shelf: "A", stock: 1 }); await l.turn();
    const { caseId } = (await go(app, "institution.read", { institutionId: other })).cases[0];
    await decide(app, { institutionId: other, caseId, interaction: "look", decision: "done", note: "Mara saw this" });
    await go(app, "institution.rebind", { institutionId: other, role: "Clerk", binding: holds("Clerk", "expert", "Ann"), expectedRevision: 1, openCases: "move" });
    const now = (await go(app, "organization.overview", {})).at_work;
    expect(now.map((x: Any) => [x.case, x.found])).toEqual([[caseId, []]]);
  });
}, T);
