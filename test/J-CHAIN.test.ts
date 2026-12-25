// J-CHAIN-FOLLOW, J-ASSURANCE-GOVERN, J-TERMINAL-session: outside agents and a person's own commands stand under the same
// rules and in the same records as Workbench's agents, and one piece of work can be followed from its goal to what was kept.
import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import type { Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";
import { LOCAL_OPERATOR, type AppServer } from "../src/server.ts";
import { chainOf, evidenceDigest, type Chain } from "../src/trajectory/chain.ts";
import { bootHarnessApp, makeFakeHost, newSession, openApproval, runEvents, startTurn, waitFor, waitRun, type HarnessClient } from "./harness-helpers.ts";
import { withTempHome } from "./helpers.ts";

// A person may keep commands out of their history by name. Here every one is wanted.
delete process.env.HISTIGNORE;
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
    things: [{ id: "purpose", kind: "purpose", title: "Add a total" }, { id: "r", kind: "requirement", title: "The total is right" }, { id: "run", kind: "run", title: "Run", state: "done", start: 1, end: 2 }, step("s"), { id: "e", kind: "evidence", title: "Tests passed", state: "done", start: 2 }],
    links: [{ id: "l", from: "e", to: "r", kind: "supports", basis: "observed" }], ...over,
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
  expect(chainOf(make({ links: [...t.links, { id: "n", from: "s", to: "r", kind: "contradicts", basis: "observed" }] })).stops).toBe("evidence");
  expect(part(chainOf(make({ things: [...t.things, step("s2", { facts: [["Tool", "bash"]] })] })), "rules")).toMatchObject({ state: "open", missing: ["s2"] });
  expect(part(chainOf(make({ gaps: [{ id: "run:end", words: "The end of this run was not recorded." }] })), "work").state).toBe("open");
  expect(part(chainOf(make({ gaps: [{ id: "run:usage", words: "The model did not report how many tokens it used." }] })), "work").state).toBe("holds");
  expect(part(chainOf(make({ terms: { ...t.terms, acceptance: [] }, things: t.things.filter((x) => x.kind !== "requirement") })), "goal").state).toBe("open");
});
