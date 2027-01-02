// An institution runs on the Experts and Teams that already exist. Fake models only.
import { expect, test } from "bun:test";
import type { Json } from "@godspeedai/cognate-events";
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import { progress } from "../src/experts/arrangement.ts";
import { stepsGiven } from "../src/experts/service.ts";
import { invoke, waitForState, withExpertApp, type ExpertTestApp, type FakeResponder } from "./expert-helpers.ts";
import { holds, manifest, plant, plantBindings, step } from "./institution-fixtures.ts";
import { decide } from "./standing-helpers.ts";

type Any = Record<string, any>;
const say = (content: string): ModelResponse => ({ message: { role: "assistant", content }, toolCalls: [], finishReason: "stop", model: "m" });
const call = (name: string, args: Json): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls: [{ id: crypto.randomUUID(), name, arguments: args }], finishReason: "tool_calls", model: "m" });

/** The coordinator gives out whatever the arrangement says is open; a checker gives the verdict asked for. */
function world(verdict: { now: "holds" | "fails" }) {
  let app!: ExpertTestApp;
  const responder: FakeResponder = async (_route, request) => {
    if ((request.tools ?? []).some((t) => t.name === "team_delegate")) {
      const state = await app.state();
      const root = Object.values(state.assignments).find((a) => a.arrangement && ["running", "waiting", "queued"].includes(a.status))!;
      const open = progress(root.arrangement!.plan, stepsGiven(state, root)).open[0];
      return open ? call("team_delegate", { expertId: open.expertId, purpose: "Do your step", acceptance: ["Done"] }) : say("The stage is finished.");
    }
    if (JSON.stringify(request).includes("You check that work")) return call("expert_return", { disposition: "result", output: "Looked.", verdict: verdict.now });
    return say("Measured 4.2.");
  };
  return { responder, attach: (a: ExpertTestApp) => { app = a; } };
}
const go = async (app: ExpertTestApp, capability: string, input: unknown) => (await invoke(app, capability, input)) as unknown as Any;
const read = (app: ExpertTestApp, institutionId: string) => go(app, "institution.read", { institutionId });
const found = async (app: ExpertTestApp, bindings = plantBindings) => {
  await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
  const proposed = await go(app, "institution.propose", { title: "Plant quality", manifest: plant, bindings });
  await go(app, "institution.activate", { institutionId: proposed.institutionId, expectedDigest: proposed.digest });
  return proposed.institutionId as string;
};
/** Waits for the Teams to finish, then moves the case, as a person would. */
async function moveOn(app: ExpertTestApp, institutionId: string, caseId: string) {
  await waitForState(app, (s) => Object.values(s.assignments).every((a) => !["queued", "running", "waiting"].includes(a.status)), "the stage to come back", 30_000);
  return go(app, "institution.advance", { institutionId, caseId });
}
const byStep = (view: Any, n = 0) => Object.fromEntries(view.cases[n].steps.map((s: Any) => [s.interaction, s]));

test("J-INSTITUTION: propose makes nothing; a case goes through program, Team, person and condition, across a restart", async () => {
  const verdict = { now: "holds" as const }, w = world(verdict);
  await withExpertApp(w.responder, async (app) => {
    w.attach(app);
    await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
    const before = Object.keys((await app.state()).experts).length;
    const proposed = await go(app, "institution.propose", { title: "Plant quality", manifest: plant, bindings: plantBindings });
    const institutionId = proposed.institutionId as string;
    expect(proposed.plan).toMatchObject({ canActivate: true, blockers: [] });
    expect(proposed.plan.roles.map((r: Any) => [r.role, r.substrate, r.steps.length])).toEqual([["Gate", "program", 1], ["Inspector", "expert", 2], ["Engineer", "expert", 1], ["Manager", "person", 2]]);
    expect(Object.keys((await app.state()).experts)).toHaveLength(before);
    await expect(go(app, "institution.open_case", { institutionId, facts: {}, text: "x" })).rejects.toThrow("Activate");
    await expect(go(app, "institution.activate", { institutionId, expectedDigest: "sha256:stale" })).rejects.toThrow("not the one you were shown");
    const active = await go(app, "institution.activate", { institutionId, expectedDigest: proposed.digest });
    expect([active.expertIds.length, active.teamIds.length]).toEqual([3, 2]);
    const state = await app.state();
    for (const id of active.expertIds.slice(1)) expect(state.experts[id]!.definition.tools).toEqual([]);

    const { caseId } = await go(app, "institution.open_case", { institutionId, facts: { lot: "L1", risk: "low" }, text: "Check lot L1", doneWhen: "A value was measured" });
    await waitForState(app, (s) => Object.values(s.assignments).some((a) => !a.parentId && !!a.handoff && !["queued", "running", "waiting"].includes(a.status)), "the first stage", 30_000);
    await app.restart();
    const moved = await moveOn(app, institutionId, caseId);
    expect([moved.status, moved.reason]).toEqual(["waiting", "Waiting for you: Mara to do approve"]);
    await expect(decide(app, { institutionId, caseId, interaction: "settle", decision: "done" })).rejects.toThrow("not waiting");
    await decide(app, { institutionId, caseId, interaction: "approve", decision: "done", note: "Fine" });
    const done = await decide(app, { institutionId, caseId, interaction: "settle", decision: "done" });
    expect(done.status).toBe("done");
    const view = await read(app, institutionId), s = byStep(view);
    expect(view.cases[0].steps.map((x: Any) => [x.interaction, x.status])).toEqual([["receive", "done"], ["inspect", "done"], ["check", "done"], ["approve", "done"], ["escalate", "skipped"], ["settle", "done"]]);
    expect(s.inspect).toMatchObject({ semantic_ref: "plant::inspect", role: "Inspector", participant: "Ines", substrate: "expert", revision: 1, output: "Measured 4.2." });
    expect(s.inspect.assignmentId && s.inspect.startedAt && s.inspect.endedAt).toBeTruthy();
    expect(s.check.verdict).toBe("holds");
    expect(s.escalate.note).toBe("Skipped: risk = high is not true");
    expect((await go(app, "institution.list", {})).institutions).toMatchObject([{ institutionId, status: "active", cases: 1 }]);
    await go(app, "institution.retire", { institutionId });
    expect((await app.state()).teams[active.teamIds[0]]!.lifecycle).toBe("inactive");
    await expect(go(app, "institution.open_case", { institutionId, facts: {}, text: "x" })).rejects.toThrow("Activate");
  });
}, 90_000);

test("J-INSTITUTION: a failed check stops the case and it can be tried again; a missing fact holds it for a person", async () => {
  const verdict: { now: "holds" | "fails" } = { now: "fails" }, w = world(verdict);
  await withExpertApp(w.responder, async (app) => {
    w.attach(app);
    const institutionId = await found(app);
    const stopped = await go(app, "institution.open_case", { institutionId, facts: {}, text: "No lot" });
    expect([stopped.status, stopped.reason]).toEqual(["stopped", "receive did not pass: Missing facts: lot"]);
    const { caseId } = await go(app, "institution.open_case", { institutionId, facts: { lot: "L2" }, text: "Check lot L2" });
    const failed = await moveOn(app, institutionId, caseId);
    expect(failed.status).toBe("stopped");
    expect(failed.reason).toBe("check did not pass: Looked.");
    verdict.now = "holds";
    expect((await go(app, "institution.advance", { institutionId, caseId })).status).toBe("running");
    expect((await moveOn(app, institutionId, caseId)).status).toBe("waiting");
    const held = await decide(app, { institutionId, caseId, interaction: "approve", decision: "done" });
    expect(held.reason).toContain("a fact is missing");
    expect(byStep(await read(app, institutionId), 1).escalate.answers).toEqual(["do", "skip"]);
    expect((await decide(app, { institutionId, caseId, interaction: "escalate", decision: "do" })).status).toBe("running");
    expect((await moveOn(app, institutionId, caseId)).status).toBe("waiting");
    expect((await decide(app, { institutionId, caseId, interaction: "settle", decision: "refused", note: "No" })).status).toBe("stopped");
    expect((await go(app, "institution.advance", { institutionId, caseId })).status).toBe("waiting");
  });
}, 90_000);

test("J-INSTITUTION: a checker that first says it holds and then takes it back stops the case, also when it calls that abstaining", async () => {
  const w = world({ now: "holds" }); let told = 0;
  await withExpertApp(async (route, request) => {
    // Its first answer is on record; the next one takes it back.
    if (!JSON.stringify(request).includes("You check that work") || !request.messages.some((m) => m.role === "tool")) return w.responder(route, request);
    told++;
    return request.messages.filter((m) => m.role === "tool").length > 1 ? say("That is all.") : call("expert_return", { disposition: "abstained", output: "It does not hold after all.", verdict: "fails" });
  }, async (app) => {
    w.attach(app);
    const institutionId = await found(app), { caseId } = await go(app, "institution.open_case", { institutionId, facts: { lot: "L3" }, text: "Check lot L3" });
    const view = await moveOn(app, institutionId, caseId);
    expect(told).toBeGreaterThan(0);
    expect(view.status).toBe("stopped");
    expect(view.reason).toContain("check did not pass: Looked.");
  });
}, 90_000);

test("J-INSTITUTION: rebind keeps the institution; a running case keeps its revision; agents and other tenants are refused", async () => {
  const w = world({ now: "holds" });
  await withExpertApp(w.responder, async (app) => {
    w.attach(app);
    const institutionId = await found(app);
    const { caseId } = await go(app, "institution.open_case", { institutionId, facts: { lot: "L3", risk: "high" }, text: "Check lot L3" });
    await moveOn(app, institutionId, caseId);
    await expect(go(app, "institution.rebind", { institutionId, role: "Manager", binding: holds("Manager", "person", "Theo"), expectedRevision: 7 })).rejects.toThrow("has changed");
    await expect(go(app, "institution.rebind", { institutionId, role: "Engineer", binding: holds("Engineer", "expert", "Ines"), expectedRevision: 1 })).rejects.toThrow("cannot both do");
    const next = await go(app, "institution.rebind", { institutionId, role: "Inspector", binding: holds("Inspector", "expert", "Ingrid"), expectedRevision: 1 });
    expect(next).toMatchObject({ institutionId, revision: 2, worldRef: plant.world_ref });
    await decide(app, { institutionId, caseId, interaction: "approve", decision: "done" });
    await moveOn(app, institutionId, caseId);
    const view = await read(app, institutionId);
    expect(byStep(view).escalate).toMatchObject({ participant: "Ines", revision: 1, status: "done" });
    expect(view.institution.revisions.map((r: Any) => r.revision)).toEqual([1, 2]);

    const service = app.app.runtime.service;
    for (const [capability, input] of [["institution.propose", { title: "t", manifest: plant, bindings: [] }], ["institution.activate", { institutionId }], ["institution.rebind", { institutionId }], ["institution.decide", { institutionId, caseId }], ["institution.read", { institutionId }]] as const) {
      await expect(service.invoke({ actor: { id: "wb-agent:builder", kind: "agent" }, tenant: "local" }, { capability, input: input as unknown as Json })).rejects.toThrow();
    }
    const stranger = { actor: { id: "bob", kind: "user" as const }, tenant: "acme" };
    for (const [capability, input] of [["institution.read", { institutionId }], ["institution.advance", { institutionId, caseId }]] as const) {
      await expect(service.invoke(stranger, { capability, input: input as unknown as Json })).rejects.toThrow();
    }
  });
}, 90_000);

test("J-INSTITUTION: a check needed only at high risk is asked for then, and otherwise work goes on without it", async () => {
  const w = world({ now: "holds" });
  await withExpertApp(w.responder, async (app) => {
    w.attach(app);
    const steps = [step("decide-lot", "Engineer", { kind: "decision" }), step("approve-lot", "Manager", { kind: "review", reviews: "decide-lot", after: ["decide-lot"], when: "risk = high" }), step("move-lot", "Clerk", { after: ["approve-lot"] })];
    const proposed = await go(app, "institution.propose", { title: "Lots", manifest: manifest(steps), bindings: [holds("Engineer", "person", "Eve"), holds("Manager", "person", "Mia"), holds("Clerk", "person", "Cas")] });
    expect(proposed.plan.blockers).toEqual([]);
    const { institutionId } = proposed;
    await go(app, "institution.activate", { institutionId, expectedDigest: proposed.digest });
    const reached = async (risk: string, n: number) => {
      const { caseId } = await go(app, "institution.open_case", { institutionId, facts: { risk }, text: `Lot at ${risk} risk` });
      await decide(app, { institutionId, caseId, interaction: "decide-lot", decision: "done" });
      const now = byStep(await read(app, institutionId), n);
      return [now["approve-lot"].status, now["move-lot"].status];
    };
    expect(await reached("low", 0)).toEqual(["skipped", "waiting"]);
    expect(await reached("high", 1)).toEqual(["waiting", "pending"]);
  });
}, 60_000);

test("J-INSTITUTION: a stage given out just before a stop is found again, though a person has done another step since", async () => {
  const w = world({ now: "holds" });
  await withExpertApp(w.responder, async (app) => {
    w.attach(app);
    await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
    const steps = [step("note-lot", "Clerk"), step("measure-lot", "Inspector"), step("move-lot", "Clerk", { after: ["measure-lot"] })];
    const proposed = await go(app, "institution.propose", { title: "Lots", manifest: manifest(steps), bindings: [holds("Clerk", "person", "Cas"), holds("Inspector", "expert", "Ines")] });
    expect(proposed.plan.blockers).toEqual([]);
    const { institutionId } = proposed;
    await go(app, "institution.activate", { institutionId, expectedDigest: proposed.digest });
    const roots = async () => Object.values((await app.state()).assignments).filter((a) => !a.parentId).length;

    // The Team has the work, and Workbench stops before the case says so.
    const service = app.app.runtime.service, write = service.updateSharedState.bind(service);
    let cut = 0;
    service.updateSharedState = async (caller, input) => {
      if (JSON.stringify(input.update).includes('"assignmentId"') && input.threadId.startsWith("institutions:")) { cut += 1; throw new Error("stopped here"); }
      return write(caller, input);
    };
    await expect(go(app, "institution.open_case", { institutionId, facts: {}, text: "Lot 9" })).rejects.toThrow("stopped here");
    service.updateSharedState = write;
    expect([cut, await roots()]).toEqual([1, 1]);

    const { caseId } = (await read(app, institutionId)).cases[0];
    await decide(app, { institutionId, caseId, interaction: "note-lot", decision: "done", note: "Noted" });
    const moved = await moveOn(app, institutionId, caseId);
    expect([moved.status, moved.reason, await roots()]).toEqual(["waiting", "Waiting for you: Cas to do move-lot", 1]);
  });
}, 60_000);

test("J-INSTITUTION: the version a person is shown is the one their answer is checked against, also while Experts go on beside them", async () => {
  const w = world({ now: "holds" }), both = manifest([
    step("receive", "Gate", { kind: "intake" }), step("inspect", "Inspector", { after: ["receive"] }), step("sign", "Manager", { kind: "decision", after: ["receive"], requires_person: true }),
    step("settle", "Manager", { kind: "settlement", after: ["inspect", "sign"], requires_person: true }),
  ]);
  await withExpertApp(w.responder, async (app) => {
    w.attach(app);
    await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
    const proposed = await go(app, "institution.propose", { title: "Lots", manifest: both, bindings: plantBindings.filter((b) => b.role !== "Engineer") }), inst = proposed.institutionId;
    await go(app, "institution.activate", { institutionId: inst, expectedDigest: proposed.digest });
    await go(app, "institution.open_case", { institutionId: inst, facts: { lot: "L1" }, text: "Lot L1" });
    const read = async () => (await go(app, "institution.read", { institutionId: inst })).cases[0], at = (c: Any, id: string) => c.steps.find((s: Any) => s.interaction === id);
    await waitForState(app, (s) => Object.values(s.assignments).some((a) => !a.parentId && !!a.handoff && !["queued", "running", "waiting"].includes(a.status)), "the inspection", 30_000);
    // The inspection is over, and nobody has moved the case since: it is shown, and not yet kept.
    const c = await read();
    expect([at(c, "inspect").status, at(c, "sign").status]).toEqual(["done", "waiting"]);
    await go(app, "institution.decide", { institutionId: inst, caseId: c.caseId, interaction: "sign", decision: "done", note: "Signed", expectedDigest: at(c, "sign").digest });
    expect(at(await read(), "sign").status).toBe("done");
  });
}, 60_000);
