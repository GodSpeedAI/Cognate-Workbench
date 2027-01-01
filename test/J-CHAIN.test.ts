// J-CHAIN-FOLLOW, J-ASSURANCE-GOVERN, J-TERMINAL-session: outside agents and a person's own commands stand under the same
// rules and in the same records as Workbench's agents, and one piece of work can be followed from its goal to what was kept.
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";
import { LOCAL_OPERATOR, type AppServer } from "../src/server.ts";
import { settlePatch } from "../src/agents/governedPatch.ts";
import { chainOf, evidenceDigest, type Chain, chainEnvelope } from "../src/trajectory/chain.ts";
import { worldRef } from "../src/domain/worldRef.ts";
import { Contract } from "./fixtures/cep/contract/contracts/typescript/src/index.ts";
import { bootHarnessApp, makeFakeHost, newSession, openApproval, runEvents, startTurn, waitFor, waitRun, type HarnessClient } from "./harness-helpers.ts";
import { withTempHome } from "./helpers.ts";

// A person may keep commands out of their history by name. Here every one is wanted.
delete process.env.HISTIGNORE;
// Whoever runs this may use a shell that does not report. That case has a test of its own.
process.env.SHELL = Bun.which("bash")!;
type Any = any;
const go = (client: HarnessClient, name: string, input: object = {}) => client.invoke(name, input as never) as Promise<Any>;
const force = (client: HarnessClient, more: object = {}) => go(client, "assurance.change", { change: { kind: "install", packId: "governed-agents", version: "1.0.0", scope: { kind: "organization", ref: "*" }, mode: "enforce", mandatory: true, off: ["contained-execution", "bounded-spending"], ...more } });
const part = (c: Chain, name: string) => c.links.find((l) => l.part === name)!;
async function outside(work: (x: { app: AppServer; client: HarnessClient; sessionId: string; workspaceId: string; turn: (words: string) => Promise<string> }) => Promise<void>): Promise<void> {
  const host = await makeFakeHost();
  await withTempHome(async (home) => {
    const { app, client } = await bootHarnessApp(home, host);
    try {
      const { sessionId, workspaceId } = await newSession(app, client, host.workspace);
      await go(client, "session.harness.bind", { sessionId, harnessId: "claude", permissionMode: "ask" });
      await work({ app, client, sessionId, workspaceId, turn: (words) => startTurn(client, sessionId, workspaceId, words) });
    } finally { await app.stop(); }
  });
}

test("J-ASSURANCE-GOVERN: an outside agent that asks first hears no from a rule, and nobody is asked about it", async () => {
  await outside(async ({ app, client, sessionId, turn }) => {
    await force(client);
    const runId = await turn("ask, then edit the rules"), run = await waitRun(app, runId), events = await runEvents(app, runId);
    expect(run.status).toBe("completed"); expect(events.map((e) => e.eventType)).not.toContain("tool.approval.requested");
    const failed = events.filter((e) => e.eventType === "tool.call.failed"); expect(failed).toHaveLength(1);
    expect((failed[0]!.payload as Any).error).toStartWith("Refused by a rule in force: The files that hold rules");
    expect((events.find((e) => e.eventType === "message.completed")!.payload as Any).text).toMatch(/A rule in force refused a step: The files that hold rules.*not editing/s);
    expect((await go(client, "assurance.overview")).decisions[0]).toMatchObject({ outcome: "refused", action: "tool.edit", sessionId, findings: [{ rule: "authority-stays-put.edit" }] });
    // What the rules allow still goes to the person, as before.
    const next = await turn("ask, then edit hello.txt"), question = await openApproval(app, next);
    await app.runtime.service.resolveContinuation(LOCAL_OPERATOR, { continuationId: question.id, action: "resume", input: { approved: true }, idempotencyKey: randomUUID() });
    expect((await waitRun(app, next)).status).toBe("completed");
    const { chain } = await go(client, "trajectory.read", { id: `session:${sessionId}` }) as { chain: Chain };
    expect(part(chain, "rules")).toMatchObject({ state: "holds", words: "2 steps were put to the rules, and one was refused." });
    expect(chain.by).toEqual([{ name: "Claude Code", how: "outside agent", steps: 2 }]);
  });
}, 60_000);

test("J-ASSURANCE-GOVERN: a step that a person says no to is not shown as done", async () => {
  await outside(async ({ app, client, sessionId, turn }) => {
    const runId = await turn("ask, then edit hello.txt"), question = await openApproval(app, runId);
    await app.runtime.service.resolveContinuation(LOCAL_OPERATOR, { continuationId: question.id, action: "resume", input: { approved: false }, idempotencyKey: randomUUID() });
    await waitRun(app, runId);
    const { things } = (await go(client, "trajectory.read", { id: `session:${sessionId}` })).trajectory as { things: Any[] };
    const steps = things.filter((x) => x.kind === "tool");
    expect(steps).toHaveLength(1); expect(steps[0].facts).toContainEqual(["Not done", "Refused"]);
  });
}, 60_000);

test("J-ASSURANCE-GOVERN: an outside agent that goes ahead against a rule is stopped, and that is not shown as allowed", async () => {
  await outside(async ({ app, client, sessionId, turn }) => {
    // Without rules nothing changes, and the chain says that nothing judged the step.
    expect((await waitRun(app, await turn("edit hello.txt"))).status).toBe("completed");
    const before = (await go(client, "trajectory.read", { id: `session:${sessionId}` })).chain as Chain;
    expect(part(before, "rules")).toMatchObject({ state: "open", words: "No rules were in force, so nothing judged what was done." });
    await force(client);
    const run = await waitRun(app, await turn("edit the rules"));
    expect(run.status).toBe("failed"); expect(JSON.stringify(run.error)).toContain("without asking first, so it was stopped");
    expect((await go(client, "assurance.overview")).decisions[0]).toMatchObject({ outcome: "broken" });
    const { trajectory: t } = await go(client, "trajectory.read", { id: `session:${sessionId}` }) as { trajectory: Trajectory }, { chain } = await go(client, "trajectory.read", { id: `session:${sessionId}` }) as { chain: Chain };
    expect(t.things.find((x) => x.title === "Went ahead against a rule")).toMatchObject({ state: "failed", kind: "decision" });
    expect(chain).toMatchObject({ state: "broken", stops: "rules" }); expect(part(chain, "rules").words).toBe("1 step went ahead against a rule.");
  });
}, 60_000);

test("J-TERMINAL-session, J-CHAIN-FOLLOW: what a person types is on record without output or secrets, judged and not held up", async () => {
  await outside(async ({ app, client, sessionId, workspaceId }) => {
    await force(client);
    const open = await go(client, "terminal.open", { workspaceId }), id = open.sessionId as string;
    const live = async () => (await go(client, "terminal.state")).terminals.find((t: Any) => t.sessionId === id);
    await waitFor(async () => ((await live()).reports ? true : undefined), 20_000);
    await go(client, "terminal.note", { sessionId: id, serves: { kind: "session", id: sessionId } });
    const socket = new WebSocket(`${app.url.replace("http://", "ws://")}/terminal/stream?session=${id}`);
    await new Promise((done) => socket.addEventListener("open", done)); const attached = new Promise((done) => socket.addEventListener("message", (e) => { if (typeof e.data === "string" && e.data.includes('"attached"')) done(true); }));
    socket.send(JSON.stringify({ type: "auth", token: app.operatorSessionToken }));
    await attached;
    const rows = async () => (await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workbench" })).rows.filter((r) => r.key.startsWith(`terminal-command/${id}/`)).map((r) => r.value as Any).sort((a, b) => a.seq - b.seq);
    const type = async (line: string, n: number) => { socket.send(JSON.stringify({ type: "input", data: `${line}\r` })); return waitFor(async () => { const all = await rows(); return all.length >= n ? all : undefined; }, 20_000); };
    await type("printf 'PRINTED-%s' only", 1); await type("export MY_TOKEN=hunter2hunter2", 2); await type(" echo quiet", 3); await type("grep zzz hello.txt", 4);
    await type("test ! -e authority/active-policy.json", 5); await type("false && claude", 6);
    // A pause leaves no trace of what is typed, and one of itself.
    await go(client, "terminal.note", { sessionId: id, recording: false });
    socket.send(JSON.stringify({ type: "input", data: "echo UNSEEN\r" })); await Bun.sleep(600);
    await go(client, "terminal.note", { sessionId: id, recording: true });
    const all = await type("true", 7);
    expect(all.map((c) => [c.text, c.exitCode, c.cwd])).toEqual([["printf 'PRINTED-%s' only", 0, "."], ["export MY_TOKEN=[hidden]", 0, "."], [undefined, 0, "."], ["grep zzz hello.txt", 1, "."], ["test ! -e authority/active-policy.json", 0, "."], ["false && claude", 1, "."], ["true", 0, "."]]);
    const kept = JSON.stringify((await app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workbench" })).rows);
    for (const never of ["PRINTED-only", "hunter2", "UNSEEN", "echo quiet"]) expect(kept).not.toContain(never);
    const noted = await waitFor(async () => (await go(client, "assurance.overview")).decisions.find((d: Any) => d.action === "terminal.command"), 20_000);
    expect(noted).toMatchObject({ outcome: "noted", findings: [{ rule: "authority-stays-put.terminal" }] });
    const { trajectory: t } = await go(client, "trajectory.read", { id: `session:${sessionId}` }) as { trajectory: Trajectory };
    const mine = t.things.filter((x) => x.id.includes(":terminal:") && x.kind !== "run");
    expect(mine).toHaveLength(7); expect(new Set(mine.map((x) => x.actor))).toEqual(new Set(["person:operator"])); expect(mine.find((x) => x.sent === undefined)!.title).toBe("A command that was left out of the record");
    expect(t.gaps.map((g) => g.words)).toContain("Recording was paused for a while in this terminal.");
    const { chain } = await go(client, "trajectory.read", { id: `session:${sessionId}` }) as { chain: Chain };
    expect(part(chain, "work").missing).toContain("false && claude: What Claude Code did after it was started by hand");
    expect(chain.by).toContainEqual({ name: "You", how: "person", steps: 7 });
    const own = await go(client, "trajectory.read", { id: `terminal:${id}` }); expect(own.trajectory.things.filter((x: Any) => x.kind === "tool" || x.kind === "check")).toHaveLength(7);
    const { chains } = await go(client, "trajectory.chains"); expect(chains.map((c: Chain) => c.id)).toEqual(expect.arrayContaining([`session:${sessionId}`, `terminal:${id}`]));
    socket.close(); await go(client, "terminal.close", { sessionId: id });
  });
}, 90_000);

test("J-CHAIN-FOLLOW: every part says what it rests on, and a later change shows further down", () => {
  const step = (id: string, more: object = {}) => ({ id, kind: "tool", title: id, state: "done", start: 1, end: 2, actor: "a", facts: [["Tool", "edit"], ["Rules", "Asked. None stands against it"]], ...more });
  const make = (over: Any = {}): Trajectory => ({
    schema: 1, id: "assignment:1", title: "Total", state: "done", through: 9, gaps: [], actors: [{ id: "a", name: "Builder", kind: "expert" }], terms: { objective: "Add a total", acceptance: ["The total is right"], models: [] },
    things: [{ id: "purpose", kind: "purpose", title: "Add a total" }, { id: "requirement:1:0", kind: "requirement", title: "The total is right" }, { id: "run", kind: "run", title: "Run", state: "done", start: 1, end: 2 }, step("s"), { id: "e", kind: "evidence", title: "Tests passed", state: "done", start: 2 }],
    links: [{ id: "l", from: "e", to: "requirement:1:0", kind: "supports", basis: "observed" }], ...over,
  }) as Trajectory;
  const t = make(), fresh = chainOf(t);
  expect(fresh.links.map((l) => l.state)).toEqual(["holds", "holds", "holds", "holds", "open"]); expect(fresh).toMatchObject({ state: "open", stops: "kept" });
  const kept = [{ id: "k", title: "How to add a total", chain: evidenceDigest(fresh) }], whole = chainOf(t, kept);
  expect(whole).toMatchObject({ state: "holds", words: "Every part holds, from the goal to what was kept." }); expect(whole.stops).toBeUndefined();
  // The same records give the same fingerprints. A changed step changes its own part and everything after, not what came before.
  expect(chainOf(make(), kept).links.map((l) => l.digest)).toEqual(whole.links.map((l) => l.digest));
  const moved = chainOf(make({ things: t.things.map((x) => (x.id === "s" ? { ...x, got: "something else" } : x)) }), kept);
  expect(moved.links.map((l, i) => l.digest === whole.links[i]!.digest)).toEqual([true, true, false, false, false]);
  expect(part(moved, "kept")).toMatchObject({ state: "broken", missing: ["How to add a total"] });
  // An answer against it counts, and so do a step nobody judged and a hole in the record.
  expect(chainOf(make({ links: [...t.links, { id: "n", from: "s", to: "requirement:1:0", kind: "contradicts", basis: "observed" }] })).stops).toBe("evidence");
  expect(part(chainOf(make({ things: [...t.things, step("s2", { facts: [["Tool", "bash"]] })] })), "rules")).toMatchObject({ state: "open", missing: ["s2"] });
  expect(part(chainOf(make({ gaps: [{ id: "run:end", words: "The end of this run was not recorded." }] })), "work").state).toBe("open");
  expect(part(chainOf(make({ gaps: [{ id: "run:usage", words: "The model did not report how many tokens it used." }] })), "work").state).toBe("holds");
  expect(part(chainOf(make({ terms: { ...t.terms, acceptance: [] }, things: t.things.filter((x) => x.kind !== "requirement") })), "goal").state).toBe("open");
  // What an agent asked of another does not stand in for what the person asked for.
  const lent = { things: t.things.map((x) => (x.kind === "requirement" ? { ...x, id: "requirement:11:0" } : x)), links: [{ ...t.links[0]!, to: "requirement:11:0" }] };
  expect(part(chainOf(make(lent)), "evidence").state).toBe("open");
  // Something kept while a part is open is not on firm ground, and a hole that shows later is noticed.
  const open = make({ gaps: [{ id: "run:end", words: "The end of this run was not recorded." }] });
  expect(part(chainOf(open, [{ id: "k", title: "K", chain: evidenceDigest(chainOf(open)) }]), "kept")).toMatchObject({ state: "open", words: "1 thing was kept, while an earlier part is still open." });
  expect(part(chainOf(open, kept), "kept").state).toBe("broken");
  // A yes that was needed has to be on record. A rule's remark on a typed command stays until a person has accepted the work.
  const said = (outcome: string, tool = "bash", extra: Any[] = []) => make({ things: [...t.things, step("s3", { facts: [["Tool", tool]] }), { id: "d", kind: "decision", title: "Rule", state: "done", open: { kind: "assurance", ref: "d" }, facts: [["Outcome", outcome]] }, ...extra], links: [...t.links, { id: "z", from: "d", to: "s3", kind: "decided", basis: "observed" }] });
  expect(part(chainOf(said("asked")), "rules")).toMatchObject({ state: "open", missing: ["s3"] });
  expect(part(chainOf(said("allowed-by-person")), "rules").state).toBe("holds");
  expect(part(chainOf(said("noted")), "rules").state).toBe("holds");
  expect(part(chainOf(said("noted", "terminal")), "rules").state).toBe("open");
  expect(part(chainOf(said("noted", "terminal", [{ id: "decision:acceptance:1", kind: "decision", title: "Accepted", state: "done" }])), "rules").state).toBe("holds");
  // A settlement is not a person's acceptance and does not stand in for it.
  expect(part(chainOf(said("noted", "terminal", [{ id: "settlement:1", kind: "settlement", title: "Accepted", state: "done" }])), "rules").state).toBe("open");
  // Accepting a part of the work does not close what is open about the whole.
  expect(part(chainOf(said("noted", "terminal", [{ id: "settlement:2", kind: "settlement", title: "Accepted", state: "done" }])), "rules").state).toBe("open");
  // A step whose end nobody knows, a pause and a run that is missing leave the work open.
  expect(part(chainOf(make({ things: t.things.map((x) => (x.id === "s" ? { ...x, state: "unknown" } : x)) })), "work").state).toBe("open");
  for (const id of ["run:terminal:1:pause:x", "assignment:1:2", "assignment:1:effect:k", "run:own", "task:9"]) expect(part(chainOf(make({ gaps: [{ id, words: "Missing." }] })), "work").state).toBe("open");
});

test("J-ASSURANCE-GOVERN: not asking where a person has to say yes stops an outside agent too", async () => {
  await outside(async ({ app, client, turn }) => {
    await force(client, { mode: "approval" });
    const run = await waitRun(app, await turn("edit the rules"));
    expect(run.status).toBe("failed"); expect(JSON.stringify(run.error)).toContain("without asking first, so it was stopped");
    // Nobody can pass for a person at a terminal, or say of itself that it is in a sandbox.
    await expect(go(client, "assurance.gate", { tool: "terminal", args: { command: "ls" } })).rejects.toThrow();
  });
}, 60_000);

test("J-ASSURANCE-GOVERN: a change set that needs a person's yes waits for it", async () => {
  const patch = { kind: "patch", patchId: "p", patchDigest: "d", baseDigest: "b", files: [{ path: "a.ts" }, { path: "b.ts" }], leftOut: [] } as never;
  const run = async (approved: boolean) => {
    const did: string[] = [];
    const ctx = {
      actor: { id: "wb", kind: "agent" }, emit: async (type: string, p: Any) => { did.push(type === "authority.decision.recorded" ? `rule ${p.outcome}` : type); },
      invoke: async (name: string, input: Any) => { did.push(name); return name === "assurance.gate" ? { verdict: { outcome: input.approved ? "allow" : "ask", words: "A person has to see this.", findings: [], at: "", facts: [], packs: [] } } : { files: [], applied: [] }; },
      waitFor: async () => { did.push("waited"); return { approved }; },
    };
    const words = await settlePatch(ctx as never, { sessionId: "s", workspaceId: "w", agent: "Claude Code" }, patch).catch((e: Error) => e.message);
    return { did, words };
  };
  const no = await run(false); expect(no.words).toContain("You said no. Your files are unchanged."); expect(no.did).not.toContain("harness.patch.apply"); expect(no.did).toContain("rule asked");
  const yes = await run(true); expect(yes.did.indexOf("waited")).toBeLessThan(yes.did.indexOf("harness.patch.apply")); expect(yes.did).toContain("rule allowed-by-person");
});

test("J-CHAIN-CONTRACT: the chain is the one that CEP defines, and CEP's own checker says so", async () => {
  // The checker and its examples are copied from the CEP repository. Nobody edits them here.
  const root = join(import.meta.dir, "fixtures/cep/contract"), pinned = (await readFile(join(root, "DIGESTS"), "utf8")).trim().split("\n");
  for (const row of pinned) { const [sum, path] = row.split(/\s+/) as [string, string]; expect(createHash("sha256").update(await readFile(join(root, path))).digest("hex")).toBe(sum); }
  const cep = new Contract(), problems = (e: unknown): string[] => [...cep.validate("semantic_trace", e), ...cep.verifySemantics("semantic_trace", e)];
  const terms = { by: "person:one", at: "2026-12-25T12:00:00.000Z" }, world = worldRef(), run = { id: "run:1", kind: "run", title: "Run", state: "done", start: 1, end: 9 };
  const step = (id: string, more: object = {}) => ({ id, kind: "tool", title: id, inside: "run:1", state: "done", start: 1, end: 2, facts: [["Tool", "edit"], ["Rules", "Asked. None stands against it"]], ...more });
  const make = (things: object[], more: object = {}) => ({
    schema: 1, id: "assignment:1", title: "Total", state: "done", through: 9, gaps: [], actors: [], terms: { objective: "Add a total", acceptance: ["The total is right"], models: [] },
    things: [{ id: "requirement:1:0", kind: "requirement", title: "The total is right" }, ...things, { id: "e", kind: "evidence", title: "Tests passed", state: "done", start: 2 }], links: [{ id: "l", from: "e", to: "requirement:1:0", kind: "supports", basis: "observed" }], ...more,
  }) as unknown as Trajectory;
  const whole = make([run, step("s")]), kept = [{ id: "k", title: "How", chain: evidenceDigest(chainOf(whole)) }];
  const held = chainOf(whole, kept); expect(held.state).toBe("holds"); expect(problems(chainEnvelope(held, world, terms))).toEqual([]);
  // Taken back while something waited: what was done stays done, what waited does not happen, and nothing says that it holds.
  const lost = chainOf(make([{ ...run, state: "stopped", facts: [["Access", "Withdrawn"]] }, step("s"), step("tool:1:c2", { state: "stopped", end: undefined }), { id: "d", kind: "decision", title: "Asks", state: "waiting", inside: "run:1", facts: [["Call", "c2"]] }], { state: "stopped" }), kept);
  expect(lost.effects.map((e) => e.state)).toEqual(["committed", "void"]); expect(lost.authorities).toEqual([{ authority_ref: "access:run:1", held_by: "cognate-workbench", state: "revoked", ended_at: new Date(9).toISOString() }]);
  expect(lost.state).toBe("broken"); expect(problems(chainEnvelope(lost, world, terms))).toEqual([]);
  // One that nobody can say the end of is said to be that, and the work stays open.
  const odd = chainOf(make([run, step("s", { state: "stopped", end: undefined })])); expect(odd.effects[0]!.state).toBe("unknown"); expect(odd.stops).toBe("work"); expect(problems(chainEnvelope(odd, world, terms))).toEqual([]);
  // A refused step did not happen, and one that ended badly did.
  const both = chainOf(make([run, step("a", { state: "failed", facts: [["Tool", "bash"], ["Not done", "Refused"]] }), step("b", { state: "failed", facts: [["Tool", "bash"], ["Exit code", "1"]] })])); expect(both.effects.map((e) => e.state)).toEqual(["void", "committed"]);
  // One that went ahead although it was refused did happen.
  const anyway = chainOf(make([run, step("s", { facts: [["Tool", "bash"], ["Not done", "Refused"]] })])); expect(anyway.effects[0]!.state).toBe("committed");
  // Where somebody keeps their files does not leave with it.
  const far = JSON.stringify(chainEnvelope(chainOf(make([run, step("s", { title: `cat ${homedir()}/private.txt`, state: "stopped", end: undefined })])), world, terms)); expect(far).toContain("~/private.txt"); expect(far).not.toContain(homedir());
  // Changing what an exported chain says is noticed.
  const bent = structuredClone(chainEnvelope(held, world, terms)) as Any; bent.extensions["godspeed.work_chain"].stages[1].words = "x"; expect(problems(bent).join()).toContain("digest does not cover");
  // Secrets are not in it, and a fingerprint is of the text without them.
  const secret = chainOf(make([run, step("s", { note: "API_KEY=hunter2hunter2" })])), hidden = chainOf(make([run, step("s", { note: "API_KEY=[hidden]" })])); expect(secret.links.map((l) => l.digest)).toEqual(hidden.links.map((l) => l.digest));
});
