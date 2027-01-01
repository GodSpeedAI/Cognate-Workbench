import { expect, test } from "bun:test";
import type { Json } from "@godspeedai/cognate-events";
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import { envelopeHolds, trajectoryModel } from "../src/trajectory/export.ts";
import { candidateKinds, outcomesOf } from "./trajectory-helpers.ts";
import type { Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";
import { progress } from "../src/experts/arrangement.ts";
import { configureDefaultRoutes, invoke, waitForState, withExpertApp, type ExpertTestApp, type FakeResponder } from "./expert-helpers.ts";

const say = (model: string, content: string): ModelResponse => ({ message: { role: "assistant", content }, toolCalls: [], finishReason: "stop", model });
const call = (model: string, ...calls: { name: string; arguments: Json }[]): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls: calls.map((c, n) => ({ id: `${c.name}-${n}-${crypto.randomUUID()}`, ...c })), finishReason: "tool_calls", model });
const give = (expertId: string) => ({ name: "team_delegate", arguments: { expertId, purpose: `Work for ${expertId}`, acceptance: ["It holds"] } });

async function arrange(app: ExpertTestApp, arrangement: unknown): Promise<unknown> {
  const team = (await app.state()).teams["cognate-team"]!;
  return invoke(app, "team.save", { teamId: team.id, name: team.name, members: team.members, tools: team.tools, limits: team.limits, arrangement });
}
const begin = async (app: ExpertTestApp) => await invoke(app, "team.converse", { teamId: "cognate-team", workspaceId: app.workspaceId, message: "Make the total right.", acceptance: ["The total is right"], mode: "workspace-write", requestId: crypto.randomUUID() }) as { assignmentId: string; conversationId: string };
const settle = (app: ExpertTestApp, id: string) => waitForState(app, (s) => !!s.assignments[id]?.handoff && !["queued", "running", "waiting"].includes(s.assignments[id]!.status), "the objective to come back", 20_000).catch(async (error: unknown) => {
  const s = await app.state();
  throw new Error(`${String(error)}\n${Object.values(s.assignments).map((a) => `${a.expertId} ${a.stepId ?? "-"} ${a.status} ${a.mode} ${a.execution.tools.join(",")}`).join("\n")}\n${JSON.stringify(app.providerCalls.at(-1)?.messages.slice(-3))}`);
});
const kids = (s: Awaited<ReturnType<typeof settle>>, id: string) => (s.conversations[s.assignments[id]!.conversationId]!.assignmentIds).map((x) => s.assignments[x]!).filter((a) => a.parentId === id);
const looped = { id: "work", pattern: "verify", rounds: 2, parts: [{ id: "build", expertId: "builder", brief: "Write the total." }, { id: "check", expertId: "critic" }] };

test("J-TEAM-ARRANGE: a check sends work round again, nobody goes out of turn, and the trajectory tells it", async () => {
  let lead = 0;
  const responder: FakeResponder = async (route, request) => {
    if (route.model === "pm-model") {
      // The first try is out of turn on purpose.
      const order = ["critic", "builder", "critic", "builder", "critic"];
      return lead < order.length ? call(route.model, give(order[lead++]!)) : say(route.model, "The total is right and was checked.");
    }
    if (route.model === "critic-model") {
      if (!request.messages.some((m) => m.role === "tool" && String(m.content).includes("total"))) return call(route.model, { name: "bash", arguments: { command: "echo total" } });
      // Says it in words first, as models do. It is asked for a clear answer.
      if (!request.messages.some((m) => m.role === "user" && String(m.content).includes("you were asked to check work"))) return say(route.model, "Verified, looks good.");
      return call(route.model, { name: "expert_return", arguments: { disposition: "result", output: "Looked at the total.", verdict: lead > 3 ? "holds" : "fails", evidence: ["bash echo total said total"], artifacts: ["total.txt"], uncertainties: "None" } });
    }
    return say(route.model, "Wrote the total.");
  };
  await withExpertApp(responder, async (app) => {
    await configureDefaultRoutes(app);
    await expect(arrange(app, { ...looped, parts: [looped.parts[0], { id: "again", expertId: "builder" }] })).rejects.toThrow("cannot check their own work");
    await arrange(app, looped);
    const { assignmentId, conversationId } = await begin(app), state = await settle(app, assignmentId), root = state.assignments[assignmentId]!, children = kids(state, assignmentId);
    expect(children.map((c) => [c.stepId, c.expertId, c.verdict])).toEqual([["work~1/build", "builder", undefined], ["work~1/check", "critic", "fails"], ["work~2/build", "builder", undefined], ["work~2/check", "critic", "holds"]]);
    // Whoever checks is told what they check, and does not get the tool that edits files.
    expect(children[1]).toMatchObject({ reviews: children[0]!.id });
    expect(children[0]!.execution.tools).toContain("edit");
    expect(children[1]!.execution.tools).not.toContain("edit");
    expect(children[2]!.execution.instructions).toContain("said the work fails");
    expect(root.handoff!.uncertainties.join(" ")).not.toContain("arrangement");
    const said = JSON.stringify(app.providerCalls.filter((c) => c.model === "pm-model").at(-1)!.messages);
    expect(said).toContain("It is not Critic's turn. Open now: Builder");

    const { trajectory: t } = await invoke(app, "trajectory.read", { id: `assignment:${assignmentId}` }) as unknown as { trajectory: Trajectory };
    if (process.env.SHOW) for await (const e of app.app.runtime.service.events({ actor: { id: "system", kind: "system" }, tenant: "local" }, { runId: children[1]!.runId! })) console.log("EV", e.eventType, JSON.stringify(e.payload).slice(0, 160));
    if (process.env.SHOW) console.log(JSON.stringify(t, null, 1));
    expect(t.actors.map((a) => a.name)).toEqual(expect.arrayContaining(["Product Manager", "Builder", "Critic"]));
    expect(t.things.filter((x) => x.kind === "assignment").length).toBeGreaterThanOrEqual(4);
    expect(new Set(t.things.map((x) => x.id)).size).toBe(t.things.length);
    const ids = new Set(t.things.map((x) => x.id));
    expect(t.links.filter((l) => !ids.has(l.from) || !ids.has(l.to))).toEqual([]);
    expect(t.things.filter((x) => x.kind === "request").length).toBeGreaterThan(5);
    expect(t.terms.arrangement).toContain("independent check");
    // Nobody accepted it, and the lead's own word is not evidence.
    const seen = outcomesOf(t), rootAsk = seen.find((o) => o.expected.startsWith("Answer the human"))!;
    expect(rootAsk.verdict).toBe("unseen");
    // The first round's work was contradicted by the check, the second was borne out by it.
    // What the person asked for is met too: the last round's check covers it.
    expect(seen.map((o) => o.verdict).sort()).toEqual(["contradicted", "met", "met", "unseen", "unseen", "unseen"]);
    expect(seen.find((o) => o.expected.startsWith("The total is"))!.verdict).toBe("met");
    // What it named as proof in words is kept as words. The answer is not lost over it, and it is not evidence.
    expect(children.at(-1)!.handoff).toMatchObject({ artifacts: expect.not.arrayContaining(["total.txt"]), claims: ["total.txt", "bash echo total said total"], uncertainties: [] });
    expect(children.at(-1)!.handoff!.evidence).not.toContain("bash echo total said total");
    expect(children[1]!.execution.instructions).toContain("- The total is right");
    expect(t.things.find((x) => x.state === "failed" && x.kind === "tool")!.note).toStartWith("It is not Critic's turn. Open now: Builder");
    const listed = await invoke(app, "trajectory.list", {}) as unknown as { trajectories: { id: string }[] };
    expect(listed.trajectories.map((x) => x.id)).toContain(`assignment:${assignmentId}`);
    expect(candidateKinds(await invoke(app, "trajectory.candidates", { id: `assignment:${assignmentId}` }))).toContain("team");
    // Taken out for an audit and for training: both say what happened, and both leave a mark in the log.
    for (const format of ["cep", "learning"]) {
      const made = await invoke(app, "trajectory.export", { id: `assignment:${assignmentId}`, format }) as unknown as { hash: string; base64: string };
      const rows = (await app.app.runtime.service.readProjection({ actor: { id: "system", kind: "system" }, tenant: "local" }, { name: "workbench" })).rows.filter((r) => r.key.startsWith("trajectory-export/")).map((r) => r.value);
      expect(rows).toContainEqual(expect.objectContaining({ format, hash: made.hash, texts: false, trajectoryId: `assignment:${assignmentId}` }));
      if (format === "cep") expect(envelopeHolds(JSON.parse(Buffer.from(made.base64, "base64").toString()))).toBe(true);
    }
    const handed = trajectoryModel(t).source;
    expect(handed).toMatch(/Flow ".*" from "Product Manager" to "Builder"/);
    expect(handed).toMatch(/Flow "Check: .*" from "Critic" to "Builder"/);

    // What was recorded as it happened stays; a reading of it may be corrected.
    const sure = t.links.find((l) => l.basis === "observed")!;
    await expect(invoke(app, "trajectory.correct", { id: t.id, linkId: sure.id, verdict: "rejected" })).rejects.toThrow("cannot be changed here");
    const guess = t.links.find((l) => l.basis === "inferred" || l.basis === "proposed");
    if (guess) {
      await invoke(app, "trajectory.correct", { id: t.id, linkId: guess.id, verdict: "rejected", reason: "Not so" });
      const again = await invoke(app, "trajectory.read", { id: t.id }) as unknown as { trajectory: Trajectory };
      expect(again.trajectory.links.find((l) => l.id === guess.id)?.corrected).toMatchObject({ verdict: "rejected" });
    }
    expect(conversationId).toBe(root.conversationId);
  });
}, 60_000);

test.each([["who can only look overlap", ["read", "expert_return"], 2], ["who can change files take turns", ["read", "edit", "expert_return"], 0]] as const)("J-TEAM-ARRANGE: at the same time: all are given out at once, and those %s", async (_words, tools, expected) => {
  await atOnce(tools, expected);
}, 60_000);
const atOnce = async (tools: readonly string[], expected: number) => {
  let lead = 0, here = 0, met = 0, over = false;
  const responder: FakeResponder = async (route) => {
    if (route.model === "pm-model") return lead++ === 0 ? call(route.model, give("builder"), give("critic")) : say(route.model, "Both answered.");
    // Each waits for the other to have begun. Were they to run one after another, neither would see the other.
    const mine = ++here;
    for (let i = 0; i < 125 && here < 2; i++) await Bun.sleep(20);
    if (here === 2 && !over) met++;
    if (mine === 1) over = true;
    return say(route.model, "Done.");
  };
  await withExpertApp(responder, async (app) => {
    await configureDefaultRoutes(app);
    for (const id of ["builder", "critic"]) { const e = (await app.state()).experts[id]!; await invoke(app, "expert.save", { ...e.definition, expertId: id, name: e.name, tools }); }
    await arrange(app, { id: "both", pattern: "parallel", parts: [{ id: "one", expertId: "builder" }, { id: "two", expertId: "critic" }] });
    const { assignmentId } = await begin(app), state = await settle(app, assignmentId);
    expect(kids(state, assignmentId).map((c) => c.stepId)).toEqual(["both/one", "both/two"]);
    expect(met).toBe(expected);
  }, { runCapacity: 4 });
};

test("J-TEAM-ARRANGE: a lead that answers before the arrangement is finished cannot be accepted", async () => {
  // The builder's part is done; the lead then answers although nobody has checked it.
  let lead = 0;
  await withExpertApp(async (route) => (route.model === "pm-model" && lead++ === 0 ? call(route.model, give("builder")) : say(route.model, "All done, trust me.")), async (app) => {
    await configureDefaultRoutes(app);
    await arrange(app, looped);
    const { assignmentId } = await begin(app), state = await settle(app, assignmentId);
    expect(state.assignments[assignmentId]!.handoff!.uncertainties.join(" ")).toContain("arrangement was not finished");
    const evidence = [`run:${state.assignments[assignmentId]!.handoff!.runId}`];
    await expect(invoke(app, "team.settle", { assignmentId, decision: "accepted", rationale: "fine", evidence })).rejects.toThrow();
    // A person may look at it and say it is fine. That is not enough while a step is missing.
    await invoke(app, "team.review", { assignmentId, verdict: "accept", rationale: "I looked", evidence }).catch(() => undefined);
    await expect(invoke(app, "team.settle", { assignmentId, decision: "accepted", rationale: "fine", evidence })).rejects.toThrow();
    expect((await app.state()).assignments[assignmentId]!.humanDecision ?? null).toBeNull();
  });
}, 60_000);

test("J-TEAM-ARRANGE: a lead who may not give out work is refused before the Team starts", async () => {
  await withExpertApp(async (route) => say(route.model, "Never asked."), async (app) => {
    await configureDefaultRoutes(app);
    await arrange(app, looped);
    const pm = (await app.state()).experts["product-manager"]!, d = pm.definition;
    await invoke(app, "expert.save", { expertId: pm.id, name: pm.name, specialization: d.specialization, instructions: d.instructions, tools: ["read"], route: d.route } as unknown as Json);
    await expect(begin(app)).rejects.toThrow("may not give out work");
    expect(app.providerCalls).toEqual([]);
  });
}, 30_000);

test("J-TEAM-ARRANGE: an expert that opens the folder is shown it, and one that repeats itself is stopped", async () => {
  await withExpertApp(async (route) => call(route.model, { name: "read", arguments: { file_path: "." } }), async (app) => {
    await configureDefaultRoutes(app);
    const { assignmentId } = await begin(app), a = (await settle(app, assignmentId)).assignments[assignmentId]!;
    const heard = JSON.stringify(app.providerCalls.at(-1)!.messages);
    expect(heard).toMatch(/This is (a folder|an empty folder)/);
    expect(app.providerCalls.length).toBeLessThan(12);
    expect(a.handoff!.output).toContain("The work is not done");
    expect(a.status).not.toBe("completed");
  });
}, 30_000);

test("J-TEAM-ARRANGE: a lead who answers while a step is open is told so, twice at most", async () => {
  await withExpertApp(async (route) => say(route.model, "All done."), async (app) => {
    await configureDefaultRoutes(app);
    await arrange(app, looped);
    const { assignmentId } = await begin(app), a = (await settle(app, assignmentId)).assignments[assignmentId]!;
    expect(app.providerCalls).toHaveLength(3);
    expect(JSON.stringify(app.providerCalls.at(-1)!.messages)).toContain("Open now: Builder");
    // Nothing was given out for the lead, and the record still says that the work is not done.
    expect(kids(await app.state(), assignmentId)).toEqual([]);
    expect(a.handoff!.uncertainties.join(" ")).toContain("arrangement was not finished");
  });
}, 30_000);

test("J-TEAM-ARRANGE: a lead who names an expert by name is told the id, and nothing goes out on the name", async () => {
  let asked = 0, named = "Builder";
  await withExpertApp(async (route) => route.model === "pm-model" && asked++ === 0 ? call(route.model, give(named)) : say(route.model, "All done."), async (app) => {
    await configureDefaultRoutes(app);
    await arrange(app, looped);
    const { assignmentId } = await begin(app);
    await settle(app, assignmentId);
    const heard = JSON.stringify(app.providerCalls[1]!.messages.filter((m) => m.role === "tool"));
    expect(heard).toContain("Use the expertId, not the name. Open now: Builder (expertId builder");
    expect(kids(await app.state(), assignmentId)).toEqual([]);
    // Spaces around a real id do not matter.
    asked = 0; named = " builder ";
    const again = await begin(app);
    await settle(app, again.assignmentId);
    expect(kids(await app.state(), again.assignmentId).map((a) => a.expertId)).toEqual(["builder"]);
  });
}, 30_000);

test("J-TEAM-ARRANGE: a check around a group that goes round is told which work it checks, and only the last check speaks for everything", () => {
  const a = (id: string, stepId: string, verdict?: "holds" | "fails") => ({ id, stepId, expertId: stepId.split("/").at(-1)!, status: "completed", handoff: { disposition: "result" }, ...(verdict ? { verdict } : {}) }) as never;
  const plan = { id: "all", pattern: "verify", rounds: 1, parts: [{ id: "talk", pattern: "debate", rounds: 1, parts: [{ id: "x", expertId: "x" }, { id: "y", expertId: "y" }] }, { id: "check", expertId: "check" }] } as never;
  const now = progress(plan, [a("1", "all~1/talk~1/x"), a("2", "all~1/talk~1/y")]);
  expect(now.open).toMatchObject([{ step: "all~1/check", after: ["1", "2"], reviews: "2" }]);
});
