// TWIN-5: what a permitted Expert is given through the real organization_overview tool, and what it gets once the
// permission ends in the middle of its work.
import { expect, test } from "bun:test";
import { withExpertApp, type FakeResponder } from "./expert-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { crew, give, go, hear, loop, machine, machineHeld, start, type Any } from "./standing-helpers.ts";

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
