// ORCH-2: the team's revisions, with who held each role, are the same after a real process restart.
// NERV-1: with the production evaluator running (no injected clock, no test-built loop), each kind of trigger opens one case for the
// team that listens, and saying it again opens nothing.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { LOCAL_OPERATOR } from "../src/server.ts";
import type { Manifest } from "../src/institutions/types.ts";
import { type ExpertTestApp, withExpertApp } from "./expert-helpers.ts";
import { holds, step } from "./institution-fixtures.ts";
import { type Any, give, go, machine, machineHeld, office, quiet, start } from "./standing-helpers.ts";

async function server(home: string) {
  const script = `import { startServer } from "./src/server.ts";
    const srv = await startServer({ home: ${JSON.stringify(home)}, host: "127.0.0.1", port: 0, devAuth: true, enableScheduleEvaluation: false, executionPosture: "uncontained-local", externalAuthority: null, publicBasePath: null });
    console.log("READY " + srv.url);
    process.on("SIGTERM", async () => { await srv.stop(); process.exit(0); });`;
  const proc = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "inherit" });
  let out = "";
  for await (const part of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
    out += new TextDecoder().decode(part);
    const url = /READY (\S+)\n/.exec(out)?.[1];
    if (url) {
      const client = createClient({ service: createRemoteRuntimeService(connectTransport(url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
      return { proc, client, call: async (c: string, i: unknown) => (await client.invoke(c, i as never)) as unknown as Any, stop: async () => { await client.close(); proc.kill("SIGTERM"); await proc.exited; } };
    }
  }
  throw new Error(`the server did not start: ${out}`);
}

test("ORCH-2: both team revisions and their different holders survive a full process restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "orch2-revisions-"));
  let running: Awaited<ReturnType<typeof server>> | undefined;
  try {
    running = await server(home);
    const manager = holds("Manager", "person", "Mara", "", LOCAL_OPERATOR.actor.id);
    const proposed = await running.call("institution.propose", { title: "Restart", manifest: office("revisions"), bindings: [holds("Clerk", "program", "facts.present", "old"), manager] });
    const institutionId = proposed.institutionId as string;
    await running.call("institution.activate", { institutionId, expectedDigest: proposed.digest });
    await running.call("institution.rebind", { institutionId, expectedRevision: 1, role: "Clerk", binding: holds("Clerk", "program", "facts.present", "new"), openCases: "keep" });
    const before = (await running.call("institution.read", { institutionId })).institution;
    const clerk = (r: Any) => JSON.stringify(r.bindings.find((b: Any) => b.role === "Clerk"));
    expect(before.revisions).toHaveLength(2);
    expect(clerk(before.revisions[0])).toContain("old");
    expect(clerk(before.revisions[1])).toContain("new");
    const first = running.proc.pid;
    await running.stop();
    running = await server(home);
    expect(running.proc.pid).not.toBe(first);
    const after = (await running.call("institution.read", { institutionId })).institution;
    expect(after.institutionId).toBe(institutionId);
    expect(after.revisions).toEqual(before.revisions);
  } finally { await running?.stop(); rmSync(home, { recursive: true, force: true }); }
}, 90_000);

const shop = (name: string, more: Partial<Manifest> = {}): Manifest => ({ ...machine(name), policies: [{ name: "Keep the shelves full" }], ...more });
const read = async (app: ExpertTestApp, institutionId: string): Promise<Any[]> => (await go(app, "institution.read", { institutionId })).cases;
const until = async (what: string, ok: () => Promise<boolean>) => { for (const end = Date.now() + 40_000; !(await ok()); await Bun.sleep(100)) if (Date.now() > end) throw new Error(`never: ${what}`); };

test("NERV-1: a failed check, a request, a reading, a dependency change and a recurring failure each open one case through the running evaluator", async () => {
  await withExpertApp(quiet, async (app) => {
    const roomy = { limits: { open: 5, perDay: 50, tokens: 1_000_000, payment: 0 } }, facts = { stock: 1, shelf: "A" };
    const desk = await start(app, "Desk", shop("desk"), machineHeld), care = await start(app, "Care", shop("care"), machineHeld);
    const sums = await start(app, "Sums", shop("sums", { interactions: [step("look", "Clerk"), step("check", "Gate", { kind: "review", reviews: "look" }), step("settle", "Gate", { kind: "settlement", after: ["check"] })] }),
      [holds("Clerk", "program", "facts.present", "shelf"), holds("Gate", "program", "facts.compare", "total >= 0"), holds("Manager", "person", "Mara", "", "operator")]);
    const on = (source: string, type: string, when: string | null = null) => ({ kind: "event", source, type, when });
    await give(app, desk, { ...roomy, facts, watches: [on("ci", "check.failed"), on("support", "request"), on("meter", "reading", "heat > 90"), on("npm", "release")] });
    await give(app, care, { ...roomy, facts, watches: [on(`institution:${sums}`, "failure.recurring")] });

    let expected = 0;
    const opensOne = async (source: string, type: string, eventId: string, said: Any) => {
      const tell = () => go(app, "mandate.observe", { source, type, eventId, facts: said });
      await tell(); await tell();
      expected++;
      await until(`${source}/${type}`, async () => (await read(app, desk)).length >= expected);
      await tell();
      await Bun.sleep(600); // several turns of the evaluator
      expect(await read(app, desk), `${source}/${type}`).toHaveLength(expected);
    };
    await opensOne("ci", "check.failed", "run-1", { check: "unit" });
    await opensOne("support", "request", "mail-1", { from_customer: true });
    await go(app, "mandate.observe", { source: "meter", type: "reading", eventId: "r1", facts: { heat: 80 } });
    await opensOne("meter", "reading", "r2", { heat: 95 });
    await opensOne("npm", "release", "lib@2", { library: "lib" });

    await give(app, sums, { ...roomy, facts: { ...facts, total: -1 }, failuresBeforePause: 2, watches: [on("shop", "sum")] });
    for (const eventId of ["s1", "s2"]) {
      await go(app, "mandate.observe", { source: "shop", type: "sum", eventId, facts: { shelf: "A" } });
      await until(`failing case ${eventId}`, async () => (await read(app, sums)).filter((c) => c.status === "stopped").length === (eventId === "s1" ? 1 : 2));
    }
    await until("the recurring failure", async () => (await read(app, care)).length >= 1);
    await Bun.sleep(600);
    expect(await read(app, care)).toHaveLength(1);
    expect(await read(app, desk)).toHaveLength(expected);
  }, { enableScheduleEvaluation: true, scheduleIntervalMs: 100 });
}, 100_000);
