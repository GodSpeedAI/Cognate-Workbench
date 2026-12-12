// Journey J-COG-search: bounded candidate search + method review (#229 migrated: rounds are
// declaration-scheduled contained attempts; the local judge is a demoted label, SEA qualification
// is authoritative).
// A frozen parent world and criterion; several isolated candidate rounds; failed candidates are
// discarded and stay rejected; the best is retained but NEVER settled automatically; a recurring
// residual yields a candidate-only MethodRecommendation; the active methodHash moves only on an
// explicit human decision.
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { LOCAL_OPERATOR, startServer, type AppServer } from "../src/server.ts";
import { foldLineage } from "../src/cognitive/world.ts";
import { foldSearch, type ExperimentAttemptExecutor, type ExperimentDeclaration, type ExperimentRound } from "../src/cognitive/experiment.ts";
import { withTempHome } from "./helpers.ts";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";

const clientFor = (app: AppServer) => createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
const events = async (app: AppServer) => { const out: { position: number; eventType: string; payload: any }[] = []; for await (const e of app.runtime.service.events(LOCAL_OPERATOR, {})) out.push({ position: e.position, eventType: e.eventType, payload: e.payload }); return out; };

const IDENTITY = "comparison:j-cog-search";
const DECLARATION: ExperimentDeclaration = {
  version: "cge.experiment-declaration.v1",
  comparison: { owner: "cognate-workbench", kind: "comparison", identity: IDENTITY, revision: "rev-1" },
  task: { owner: "cognate-workbench", kind: "task", identity: "task:j-cog-search", revision: "rev-1" },
  contract: { owner: "cognate-workbench", kind: "contract", identity: "contract:j-cog-search", revision: "rev-1" },
  baseline: "score baseline",
  intervention: "candidate change",
  scoring_command: "cat score.txt",
  repeats: 5, budget: 5, allocation: "sequential",
  eligibility: "approved criterion present",
  rule: { rule: "regression_majority", min_passes: 1, repeats: 5 },
  observable_property: "score improves",
  comparison_conditions: ["frozen baseline"],
  independent_unit: "task:j-cog-search",
};

// Scripted contained attempts: scores 4 (improved), 2 (regressed), failed (guard), 6, 7.
const SCRIPT: readonly { score?: number; qualification: "accepted" | "failed"; residual?: string }[] = [
  { score: 4, qualification: "accepted", residual: "disconnected from application path" },
  { score: 2, qualification: "accepted", residual: "disconnected from application path" },
  { qualification: "failed" },
  { score: 6, qualification: "accepted" },
  { score: 7, qualification: "accepted" },
];
let scriptIndex = 0;
const executor: ExperimentAttemptExecutor = async () => {
  const spec = SCRIPT[scriptIndex]!;
  scriptIndex += 1;
  const n = scriptIndex;
  return { status: "decided", qualification: spec.qualification, score: spec.score, residual: spec.residual, attemptId: `attempt-search-${n}`, operationId: `op-search-${n}`, worldRef: "world-search", decisionId: `criterion-decision:crit:score:attempt-search-${n}` };
};
const fakeSea = {
  settle: async () => ({
    ok: true, peerVerified: false, status: "settled", final: true, replayed: false, envelope: {}, ledgerEntry: "ledger-search",
    comparisonSettlement: { kind: "settlement", settlement: { version: "cge.comparison-settlement.v1", settlement_id: `comparison-settlement:${IDENTITY}`, comparison: DECLARATION.comparison, rule: "regression_majority", outcome: "supported", eligible: true, decision: "supported", independent_unit: DECLARATION.independent_unit, lineage: [], exclusions: [], unresolved: [] } },
  }) as never,
};

describe("J-COG-search", () => {
  test("bounded rounds, discard/retain, no auto-settlement, recommendation without promotion", async () => {
    await withTempHome(async (home) => {
      scriptIndex = 0;
      let app = await startServer({ executionPosture: "uncontained-local", devAuth: true, port: 0, home, experimentAttemptExecutor: executor, experimentSeaForge: fakeSea });
      let client = clientFor(app);
      try {
        const repo = join(home, "repo");
        await mkdir(repo, { recursive: true });
        await writeFile(join(repo, "score.txt"), "1");
        await writeFile(join(repo, "guard.sh"), "test -f score.txt\n");
        await client.invoke("case.open", { caseId: "S1", desiredOutcome: "reduce rebuild failures" });
        const { criterionHash } = (await client.invoke("criterion.freeze", { caseId: "S1", spec: { version: 1, requiredChecks: ["score"], observed: ["rebuild"], unobserved: [], guardrails: ["guard.sh"], protectedInvariants: [] } })) as { criterionHash: string };
        const baseline = (await client.invoke("world.freeze", { caseId: "S1", kind: "baseline", worldId: "local", root: repo, criterionHash })) as { worldHash: string };
        const method0 = ((await client.invoke("method.active", {})) as { methodHash: string }).methodHash;

        const runAll = () => client.invoke("experiment.round", { caseId: "S1", taskId: "j-cog-search", sessionId: "sess-search", workspaceId: "ws-search", declaration: DECLARATION as never, baselineHash: baseline.worldHash }) as Promise<any>;

        // eligibility is earned: with a frozen criterion and baseline it is available
        const status0 = (await client.invoke("experiment.status", { caseId: "S1", maxRounds: 5 })) as { eligibility: { available: boolean } };
        expect(status0.eligibility.available).toBe(true);

        const out = await runAll();
        expect(out.rounds).toHaveLength(5);
        expect(out.attemptsUsed).toBe(5);
        expect(out.stoppedReason).toBe("repeats-complete");

        const evs = await events(app);
        const rounds = evs.filter((e) => e.eventType === "experiment.round.completed").map((e) => e.payload as ExperimentRound);
        expect(rounds.map((r) => r.roundId)).toEqual([0, 1, 2, 3, 4].map((i) => `${IDENTITY}#${i}`));
        // Local labels (demoted assertions) still describe the score movement…
        expect(rounds.map((r) => r.localLabel?.result)).toEqual(["improved", "regressed", "invalid", "improved", "improved"]);
        expect(rounds.map((r) => r.localLabel?.decision)).toEqual(["retain", "discard", "escalate", "retain", "retain"]);
        expect(rounds.every((r) => r.localLabel?.authority === "local-label-only")).toBe(true);
        // …while authoritative qualification comes from the SEA-side outcomes.
        expect(rounds.map((r) => r.qualification)).toEqual(["accepted", "accepted", "failed", "accepted", "accepted"]);
        expect(rounds.every((r) => r.parentWorldHash === baseline.worldHash && r.criterionHash === criterionHash && r.methodHash === method0)).toBe(true);
        expect(foldSearch(rounds).bestRound?.roundId).toBe(`${IDENTITY}#4`);

        // the parent was never mutated; nothing settled
        expect(await readFile(join(repo, "score.txt"), "utf8")).toBe("1");
        const lineage = foldLineage(evs);
        expect(lineage.settledHead).toBe(baseline.worldHash);
        expect(evs.some((e) => e.eventType === "world.settled")).toBe(false);

        // budget/repeats enforced: a further invocation advances nothing
        const again = await runAll();
        expect(again.rounds).toEqual([]);
        expect((await events(app)).filter((e) => e.eventType === "experiment.round.completed")).toHaveLength(5);

        // method review: candidate recommendation only; active method unchanged
        const review = (await client.invoke("method.review", { caseId: "S1", scope: "cross-cutting feature changes" })) as { recommendations: { id: string; status: string; active: boolean; supporting: string[]; contradicting: string[] }[]; activeMethodHash: string };
        expect(review.recommendations).toHaveLength(1);
        expect(review.recommendations[0]).toMatchObject({ status: "candidate", active: false, supporting: [`${IDENTITY}#0`, `${IDENTITY}#1`] });
        expect(review.recommendations[0]!.contradicting.length).toBeGreaterThan(0);
        expect(((await client.invoke("method.active", {})) as { methodHash: string }).methodHash).toBe(method0);
        expect((await client.invoke("method.review", { caseId: "S1", scope: "x" })) as unknown).toBeDefined(); // idempotent: no duplicate recommendation events
        expect((await events(app)).filter((e) => e.eventType === "method.recommended")).toHaveLength(1);

        // restart: rounds, lineage and the unchanged active method reconstruct from events
        await client.close();
        await app.stop();
        app = await startServer({ executionPosture: "uncontained-local", devAuth: true, port: 0, home, experimentAttemptExecutor: executor, experimentSeaForge: fakeSea });
        client = clientFor(app);
        expect(((await client.invoke("method.active", {})) as { methodHash: string }).methodHash).toBe(method0);
        expect(foldSearch((await events(app)).filter((e) => e.eventType === "experiment.round.completed").map((e) => e.payload as ExperimentRound)).bestRound?.score).toBe(7);

        // only an explicit human decision moves the active method
        const acceptedRec = (await client.invoke("method.accept", { recommendationId: review.recommendations[0]!.id, method: { v: 2, rule: "require reachability evidence" } })) as { methodHash: string };
        expect(acceptedRec.methodHash).not.toBe(method0);
        expect(((await client.invoke("method.active", {})) as { methodHash: string }).methodHash).toBe(acceptedRec.methodHash);
        expect((await events(app)).find((e) => e.eventType === "method.accepted")!.payload).toMatchObject({ previousMethodHash: method0, acceptedBy: LOCAL_OPERATOR.actor.id });
        // the criterion in force is unchanged by any of it
        const status2 = (await client.invoke("experiment.status", { caseId: "S1" })) as { criterionHash: string };
        expect(status2.criterionHash).toBe(criterionHash);
      } finally {
        try { await client.close(); } finally { await app.stop(); }
      }
    });
  }, 120_000);
});
