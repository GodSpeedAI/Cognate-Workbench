// J-REVOKE: authority that is taken back takes with it what depended on it, also what began before: what could be seen
// through it, and what was still going to happen because of it.
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, setSystemTime } from "bun:test";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport } from "@godspeedai/cognate-protocol-connect-bun";
import { accessWithdrawn, ageExpiredSessions, ensureIdentity, issueSession, revokeSession, withdrawalPending } from "../src/auth/identity.ts";
import { LiveConnections, WITHDRAWN } from "../src/auth/live.ts";
import { stopAssignmentRun } from "../src/experts/stopRun.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { TerminalService } from "../src/terminal/service.ts";
import { terminalWsController } from "../src/terminal/wsController.ts";
import { invoke, route, waitForAssignment, withExpertApp } from "./expert-helpers.ts";
import { bootHarnessApp, makeFakeHost, newSession, openApproval, runEvents, startTurn, waitFor, waitRun } from "./harness-helpers.ts";
import { Contract } from "./fixtures/cep/contract/contracts/typescript/src/index.ts";
import { withTempHome } from "./helpers.ts";

type Any = any;
const force = (client: Any) => client.invoke("assurance.change", { change: { kind: "install", packId: "governed-agents", version: "1.0.0", scope: { kind: "organization", ref: "*" }, mode: "enforce", mandatory: true, off: ["contained-execution", "bounded-spending"] } });

test("J-REVOKE: a stream that was open, a question that waited and a terminal end with the access behind them", async () => {
  const host = await makeFakeHost();
  await withTempHome(async (home) => {
    const { app, client } = await bootHarnessApp(home, host);
    try {
      const { sessionId, workspaceId } = await newSession(app, client, host.workspace);
      await client.invoke("session.harness.bind", { sessionId, harnessId: "claude", permissionMode: "ask" } as never);
      const issue = async () => await client.invoke("identity.session.issue", { tenant: LOCAL_OPERATOR.tenant, actorId: LOCAL_OPERATOR.actor.id } as never) as Any;
      const first = await issue(), through = (token: string) => createRemoteRuntimeService(connectTransport(app.url), () => token);
      await client.invoke("terminal.open", { workspaceId } as never);
      const run = await startTurn(client, sessionId, workspaceId, "ask, then edit hello.txt"), question = await openApproval(app, run);
      // The stream is let in once, and carries what happens from then on.
      const seen: string[] = []; let ended = "";
      void (async () => { for await (const e of through(first.token).events(LOCAL_OPERATOR, { follow: true } as never)) seen.push(e.eventType); })().then(() => { ended = "closed"; }, (e: Error) => { ended = e.message || "failed"; });
      await waitFor(() => (seen.length ? true : undefined));
      // Another way in is still there, so only what came through this one ends.
      expect(await client.invoke("identity.session.revoke", { sessionId: first.sessionId } as never)).toMatchObject({ status: "revoked", ended: { runs: 0, terminals: 0 } });
      await waitFor(() => (ended ? true : undefined));
      const had = seen.length; await client.invoke("session.create", { workspaceId, requestId: randomUUID() } as never); await Bun.sleep(150); expect(seen).toHaveLength(had);
      expect((await app.runtime.service.getRun(LOCAL_OPERATOR, { runId: run })).status).toBe("waiting");
      // With the last one gone, nobody stands behind the work any more.
      const { sessions } = await client.invoke("identity.inspect", {} as never) as Any; let last: Any;
      for (const s of sessions.filter((x: Any) => x.status === "active")) last = await client.invoke("identity.session.revoke", { sessionId: s.sid } as never);
      expect(last.ended).toMatchObject({ terminals: 1 });
      await waitFor(async () => { for await (const e of app.runtime.service.events(LOCAL_OPERATOR, {})) if (e.eventType === "workbench.terminal.closed") return true; return undefined; }); expect(last.ended.runs).toBeGreaterThanOrEqual(1);
      expect((await waitRun(app, run)).status).toBe("cancelled");
      // Its trajectory says so too: what waited is void, and the file for others keeps to the shared contract.
      const { chain } = await client.invoke("trajectory.read", { id: `session:${sessionId}` } as never) as Any;
      expect(chain.authorities.find((x: Any) => x.authority_ref === `access:run:${run}`)).toMatchObject({ state: "revoked" }); expect(chain.effects.filter((x: Any) => x.state === "pending")).toEqual([]);
      const file = await client.invoke("trajectory.export", { id: `session:${sessionId}`, format: "chain" } as never) as Any, made = JSON.parse(Buffer.from(file.base64, "base64").toString()), cep = new Contract();
      expect([...cep.validate("semantic_trace", made), ...cep.verifySemantics("semantic_trace", made)]).toEqual([]);
      // A late yes changes nothing any more.
      await app.runtime.service.resolveContinuation(LOCAL_OPERATOR, { continuationId: question.id, action: "resume", input: { approved: true }, idempotencyKey: randomUUID() }).catch(() => undefined);
      await Bun.sleep(100); expect((await runEvents(app, run)).map((e) => e.eventType)).not.toContain("tool.call.completed");
    } finally { await app.stop(); }
  });
}, 60_000);

test("J-REVOKE: a yes given after a rule was put in force does not go past that rule", async () => {
  const host = await makeFakeHost();
  await withTempHome(async (home) => {
    const { app, client } = await bootHarnessApp(home, host);
    try {
      const { sessionId, workspaceId } = await newSession(app, client, host.workspace);
      await client.invoke("session.harness.bind", { sessionId, harnessId: "claude", permissionMode: "ask" } as never);
      const run = await startTurn(client, sessionId, workspaceId, "ask, then edit the rules"), question = await openApproval(app, run);
      await force(client);
      await app.runtime.service.resolveContinuation(LOCAL_OPERATOR, { continuationId: question.id, action: "resume", input: { approved: true }, idempotencyKey: randomUUID() });
      await waitRun(app, run);
      const decided = (await runEvents(app, run)).filter((e) => e.eventType === "authority.decision.recorded").map((e) => (e.payload as Any).outcome);
      expect(decided).toEqual(["refused"]); expect((await runEvents(app, run)).map((e) => e.eventType)).not.toContain("tool.call.completed");
    } finally { await app.stop(); }
  });
}, 60_000);

test("J-REVOKE: a tool taken from an expert is gone for work that is already under way, also one that only reads", async () => {
  let take = async (): Promise<void> => undefined, turns = 0;
  await withExpertApp(async (r) => {
    turns++;
    if (turns === 1) { await take(); return { message: { role: "assistant", content: "I will look." }, toolCalls: [{ id: "look", name: "read", arguments: { file_path: "private.txt" } }], finishReason: "tool_calls", model: r.model } as Any; }
    return { message: { role: "assistant", content: "Done without it." }, toolCalls: [], finishReason: "stop", model: r.model } as Any;
  }, async (app) => {
    const { root } = ((await app.app.runtime.service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows.find((x) => x.key === `record/${app.workspaceId}`)!.value) as Any;
    await writeFile(join(root, "private.txt"), "only while allowed");
    const e = (await app.state()).experts.builder!, save = (tools: string[]) => invoke(app, "expert.save", { expertId: "builder", name: e.name, specialization: e.definition.specialization, instructions: e.definition.instructions, tools, route: route("m") });
    await save(["read"]); take = async () => { await save([]); };
    const { assignmentId } = await invoke(app, "expert.converse", { expertId: "builder", workspaceId: app.workspaceId, message: "Look at it", requestId: "r" }) as Any;
    const a = await waitForAssignment(app, assignmentId, (x) => !!x.handoff), told = JSON.stringify(app.providerCalls.at(-1)!.messages);
    expect(turns).toBeGreaterThanOrEqual(2); expect(told).toContain("was taken away from you"); expect(told).not.toContain("only while allowed");
    // What it was given at the start stays on record as it was.
    expect(a.execution.tools).toContain("read");
  });
}, 60_000);

test("J-REVOKE: a connection whose access cannot be confirmed ends, and a stream passes nothing on from then", async () => {
  const live = new LiveConnections(60_000); let ok = true, ended = 0, push = (_: string): void => undefined;
  try {
    live.hold(async () => ok, () => { ended++; }); live.hold(async () => { throw new Error("the ledger is away"); }, () => { ended++; });
    // The second is refused as soon as it is held, without waiting for the next look.
    await Bun.sleep(5); expect(ended).toBe(1); expect(await live.recheck()).toBe(0);
    const source = new ReadableStream<Uint8Array>({ start(to) { push = (s) => to.enqueue(new TextEncoder().encode(s)); } });
    const read = live.guard(new Response(source, { headers: { "content-type": "application/connect+json" } }), async () => ok).body!.getReader();
    push("a"); expect(new TextDecoder().decode((await read.read()).value)).toBe("a");
    ok = false; push("b"); expect((await read.read()).done).toBe(true);
    expect(await live.recheck()).toBe(1); expect(ended).toBe(2);
    const plain = new Response("x", { headers: { "content-type": "application/json" } }); expect(live.guard(plain, async () => ok)).toBe(plain);
  } finally { live.stop(); }
});

test("J-REVOKE: work given to experts ends too, begun or not, and nothing new starts until somebody is back", async () => {
  let go = (): void => undefined; const gate = new Promise<void>((r) => { go = r; });
  await withExpertApp(async (r) => { await gate; return { message: { role: "assistant", content: "Done." }, toolCalls: [], finishReason: "stop", model: r.model } as Any; }, async (app) => {
    try {
      const e = (await app.state()).experts.builder!; await invoke(app, "expert.save", { expertId: "builder", name: e.name, specialization: e.definition.specialization, instructions: e.definition.instructions, tools: ["read"], route: route("m") });
      const give = async (n: string, conversationId?: string) => (await invoke(app, "expert.converse", { expertId: "builder", workspaceId: app.workspaceId, message: `Work ${n}`, requestId: n, ...(conversationId ? { conversationId } : {}) })) as Any;
      const first = await give("one"); await waitForAssignment(app, first.assignmentId, (a) => a.runId !== null);
      const second = await give("two", first.conversationId); expect((await app.state()).assignments[second.assignmentId]!.status).toBe("queued");
      const system = { tenant: LOCAL_OPERATOR.tenant, actor: { id: "system", kind: "system" as const } }, service = app.app.runtime.service, gone = () => accessWithdrawn(service, system, LOCAL_OPERATOR);
      expect(await gone()).toBe(false);
      const { scheduleId } = await invoke(app, "schedule.save", { requestId: "daily", target: { kind: "expert", id: "builder" }, workspaceId: app.workspaceId, objective: "Say how it stands", recurrence: { kind: "daily", time: "09:00", timezone: "Europe/Berlin" }, misfire: "coalesce" }) as Any;
      const lifecycle = async () => ((await invoke(app, "schedule.list", {})) as Any).schedules.find((x: Any) => (x.id ?? x.scheduleId) === scheduleId).lifecycle; expect(await lifecycle()).toBe("active");
      // Somebody else in the same place goes: the operator's work is not theirs, so it goes on.
      const guest = await ensureIdentity(service, system, { tenant: LOCAL_OPERATOR.tenant, actorId: "guest", label: "A guest" }), visit = await issueSession(service, system, { identityId: guest.id, ttlMs: 60_000, cause: "test" });
      expect(((await invoke(app, "identity.session.revoke", { sessionId: visit.session.sid })) as Any).ended).toMatchObject({ work: 0, schedules: 0 }); expect((await app.state()).assignments[first.assignmentId]!.status).toBe("running");
      const { sessions } = await invoke(app, "identity.inspect", {}) as Any; let last: Any;
      for (const s of sessions.filter((x: Any) => x.status === "active")) last = await invoke(app, "identity.session.revoke", { sessionId: s.sid });
      expect(last.ended).toMatchObject({ work: 2, schedules: 1 }); expect(await gone()).toBe(true);
      const now = await app.state(); expect([first, second].map((x) => now.assignments[x.assignmentId]!.status)).toEqual(["cancelled", "cancelled"]);
      // The record says why, and not that a person cancelled it.
      const why: unknown[] = []; for await (const e of service.events(system, { runId: now.assignments[first.assignmentId]!.runId! })) if (e.eventType === "run.cancelled") why.push((e.payload as Any).reason);
      expect(why).toEqual([WITHDRAWN]);
      // It is kept with the work, for a run that could only be stopped later. An ordinary cancel keeps its own words.
      expect(now.assignments[first.assignmentId]).toMatchObject({ attempt: 1, withdrawnAttempt: 1 });
      const told: string[] = [], late1 = { getRun: async () => ({ status: "running" }), cancelRun: async (_: Any, r: Any) => { told.push(r.reason); } } as Any;
      await stopAssignmentRun(late1, system, { id: "a", attempt: 1, runId: "r", withdrawnAttempt: 1 }); await stopAssignmentRun(late1, system, { id: "a", attempt: 2, runId: "r", withdrawnAttempt: 1 });
      expect(told).toEqual([WITHDRAWN, "Assignment cancelled by the human operator"]);
      // Whatever still arrives waits, and goes on once there is access again.
      const late = await give("three"); await Bun.sleep(700); expect((await app.state()).assignments[late.assignmentId]).toMatchObject({ status: "queued", runId: null });
      await invoke(app, "identity.session.issue", { tenant: LOCAL_OPERATOR.tenant, actorId: LOCAL_OPERATOR.actor.id }); expect(await gone()).toBe(false);
      expect(await lifecycle()).toBe("paused"); // it does not begin again by itself
      go(); await waitForAssignment(app, late.assignmentId, (a) => !!a.handoff);
    } finally { go(); }
  });
}, 60_000);

test("J-REVOKE: a session that has run out does not hide that the last good one was taken back", async () => {
  await withExpertApp(async () => { throw new Error("nothing is asked of a model"); }, async (app) => {
    const system = { tenant: LOCAL_OPERATOR.tenant, actor: { id: "system", kind: "system" as const } }, service = app.app.runtime.service, { sessions } = await invoke(app, "identity.inspect", {}) as Any;
    const { id } = await ensureIdentity(service, system, { tenant: LOCAL_OPERATOR.tenant, actorId: LOCAL_OPERATOR.actor.id, label: "operator browser session" });
    await issueSession(service, system, { identityId: id, ttlMs: 60_000, cause: "test" });
    for (const s of sessions.filter((x: Any) => x.status === "active")) await revokeSession(service, system, s.sid, "taken back");
    expect(await accessWithdrawn(service, system, LOCAL_OPERATOR)).toBe(false);
    // A minute later the ledger still calls the short one active, but it lets nobody in.
    expect(await accessWithdrawn(service, system, LOCAL_OPERATOR, Date.now() + 61_000)).toBe(true);
  });
}, 60_000);

test("J-REVOKE: work whose access was taken back just before the server died does not go on after a restart", async () => {
  let go = (): void => undefined, free = false; const gate = new Promise<void>((r) => { go = r; });
  await withExpertApp(async (r) => { if (!free) await gate; return { message: { role: "assistant", content: "Done." }, toolCalls: [], finishReason: "stop", model: r.model } as Any; }, async (app) => {
    try {
      const e = (await app.state()).experts.builder!; await invoke(app, "expert.save", { expertId: "builder", name: e.name, specialization: e.definition.specialization, instructions: e.definition.instructions, tools: ["read"], route: route("m") });
      const give = async (n: string, conversationId?: string) => (await invoke(app, "expert.converse", { expertId: "builder", workspaceId: app.workspaceId, message: `Work ${n}`, requestId: n, ...(conversationId ? { conversationId } : {}) })) as Any;
      const first = await give("one"); await waitForAssignment(app, first.assignmentId, (a) => a.runId !== null); const second = await give("two", first.conversationId);
      // Only the ledger learns of it. What would have stopped the work never runs.
      const system = { tenant: LOCAL_OPERATOR.tenant, actor: { id: "system", kind: "system" as const } }, { sessions } = await invoke(app, "identity.inspect", {}) as Any;
      for (const s of sessions.filter((x: Any) => x.status === "active")) await revokeSession(app.app.runtime.service, system, s.sid, "taken back");
      expect((await app.state()).assignments[second.assignmentId]!.status).toBe("queued");
      // A start that gave new access and then died as well changes nothing about that.
      const { id } = await ensureIdentity(app.app.runtime.service, system, { tenant: LOCAL_OPERATOR.tenant, actorId: LOCAL_OPERATOR.actor.id, label: "operator browser session" });
      await issueSession(app.app.runtime.service, system, { identityId: id, cause: "a start that died" }); expect(await withdrawalPending(app.app.runtime.service, system, LOCAL_OPERATOR)).toBe(true);
      // Nor does time: a month switched off ages every session, and what was taken back is still to be carried out.
      setSystemTime(new Date(Date.now() + 31 * 86_400_000));
      try { expect(await ageExpiredSessions(app.app.runtime.service, system)).toBeGreaterThan(0); expect(await withdrawalPending(app.app.runtime.service, system, LOCAL_OPERATOR)).toBe(true); } finally { setSystemTime(); }
      free = true; await app.restart(); expect(await withdrawalPending(app.app.runtime.service, system, LOCAL_OPERATOR)).toBe(false);
      for (const x of [first, second]) await waitForAssignment(app, x.assignmentId, (a) => a.status === "cancelled");
      expect(app.providerCalls.filter((c) => JSON.stringify(c.messages).includes("Work two"))).toEqual([]);
      // The new access is good for new work.
      const next = await give("three"); await waitForAssignment(app, next.assignmentId, (a) => !!a.handoff);
    } finally { go(); }
  });
}, 60_000);

test("J-REVOKE: a terminal that was still opening ends as well, and is not counted before it has", async () => {
  let ready = (_: Any): void => undefined, ended = 0;
  const port = { spawn: () => new Promise((r) => { ready = r; }) }, service = new TerminalService({ ports: { local: port, wsl: port, ssh: port } as Any }), owner = { tenant: "t", actorId: "a" };
  try {
    const opening = service.open({ ...owner, owner, workspaceId: "w", worldId: "local", worldKind: "local", workspaceLabel: "w", argv: ["x"], cwd: "/", env: {}, cols: 80, rows: 24, worldFacts: {} } as Any).then(() => "open", (e: Error) => e.message);
    await Bun.sleep(5); const all = service.endAll(owner); expect(await Promise.race([all, Bun.sleep(20).then(() => "waits")])).toBe("waits");
    ready({ terminate: async () => { ended++; return { exitCode: null, reason: "terminated" }; }, resize() {}, input() {} });
    expect(await opening).toContain("access was withdrawn"); expect(ended).toBe(1); expect(await all).toBe(1); expect(service.list(owner)).toEqual([]);
  } finally { await service.dispose(); }
});

test("J-REVOKE: a connection is let in once, and one that closed meanwhile is not watched", async () => {
  let held = 0, let_in = (): void => undefined; const asked: string[] = [];
  const live = { hold: () => { held++; return () => { held--; }; } } as Any;
  const control = terminalWsController({ live, service: { attach: () => ({}) , detach() {} } as Any, authenticate: (t) => { asked.push(t); return new Promise((r) => { let_in = () => r(LOCAL_OPERATOR); }); } });
  const socket = () => ({ send() {}, close() {}, data: { authed: false, sessionId: "s" } as Any }), auth = JSON.stringify({ type: "auth", token: "x" });
  const a = socket(), one = control.message(a, auth), two = control.message(a, auth); let_in(); await Promise.all([one, two]); expect([asked.length, held]).toEqual([1, 1]); control.close(a); expect(held).toBe(0);
  const b = socket(), late = control.message(b, auth); control.close(b); let_in(); await late; expect(held).toBe(0); expect(b.data.authed).toBe(false);
});
