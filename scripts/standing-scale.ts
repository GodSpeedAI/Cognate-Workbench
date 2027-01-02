#!/usr/bin/env bun
/**
 * Instrumented scale benchmark for keeping many teams on duty (SCALE-1..SCALE-6).
 *
 * Usage:
 *   bun scripts/standing-scale.ts <participants> [events] [--authority=on|off] [--scenarios] [--cohort] [--seed-preexisting] [--out=<path>]
 *
 * Every participant is a fixed program: this measures coordination, authority, evidence,
 * and settlement machinery only, and makes no claim about large-scale collective model thinking quality.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainmentConfig } from "../src/capabilities/containedWorkspace.ts";
import { ExpertsService } from "../src/experts/service.ts";
import { PROGRAMS } from "../src/institutions/programs.ts";
import { StandingWork, mandateEvidenceMet } from "../src/institutions/mandates.ts";
import { InstitutionsService, selfSettledDetail } from "../src/institutions/service.ts";
import { caseThread, institutionThread, mandateThread } from "../src/institutions/store.ts";
import type { Institution, InstitutionCase } from "../src/institutions/types.ts";
import type { Mandate } from "../src/institutions/mandates.ts";
import { LOCAL_OPERATOR, startServer } from "../src/server.ts";
import {
  classifyCaseWork,
  countHumanInterventions,
  derivedCaseId,
  diffResources,
  dirBytes,
  dist,
  isAuthorizationDenial,
  phaseDurations,
  snapshotResources,
  startScaleSeaForge,
  verifyEventLedger,
  workloadSignature,
  type ScaleSeaForgeHandle,
} from "./standing-scale-lib.ts";

const args = process.argv.slice(2);
const pos = args.filter((a) => !a.startsWith("--"));
const flagVal = (name: string): string | undefined => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const hasFlag = (name: string): boolean => args.includes(`--${name}`);

const participants = Number(pos[0] ?? 30);
const events = Number(pos[1] ?? 30);
const authorityFlag = flagVal("authority") ?? (process.env.SEA_FORGE_SERVER_BIN ? "on" : "off");
const useAuthority = authorityFlag === "on";
const runScenarios = hasFlag("scenarios");
const trackCohort = hasFlag("cohort");
const seedPreexistingOffline = hasFlag("seed-preexisting");
const outPath = flagVal("out");
const batchSize = Math.max(1, Math.min(10, Number(flagVal("batch") ?? 5)));

const size = Math.min(10, participants);
const teams = Math.max(1, Math.round(participants / size));
const last = Math.min(20, teams);
const mode = runScenarios ? "scenarios" : trackCohort ? "cohort" : "standard";
const spec = {
  schemaVersion: 1 as const,
  participants: teams * size,
  teams,
  teamSize: size,
  events,
  authority: useAuthority ? ("sea-forge" as const) : ("off" as const),
  evidenceEnabled: true,
  // The first step of each case keeps evidence, so producing it can be timed apart from settling (SCALE-2).
  evidenceOnWork: true,
  mode,
  scenarios: runScenarios,
  cohort: trackCohort,
  ...(seedPreexistingOffline ? { seedPreexistingOffline: true } : {}),
};
const signature = workloadSignature(spec);

const root = await mkdtemp(join(tmpdir(), "standing-scale-"));
const home = join(root, "home");
await mkdir(join(root, "work"));
let modelCalls = 0;
let seaForge: ScaleSeaForgeHandle | undefined;
let seededWorkspaceId: string | undefined;

const roles = Array.from({ length: size }, (_, n) => (n === size - 1 ? "Owner" : `R${n}`));
const working = roles.slice(0, -1);
const model = (n: number) => ({
  schema_version: "domainforge-institution/v1",
  namespace: `team-${n}`,
  world_ref: `world:team-${n}@sha256:0`,
  roles: roles.map((name) => ({ name })),
  gaps: [],
  policies: [{ name: "duty" }],
  interactions: working.map((r, k) => {
    const isSettlement = k === working.length - 1 && k > 0;
    return {
      id: `s${k}`,
      semantic_ref: `t::s${k}`,
      performed_by: r,
      kind: isSettlement ? "settlement" : "work",
      after: k ? [`s${k - 1}`] : [],
      reviews: null,
      when: null,
      requires_person: false,
      evidence: isSettlement ? "fact comparison recorded" : k === 0 ? "fact recorded" : null,
    };
  }),
});
const bindings = roles.map((role, k) => (
  role === "Owner"
    ? { role, substrate: "person", participant: "Sam" }
    : { role, substrate: "program", participant: k === working.length - 1 ? "facts.compare" : "facts.present", instructions: k === working.length - 1 ? "n >= 0" : k === 0 ? "n" : "n, n" }
));

const createTeam = async (
  invokeOp: (capability: string, input: unknown) => Promise<any>,
  workspaceId: string,
  n: number,
  openLimit = 2,
  perDay = 200,
): Promise<{ institutionId: string; mandateId: string }> => {
  const p = await invokeOp("institution.propose", { title: `Team ${n}`, manifest: model(n), bindings });
  await invokeOp("institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest });
  const m = await invokeOp("mandate.propose", {
    institutionId: p.institutionId,
    title: `Duty ${n}`,
    direction: "Answer",
    serves: { kind: "policy", name: "duty" },
    owner: "Owner",
    watches: [{ kind: "event", source: `s${n}`, type: "t" }],
    doneWhen: ["ok"],
    facts: {},
    workspaceId,
    limits: { open: openLimit, perDay, tokens: 1_000_000, payment: 0 },
    intervene: "risk = high",
    endWhen: "settled >= 100000",
    evidence: "evidence_recorded = true",
    expiresAt: new Date(Date.now() + 864e5).toISOString(),
  });
  await invokeOp("mandate.activate", { mandateId: m.mandateId, expectedDigest: m.digest });
  return { institutionId: p.institutionId, mandateId: m.mandateId };
};

// Phase A (optional): pre-seed pre-existing teams into the durable store before launching the governed server.
// Every measured phase (joining the final batch, cold/warm asleep, events, mixed unauthorized traffic,
// redelivery, evidence, settlement, attention) still runs live under real sea-forge-server.
const seededIds: { institutionId: string; mandateId: string }[] = [];
if (seedPreexistingOffline && useAuthority && teams > last) {
  const seeder = await startServer({
    executionPosture: "uncontained-local",
    externalAuthority: null,
    devAuth: true,
    port: 0,
    home,
    enableScheduleEvaluation: false,
    expertProviderFactory: () => ({
      features: { context_limit: 128_000, supports_tools: true },
      generate: async () => { modelCalls++; throw new Error("Unexpected model call during program-only scale run"); },
    } as never),
  });
  try {
    const svc = seeder.runtime.service;
    const sel = await svc.invoke(LOCAL_OPERATOR, { capability: "workspace.select", input: { path: join(root, "work") } }) as { workspaceId: string };
    seededWorkspaceId = sel.workspaceId;
    while (!(await svc.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows.some((r) => (r.value as { id?: string } | null)?.id === seededWorkspaceId)) await Bun.sleep(20);
    const seedOp = (capability: string, input: unknown) => svc.invoke(LOCAL_OPERATOR, { capability, input }) as Promise<any>;
    for (let n = 0; n < teams - last; n++) seededIds[n] = await createTeam(seedOp, seededWorkspaceId, n);
  } finally {
    await seeder.stop();
  }
}

let app: Awaited<ReturnType<typeof startServer>> | undefined;
try {
  if (useAuthority) {
    const bin = process.env.SEA_FORGE_SERVER_BIN;
    if (!bin) throw new Error("--authority=on requires SEA_FORGE_SERVER_BIN");
    seaForge = await startScaleSeaForge(bin, join(import.meta.dir, "../.sea/interaction/interaction-model.sea"));
  }

  const containmentConfig = useAuthority && process.env.COGNATE_BWRAP_TEST_ATTESTATION
    ? (JSON.parse(await readFile(process.env.COGNATE_BWRAP_TEST_ATTESTATION, "utf8")) as ContainmentConfig)
    : undefined;

  app = await startServer({
    executionPosture: useAuthority ? "contained" : "uncontained-local",
    ...(containmentConfig ? { containmentConfig } : {}),
    ...(seaForge ? { externalAuthority: seaForge.externalAuthority } : { externalAuthority: null }),
    devAuth: true,
    port: 0,
    home,
    enableScheduleEvaluation: false,
    expertProviderFactory: () => ({
      features: { context_limit: 128_000, supports_tools: true },
      generate: async () => { modelCalls++; throw new Error("Unexpected model call during program-only scale run"); },
    } as never),
  });

  const service = app.runtime.service;
  const count = { reads: 0, writes: 0, bytes: 0, messages: 0 };
  const phase = {
    queueMs: [] as number[],
    eventMs: [] as number[],
    coordMs: [] as number[],
    evidenceMs: [] as number[],
    evidenceCpuMs: 0,
    evidenceProductionCpuMs: 0,
    settlementExecutionCpuMs: 0,
    settlementMs: [] as number[],
    settlementCpuMs: 0,
    evidenceProductionMs: [] as number[],
    settlementExecutionMs: [] as number[],
    throughputEps: [] as number[],
  };
  const workspaceId = seededWorkspaceId ?? ((await service.invoke(LOCAL_OPERATOR, { capability: "workspace.select", input: { path: join(root, "work") } }) as { workspaceId: string }).workspaceId);
  while (!(await service.readProjection(LOCAL_OPERATOR, { name: "workspaces" })).rows.some((r) => (r.value as { id?: string } | null)?.id === workspaceId)) await Bun.sleep(20);

  const origRead = service.readSharedState.bind(service);
  const origWrite = service.updateSharedState.bind(service);
  const origInvoke = service.invoke.bind(service);
  service.readSharedState = (c, i) => { count.reads++; return origRead(c, i); };
  service.updateSharedState = (c, i) => { count.writes++; count.bytes += JSON.stringify(i.update).length; return origWrite(c, i); };
  service.invoke = (c, i) => { count.messages++; return origInvoke(c, i); };

  const makeInstitutions = () => {
    const inst = new InstitutionsService(new ExpertsService(service, { actor: { id: "system", kind: "system" }, tenant: "local" }));
    inst.standing = new StandingWork(inst, Date.now, async () => null);
    return inst;
  };
  let institutions = makeInstitutions();
  const goOp = (capability: string, input: unknown) => origInvoke(LOCAL_OPERATOR, { capability, input }).then((r) => { count.messages++; return r as any; });
  const goAgent = (capability: string, input: unknown) => service.invoke({ actor: { id: "wb-agent:x", kind: "agent" }, tenant: "local" }, { capability, input });

  const measured = async (run: () => Promise<unknown>, per: number) => {
    const before = { ...count };
    const at = performance.now();
    await run();
    return {
      ms: +((performance.now() - at) / per).toFixed(2),
      reads: +((count.reads - before.reads) / per).toFixed(2),
      writes: +((count.writes - before.writes) / per).toFixed(2),
      messages: +((count.messages - before.messages) / per).toFixed(2),
      kb: +((count.bytes - before.bytes) / per / 1024).toFixed(2),
    };
  };

  const institutionIds: string[] = seededIds.map((s) => s?.institutionId ?? "");
  const mandateIds: string[] = seededIds.map((s) => s?.mandateId ?? "");
  const setUp = async (n: number, openLimit = 2, perDay = 200) => {
    const made = await createTeam(goOp, workspaceId, n, openLimit, perDay);
    institutionIds[n] = made.institutionId;
    mandateIds[n] = made.mandateId;
  };

  // Optional cohort tracking as teams join (SCALE-4).
  const cohortSize = Math.min(3, teams);
  const cohortSamples: { teamsNow: number; participantsNow: number; p95Ms: number; dist: ReturnType<typeof dist> }[] = [];
  const measureCohort = async (labelTeams: number, tag: string) => {
    const lats: number[] = [];
    for (let i = 0; i < Math.min(10, cohortSize * 3); i++) {
      const teamIdx = i % cohortSize;
      const t0 = performance.now();
      await goOp("mandate.observe", { source: `s${teamIdx}`, type: "t", eventId: `cohort-${tag}-${i}`, facts: { n: 90000 + labelTeams * 100 + i } });
      await institutions.standing.evaluate("local");
      lats.push(performance.now() - t0);
    }
    const d = dist(lats);
    cohortSamples.push({ teamsNow: labelTeams, participantsNow: labelTeams * size, p95Ms: d.p95, dist: d });
  };

  const resSetupStart = await snapshotResources(home);
  const setupCheckpoints = new Set([cohortSize, 30, 300, 3000].filter((x) => x < teams));
  if (!(seedPreexistingOffline && useAuthority && teams > last)) {
    for (let n = 0; n < teams - last; n++) {
      await setUp(n);
      if (trackCohort && setupCheckpoints.has(n + 1)) await measureCohort(n + 1, `t${n + 1}`);
    }
  }
  const joining = await measured(async () => {
    for (let n = teams - last; n < teams; n++) await setUp(n);
  }, last);
  if (trackCohort) await measureCohort(teams, `t${teams}`);
  const resAfterSetup = await snapshotResources(home);

  // Measure asleep idle evaluate() cost on a fresh cold StandingWork instance even after --cohort warmed the previous one.
  if (trackCohort) institutions = makeInstitutions();
  const asleepCold = await measured(async () => { await institutions.standing.evaluate("local"); }, 1);
  const asleep = await measured(async () => {
    for (let n = 0; n < 50; n++) await institutions.standing.evaluate("local");
  }, 50);

  // Main workload with interleaved unauthorized traffic, separate phase timings, and event-by-event tracking.
  const resWorkStart = await snapshotResources(home);
  const workCountBefore = { ...count };
  const sfCallsBefore = seaForge?.metrics.calls ?? 0;
  const sfErrorsBefore = seaForge?.metrics.errors ?? 0;
  const sfLatStart = seaForge?.metrics.latenciesMs.length ?? 0;
  let evalAuthMs = 0;
  const sfWaitCpuBefore = seaForge?.metrics.callerWaitCpuMs ?? 0;
  const sfProcCpuBefore = seaForge ? await seaForge.procCpuMs() : null;

  let unauthorizedAttempted = 0;
  let unauthorizedDeniedSpecific = 0;
  let unauthorizedOtherError = 0;
  let unauthorizedAdmitted = 0;
  const unauthorizedDerivedIds = new Set<string>();
  const submittedIds: string[] = [];
  const settledByCaseId = new Map<string, { institutionId: string; caseId: string }>();
  const observedAtByEvent = new Map<string, number>();

  let batchStart = performance.now();
  let batchCount = 0;
  // One step runs at a time here, so what the process uses while a step runs is that step's. The first step keeps the
  // evidence and the last one settles; each is told by what it was asked to check. Starts are taken back after the loop.
  const own = { ...PROGRAMS }, table = PROGRAMS as Record<string, (typeof PROGRAMS)[string]>;
  for (const [name, p] of Object.entries(own)) table[name] = { ...p, run: (args, facts) => {
    const before = process.cpuUsage(); const said = p.run(args, facts); const used = process.cpuUsage(before), ms = (used.user + used.system) / 1000;
    if (args === "n >= 0") phase.settlementExecutionCpuMs += ms; else if (args === "n") phase.evidenceProductionCpuMs += ms;
    return said;
  } };
  for (let e = 0; e < events; e++) {
    const teamIdx = e % teams;
    const eventId = `e${e}`;
    submittedIds.push(eventId);
    const tSubmit = performance.now();
    observedAtByEvent.set(eventId, tSubmit);

    // Interleave unauthorized agent request directly into legitimate event traffic (SCALE-5).
    const badId = `bad-mixed-${e}`;
    if (mandateIds[teamIdx]) unauthorizedDerivedIds.add(derivedCaseId(mandateIds[teamIdx]!, `s${teamIdx}`, badId));
    unauthorizedAttempted++;
    try {
      await goAgent("mandate.observe", { source: `s${teamIdx}`, type: "t", eventId: badId, facts: { n: e } });
      unauthorizedAdmitted++;
    } catch (err) {
      if (isAuthorizationDenial(err)) unauthorizedDeniedSpecific++;
      else unauthorizedOtherError++;
    }

    const tEv0 = performance.now();
    await goOp("mandate.observe", { source: `s${teamIdx}`, type: "t", eventId, facts: { n: e } });
    const tEnqueued = performance.now();
    phase.eventMs.push(tEnqueued - tEv0);

    const tCoord0 = performance.now();
    const evalAuthStart = seaForge?.metrics.latenciesMs.length ?? 0;
    let pickedUpAt: number | undefined;
    await institutions.standing.evaluate("local", () => {
      // Queue wait ends when evaluate() acquires the mutex and takes pending work.
      if (pickedUpAt === undefined) pickedUpAt = performance.now();
    });
    const tEvalEnd = performance.now();
    const evalAuthEnd = seaForge?.metrics.latenciesMs.length ?? 0;
    if (seaForge) {
      for (let i = evalAuthStart; i < evalAuthEnd; i++) evalAuthMs += seaForge.metrics.latenciesMs[i]!;
    }
    phase.queueMs.push(Math.max(0, (pickedUpAt ?? tEvalEnd) - tEnqueued));
    phase.coordMs.push(tEvalEnd - tCoord0);

    // Capture settled episode immediately so the 50-episode retention window never clips long runs.
    if (mandateIds[teamIdx]) {
      const mRec = (await institutions.read<Mandate>("local", mandateThread(mandateIds[teamIdx]!))).record;
      for (const ep of mRec?.episodes ?? []) {
        if (ep.status === "settled" && !settledByCaseId.has(ep.caseId)) {
          settledByCaseId.set(ep.caseId, { institutionId: mRec!.institutionId, caseId: ep.caseId });
        }
      }
    }

    batchCount++;
    if (batchCount >= batchSize || e === events - 1) {
      const elapsedS = Math.max(0.0001, (performance.now() - batchStart) / 1000);
      phase.throughputEps.push(+(batchCount / elapsedS).toFixed(2));
      batchStart = performance.now();
      batchCount = 0;
    }
  }
  const workCountAfter = { ...count };
  const resWorkEnd = await snapshotResources(home);
  const sfCallsAfter = seaForge?.metrics.calls ?? 0;
  const sfErrorsAfter = seaForge?.metrics.errors ?? 0;
  const sfLatEnd = seaForge?.metrics.latenciesMs.length ?? 0;
  const sfWaitCpuAfter = seaForge?.metrics.callerWaitCpuMs ?? 0;
  const sfProcCpuAfter = seaForge ? await seaForge.procCpuMs() : null;

  Object.assign(table, own);
  // Redelivery check (should produce zero additional settlements).
  const mandatesBeforeRedelivery = (await goOp("mandate.list", {})).mandates as { mandateId: string; institutionId: string; settled: number; episodes: { caseId: string; status: string }[] }[];
  const settledBeforeRedelivery = mandatesBeforeRedelivery.reduce((s, m) => s + m.settled, 0);
  for (let e = 0; e < events; e++) {
    await goOp("mandate.observe", { source: `s${e % teams}`, type: "t", eventId: `e${e}`, facts: { n: e } });
  }
  await institutions.standing.evaluate("local");
  const mandatesAfter = (await goOp("mandate.list", {})).mandates as { mandateId: string; institutionId: string; settled: number; episodes: { caseId: string; status: string }[] }[];
  const settledAfterRedelivery = mandatesAfter.reduce((s, m) => s + m.settled, 0);

  // Independent settlement + evidence verification (measured apart for SCALE-2).
  for (const m of mandatesAfter) {
    for (const ep of m.episodes) {
      if (ep.status === "settled" && !settledByCaseId.has(ep.caseId)) {
        settledByCaseId.set(ep.caseId, { institutionId: m.institutionId, caseId: ep.caseId });
      }
    }
  }
  let independentlySettled = 0;
  let usefulWithEvidence = 0;
  let humanInterventions = 0;
  let productiveSteps = 0;
  let adminSteps = 0;
  let productiveMs = 0;
  let adminStepMs = 0;
  const countsByEventId = new Map<string, number>();
  const instCache = new Map<string, Institution>();
  for (const { institutionId, caseId } of settledByCaseId.values()) {
    let instRec = instCache.get(institutionId);
    if (!instRec) {
      instRec = (await institutions.read<Institution>("local", institutionThread(institutionId))).record;
      if (instRec) instCache.set(institutionId, instRec);
    }
    if (!instRec) continue;
    const c = (await institutions.read<InstitutionCase>("local", caseThread(caseId))).record;
    if (!c) continue;
    const nFact = typeof c.facts?.n === "number" ? c.facts.n : -1;
    if (!(nFact >= 0 && nFact < events && caseId.startsWith("case-"))) continue;
    const tEv0 = performance.now();
    const cpuEv0 = process.cpuUsage();
    const evCheck = mandateEvidenceMet(c, instRec.manifest);
    const hasStepEvidence = instRec.manifest.interactions.some((i) => i.evidence !== null && c.steps[i.id]?.status === "done");
    phase.evidenceMs.push(performance.now() - tEv0);
    const cpuEv1 = process.cpuUsage(cpuEv0);
    phase.evidenceCpuMs += (cpuEv1.user + cpuEv1.system) / 1000;

    const tSt0 = performance.now();
    const cpuSt0 = process.cpuUsage();
    const selfDetail = working.length > 1 ? selfSettledDetail(instRec.manifest, instRec.revisions[0]!.bindings, c) : undefined;
    phase.settlementMs.push(performance.now() - tSt0);
    const cpuSt1 = process.cpuUsage(cpuSt0);
    phase.settlementCpuMs += (cpuSt1.user + cpuSt1.system) / 1000;

    const ran = phaseDurations(instRec, c);
    phase.evidenceProductionMs.push(...ran.evidenceProductionMs);
    phase.settlementExecutionMs.push(...ran.settlementExecutionMs);

    humanInterventions += countHumanInterventions(instRec, c);
    const workSplit = classifyCaseWork(instRec, c);
    productiveSteps += workSplit.productiveSteps;
    adminSteps += workSplit.adminSteps;
    productiveMs += workSplit.productiveMs;
    adminStepMs += workSplit.adminStepMs;
    if (selfDetail === undefined && c.status === "done") independentlySettled++;
    if (evCheck.ok && (hasStepEvidence || working.length <= 1) && selfDetail === undefined) usefulWithEvidence++;
    const key = `e${nFact}`;
    countsByEventId.set(key, (countsByEventId.get(key) ?? 0) + 1);
  }
  const eventLedger = verifyEventLedger(submittedIds, countsByEventId);
  let unauthorizedCases = 0;
  for (const badCaseId of unauthorizedDerivedIds) {
    if ((await institutions.read<InstitutionCase>("local", caseThread(badCaseId))).record) unauthorizedCases++;
  }

  // Optional 5 stress/recovery scenarios at >= 3,000 participants (SCALE-3).
  let scenarios: Record<string, unknown> | undefined;
  if (runScenarios) {
    scenarios = {};
    // 1. Burst: concurrent wave of events across distinct teams.
    {
      const nBurst = Math.min(20, teams);
      const lats: number[] = [];
      const expected: string[] = [];
      const t0 = performance.now();
      await Promise.all(Array.from({ length: nBurst }, async (_, i) => {
        const id = `burst-${i}`;
        expected.push(id);
        const s = performance.now();
        await goOp("mandate.observe", { source: `s${i % teams}`, type: "t", eventId: id, facts: { n: 10000 + i } });
        lats.push(performance.now() - s);
      }));
      const tRec = performance.now();
      await institutions.standing.evaluate("local");
      const reconcileMs = +(performance.now() - tRec).toFixed(2);
      const totalMs = +(performance.now() - t0).toFixed(2);
      const found = new Map<string, number>();
      for (const m of ((await goOp("mandate.list", {})).mandates as { episodes: { caseId: string; status: string }[] }[])) {
        for (const ep of m.episodes) {
          if (ep.status !== "settled") continue;
          const c = (await institutions.read<InstitutionCase>("local", caseThread(ep.caseId))).record;
          const nv = typeof c?.facts?.n === "number" ? c.facts.n : -1;
          if (nv >= 10000 && nv < 10000 + nBurst && c?.status === "done") found.set(`burst-${nv - 10000}`, (found.get(`burst-${nv - 10000}`) ?? 0) + 1);
        }
      }
      scenarios.burst = { submitted: nBurst, latencyMs: dist(lats), totalMs, reconcileMs, ledger: verifyEventLedger(expected, found) };
    }
    // 2. Contention: concurrent events targeting overlapping team/mandate 0.
    {
      const nCont = 5;
      const lats: number[] = [];
      const expected: string[] = [];
      const t0 = performance.now();
      await Promise.all(Array.from({ length: nCont }, async (_, i) => {
        const id = `contend-${i}`;
        expected.push(id);
        const s = performance.now();
        await goOp("mandate.observe", { source: "s0", type: "t", eventId: id, facts: { n: 20000 + i } }).catch(() => "queued_or_full");
        lats.push(performance.now() - s);
      }));
      const tRec = performance.now();
      for (let pass = 0; pass < 4; pass++) await institutions.standing.evaluate("local");
      const reconcileMs = +(performance.now() - tRec).toFixed(2);
      const found = new Map<string, number>();
      const m0 = ((await goOp("mandate.list", {})).mandates as { mandateId: string; episodes: { caseId: string; status: string }[] }[]).find((m) => m.mandateId === mandateIds[0])!;
      for (const ep of m0.episodes) {
        const c = (await institutions.read<InstitutionCase>("local", caseThread(ep.caseId))).record;
        const nv = typeof c?.facts?.n === "number" ? c.facts.n : -1;
        if (nv >= 20000 && nv < 20000 + nCont && ep.status === "settled") found.set(`contend-${nv - 20000}`, (found.get(`contend-${nv - 20000}`) ?? 0) + 1);
      }
      scenarios.contention = { submitted: nCont, latencyMs: dist(lats), totalMs: +(performance.now() - t0).toFixed(2), reconcileMs, ledger: verifyEventLedger(expected, found) };
    }
    // 3. Backpressure: overwhelm mandate 0 (open=2) with 10 sequential events without draining between them.
    {
      const targetTeam = Math.min(1, teams - 1);
      const nBp = 10;
      const lats: number[] = [];
      const expected: string[] = [];
      const backpressured = new Set<string>();
      for (let i = 0; i < nBp; i++) {
        const id = `bp-${i}`;
        expected.push(id);
        const s = performance.now();
        try {
          await goOp("mandate.observe", { source: `s${targetTeam}`, type: "t", eventId: id, facts: { n: 30000 + i } });
        } catch (err) {
          if (/waiting already|could not be passed on/i.test(String(err))) backpressured.add(id);
          else throw err;
        }
        lats.push(performance.now() - s);
      }
      const tDrain = performance.now();
      for (let pass = 0; pass < 6; pass++) await institutions.standing.evaluate("local");
      const drainMs = +(performance.now() - tDrain).toFixed(2);
      const found = new Map<string, number>();
      const mt = ((await goOp("mandate.list", {})).mandates as { mandateId: string; episodes: { caseId: string; status: string }[] }[]).find((m) => m.mandateId === mandateIds[targetTeam])!;
      for (const ep of mt.episodes) {
        const c = (await institutions.read<InstitutionCase>("local", caseThread(ep.caseId))).record;
        const nv = typeof c?.facts?.n === "number" ? c.facts.n : -1;
        if (nv >= 30000 && nv < 30000 + nBp && ep.status === "settled") found.set(`bp-${nv - 30000}`, (found.get(`bp-${nv - 30000}`) ?? 0) + 1);
      }
      scenarios.backpressure = { submitted: nBp, explicitlyHeldCount: backpressured.size, latencyMs: dist(lats), drainMs, ledger: verifyEventLedger(expected, found, backpressured) };
    }
    // 4. Degraded: inject temporary authority/store failure, prove fail-closed.
    {
      const targetTeam = Math.min(2, teams - 1);
      const lats: number[] = [];
      const expected: string[] = [];
      const refused = new Set<string>();
      const wasDegraded = seaForge?.metrics.degraded ?? false;
      if (seaForge) seaForge.metrics.degraded = true;
      const t0 = performance.now();
      const id = "degraded-0";
      expected.push(id);
      try {
        if (!seaForge) institutions.standing.doubt("local");
        await goOp("mandate.observe", { source: `s${targetTeam}`, type: "t", eventId: id, facts: { n: 40000 } });
        if (!seaForge) await institutions.standing.evaluate("local");
      } catch {
        refused.add(id);
      }
      lats.push(performance.now() - t0);
      if (seaForge) seaForge.metrics.degraded = wasDegraded;
      const tRec = performance.now();
      if (refused.has(id)) {
        await goOp("mandate.observe", { source: `s${targetTeam}`, type: "t", eventId: id, facts: { n: 40000 } });
      }
      await institutions.standing.evaluate("local");
      const recoveryMs = +(performance.now() - tRec).toFixed(2);
      const found = new Map<string, number>();
      const mt = ((await goOp("mandate.list", {})).mandates as { mandateId: string; episodes: { caseId: string; status: string }[] }[]).find((m) => m.mandateId === mandateIds[targetTeam])!;
      for (const ep of mt.episodes) {
        const c = (await institutions.read<InstitutionCase>("local", caseThread(ep.caseId))).record;
        if (c?.facts?.n === 40000 && ep.status === "settled") found.set(id, (found.get(id) ?? 0) + 1);
      }
      scenarios.degraded = { failClosedRefused: refused.has(id), latencyMs: dist(lats), recoveryMs, ledger: verifyEventLedger(expected, found) };
    }
    // 5. Recovery: simulate restart by replacing StandingWork instance against the same durable store.
    {
      const targetTeam = Math.min(3, teams - 1);
      const id = "recovery-0";
      const t0 = performance.now();
      await goOp("mandate.observe", { source: `s${targetTeam}`, type: "t", eventId: id, facts: { n: 50000 } });
      institutions = makeInstitutions(); // fresh in-memory state; must reconcile purely from durable records
      const tRec = performance.now();
      await institutions.standing.evaluate("local");
      const reconcileMs = +(performance.now() - tRec).toFixed(2);
      const found = new Map<string, number>();
      const mt = ((await goOp("mandate.list", {})).mandates as { mandateId: string; episodes: { caseId: string; status: string }[] }[]).find((m) => m.mandateId === mandateIds[targetTeam])!;
      for (const ep of mt.episodes) {
        const c = (await institutions.read<InstitutionCase>("local", caseThread(ep.caseId))).record;
        if (c?.facts?.n === 50000 && ep.status === "settled") found.set(id, (found.get(id) ?? 0) + 1);
      }
      scenarios.recovery = { latencyMs: dist([performance.now() - t0]), reconcileMs, ledger: verifyEventLedger([id], found) };
    }
  }

  const attention = await measured(() => goOp("institution.attention", {}), 1);
  const denom = Math.max(1, independentlySettled);
  const workReads = workCountAfter.reads - workCountBefore.reads;
  const workWrites = workCountAfter.writes - workCountBefore.writes;
  const workMessages = workCountAfter.messages - workCountBefore.messages;
  const workKb = (workCountAfter.bytes - workCountBefore.bytes) / 1024;
  const sfLatDelta = seaForge ? seaForge.metrics.latenciesMs.slice(sfLatStart, sfLatEnd) : [];
  const sfServerProcCpuMs = sfProcCpuBefore !== null && sfProcCpuAfter !== null ? +(sfProcCpuAfter - sfProcCpuBefore).toFixed(2) : null;
  const sfCallerWaitCpuMs = +(sfWaitCpuAfter - sfWaitCpuBefore).toFixed(2);
  const resWorkDiff = diffResources(resWorkStart, resWorkEnd);

  const totalCoordMs = phase.coordMs.reduce((a, b) => a + b, 0);
  const totalAuthMs = sfLatDelta.reduce((a, b) => a + b, 0);
  const totalEvCheckMs = phase.evidenceMs.reduce((a, b) => a + b, 0);
  const totalSettleCheckMs = phase.settlementMs.reduce((a, b) => a + b, 0);
  const adminTotalMs = totalAuthMs + totalEvCheckMs + totalSettleCheckMs + adminStepMs;
  const pureCoordMs = Math.max(0, totalCoordMs - evalAuthMs - productiveMs - adminStepMs);
  const productiveBasisMs = Math.max(0.001, productiveMs);

  const report = {
    schemaVersion: 1,
    workloadSignature: signature,
    spec,
    participantsKind: "fixed-program",
    disclaimer: "Fixed-program participants measure coordination, authority, evidence, and settlement machinery only; no claim is made about large-scale collective model thinking quality.",
    modelCalls,
    joining,
    asleepCold,
    asleep,
    attention,
    throughputEps: dist(phase.throughputEps),
    latencyMs: {
      queue: dist(phase.queueMs),
      event: dist(phase.eventMs),
      coordination: dist(phase.coordMs),
      authority: dist(sfLatDelta),
      evidence: dist(phase.evidenceMs),
      settlement: dist(phase.settlementMs),
      evidenceProduction: dist(phase.evidenceProductionMs),
      settlementExecution: dist(phase.settlementExecutionMs),
    },
    workBreakdown: {
      productiveSteps,
      adminSteps,
      productiveMs: +productiveMs.toFixed(4),
      coordinationMs: +pureCoordMs.toFixed(3),
      adminStepMs: +adminStepMs.toFixed(4),
      authorityMs: +totalAuthMs.toFixed(3),
      evidenceCheckMs: +totalEvCheckMs.toFixed(3),
      settlementCheckMs: +totalSettleCheckMs.toFixed(3),
      adminTotalMs: +adminTotalMs.toFixed(3),
      coordinationStepsRatio: +(independentlySettled / Math.max(1, productiveSteps)).toFixed(3),
      adminStepsRatio: +(adminSteps / Math.max(1, productiveSteps)).toFixed(3),
    },
    perSettledCase: {
      independentlySettled,
      usefulWithEvidence,
      reads: +(workReads / denom).toFixed(3),
      writes: +(workWrites / denom).toFixed(3),
      messages: +(workMessages / denom).toFixed(3),
      kb: +(workKb / denom).toFixed(3),
      cpuMs: +(resWorkDiff.cpuTotalMs / denom).toFixed(3),
      humanInterventions,
      humanInterventionsPerSettledCase: +(humanInterventions / denom).toFixed(3),
      coordinationToProductiveRatio: +(pureCoordMs / productiveBasisMs).toFixed(3),
      adminToProductiveRatio: +(adminTotalMs / productiveBasisMs).toFixed(3),
    },
    separateCosts: {
      authority: {
        enabled: useAuthority,
        calls: sfCallsAfter - sfCallsBefore,
        errors: sfErrorsAfter - sfErrorsBefore,
        serverProcCpuMs: sfServerProcCpuMs,
        callerWaitCpuMs: sfCallerWaitCpuMs,
        totalCallsIncludingExtraPhases: seaForge?.metrics.calls ?? 0,
        totalErrorsIncludingExtraPhases: seaForge?.metrics.errors ?? 0,
        seaForgeStorageBytes: seaForge ? await dirBytes(seaForge.root) : 0,
        latencyMs: dist(sfLatDelta),
      },
      // `check*` is the later verification of the records; `execution*` is the step itself running. Processor use is measured for the checks only.
      evidence: { checks: phase.evidenceMs.length, cpuMs: +phase.evidenceCpuMs.toFixed(2), latencyMs: dist(phase.evidenceMs), executionLatencyMs: dist(phase.evidenceProductionMs), executionCpuMs: +phase.evidenceProductionCpuMs.toFixed(3), executedSteps: phase.evidenceProductionMs.length },
      settlement: { checks: phase.settlementMs.length, cpuMs: +phase.settlementCpuMs.toFixed(2), latencyMs: dist(phase.settlementMs), executionLatencyMs: dist(phase.settlementExecutionMs), executionCpuMs: +phase.settlementExecutionCpuMs.toFixed(3), executedSteps: phase.settlementExecutionMs.length },
    },
    resources: {
      setup: diffResources(resSetupStart, resAfterSetup),
      workload: resWorkDiff,
    },
    unauthorizedMixed: {
      attempted: unauthorizedAttempted,
      deniedSpecific: unauthorizedDeniedSpecific,
      otherErrors: unauthorizedOtherError,
      admitted: unauthorizedAdmitted,
      casesCreated: unauthorizedCases,
    },
    events,
    settledCases: settledBeforeRedelivery,
    repeatedOnRedelivery: settledAfterRedelivery - settledBeforeRedelivery,
    eventLedger,
    ...(trackCohort ? { cohortSamples } : {}),
    ...(scenarios ? { scenarios } : {}),
  };

  const jsonOut = JSON.stringify(report, null, 2);
  if (outPath) await writeFile(outPath, `${jsonOut}\n`);
  console.log(JSON.stringify(report));
} finally {
  await app?.stop();
  await seaForge?.stop();
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
