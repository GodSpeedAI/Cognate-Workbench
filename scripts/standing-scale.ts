#!/usr/bin/env bun
/**
 * What it costs to keep many teams on duty. `bun scripts/standing-scale.ts <participants> [events]`
 *
 * A real Workbench store and the real service, ten participants to a team, one standing responsibility each. Every participant
 * is a fixed program: this measures the machinery of coordination, and says nothing about how well many models think together.
 */
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_OPERATOR, startServer } from "../src/server.ts";
import { ExpertsService } from "../src/experts/service.ts";
import { StandingWork } from "../src/institutions/mandates.ts";
import { InstitutionsService } from "../src/institutions/service.ts";

const participants = Number(process.argv[2] ?? 30), events = Number(process.argv[3] ?? 30), size = Math.min(10, participants), teams = Math.max(1, Math.round(participants / size));
const root = await mkdtemp(join(tmpdir(), "standing-scale-"));
let modelCalls = 0;
const app = await startServer({
  executionPosture: "uncontained-local",
  devAuth: true,
  port: 0,
  home: join(root, "home"),
  enableScheduleEvaluation: false,
  expertProviderFactory: () => ({
    features: { context_limit: 128_000, supports_tools: true },
    generate: async () => { modelCalls++; throw new Error("Unexpected model call during program-only scale run"); },
  } as never),
});
try {
  const service = app.runtime.service, count = { reads: 0, writes: 0, bytes: 0 };
  await mkdir(join(root, "work"));
  const { workspaceId } = await service.invoke(LOCAL_OPERATOR, { capability: "workspace.select", input: { path: join(root, "work") } }) as { workspaceId: string };
  while (!(await service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows.some((r) => (r.value as { id?: string } | null)?.id === workspaceId)) await Bun.sleep(20);
  const read = service.readSharedState.bind(service), write = service.updateSharedState.bind(service);
  service.readSharedState = (c, i) => { count.reads++; return read(c, i); };
  service.updateSharedState = (c, i) => { count.writes++; count.bytes += JSON.stringify(i.update).length; return write(c, i); };
  const institutions = new InstitutionsService(new ExpertsService(service, { actor: { id: "system", kind: "system" }, tenant: "local" }));
  institutions.standing = new StandingWork(institutions, Date.now, async () => null);
  const ctx = { actor: LOCAL_OPERATOR.actor, tenant: "local" } as never, go = (capability: string, input: unknown) => institutions.command(capability, input, ctx) as Promise<any>;
  const measured = async (run: () => Promise<unknown>, per: number) => { const before = { ...count }, at = performance.now(); await run(); return { ms: +((performance.now() - at) / per).toFixed(2), reads: +((count.reads - before.reads) / per).toFixed(1), writes: +((count.writes - before.writes) / per).toFixed(1), kb: +((count.bytes - before.bytes) / per / 1024).toFixed(1) }; };
  const roles = Array.from({ length: size }, (_, n) => (n === size - 1 ? "Owner" : `R${n}`)), working = roles.slice(0, -1);
  const model = (n: number) => ({
    schema_version: "domainforge-institution/v1", namespace: `team-${n}`, world_ref: `world:team-${n}@sha256:0`, roles: roles.map((name) => ({ name })), gaps: [], policies: [{ name: "duty" }],
    interactions: working.map((r, k) => ({ id: `s${k}`, semantic_ref: `t::s${k}`, performed_by: r, kind: k === working.length - 1 && k > 0 ? "settlement" : "work", after: k ? [`s${k - 1}`] : [], reviews: null, when: null, requires_person: false, evidence: null })),
  });
  const bindings = roles.map((role, k) => (role === "Owner" ? { role, substrate: "person", participant: "Sam" } : { role, substrate: "program", participant: k === working.length - 1 ? "facts.compare" : "facts.present", instructions: k === working.length - 1 ? "n >= 0" : "n" }));
  const setUp = async (n: number) => {
    const p = await go("institution.propose", { title: `Team ${n}`, manifest: model(n), bindings });
    await go("institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest });
    const m = await go("mandate.propose", { institutionId: p.institutionId, title: `Duty ${n}`, direction: "Answer", serves: { kind: "policy", name: "duty" }, owner: "Owner", watches: [{ kind: "event", source: `s${n}`, type: "t" }], doneWhen: ["ok"], facts: {}, workspaceId, limits: { open: 1, perDay: 200, tokens: 1_000_000, payment: 0 }, intervene: "risk = high", endWhen: "settled >= 100000", evidence: "evidence_recorded = true", expiresAt: new Date(Date.now() + 864e5).toISOString() });
    await go("mandate.activate", { mandateId: m.mandateId, expectedDigest: m.digest });
  };
  const last = Math.min(20, teams);
  for (let n = 0; n < teams - last; n++) await setUp(n);
  const joining = await measured(async () => { for (let n = teams - last; n < teams; n++) await setUp(n); }, last);
  const asleep = await measured(async () => { for (let n = 0; n < 50; n++) await institutions.standing.evaluate("local"); }, 50);
  const latencies: number[] = [];
  const settled = await measured(async () => { for (let e = 0; e < events; e++) { const at = performance.now(); await go("mandate.observe", { source: `s${e % teams}`, type: "t", eventId: `e${e}`, facts: { n: e } }); await institutions.standing.evaluate("local"); latencies.push(performance.now() - at); } }, events);
  for (let e = 0; e < events; e++) await go("mandate.observe", { source: `s${e % teams}`, type: "t", eventId: `e${e}`, facts: { n: e } });
  await institutions.standing.evaluate("local");
  let refused = 0;
  for (let n = 0; n < 20; n++) await service.invoke({ actor: { id: "wb-agent:x", kind: "agent" }, tenant: "local" }, { capability: "mandate.observe", input: { source: "s0", type: "t", eventId: `bad${n}`, facts: {} } }).catch(() => { refused++; });
  const attention = await measured(() => go("institution.attention", {}), 1);
  const mandates = (await go("mandate.list", {})).mandates as { settled: number }[], sorted = latencies.sort((a, b) => a - b);
  console.log(JSON.stringify({ participants: teams * size, teams, joining, asleep, settled: { ...settled, p50: +sorted[Math.floor(events * 0.5)]!.toFixed(1), p95: +sorted[Math.floor(events * 0.95)]!.toFixed(1) }, attention, events, settledCases: mandates.reduce((s, m) => s + m.settled, 0), repeatedOnRedelivery: mandates.reduce((s, m) => s + m.settled, 0) - events, unauthorizedAdmitted: 20 - refused, modelCalls }));
} finally { await app.stop(); await rm(root, { recursive: true, force: true }); }
process.exit(0);
