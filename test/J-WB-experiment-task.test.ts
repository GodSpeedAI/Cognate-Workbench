// Journey J-WB-experiment-task (#229): an approved experiment Task schedules its declared rounds
// as contained attempts and stops at the frozen budget/rule boundary; every round — settled,
// refused, incomplete or budget-interrupted — is recorded with its reason; retries stay in their
// round; the comparison settlement SEA-Forge returns is recorded fold-visibly and surfaced via
// experiment.status; local judging is a labelled assertion only; state survives restart.
//
// Fake-seam legs inject a scripted attempt executor + fake SEA settle seam. The live leg runs the
// #221 rig (startLiveCell + provisionSigner + verified bwrap): one contained governed attempt
// judged accepted by SEA-Forge, then a real comparison settlement presented on its operation.
// NOT_RUN without the stack env; fails instead of skipping under COGNATE_REQUIRE_*.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { LOCAL_OPERATOR, startServer, type AppServer } from "../src/server.ts";
import { LOCAL_LABEL_ONLY } from "../src/settlement/provenance.ts";
import {
  LOCAL_LABEL_AUTHORITY, declarationClaimedDigest, roundIdFor, roundQualificationOf,
  type ExperimentAttemptExecutor, type ExperimentAttemptOutcome, type ExperimentDeclaration, type ExperimentRound, type ExperimentSeaForge,
} from "../src/cognitive/experiment.ts";
import { withTempHome, bootAimock } from "./helpers.ts";
import { WORLD_EVENTS, foldLineage, worldHash, worldManifest } from "../src/cognitive/world.ts";
import { latestApprovedCriterionPayload } from "../src/workbench/criterion.ts";
import { gitWorkspace, liveSettlementTest, startLiveCell, until } from "./liveSettlement.ts";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";

const clientFor = (app: AppServer) => createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
const eventsOf = async (app: AppServer) => { const out: { position: number; eventType: string; payload: any }[] = []; for await (const e of app.runtime.service.events(LOCAL_OPERATOR, {})) out.push({ position: e.position, eventType: e.eventType, payload: e.payload }); return out; };

const IDENTITY = "comparison:cge229-fake";
const declaration = (over: Partial<ExperimentDeclaration> = {}): ExperimentDeclaration => ({
  version: "cge.experiment-declaration.v1",
  comparison: { owner: "cognate-workbench", kind: "comparison", identity: IDENTITY, revision: "rev-1" },
  task: { owner: "cognate-workbench", kind: "task", identity: "task:t229", revision: "rev-1" },
  contract: { owner: "cognate-workbench", kind: "contract", identity: "contract:t229", revision: "rev-1" },
  baseline: "rev-1 material",
  intervention: "apply the candidate intervention",
  scoring_command: "score the material",
  repeats: 2, budget: 10, allocation: "sequential",
  eligibility: "approved criterion present",
  rule: { rule: "regression_majority", min_passes: 1, repeats: 2 },
  observable_property: "material accepted",
  comparison_conditions: ["rev-1 material"],
  independent_unit: "task:t229",
  ...over,
});

interface FakeSea { sea: ExperimentSeaForge; calls: { operationId: string; worldRef: string; chain: any }[] }
const fakeSea = (refuse = false): FakeSea => {
  const calls: FakeSea["calls"] = [];
  const sea: ExperimentSeaForge = {
    settle: (async (operationId: string, worldRef: string, _crit: undefined, chain: any) => {
      calls.push({ operationId, worldRef, chain });
      if (refuse) {
        return { ok: true, peerVerified: false, status: "settled", final: true, replayed: false, envelope: {}, ledgerEntry: "ledger-fake", comparisonSettlement: { kind: "refused", refusal: { error: "unresolved_lineage: linked round missing", error_class: "comparison_settlement_refused" } } } as never;
      }
      const inputs = chain.inputs;
      const supported = inputs.kind === "regression" ? inputs.tasks.every((t: any) => t.passes >= 1) : true;
      return {
        ok: true, peerVerified: false, status: "settled", final: true, replayed: false, envelope: {}, ledgerEntry: "ledger-fake",
        comparisonSettlement: { kind: "settlement", settlement: { version: "cge.comparison-settlement.v1", settlement_id: `comparison-settlement:${chain.declaration.comparison.identity}`, comparison: chain.declaration.comparison, rule: chain.declaration.rule.rule, outcome: supported ? "supported" : "contradicted", eligible: true, decision: supported ? "supported" : "contradicted", independent_unit: chain.declaration.independent_unit, lineage: chain.lineage ?? [], exclusions: chain.exclusions ?? [], unresolved: [] } },
      } as never;
    }) as ExperimentSeaForge["settle"],
  };
  return { sea, calls };
};

const accepted = (n: number): ExperimentAttemptOutcome => ({ status: "decided", qualification: "accepted", attemptId: `attempt-run-${n}`, runId: `run-${n}`, operationId: `op-${n}`, worldRef: "world-fake", decisionId: `criterion-decision:crit:ac-1:attempt-run-${n}` });

async function bootFake(home: string, executor: ExperimentAttemptExecutor, sea: ExperimentSeaForge) {
  const app = await startServer({ executionPosture: "uncontained-local", devAuth: true, port: 0, home, experimentAttemptExecutor: executor, experimentSeaForge: sea });
  const client = clientFor(app);
  const repo = join(home, "repo");
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "score.txt"), "1");
  await client.invoke("case.open", { caseId: "S229", desiredOutcome: "experiment rounds" });
  const { criterionHash } = (await client.invoke("criterion.freeze", { caseId: "S229", spec: { version: 1, requiredChecks: ["score"], observed: ["rebuild"], unobserved: [], guardrails: [], protectedInvariants: [] } })) as { criterionHash: string };
  const baseline = (await client.invoke("world.freeze", { caseId: "S229", kind: "baseline", worldId: "local", root: repo, criterionHash })) as { worldHash: string };
  const run = (d: ExperimentDeclaration) => client.invoke("experiment.round", { caseId: "S229", taskId: "t229", sessionId: "sess-229", workspaceId: "ws-229", declaration: d as never, baselineHash: baseline.worldHash }) as Promise<any>;
  return { app, client, repo, criterionHash, baseline, run };
}

describe("J-WB-experiment-task (fake seams)", () => {
  test("AC1 advance-to-budget: stops at the frozen budget, comparison presented once", async () => {
    await withTempHome(async (home) => {
      let n = 0;
      const { sea, calls } = fakeSea();
      const { app, client, run } = await bootFake(home, async () => accepted(++n), sea);
      try {
        const out = await run(declaration({ repeats: 5, budget: 3, rule: { rule: "regression_majority", min_passes: 1, repeats: 5 } }));
        expect(out.rounds).toEqual([roundIdFor(IDENTITY, 0), roundIdFor(IDENTITY, 1), roundIdFor(IDENTITY, 2)]);
        expect(out.attemptsUsed).toBe(3);
        expect(out.stoppedReason).toBe("budget-exhausted");
        expect(out.comparisonStatus).toBe("settlement");
        expect(out.comparisonOutcome).toBe("supported");
        expect(calls).toHaveLength(1);
        expect(calls[0]!.chain.budget_exhausted).toBe(true);
        expect(calls[0]!.chain.lineage).toHaveLength(3);
        const evs = await eventsOf(app);
        const rounds = evs.filter((e) => e.eventType.startsWith("experiment.round")).map((e) => e.payload as ExperimentRound);
        expect(rounds.map((r) => r.roundId)).toEqual([roundIdFor(IDENTITY, 0), roundIdFor(IDENTITY, 1), roundIdFor(IDENTITY, 2)]);
        expect(rounds.every((r) => r.qualification === "accepted" && r.attempts?.length === 1)).toBe(true);
        const status = (await client.invoke("experiment.status", { caseId: "S229" })) as any;
        expect(status.nextIndex).toBe(3);
        expect(status.comparison.outcome).toBe("supported");
        expect(status.comparison.counts.lineage).toBe(3);
        expect(status.comparison.uncertainty).toBeNull();
        expect(status.roundList).toHaveLength(3);
      } finally { try { await client.close(); } finally { await app.stop(); } }
    });
  }, 120_000);

  test("AC1 repeats-complete: rule inputs derive from rounds; re-invocation is a no-op", async () => {
    await withTempHome(async (home) => {
      let n = 0;
      const { sea, calls } = fakeSea();
      const { app, client, run } = await bootFake(home, async () => accepted(++n), sea);
      try {
        const d = declaration();
        const out = await run(d);
        expect(out.rounds).toHaveLength(2);
        expect(out.stoppedReason).toBe("repeats-complete");
        expect(calls).toHaveLength(1);
        expect(calls[0]!.chain.inputs).toEqual({ kind: "regression", tasks: [{ task_id: "task:t229", passes: 2, repeats: 2 }] });
        expect(calls[0]!.chain.declaration_digest.sha256).toBe(declarationClaimedDigest(d).sha256);
        expect(calls[0]!.chain.exclusions).toEqual([]);
        const out2 = await run(d);
        expect(out2.rounds).toEqual([]);
        expect(calls).toHaveLength(1); // comparison already recorded: never re-presented
        const evs = await eventsOf(app);
        expect(evs.filter((e) => e.eventType === "experiment.declared")).toHaveLength(1);
        expect(evs.filter((e) => e.eventType === "experiment.comparison.recorded")).toHaveLength(1);
      } finally { try { await client.close(); } finally { await app.stop(); } }
    });
  }, 120_000);

  test("AC3+AC4 retry stays in its round; refused/incomplete/budget rounds recorded with reasons", async () => {
    await withTempHome(async (home) => {
      let n = 0;
      const executor: ExperimentAttemptExecutor = async (req) => {
        n += 1;
        if (req.roundId.endsWith("#0")) return req.attemptIndex === 0 ? { status: "refused", attemptId: "attempt-r0a0", reason: "evidence-ineligible showing" } : accepted(n);
        return { status: "incomplete", attemptId: `attempt-r1a${req.attemptIndex}`, reason: "run failed before settlement" };
      };
      const { sea, calls } = fakeSea();
      const { app, client, run } = await bootFake(home, executor, sea);
      try {
        const out = await run(declaration({ repeats: 3, budget: 4, rule: { rule: "regression_majority", min_passes: 1, repeats: 3 } }));
        expect(out.attemptsUsed).toBe(4);
        expect(out.stoppedReason).toBe("budget-exhausted");
        const evs = await eventsOf(app);
        const rounds = evs.filter((e) => e.eventType.startsWith("experiment.round")).map((e) => e.payload as ExperimentRound);
        expect(rounds).toHaveLength(2);
        // Retry preserved earlier attempts inside round #0 under the same roundId.
        expect(rounds[0]!.attempts).toHaveLength(2);
        expect(rounds[0]!.attempts![0]).toMatchObject({ attemptId: "attempt-r0a0", reason: "evidence-ineligible showing" });
        expect(rounds[0]!.attempts![0]!.qualification).toBeUndefined();
        expect(rounds[0]!.qualification).toBe("accepted");
        // Budget-interrupted round recorded, not thrown away.
        expect(rounds[1]!.status).toBe("budget-exhausted");
        expect(rounds[1]!.exclusionReason).toBe("budget_exhausted");
        expect(rounds[1]!.attempts).toHaveLength(2);
        expect(evs.some((e) => e.eventType === "experiment.round.recorded")).toBe(true);
        expect(calls[0]!.chain.exclusions).toEqual([expect.objectContaining({ opportunity: roundIdFor(IDENTITY, 1), reason: "budget_exhausted" })]);
        expect(calls[0]!.chain.lineage).toHaveLength(1);
      } finally { try { await client.close(); } finally { await app.stop(); } }
    });
  }, 120_000);

  test("AC6 demoted judging: local label is marked non-authoritative; legacy rounds replay labelled", async () => {
    await withTempHome(async (home) => {
      let n = 0;
      const { sea } = fakeSea();
      const { app, client, run } = await bootFake(home, async () => accepted(++n), sea);
      try {
        await run(declaration());
        const evs = await eventsOf(app);
        const round = evs.find((e) => e.eventType === "experiment.round.completed")!.payload as ExperimentRound;
        // No score channel ⇒ the local judge labels escalate/invalid, yet SEA qualification stands.
        expect(round.localLabel).toEqual({ result: "invalid", decision: "escalate", authority: LOCAL_LABEL_AUTHORITY });
        expect(round.qualification).toBe("accepted");
        expect(LOCAL_LABEL_ONLY).toEqual({ verdictAuthority: "local-label-only" });
        const status = (await client.invoke("experiment.status", { caseId: "S229" })) as any;
        expect(status.roundList[0].qualification).toBe("accepted");
        expect(status.roundList[0].localLabel.authority).toBe("local-label-only");
        // Legacy fold: a pre-#229 record replays with its label, never upgraded to SEA standing.
        const legacy = { roundId: "old#0", caseId: "S229", parentWorldHash: "p", criterionHash: "c", methodHash: "m", hypothesis: "h", operation: "op", result: "improved", decision: "retain", startedPosition: 0, completedPosition: 1 } as ExperimentRound;
        expect(roundQualificationOf(legacy)).toBe("legacy-local-label");
      } finally { try { await client.close(); } finally { await app.stop(); } }
    });
  }, 120_000);

  test("AC7 restart resume: crash mid-rounds resumes from the fold without duplicates", async () => {
    await withTempHome(async (home) => {
      let n = 0;
      const crashing: ExperimentAttemptExecutor = async (req) => {
        if (req.roundId.endsWith("#1")) throw new Error("simulated crash mid-round");
        return accepted(++n);
      };
      const { sea, calls } = fakeSea();
      const first = await bootFake(home, crashing, sea);
      await expect(first.run(declaration({ repeats: 3, budget: 10, rule: { rule: "regression_majority", min_passes: 1, repeats: 3 } }))).rejects.toThrow(/simulated crash/);
      const firstEvents = await eventsOf(first.app);
      expect(firstEvents.filter((e) => e.eventType.startsWith("experiment.round"))).toHaveLength(1);
      await first.client.close();
      await first.app.stop();
      // Restart on the same home with a healthy executor: fold-derived next index resumes at #1.
      const second = await bootFake(home, async () => accepted(++n), sea);
      try {
        const out = await second.run(declaration({ repeats: 3, budget: 10, rule: { rule: "regression_majority", min_passes: 1, repeats: 3 } }));
        expect(out.rounds).toEqual([roundIdFor(IDENTITY, 1), roundIdFor(IDENTITY, 2)]);
        const evs = await eventsOf(second.app);
        const rounds = evs.filter((e) => e.eventType.startsWith("experiment.round")).map((e) => e.payload as ExperimentRound);
        expect(rounds.map((r) => r.roundId)).toEqual([roundIdFor(IDENTITY, 0), roundIdFor(IDENTITY, 1), roundIdFor(IDENTITY, 2)]);
        expect(new Set(rounds.map((r) => r.roundId)).size).toBe(3);
        expect(calls).toHaveLength(1); // one comparison settlement across the restart
        expect(evs.filter((e) => e.eventType === "experiment.comparison.recorded")).toHaveLength(1);
      } finally { try { await second.client.close(); } finally { await second.app.stop(); } }
    });
  }, 180_000);

  test("AC5 comparison refusal is recorded fold-visibly and never re-presented", async () => {
    await withTempHome(async (home) => {
      let n = 0;
      const { sea, calls } = fakeSea(true);
      const { app, client, run } = await bootFake(home, async () => accepted(++n), sea);
      try {
        const d = declaration();
        const out = await run(d);
        expect(out.comparisonStatus).toBe("refused");
        await run(d);
        expect(calls).toHaveLength(1);
        const status = (await client.invoke("experiment.status", { caseId: "S229" })) as any;
        expect(status.comparison.kind).toBe("refused");
        expect(status.comparison.reason).toMatch(/unresolved_lineage/);
      } finally { try { await client.close(); } finally { await app.stop(); } }
    });
  }, 120_000);

  test("declaration freeze: empty allocation refuses; substitution at the same revision refuses", async () => {
    await withTempHome(async (home) => {
      let n = 0;
      const { sea } = fakeSea();
      const { app, client, run } = await bootFake(home, async () => accepted(++n), sea);
      try {
        await expect(run(declaration({ allocation: "" }))).rejects.toThrow(/allocation/);
        await run(declaration());
        await expect(run(declaration({ baseline: "different baseline" }))).rejects.toThrow(/differs from the frozen declaration/);
        const evs = await eventsOf(app);
        expect(evs.filter((e) => e.eventType === "experiment.declared")).toHaveLength(1);
      } finally { try { await client.close(); } finally { await app.stop(); } }
    });
  }, 120_000);
});

describe("PR #74 thread fixes", () => {
  test("T1 (cognitive.ts:348): labelled local verdict does not promote settledHead; historical unlabelled replay still does", () => {
    const base = { files: { "a.txt": "h1" }, semanticModelHash: "m", policyHash: "p", environmentHash: "e" };
    const s0 = worldHash(worldManifest(base));
    const c1 = worldHash(worldManifest({ ...base, files: { "a.txt": "h2" } }));
    const evs = [
      { position: 1, eventType: WORLD_EVENTS.baseline, payload: { worldHash: s0, caseId: "k", manifest: worldManifest(base) } },
      { position: 2, eventType: WORLD_EVENTS.candidate, payload: { candidateHash: c1, parentWorldHash: s0, caseId: "k" } },
    ];
    const labelled = foldLineage([...evs, { position: 3, eventType: WORLD_EVENTS.settled, payload: { worldHash: c1, caseId: "k", verdictAuthority: "local-label-only", settlementScope: "local", receiptRef: null } }]);
    expect(labelled.settledHead).toBe(s0);
    expect(labelled.worlds.get(c1)?.status).toBe("candidate");
    const historical = foldLineage([...evs, { position: 3, eventType: WORLD_EVENTS.settled, payload: { worldHash: c1, caseId: "k", authority: { actorId: "u" } } }]);
    expect(historical.settledHead).toBe(c1);
    expect(historical.worlds.get(c1)?.status).toBe("settled");
    // Scoped correction (CI shard 2/4): an explicit human world.settle act in a legacy
    // workspace carries settlementAct provenance beside the label and IS the legacy writer —
    // it promotes (J-COG-cleanup semantics); only act-less assertion labels never promote.
    const humanAct = foldLineage([...evs, { position: 3, eventType: WORLD_EVENTS.settled, payload: { worldHash: c1, caseId: "k", verdictAuthority: "local-label-only", settlementAct: "human-world-settle", settlementScope: "local", receiptRef: null, authority: { actorId: "u", kind: "user" } } }]);
    expect(humanAct.settledHead).toBe(c1);
    expect(humanAct.worlds.get(c1)?.status).toBe("settled");
  });

  test("T5 (cognitive.ts:541): approval selection filters by event type; settlement payloads cannot hide it", () => {
    const evs = [
      { position: 1, eventType: "workbench.task.criterion.approved", payload: { taskId: "t1", criterionId: "crit:ac-1", digest: "a".repeat(64) } },
      { position: 2, eventType: "workbench.settlement.recorded", payload: { taskId: "t1", criterionId: "crit:ac-1", runId: "r1" } },
    ];
    expect(latestApprovedCriterionPayload(evs, "t1")).toMatchObject({ digest: "a".repeat(64) });
    expect(latestApprovedCriterionPayload(evs, "other")).toBeUndefined();
  });

  test("T6 (cognitive.ts:550): concurrent experiment.round calls cannot record duplicate round 0", async () => {
    await withTempHome(async (home) => {
      let n = 0;
      const { sea, calls } = fakeSea();
      const slow: ExperimentAttemptExecutor = async () => { await Bun.sleep(40); return accepted(++n); };
      const { app, client, run } = await bootFake(home, slow, sea);
      try {
        const d = declaration({ repeats: 2, budget: 10, rule: { rule: "regression_majority", min_passes: 1, repeats: 2 } });
        await Promise.all([run(d), run(d)]);
        const evs = await eventsOf(app);
        const rounds = evs.filter((e) => e.eventType.startsWith("experiment.round")).map((e) => e.payload as ExperimentRound);
        expect(rounds.map((r) => r.roundId)).toEqual([roundIdFor(IDENTITY, 0), roundIdFor(IDENTITY, 1)]);
        expect(calls).toHaveLength(1);
      } finally { try { await client.close(); } finally { await app.stop(); } }
    });
  }, 120_000);

  test("T2 (cognitive.ts:470): declaration.task mismatched to taskId refuses before any attempt", async () => {
    await withTempHome(async (home) => {
      let executed = 0;
      const { sea } = fakeSea();
      const { app, client, run } = await bootFake(home, async () => { executed += 1; return accepted(executed); }, sea);
      try {
        await expect(run(declaration({ task: { owner: "cognate-workbench", kind: "task", identity: "task:other-task", revision: "rev-1" } }))).rejects.toThrow(/does not name task|mismatch/);
        expect(executed).toBe(0);
        const evs = await eventsOf(app);
        expect(evs.some((e) => e.eventType.startsWith("experiment.round"))).toBe(false);
      } finally { try { await client.close(); } finally { await app.stop(); } }
    });
  }, 120_000);
});

const REV1_BYTES = '{"schemaVersion":1,"name":"sample"}\n';
const SCRIPT_PATH = join(import.meta.dir, "fixtures/cge221/config-migrate-verify.py");
const COMPARISON_ID = "comparison:cge229-live";

interface LiveCtx {
  readonly aimock: Awaited<ReturnType<typeof bootAimock>>;
  readonly cell: Awaited<ReturnType<typeof startLiveCell>>;
  readonly app: Awaited<ReturnType<typeof import("../src/server.ts").startServer>>;
  readonly client: ReturnType<typeof createClient>;
  readonly OP: typeof LOCAL_OPERATOR;
  readonly script: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly taskId: string;
  stop(): Promise<void>;
}

async function bootLive(opts: { readonly attemptTimeoutMs?: number } = {}): Promise<LiveCtx> {
  const aimock = await bootAimock();
  let cell: Awaited<ReturnType<typeof startLiveCell>> | undefined;
  let app: Awaited<ReturnType<typeof import("../src/server.ts").startServer>> | undefined;
  let client: ReturnType<typeof createClient> | undefined;
  const stop = async () => {
    try { await client?.close(); } catch { /* ignore */ }
    try { await app?.stop(); } catch { /* ignore */ }
    try { await aimock.stop(); } catch { /* ignore */ }
    try { await cell?.stop(); } catch { /* ignore */ }
  };
  try {
    cell = await startLiveCell("wb-cge229", { provisionSigner: true });
    expect(cell.signer?.keyId).toBeTruthy();
    const script = (await readFile(SCRIPT_PATH, "utf8")).trim();
    const home = join(cell.root, "home");
    const { startServer, LOCAL_OPERATOR: OP } = await import("../src/server.ts");
    app = await startServer({ devAuth: true, port: 0, home, containmentConfig: cell.containmentConfig, externalAuthority: cell.externalAuthority, realitytrace: cell.realitytrace, ...(opts.attemptTimeoutMs !== undefined ? { experimentAttemptTimeoutMs: opts.attemptTimeoutMs } : {}) });
    client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(OP)), caller: OP });
    await client.invoke("model.configure", { providerId: "mock", baseURL: `http://127.0.0.1:${aimock.port}/v1`, protocol: "openai-compatible", model: "mock-model-1", apiKey: "" });
    const dir = join(cell.root, "ws-cfg229");
    await gitWorkspace(dir, { "config.json": REV1_BYTES });
    const { workspaceId } = await client.invoke("workspace.contained.select", { path: dir }) as { workspaceId: string };
    const { sessionId } = await client.invoke("session.create", { workspaceId, requestId: crypto.randomUUID() }) as { sessionId: string };
    await until(() => app!.runtime.service.readProjection(OP, { name: "sessions" }).then((r) => r.rows.some((row) => row.key === sessionId)), Boolean, "session row folded", 30_000);
    const { taskId } = await client.invoke("task.create", { title: "Migrate config for #229", workspaceId, contract: { acceptance: [{ id: "ac-1", kind: "test", description: "config.json parses with schemaVersion integer 2 and name sample", required: true }] } }) as { taskId: string };
    await until(() => app!.runtime.service.readProjection(OP, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}`)), Boolean, "task row folded", 30_000);
    await client.invoke("session.task.bind", { sessionId, taskId });
    await until(() => app!.runtime.service.readProjection(OP, { name: "session-task-bindings" }).then((r) => r.rows.some((row) => (row.value as { sessionId?: string; taskId?: string }).sessionId === sessionId && (row.value as { taskId?: string }).taskId === taskId)), Boolean, "session binding folded", 30_000);
    await client.invoke("task.criterion.approve", { taskId, requirementSource: "issue:test#229-live", instrument: { identity: "instrument:config-migrate-check", revision: "rev-1", executable: "python3", controlledInputs: ["-c", script], materialUnderTest: { identity: "material:config.json", revision: "rev-2-edited" } } });
    await until(() => app!.runtime.service.readProjection(OP, { name: "workbench" }).then((r) => r.rows.some((row) => row.key === `task/${taskId}` && (row.value as { approvedCriterion?: { criterionId?: string } }).approvedCriterion?.criterionId === "crit:ac-1")), Boolean, "approved criterion folded", 30_000);
    return { aimock, cell, app, client, OP, script, workspaceId, sessionId, taskId, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const liveDeclaration = (taskId: string, script: string): ExperimentDeclaration => ({
  version: "cge.experiment-declaration.v1",
  comparison: { owner: "cognate-workbench", kind: "comparison", identity: COMPARISON_ID, revision: "rev-1" },
  task: { owner: "cognate-workbench", kind: "task", identity: `task:${taskId}`, revision: "rev-1" },
  contract: { owner: "cognate-workbench", kind: "contract", identity: `contract:${taskId}`, revision: "rev-1" },
  baseline: "rev-1 config.json",
  intervention: "[[scenario:config-migrate]] migrate config.json schemaVersion 1 to 2",
  scoring_command: `python3 -c ${script}`,
  repeats: 1, budget: 1, allocation: "sequential",
  eligibility: "approved criterion present",
  rule: { rule: "regression_majority", min_passes: 1, repeats: 1 },
  observable_property: "config.json schemaVersion integer 2",
  comparison_conditions: ["rev-1 material baseline"],
  independent_unit: `task:${taskId}`,
});

liveSettlementTest("#229 (live): contained attempt settles, SEA comparison settlement recorded", async () => {
  const ctx = await bootLive();
  const { app, client, OP, script, workspaceId, sessionId, taskId } = ctx;
  try {
    // T2 (cognitive.ts:470): an unbound session refuses before any attempt executes — the
    // runtime would otherwise resolve some other Task's criterion from the session.
    const { sessionId: strayId } = await client.invoke("session.create", { workspaceId, requestId: crypto.randomUUID() }) as { sessionId: string };
    await until(() => app.runtime.service.readProjection(OP, { name: "sessions" }).then((r) => r.rows.some((row) => row.key === strayId)), Boolean, "stray session folded", 30_000);
    await expect(client.invoke("experiment.round", { caseId: "S229LIVE", taskId, sessionId: strayId, workspaceId, declaration: liveDeclaration(taskId, script) as never })).rejects.toThrow(/not bound to task/);
    expect((await eventsOf(app)).some((e) => e.eventType.startsWith("experiment.round"))).toBe(false);

    const d = liveDeclaration(taskId, script);
    const out = await client.invoke("experiment.round", { caseId: "S229LIVE", taskId, sessionId, workspaceId, declaration: d as never }) as any;
    expect(out.rounds).toEqual([roundIdFor(COMPARISON_ID, 0)]);
    expect(out.comparisonStatus).toBe("settlement");
    expect(out.comparisonOutcome).toBe("supported");

    const evs = await eventsOf(app);
    const round = evs.find((e) => e.eventType === "experiment.round.completed")!.payload as ExperimentRound;
    expect(round.qualification).toBe("accepted");
    expect(round.attempts).toHaveLength(1);
    expect(typeof round.attempts![0]!.decisionId).toBe("string");
    expect(round.localLabel?.authority).toBe("local-label-only"); // demoted label never decides
    const comparison = evs.find((e) => e.eventType === "experiment.comparison.recorded")!.payload;
    expect(comparison.kind).toBe("settlement");
    expect(comparison.settlement.settlement_id).toBe(`comparison-settlement:${COMPARISON_ID}`);
    expect(comparison.settlement.outcome).toBe("supported");
    expect(comparison.settlement.lineage.map((r: any) => r.identity)).toContain(round.attempts![0]!.decisionId);
    const status = (await client.invoke("experiment.status", { caseId: "S229LIVE" })) as any;
    expect(status.comparison.outcome).toBe("supported");
    expect(status.comparison.counts.lineage).toBe(1);
    expect(status.roundList[0].qualification).toBe("accepted");
  } finally {
    await ctx.stop();
  }
}, 900_000);

liveSettlementTest("#229 (live, PR74): attempt deadline cancels and drains the run before recording incomplete", async () => {
  // 1ms: the deadline is already past by the first poll after startRun (binding validation +
  // start alone exceed it), so the cancel-and-drain branch is exercised deterministically
  // rather than racing however fast the scripted run happens to finish.
  const ctx = await bootLive({ attemptTimeoutMs: 1 });
  const { app, client, OP, script, workspaceId, sessionId, taskId } = ctx;
  try {
    const out = await client.invoke("experiment.round", { caseId: "S229LIVE", taskId, sessionId, workspaceId, declaration: liveDeclaration(taskId, script) as never }) as any;
    expect(out.rounds).toEqual([roundIdFor(COMPARISON_ID, 0)]);
    const evs = await eventsOf(app);
    const round = evs.find((e) => e.eventType.startsWith("experiment.round"))!.payload as ExperimentRound;
    expect(round.status).toBe("budget-exhausted");
    expect(round.attempts).toHaveLength(1);
    expect(round.attempts![0]!.reason).toMatch(/timed out/);
    const runId = round.attempts![0]!.runId!;
    expect(typeof runId).toBe("string");
    // The abandoned run was cancelled and drained BEFORE the round was recorded: it is
    // terminal now, not still executing under a superseded attempt key.
    const run = await app.runtime.service.getRun(OP, { runId });
    expect(["cancelled", "failed"]).toContain(run.status);
  } finally {
    await ctx.stop();
  }
}, 900_000);
