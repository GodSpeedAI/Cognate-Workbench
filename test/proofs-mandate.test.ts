// MAND-1: once a mandate's token allowance cannot hold another case, that ceiling is what refuses it, by name, and not one more model
// call or token is spent under the mandate. The envelope grants nothing that was not written down.
import { expect, test } from "bun:test";
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import { withExpertApp } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { give, go, hear, loop, mandateOf, start, team } from "./standing-helpers.ts";

test("MAND-1: an exhausted allowance refuses further spending under the same mandate, and says so", async () => {
  const script = team();
  let calls = 0;
  const responder: typeof script.responder = async (route, request, signal) => {
    calls++;
    return { ...(await script.responder(route, request, signal) as ModelResponse), usage: { inputTokens: 3_900, outputTokens: 100 } };
  };
  await withExpertApp(responder, async (app) => {
    await script.attach(app);
    const l = loop(app);
    const id = await start(app, "Bounded", { ...manifest([step("work", "Worker", { kind: "work" }), step("settle", "Gate", { kind: "settlement", after: ["work"] })], { policies: [{ name: "Keep the shelves full", modality: "Obligation" }] }), namespace: "ceiling", world_ref: "world:ceiling@sha256:1", roles: [{ name: "Worker" }, { name: "Gate" }, { name: "Manager" }] },
      [holds("Worker", "expert", "builder"), holds("Gate", "program", "facts.present", "shelf"), holds("Manager", "person", "Mara", "", "operator")]);
    const duty = await give(app, id, { limits: { open: 1, perDay: 5, tokens: 6_000, payment: 0 } });
    const granted = await mandateOf(app, duty);
    expect({ claims: granted.terms.claims, allows: granted.terms.allows }).toEqual({ claims: [], allows: [] });
    const spent = async () => Object.values((await app.state()).assignments);
    const quietNow = async () => { for (let n = 0; n < 200; n++) { await l.turn(); if ((await spent()).every((a) => !["queued", "running", "waiting"].includes(a.status))) return; await Bun.sleep(100); } throw new Error("still working"); };

    await hear(app, "one", { shelf: "A" });
    await quietNow(); await quietNow();
    const afterFirst = { calls, assignments: (await spent()).length, cases: (await go(app, "institution.read", { institutionId: id })).cases.length };
    expect(afterFirst.calls).toBeGreaterThan(0);
    expect(afterFirst.cases).toBe(1);

    await hear(app, "two", { shelf: "B" });
    await quietNow(); await quietNow();
    const held = await mandateOf(app, duty);
    expect(held.paused?.why).toBe("tokens");
    expect(held.paused!.words).toMatch(/tokens allowed for .* are used up: \d+ of 6000 tokens|\d+ of 6000 tokens are used/);
    expect({ calls, assignments: (await spent()).length, cases: (await go(app, "institution.read", { institutionId: id })).cases.length }).toEqual(afterFirst);
  });
}, 100_000);
