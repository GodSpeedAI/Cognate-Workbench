// J-REVOKE: authority that is taken back takes with it what depended on it, also what began before: what could be seen
// through it, and what was still going to happen because of it.
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport } from "@godspeedai/cognate-protocol-connect-bun";
import { LiveConnections } from "../src/auth/live.ts";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { invoke, route, waitForAssignment, withExpertApp } from "./expert-helpers.ts";
import { bootHarnessApp, makeFakeHost, newSession, openApproval, runEvents, startTurn, waitFor, waitRun } from "./harness-helpers.ts";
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
      expect(last.ended).toMatchObject({ terminals: 1 }); expect(last.ended.runs).toBeGreaterThanOrEqual(1);
      expect((await waitRun(app, run)).status).toBe("cancelled");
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
    expect(await live.recheck()).toBe(1);
    const source = new ReadableStream<Uint8Array>({ start(to) { push = (s) => to.enqueue(new TextEncoder().encode(s)); } });
    const read = live.guard(new Response(source, { headers: { "content-type": "application/connect+json" } }), async () => ok).body!.getReader();
    push("a"); expect(new TextDecoder().decode((await read.read()).value)).toBe("a");
    ok = false; push("b"); expect((await read.read()).done).toBe(true);
    expect(await live.recheck()).toBe(1); expect(ended).toBe(2);
    const plain = new Response("x", { headers: { "content-type": "application/json" } }); expect(live.guard(plain, async () => ok)).toBe(plain);
  } finally { live.stop(); }
});
