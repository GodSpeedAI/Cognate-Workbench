// J-ASSURANCE-GOVERN, J-ASSURANCE-CHANGE: rules at the moment an agent acts, on the running service.
import { expect, test } from "bun:test";
import type { Json } from "@godspeedai/cognate-events";
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import type { Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { configureDefaultRoutes, invoke, waitForState, withExpertApp, type ExpertTestApp, type FakeResponder } from "./expert-helpers.ts";

const say = (model: string, content: string): ModelResponse => ({ message: { role: "assistant", content }, toolCalls: [], finishReason: "stop", model });
const run = (model: string, command: string): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls: [{ id: crypto.randomUUID(), name: "bash", arguments: { command } }], finishReason: "tool_calls", model }) as never;
const edit = (model: string, file_path: string): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls: [{ id: crypto.randomUUID(), name: "edit", arguments: { file_path, old_string: "", new_string: "{}" } }], finishReason: "tool_calls", model }) as never;
type Any = any;
const go = (app: ExpertTestApp, name: string, input: object = {}) => invoke(app, name, input as Json) as Promise<Any>;
const everywhere = { kind: "organization", ref: "*" }, install = (more: object = {}) => ({ change: { kind: "install", packId: "governed-agents", version: "1.0.0", scope: everywhere, mode: "enforce", mandatory: true, off: ["contained-execution", "bounded-spending"], profile: "all", ...more } });
const ask = (app: ExpertTestApp, message: string, more: object = {}) => go(app, "expert.converse", { expertId: "builder", workspaceId: app.workspaceId, message, mode: "workspace-write", ...more });
const ended = (app: ExpertTestApp, id: string) => waitForState(app, (s) => !!s.assignments[id] && !["queued", "running"].includes(s.assignments[id]!.status), "the work to end", 20_000);
const returned = (app: ExpertTestApp, id: string) => waitForState(app, (s) => !!s.assignments[id]?.handoff, "the work to come back", 20_000);
const heard = (app: ExpertTestApp) => JSON.stringify(app.providerCalls.at(-1)?.messages);

test("J-ASSURANCE-GOVERN: a rule refuses, says why, and the answer can be made again after the pack moved on", async () => {
  const steps = [(m: string) => edit(m, "authority/active-policy.json"), (m: string) => run(m, "echo hello")];
  let at = 0;
  const responder: FakeResponder = async (route) => steps[at]?.(route.model) && at < steps.length ? steps[at++]!(route.model) : say(route.model, "Done.");
  await withExpertApp(responder, async (app) => {
    await configureDefaultRoutes(app);
    // Nothing in force: nothing is asked and nothing is recorded.
    expect((await go(app, "assurance.overview")).installed).toEqual([]);
    await go(app, "assurance.change", install());
    const { assignmentId } = await ask(app, "Tidy up.", { acceptance: ["It is tidy"] }); await ended(app, assignmentId);
    const seen = await go(app, "assurance.overview"), refused = seen.decisions.find((d: Any) => d.outcome === "refused");
    expect(refused).toMatchObject({ action: "tool.edit", assignmentId, findings: [{ rule: "authority-stays-put.edit", pack: "governed-agents@1.0.0", mode: "enforce", outcome: "refuse" }] });
    expect(refused.facts).toContainEqual(expect.objectContaining({ path: "run.touchesRules", value: true, source_class: "runtime_observed" }));
    expect(heard(app)).toContain("blocked by a rule (authority-stays-put.edit)"); expect(heard(app)).toContain("hello");
    const { trajectory: t } = await go(app, "trajectory.read", { id: `assignment:${assignmentId}` }) as { trajectory: Trajectory };
    const shown = t.things.find((x) => x.kind === "decision")!;
    expect(shown).toMatchObject({ title: "Refused by a rule", state: "failed", open: { kind: "assurance", ref: `decision:${refused.id}` } });
    expect(shown.facts).toContainEqual(["Pack", "governed-agents@1.0.0 (enforce, Everywhere)"]);
    // A new version without that rule: what it would have changed is shown first, and the old decision still stands.
    const { pack } = await go(app, "assurance.pack", { id: "governed-agents", version: "1.0.0" }), next = { ...pack, version: "1.1.0", controls: pack.controls.map((c: Any) => (c.id === "authority-stays-put" ? { ...c, rules: c.rules.filter((r: Any) => !r.policy_id.endsWith(".edit")) } : c)) };
    const effect = await go(app, "assurance.impact", { pack: next });
    expect(effect.changes).toMatchObject([{ what: "Rule", id: "authority-stays-put.edit", change: "removed", effect: "looser" }]);
    expect(effect.moved).toMatchObject([{ id: refused.id, from: "refuse", to: "allow" }]); expect(effect.tried).toBeGreaterThan(1);
    await go(app, "assurance.change", { change: { kind: "pack", pack: next } }); await go(app, "assurance.change", install({ version: "1.1.0" }));
    const again = await go(app, "assurance.replay", { id: refused.id });
    expect(again).toMatchObject({ same: true, again: { outcome: "refuse" }, now: { outcome: "allow" } });
    await expect(go(app, "assurance.change", { change: { kind: "pack", pack: { ...next, summary: "Other words" } } })).rejects.toThrow("already known with other content");
  });
}, 60_000);

const question = async (app: ExpertTestApp, id: string) => {
  const runId = (await app.state()).assignments[id]!.runId!, all = await app.app.runtime.service.listContinuations(LOCAL_OPERATOR, { runId });
  return all.find((c) => c.type === "tool-approval" && c.status === "OPEN");
};
const answer = async (app: ExpertTestApp, id: string, approved: boolean) => { const q = await question(app, id); await app.app.runtime.service.resolveContinuation(LOCAL_OPERATOR, { continuationId: q!.id, action: "resume", input: { approved }, idempotencyKey: crypto.randomUUID() }); };
test("J-ASSURANCE-GOVERN: a destructive command waits for a person, and a no is final", async () => {
  let at = 0;
  const responder: FakeResponder = async (route) => (at++ === 0 ? run(route.model, "rm -rf build") : say(route.model, "Done."));
  await withExpertApp(responder, async (app) => {
    await configureDefaultRoutes(app); await go(app, "assurance.change", install());
    const root = (await app.app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows.find((r) => r.key === `record/${app.workspaceId}`)!.value as unknown as { root: string };
    await mkdir(join(root.root, "build")); await writeFile(join(root.root, "build", "kept.txt"), "here");
    const { assignmentId } = await ask(app, "Clean.", { acceptance: ["It is clean"] });
    await waitForState(app, (s) => s.assignments[assignmentId]?.status === "waiting", "a question to a person", 20_000);
    const o = await go(app, "assurance.overview"); expect(o.decisions.find((d: Any) => d.outcome === "asked").findings.map((f: Any) => f.rule)).toEqual(["person-decides.destructive"]);
    await answer(app, assignmentId, false); await returned(app, assignmentId);
    expect(await readFile(join(root.root, "build", "kept.txt"), "utf8")).toBe("here");
    expect(heard(app)).toMatch(/denied|refused|declined|not approved/i);
  });
}, 60_000);

test("J-ASSURANCE-GOVERN: work needs a limit on spending, its own or the one for everything, and the refusal says where to set it", async () => {
  // Its model has a price and its own work no limit.
  const priced = async (app: ExpertTestApp) => { const e = (await app.state()).experts.builder!; await go(app, "expert.save", { expertId: "builder", name: e.name, ...e.definition, budget: { contextTokens: 32_000, maxOutputTokens: 400, prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } }); };
  const once = (): FakeResponder => { let n = 0; return async (route) => (n++ === 0 ? run(route.model, "touch made.txt") : say(route.model, "Done.")); };
  await withExpertApp(once(), async (app) => {
    await configureDefaultRoutes(app); await priced(app); await go(app, "assurance.change", install({ off: ["contained-execution"] }));
    const first = await ask(app, "Make a file.", { acceptance: ["There is a file"] }); await ended(app, first.assignmentId);
    expect(heard(app)).toContain("Settings"); expect(heard(app)).toContain("blocked by a rule");
  });
  await withExpertApp(once(), async (app) => {
    await configureDefaultRoutes(app); await priced(app); await go(app, "assurance.change", install({ off: ["contained-execution"] })); await go(app, "settings.changeSpending", { spending: { globalUsd: 5 } });
    const second = await ask(app, "Make a file.", { acceptance: ["There is a file"] }); await ended(app, second.assignmentId);
    expect(heard(app)).not.toContain("blocked by a rule");
  });
}, 60_000);

test("J-ASSURANCE-GOVERN: work is not given out before the person a rule asks for has answered", async () => {
  let lead = 0;
  const give = (model: string): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls: [{ id: crypto.randomUUID(), name: "team_delegate", arguments: { expertId: "builder", purpose: "Build it", acceptance: ["It holds"] } }], finishReason: "tool_calls", model }) as never;
  const responder: FakeResponder = async (route) => (route.model === "pm-model" && lead++ === 0 ? give(route.model) : say(route.model, "Done."));
  await withExpertApp(responder, async (app) => {
    await configureDefaultRoutes(app); await go(app, "assurance.change", install({ mode: "approval", off: ["contained-execution"] }));
    const { assignmentId } = await go(app, "team.converse", { teamId: "cognate-team", workspaceId: app.workspaceId, message: "Build it.", acceptance: ["It holds"], mode: "workspace-write", requestId: crypto.randomUUID() });
    await waitForState(app, (s) => s.assignments[assignmentId]?.status === "waiting", "a question to a person", 20_000);
    const kids = async () => Object.values((await app.state()).assignments).filter((a) => a.parentId === assignmentId).length;
    expect((await question(app, assignmentId))!.payload).toMatchObject({ tool: "team_delegate" }); expect(await kids()).toBe(0);
    await answer(app, assignmentId, false); await returned(app, assignmentId); expect(await kids()).toBe(0);
  });
}, 60_000);

test("J-ASSURANCE-CHANGE: an agent may suggest, never decide, and what is mandatory stays", async () => {
  await withExpertApp(async (route) => say(route.model, "Done."), async (app) => {
    await configureDefaultRoutes(app); await go(app, "assurance.change", install());
    const agent = { actor: { id: "wb-agent:expert", kind: "agent" as const }, tenant: "local" }, as = (name: string, input: object) => app.app.runtime.service.invoke(agent, { capability: name, input: input as Json }) as Promise<Any>;
    const loosen = { kind: "install", packId: "governed-agents", version: "1.0.0", scope: everywhere, mode: "audit", mandatory: false, off: [], profile: "all" };
    for (const [name, input] of [["assurance.change", { change: loosen }], ["assurance.attest", {}], ["assurance.tool", { id: "opa" }], ["assurance.budget", { secondsPerRun: 1, secondsPerDay: 1 }]] as const) await expect(as(name, input), name).rejects.toThrow();
    const { proposal } = await as("assurance.propose", { change: loosen, why: "It is in my way" });
    expect(proposal).toMatchObject({ state: "waiting", byKind: "agent" });
    await expect(as("assurance.decide", { id: proposal.id, accept: true })).rejects.toThrow();
    expect((await go(app, "assurance.overview")).installed[0]).toMatchObject({ mode: "enforce", mandatory: true });
    // Nothing further in can soften it, whoever asks.
    await expect(go(app, "assurance.change", install({ scope: { kind: "expert", ref: "builder" }, mode: "audit", mandatory: false }))).rejects.toThrow("cannot be softened");
    await go(app, "assurance.decide", { id: proposal.id, accept: false });
    let after = await go(app, "assurance.overview"); for (let i = 0; i < 100 && after.proposals.length; i++) { await Bun.sleep(50); after = await go(app, "assurance.overview"); } expect(after.proposals).toEqual([]); expect(after.decided[0]).toMatchObject({ state: "refused" }); expect(after.installed[0].mode).toBe("enforce");
    // A person answers for what only a person can say, and it runs out.
    await go(app, "assurance.change", { change: { kind: "install", packId: "eu-ai-act", version: "1.0.0", scope: everywhere, mode: "audit", mandatory: false, off: [], profile: "limited" } });
    const eu = (await go(app, "assurance.overview")).installed.find((i: Any) => i.packId === "eu-ai-act");
    expect(eu.requirements.find((r: Any) => r.id === "Art. 14").coverage).toBe("inapplicable"); expect(eu.controls.find((c: Any) => c.id === "literacy").standing).toBe("due");
    await go(app, "assurance.attest", { installId: eu.id, controlId: "literacy", words: "Everyone took the course in May." });
    expect((await go(app, "assurance.overview")).installed.find((i: Any) => i.packId === "eu-ai-act").controls.find((c: Any) => c.id === "literacy").standing).toBe("holding");
    // The budget of the day is used up: the check does not run, says so, and is a trajectory like any other work.
    await go(app, "assurance.budget", { secondsPerRun: 10, secondsPerDay: 0 });
    const { check } = await go(app, "assurance.verify", { subject: { kind: "team", id: "cognate-team" }, target: "tla" });
    expect(check).toMatchObject({ standing: "over-budget", level: "made" });
    const { trajectory } = await go(app, "trajectory.read", { id: `check:${check.id}` }); expect(trajectory.state).toBe("stopped"); expect(trajectory.gaps.length).toBe(1);
    expect((await go(app, "trajectory.list")).trajectories.find((x: Any) => x.id === `check:${check.id}`).kind).toBe("verification");
    for (const format of ["pack", "oscal", "oscal-results"]) expect((await go(app, "assurance.export", { installId: eu.id, format })).hash).toStartWith("sha256:");
  });
}, 60_000);
