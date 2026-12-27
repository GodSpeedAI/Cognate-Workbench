// SEA-Forge#145: governed `case.escalate` -> gauntlet run under a per-case token ceiling.
// Rulings R1-R8 (lane notes cge-145-gauntlet.md): WB billing CAS ledger is the reservation (no new
// escrow, no SEA counter); counter home is the WB billing ledger (tokens+USD) plus Cognate
// assignment spend; a Gauntlet-native frozen reference (answer-key + sha256 lock, dry-run
// preflight) is required in the case workspace; the capability is WB local-operator-only; accept
// is async (spawn + return) with completion via reconcile from the gauntlet checkpoint; the
// ceiling derives from the parent Expert Assignment budget when bound, else an explicit
// ceilingTokens is required, clamped to remaining with both numbers recorded; the clamp lands in
// a generated per-run gauntlet config; writeback is billing settle in tokens AND assignment spend
// (costUsd or "unknown" poison, fail-closed). Gauntlet results are evidence only.
//
// The gauntlet runner is faked at the seam: the fake writes a checkpoint JSON carrying
// budget_spent {tokens, cost_usd} exactly where a real run's checkpoint readback lands, and
// `readSpend` reads it back. The live gauntlet binary + Postgres leg is NOT_RUN (see lane report).
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { RLM_CAPABILITIES } from "@godspeedai/cognate-runtime-api";
import type { Caller } from "@godspeedai/cognate-runtime-api";
import { createRlmRegistry } from "@godspeedai/cognate-runtime-bun";
import type { Component } from "@godspeedai/cognate-kernel-api";
import { LOCAL_OPERATOR, startServer, type AppServer } from "../src/server.ts";
import { caseEscalateComponent, containedGauntletRunner, gauntletCheckpointPath, gauntletReservationDir, generatedGauntletConfigPath, renderClampedGauntletConfig, type GauntletRunner, type GauntletSpend } from "../src/capabilities/caseEscalate.ts";
import { expertModelGenerateComponent } from "../src/capabilities/expertModel.ts";
import { ExpertsService } from "../src/experts/service.ts";
import { freezeCriterion } from "../src/cognitive/criterion.ts";
import { governedRlmComponent } from "../src/capabilities/rlmGoverned.ts";
import {
  bookedCostUsd, caseGauntletReservationId, caseGauntletTokensForCase, gauntletBookedForAssignment,
  parseCaseGauntletReservationId, releaseModelCall, reserveGauntletCall, settleGauntletCall,
  EXPERTS_BILLING_THREAD, isBillingState, type BillingReservation, type BillingState,
} from "../src/experts/billing.ts";
import { ServiceError } from "@godspeedai/cognate-runtime-api";
import { configureDefaultRoutes, invoke, waitForAssignment, withExpertApp } from "./expert-helpers.ts";
import { withTempHome } from "./helpers.ts";

const SYSTEM: Caller = { actor: { id: "system", kind: "system" }, tenant: LOCAL_OPERATOR.tenant };

/** Gauntlet reference digest normalization (gauntlet-app reference/normalize.rs), reimplemented
 * here independently: CRLF/CR -> LF, trailing blank lines collapse to exactly one trailing LF
 * (empty -> empty), then SHA-256 hex. Nothing else is folded. */
export function gauntletReferenceDigestOf(text: string): string {
  const folded = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = folded.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const normalized = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  return createHash("sha256").update(normalized).digest("hex");
}

const ANSWER_KEY = [
  "## AK-001",
  "claim: The escalated case behavior matches the frozen reference.",
  "verify_by: test",
  "blast_radius: local",
  "authority: lead_agent",
  "evidence_required: {kind: test_report, locator: tests/case-escalate, producer: instrument}",
  "",
].join("\n");
const MANIFEST = "units:\n  - AK-001\n";

async function gauntletWorkspace(options: { mutateAnswerKey?: boolean; omitLock?: boolean; omitManifest?: boolean } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "case-escalate-ws-"));
  await mkdir(join(dir, ".wayfinder"), { recursive: true });
  await mkdir(join(dir, ".gauntlet"), { recursive: true });
  await writeFile(join(dir, ".wayfinder", "answer-key.md"), ANSWER_KEY);
  if (!options.omitManifest) await writeFile(join(dir, ".wayfinder", "reference.yaml"), MANIFEST);
  if (!options.omitLock) {
    const lock = {
      answer_key_path: ".wayfinder/answer-key.md",
      answer_key_digest: `sha256:${gauntletReferenceDigestOf(ANSWER_KEY)}`,
      manifest_path: ".wayfinder/reference.yaml",
      manifest_digest: `sha256:${gauntletReferenceDigestOf(MANIFEST)}`,
      algo: "sha256",
      frozen_at: "2026-12-12T00:00:00Z",
      unit_count: 1,
    };
    await writeFile(join(dir, ".gauntlet", "reference.lock"), `${JSON.stringify(lock, null, 2)}\n`);
  }
  await writeFile(join(dir, "GAUNTLET.md"), [
    "---", "reference:", "  manifest: .wayfinder/reference.yaml", "  answer_key: .wayfinder/answer-key.md",
    "budget:", "  max_rounds: 8", "  max_wall_seconds: 3600", "  max_tokens: 2000000", "  max_cost_usd: 25",
    "  recovery_reserve_pct: 15", "state:", "  backend: postgres", "---", "", "# GAUNTLET.md", "",
  ].join("\n"));
  if (options.mutateAnswerKey) await writeFile(join(dir, ".wayfinder", "answer-key.md"), `${ANSWER_KEY}claim: tampered after freeze.\n`);
  return dir;
}

interface FakeGauntlet {
  readonly runner: GauntletRunner;
  readonly calls: { preflight: number; spawn: number; readSpend: number; lastConfigPath?: string; lastIntent?: string };
}

/** Fake gauntlet runner at the seam: `spawn` writes the checkpoint JSON a real run would leave
 * (mode "crash" writes none and reports terminal failure; mode "unreadable" reports unreadable),
 * `readSpend` reads budget_spent back from that checkpoint file. */
function fakeGauntlet(mode: "ok" | "crash" | "unreadable" | "pending" | "late" = "ok", spend: { tokens: number; costUsd?: number } = { tokens: 321, costUsd: 0.0025 }): FakeGauntlet {
  const calls: FakeGauntlet["calls"] = { preflight: 0, spawn: 0, readSpend: 0 };
  const checkpointFor = (req: { checkpointPath: string }) => req.checkpointPath;
  const runner: GauntletRunner = {
    async preflight() { calls.preflight += 1; return { referenceLockDigest: "sha256:fake" }; },
    async spawn(req) {
      calls.spawn += 1;
      calls.lastConfigPath = req.configPath;
      calls.lastIntent = req.intent;
      if (mode === "ok") {
        const path = checkpointFor(req);
        await mkdir(gauntletReservationDir(req.workspacePath, req.reservationId), { recursive: true });
        await writeFile(path, JSON.stringify({ budget_spent: { tokens: spend.tokens, cost_usd: spend.costUsd ?? null } }));
      }
      return { spawnId: `spawn-${req.reservationId}`, gauntletRunId: `gauntlet-run-${req.reservationId}` };
    },
    async readSpend(req): Promise<GauntletSpend> {
      calls.readSpend += 1;
      if (mode === "pending") return { state: "running", gauntletRunId: req.gauntletRunId };
      if (mode === "late") return new Promise<GauntletSpend>((resolve) => setTimeout(() => resolve({ state: "terminal", outcome: "ok", tokens: 10, costUsd: 0.001, gauntletRunId: req.gauntletRunId }), 600));
      if (mode === "crash") return { state: "terminal", outcome: "failed", reason: "fake gauntlet crashed before checkpoint", gauntletRunId: req.gauntletRunId };
      if (mode === "unreadable") return { state: "unreadable", reason: "fake checkpoint unreadable" };
      try {
        const parsed = JSON.parse(await readFile(checkpointFor(req), "utf8")) as { budget_spent?: { tokens?: unknown; cost_usd?: unknown } };
        const tokens = parsed.budget_spent?.tokens;
        const cost = parsed.budget_spent?.cost_usd;
        if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) return { state: "unreadable", reason: "checkpoint carries no valid budget_spent.tokens" };
        return { state: "terminal", outcome: "ok", tokens, costUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : null, gauntletRunId: req.gauntletRunId };
      } catch {
        return { state: "unreadable", reason: "checkpoint missing" };
      }
    },
  };
  return { runner, calls };
}

async function ledgerOf(app: AppServer): Promise<BillingReservation[]> {
  const result = await app.runtime.service.readSharedState(SYSTEM, { threadId: EXPERTS_BILLING_THREAD });
  if (result.version === 0) return [];
  if (!isBillingState(result.state)) throw new Error("billing ledger schema is unreadable");
  return Object.values((result.state as BillingState).reservations);
}

async function allEvents(app: AppServer): Promise<{ eventType: string; payload: Record<string, unknown> }[]> {
  const out: { eventType: string; payload: Record<string, unknown> }[] = [];
  for await (const e of app.runtime.service.events(SYSTEM, {})) out.push({ eventType: e.eventType, payload: (e.payload ?? {}) as Record<string, unknown> });
  return out;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(25);
  }
}

async function bootWithGauntlet(fake: FakeGauntlet, fn: (ctx: { app: AppServer; client: ReturnType<typeof createClient> }) => Promise<void>, options: { trackTimeoutMs?: number } = {}): Promise<void> {
  await withTempHome(async (home) => {
    const app = await startServer({ port: 0, home, devAuth: true, executionPosture: "uncontained-local", gauntletRunner: fake.runner, gauntletPollMs: 10, ...(options.trackTimeoutMs !== undefined ? { gauntletTrackTimeoutMs: options.trackTimeoutMs } : {}) });
    const client = createClient({ service: createRemoteRuntimeService(connectTransport(app.url), () => devToken(LOCAL_OPERATOR)), caller: LOCAL_OPERATOR });
    try {
      await fn({ app, client });
    } finally {
      try { await client.close(); } finally { await app.stop(); }
    }
  });
}

async function openFrozenCase(client: ReturnType<typeof createClient>, caseId: string): Promise<string> {
  await client.invoke("case.open", { caseId, desiredOutcome: "Prove the governed escalation" });
  const frozen = await client.invoke("criterion.freeze", {
    caseId,
    spec: { version: 1, requiredChecks: ["unit"], observed: ["the result"], unobserved: [], guardrails: ["read-only"], protectedInvariants: ["integrity"] },
  }) as { criterionHash: string };
  return frozen.criterionHash;
}

type EscalateResult = {
  status: string; reservationId: string; caseId: string;
  requestedTokens: number; ceilingTokens: number; remainingTokens: number; clampTokens: number;
  gauntletRunId?: string;
};

test("accept+reserve+spawn: explicit ceiling settles from checkpoint readback as evidence only, retry does not respawn", async () => {
  const fake = fakeGauntlet("ok", { tokens: 321, costUsd: 0.0025 });
  const workspace = await gauntletWorkspace();
  await bootWithGauntlet(fake, async ({ app, client }) => {
    const criterionHash = await openFrozenCase(client, "ESC-OK");
    const accepted = await client.invoke("case.escalate", { caseId: "ESC-OK", requestId: "req-ok", workspacePath: workspace, ceilingTokens: 5000 }) as unknown as EscalateResult;
    expect(accepted).toMatchObject({ status: "accepted", caseId: "ESC-OK", requestedTokens: 5000, ceilingTokens: 5000, remainingTokens: 5000, clampTokens: 5000 });
    expect(accepted.reservationId).toBe(caseGauntletReservationId("ESC-OK", "req-ok"));
    expect(fake.calls.spawn).toBe(1);
    expect(fake.calls.preflight).toBeGreaterThanOrEqual(1);

    // R7: the clamp landed in the generated per-run gauntlet config, not the workspace original.
    const generated = await readFile(join(gauntletReservationDir(workspace, accepted.reservationId), "GAUNTLET.md"), "utf8");
    expect(generated).toMatch(/max_tokens:\s*5000/);
    expect(await readFile(join(workspace, "GAUNTLET.md"), "utf8")).toMatch(/max_tokens:\s*2000000/);

    // Completion via reconcile sweep reading the checkpoint: settled at actual tokens.
    expect(await waitUntil(async () => (await ledgerOf(app)).some((r) => r.id === accepted.reservationId && r.status === "settled"))).toBe(true);
    const reservation = (await ledgerOf(app)).find((r) => r.id === accepted.reservationId)!;
    expect(reservation.kind).toBe("case-gauntlet");
    expect(reservation.reservedOutputTokens).toBe(5000);
    expect(reservation.usage).toMatchObject({ inputTokens: 0, outputTokens: 321, source: "provider" });
    // Thread 7: checkpoint USD stored verbatim (prices are null on this path, so token
    // repricing could only ever have produced null/unknown).

    // Evidence only (AC4): recorded outcome, and no settlement event anywhere. The recorded
    // event rides the async recording run after the ledger settle, so poll for its fold.
    expect(await waitUntil(async () => (await allEvents(app)).some((e) => e.eventType === "case.escalation.recorded" && e.payload.caseId === "ESC-OK"), 60_000)).toBe(true);
    const events = await allEvents(app);
    expect(reservation.actualCostUsd).toBe(0.0025);
    expect(bookedCostUsd(reservation)).toBe(0.0025);
    const recorded = events.filter((e) => e.eventType === "case.escalation.recorded" && e.payload.caseId === "ESC-OK");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.payload).toMatchObject({ reservationId: accepted.reservationId, outcome: "settled", tokensSpent: 321, criterionHash });
    expect(events.some((e) => e.eventType === "world.settled")).toBe(false);

    // Idempotent retry: same reservation, no second spawn, no second reservation row.
    const retry = await client.invoke("case.escalate", { caseId: "ESC-OK", requestId: "req-ok", workspacePath: workspace, ceilingTokens: 5000 }) as unknown as EscalateResult;
    expect(retry.reservationId).toBe(accepted.reservationId);
    expect(fake.calls.spawn).toBe(1);
    expect((await ledgerOf(app)).filter((r) => r.id === accepted.reservationId)).toHaveLength(1);
  });
}, 120_000);

test("crash fails closed: full clamp booked reconciled-unknown, never released, ceiling then exhausted", async () => {
  const fake = fakeGauntlet("crash");
  const workspace = await gauntletWorkspace();
  await bootWithGauntlet(fake, async ({ app, client }) => {
    await openFrozenCase(client, "ESC-CRASH");
    const accepted = await client.invoke("case.escalate", { caseId: "ESC-CRASH", requestId: "req-crash", workspacePath: workspace, ceilingTokens: 5000 }) as unknown as EscalateResult;
    expect(accepted.clampTokens).toBe(5000);
    expect(await waitUntil(async () => (await ledgerOf(app)).some((r) => r.id === accepted.reservationId && r.status === "reconciled-unknown"), 60_000)).toBe(true);
    const reservation = (await ledgerOf(app)).find((r) => r.id === accepted.reservationId)!;
    expect(reservation.usage).toMatchObject({ inputTokens: 0, outputTokens: 5000, source: "reconciled-conservative" });
    // The recorded event rides the async recording run after the ledger settle: poll its fold.
    expect(await waitUntil(async () => (await allEvents(app)).some((e) => e.eventType === "case.escalation.recorded" && e.payload.reservationId === accepted.reservationId && e.payload.outcome === "reconciled-unknown"), 60_000)).toBe(true);
    const events = await allEvents(app);
    expect(events.some((e) => e.eventType === "case.escalation.recorded" && e.payload.reservationId === accepted.reservationId && e.payload.outcome === "reconciled-unknown")).toBe(true);
    expect(events.some((e) => e.eventType === "world.settled")).toBe(false);
    // Fail-closed spent: the same per-case ceiling has nothing left for a second run.
    await expect(client.invoke("case.escalate", { caseId: "ESC-CRASH", requestId: "req-after-crash", workspacePath: workspace, ceilingTokens: 5000 })).rejects.toThrow(/no remaining|remaining.*0|exhausted/i);
    expect(fake.calls.spawn).toBe(1);
  });
}, 120_000);

test("unreadable checkpoint books reconciled-unknown at the full clamp", async () => {
  const fake = fakeGauntlet("unreadable");
  const workspace = await gauntletWorkspace();
  await bootWithGauntlet(fake, async ({ app, client }) => {
    await openFrozenCase(client, "ESC-UNREADABLE");
    const accepted = await client.invoke("case.escalate", { caseId: "ESC-UNREADABLE", requestId: "req-unreadable", workspacePath: workspace, ceilingTokens: 4000 }) as unknown as EscalateResult;
    expect(await waitUntil(async () => (await ledgerOf(app)).some((r) => r.id === accepted.reservationId && r.status === "reconciled-unknown"), 60_000)).toBe(true);
    expect((await ledgerOf(app)).find((r) => r.id === accepted.reservationId)!.usage).toMatchObject({ outputTokens: 4000 });
  });
}, 120_000);

test("refuse-at-zero: a settled run consuming the whole explicit ceiling leaves nothing to reserve", async () => {
  const fake = fakeGauntlet("ok", { tokens: 100, costUsd: 0.001 });
  const workspace = await gauntletWorkspace();
  await bootWithGauntlet(fake, async ({ app, client }) => {
    await openFrozenCase(client, "ESC-ZERO");
    const first = await client.invoke("case.escalate", { caseId: "ESC-ZERO", requestId: "req-first", workspacePath: workspace, ceilingTokens: 100 }) as unknown as EscalateResult;
    expect(await waitUntil(async () => (await ledgerOf(app)).some((r) => r.id === first.reservationId && r.status === "settled"), 60_000)).toBe(true);
    await expect(client.invoke("case.escalate", { caseId: "ESC-ZERO", requestId: "req-second", workspacePath: workspace, ceilingTokens: 100 })).rejects.toThrow(/no remaining|remaining.*0|exhausted/i);
    expect(fake.calls.spawn).toBe(1);
    expect((await ledgerOf(app)).filter((r) => r.kind === "case-gauntlet")).toHaveLength(1);
  });
}, 120_000);

test("pre-spawn gates refuse before any reservation or spawn: missing ceiling, missing/bad lock, unfrozen criterion", async () => {
  const fake = fakeGauntlet("ok");
  const good = await gauntletWorkspace();
  const noLock = await gauntletWorkspace({ omitLock: true });
  const badLock = await gauntletWorkspace({ mutateAnswerKey: true });
  await bootWithGauntlet(fake, async ({ app, client }) => {
    const criterionHash = await openFrozenCase(client, "ESC-GATES");
    expect(criterionHash).toMatch(/^[0-9a-f]{64}$/);
    // No parent budget and no explicit ceilingTokens: R6 requires the explicit ceiling.
    await expect(client.invoke("case.escalate", { caseId: "ESC-GATES", requestId: "g1", workspacePath: good })).rejects.toThrow(/ceilingTokens/);
    // Missing reference lock.
    await expect(client.invoke("case.escalate", { caseId: "ESC-GATES", requestId: "g2", workspacePath: noLock, ceilingTokens: 1000 })).rejects.toThrow(/reference lock/i);
    // Answer key mutated against its lock.
    await expect(client.invoke("case.escalate", { caseId: "ESC-GATES", requestId: "g3", workspacePath: badLock, ceilingTokens: 1000 })).rejects.toThrow(/mutated|digest/i);
    // No frozen criterion for the case.
    await expect(client.invoke("case.escalate", { caseId: "ESC-UNFROZEN", requestId: "g4", workspacePath: good, ceilingTokens: 1000 })).rejects.toThrow(/frozen criterion/i);
    expect(fake.calls.spawn).toBe(0);
    expect((await ledgerOf(app)).filter((r) => r.kind === "case-gauntlet")).toHaveLength(0);
  });
}, 120_000);

test("parent-bound ceiling derives from the Expert Assignment budget and clamps to remaining (tokens and USD)", async () => {
  const fake = fakeGauntlet("ok", { tokens: 100 });
  const workspace = await gauntletWorkspace();
  await withExpertApp(
    async (route) => ({ message: { role: "assistant" as const, content: "Bounded work." }, toolCalls: [], finishReason: "stop" as const, model: route.model, usage: { inputTokens: 120, outputTokens: 30 } }),
    async (testApp) => {
      await testApp.client.invoke("experts.seed", {} as never);
      await configureDefaultRoutes(testApp);
      const builder = (await testApp.state()).experts.builder!;
      await invoke(testApp, "expert.save", {
        expertId: builder.id, name: builder.name, specialization: builder.definition.specialization,
        instructions: builder.definition.instructions, tools: ["read"], route: builder.definition.route,
        budget: { contextTokens: 32000, maxOutputTokens: 400, totalTokens: 100000, maxCostUsd: 0.01, prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
      } as never);
      const converse = await invoke(testApp, "expert.converse", { expertId: "builder", workspaceId: testApp.workspaceId, message: "Do the bounded work." } as never) as { assignmentId: string };
      const assignment = await waitForAssignment(testApp, converse.assignmentId, (a) => a.status === "reconciliation-required");
      await openFrozenCase(testApp.client, "ESC-BOUND");
      // Derivation: prior reported usage 120+30=150 tokens / $0.00036. Token remaining
      // 100000-150=99850. USD remaining 0.01-0.00036=0.00964 -> at $4/M output tokens:
      // floor(0.00964 * 1e6 / 4) = 2410 tokens. Requested 200000 clamps to 2410.
      const accepted = await testApp.client.invoke("case.escalate", {
        caseId: "ESC-BOUND", requestId: "req-bound", workspacePath: workspace,
        assignmentId: assignment.id, ...(assignment.runId ? { runId: assignment.runId } : {}), ceilingTokens: 200000, requestedTokens: 200000,
      }) as unknown as EscalateResult;
      expect(accepted.requestedTokens).toBe(200000);
      expect(accepted.ceilingTokens).toBe(100000);
      expect(accepted.clampTokens).toBe(2410);
      expect(accepted.remainingTokens).toBe(2410);
      const generated = await readFile(join(gauntletReservationDir(workspace, accepted.reservationId), "GAUNTLET.md"), "utf8");
      expect(generated).toMatch(/max_tokens:\s*2410/);
      const reservation = (await ledgerOf(testApp.app)).find((r) => r.id === accepted.reservationId)!;
      expect(reservation.assignmentId).toBe(assignment.id);
      expect(reservation.prices).toEqual({ inputUsdPerMillion: 2, outputUsdPerMillion: 4 });
      expect(reservation.reservedOutputTokens).toBe(2410);
      // Thread 15: generated USD limit is the verified remaining USD, not the $0.01 ceiling.
      expect(generated).toMatch(/max_cost_usd:\s*0\.00964/);
      expect(await waitUntil(async () => (await ledgerOf(testApp.app)).some((r) => r.id === accepted.reservationId && r.status === "settled"))).toBe(true);
      // Threads 5/7: checkpoint reported no USD (null) — booked unknown, and the spend
      // writeback landed on the Expert Assignment ledger (bridge-started runs have no native
      // runtime Assignment for assignment.spend), asserted on the assignment itself.
      expect((await ledgerOf(testApp.app)).find((r) => r.id === accepted.reservationId)!.actualCostUsd).toBeNull();
      expect(await waitUntil(async () => {
        const current = (await testApp.state()).assignments[assignment.id];
        return (current?.gauntletSpend ?? []).some((e) => e.reservationId === accepted.reservationId);
      })).toBe(true);
      const spendEntry = ((await testApp.state()).assignments[assignment.id]!.gauntletSpend ?? []).find((e) => e.reservationId === accepted.reservationId)!;
      expect(spendEntry).toMatchObject({ tokens: 100, costUsd: null });
      // The recorded event rides the async recording run after settle+spend: poll its fold.
      expect(await waitUntil(async () => (await allEvents(testApp.app)).some((e) => e.eventType === "case.escalation.recorded" && e.payload.reservationId === accepted.reservationId), 60_000)).toBe(true);
      const recordedEvents = (await allEvents(testApp.app)).filter((e) => e.eventType === "case.escalation.recorded" && e.payload.reservationId === accepted.reservationId);
      expect(recordedEvents).toHaveLength(1);
      expect(String(recordedEvents[0]!.payload.assignmentSpend)).toMatch(/recorded/);
    },
    { gauntletRunner: fake.runner, gauntletPollMs: 10 },
  );
}, 180_000);

test("golden: the digest rules agree with gauntlet's own frozen reference lock when that checkout is present", () => {
  const root = "/home/sprime01/projects/gauntlet";
  const lockPath = join(root, ".gauntlet", "reference.lock");
  if (!existsSync(lockPath)) return; // lane hosts without the gauntlet checkout skip the golden.
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { answer_key_path: string; answer_key_digest: string };
  const text = readFileSync(join(root, lock.answer_key_path), "utf8");
  expect(`sha256:${gauntletReferenceDigestOf(text)}`).toBe(lock.answer_key_digest);
});

describe("operator-only gate (component level, refused before any service touch)", () => {
  type Handler = (raw: unknown, ctx: unknown) => Promise<unknown>;
  const capture = (component: { activate(f: never): void }) => {
    const handlers = new Map<string, Handler>();
    component.activate({ provide: (c: { id: string }, h: Handler) => handlers.set(c.id, h) } as never);
    return handlers;
  };
  test("agent principals and in-run callers are refused even with a complete request", async () => {
    const touched: string[] = [];
    const service = new Proxy({}, { get: (_t, name) => async () => { touched.push(String(name)); throw new Error("service must not be touched"); } });
    const component = caseEscalateComponent({
      getService: () => service as never,
      systemCaller: SYSTEM,
      operatorCaller: LOCAL_OPERATOR,
      getAssignments: () => { throw new Error("assignments must not be touched"); },
      runner: fakeGauntlet("ok").runner,
      sweepOnActivate: false,
    });
    const handler = capture(component).get("case.escalate")!;
    const agentCtx = { actor: { id: "wb-agent:builder", kind: "agent" }, tenant: "local" };
    const inRunCtx = { actor: { id: "operator", kind: "user" }, tenant: "local", runId: "run-1" };
    const input = { caseId: "ESC-AGENT", requestId: "req-agent", workspacePath: "/tmp/nowhere", ceilingTokens: 1000 };
    await expect(handler(input, agentCtx)).rejects.toThrow(/human decision|operator-only|direct operator/i);
    await expect(handler(input, inRunCtx)).rejects.toThrow(/human decision|operator-only|direct operator/i);
    expect(touched).toEqual([]);
  });

  test("source contains no settlement writer call (evidence only by construction)", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "capabilities", "caseEscalate.ts"), "utf8");
    expect(source).not.toContain("world" + ".settle");
    expect(source).not.toContain("settleRun");
  });
});

describe("shared counter: rlmGoverned folds live gauntlet reservations into remaining", () => {
  type Handler = (raw: unknown, ctx: unknown) => Promise<unknown>;
  async function buildGoverned(billing: BillingState) {
    const registry = createRlmRegistry();
    const provider = {
      id: "fake",
      async probe() {
        return {
          capabilities: { maxDepth: 2, contextDecomposition: true, providerInternalSubagents: false, streaming: false, isolation: "none" as const, resultDelivery: "return" as const, cancellation: "none" as const, paymentMetering: "unreported" as const },
          toolPolicy: "bridge-only" as const, executable: null,
        };
      },
      async invoke() { return { runId: "child-run" }; },
      async inspect() { return { status: "failed" } as never; },
      async cancel() {},
    };
    registry.register({
      provider: provider as never,
      label: "Fake",
      portGovernance: { world: "local", reach: { filesystem: "none", network: "none", process: "group-kill", lifetime: "parent-death" }, evidence: "none" } as never,
    });
    let innerCalls = 0;
    const base: Component = {
      id: "rlm-base-stub",
      provides: Object.values(RLM_CAPABILITIES).map((id) => ({ id, version: "1.0.0" })),
      activate(fiber) {
        for (const contract of base.provides ?? []) {
          fiber.provide(contract, async () => { innerCalls += 1; return { invocationId: "inv", runId: "child-run", status: "running" } as never; });
        }
      },
    };
    const parent = {
      id: "assign-1", attempt: 1, depth: 0, teamId: null, conversationId: "conv-1", expertId: "builder",
      execution: {
        tools: ["read"], rlm: { providerId: "fake" }, assignmentId: "assign-1", conversationId: "conv-1",
        budget: { contextTokens: 32000, maxOutputTokens: 400, maxCostUsd: 0.5, prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
      },
    };
    const service = {
      events: async function* () { /* no prior events */ },
      getRun: async () => ({ startedBy: "wb-agent:builder", status: "running", input: {} }),
      readSharedState: async () => ({ state: billing, version: 1 }),
    };
    const experts = {
      service,
      caller: (tenant: string) => ({ actor: { id: "system", kind: "system" }, tenant }),
      invocation: async () => parent,
      state: async () => ({ teams: {} }),
    };
    const component = governedRlmComponent({
      base, registry, getExperts: () => experts as never,
      operator: LOCAL_OPERATOR.actor, operatorTenant: LOCAL_OPERATOR.tenant,
    });
    const handlers = new Map<string, Handler>();
    await component.activate({ provide: (c: { id: string }, h: Handler) => handlers.set(c.id, h) } as never);
    return { handler: handlers.get("rlm.invoke")!, innerCalls: () => innerCalls };
  }
  const ctx = { actor: { id: "wb-agent:builder", kind: "agent" }, tenant: "local", runId: "parent-run" };
  const input = (limit: number) => ({ requestId: "child-1", providerId: "fake", task: { purpose: "Investigate" }, authority: { tools: ["read"], mode: "read-only" }, budget: { limit } });

  test("a live gauntlet reservation at parent prices consumes the remaining USD ceiling", async () => {
    // 100000 reserved output tokens at $4/M = $0.40 booked of the $0.50 ceiling -> $0.10 remains.
    const billing: BillingState = {
      schema: 1,
      reservations: {
        [caseGauntletReservationId("ESC-1", "req-g")]: {
          id: caseGauntletReservationId("ESC-1", "req-g"), kind: "case-gauntlet", runId: "parent-run", assignmentId: "assign-1", attempt: 1,
          sessionId: null, model: "gauntlet", inputTokens: 0, reservedOutputTokens: 100000,
          prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 }, status: "reserved", costUsd: 0.4, cause: null,
          createdAt: "2026-12-12T00:00:00Z",
        },
      },
    };
    const { handler, innerCalls } = await buildGoverned(billing);
    await expect(handler(input(0.2), ctx)).rejects.toThrow(/remaining cost reservation \(0\.100000 USD\)/);
    expect(innerCalls()).toBe(0);
    // Within the folded remaining, the same child is admitted.
    const admitted = await handler(input(0.05), ctx) as { runId?: string };
    expect(innerCalls()).toBe(1);
    expect(admitted.runId).toBe("child-run");
  });

  test("an unpriced gauntlet reservation makes the remaining ceiling unverifiable (fail closed)", async () => {
    const billing: BillingState = {
      schema: 1,
      reservations: {
        [caseGauntletReservationId("ESC-1", "req-g")]: {
          id: caseGauntletReservationId("ESC-1", "req-g"), kind: "case-gauntlet", runId: "parent-run", assignmentId: "assign-1", attempt: 1,
          sessionId: null, model: "gauntlet", inputTokens: 0, reservedOutputTokens: 100000,
          prices: null, status: "reserved", costUsd: null, cause: null, createdAt: "2026-12-12T00:00:00Z",
        },
      },
    };
    const { handler, innerCalls } = await buildGoverned(billing);
    await expect(handler(input(0.05), ctx)).rejects.toThrow(/rlm-budget-unverifiable|unverifiable|cannot be verified/i);
    expect(innerCalls()).toBe(0);
  });

  test("a child that exactly fits the remaining USD is admitted (thread 30)", async () => {
    const billing: BillingState = {
      schema: 1,
      reservations: {
        [caseGauntletReservationId("ESC-1", "req-g")]: {
          id: caseGauntletReservationId("ESC-1", "req-g"), kind: "case-gauntlet", runId: "parent-run", assignmentId: "assign-1", attempt: 1,
          sessionId: null, model: "gauntlet", inputTokens: 0, reservedOutputTokens: 100000,
          prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 }, status: "reserved", costUsd: 0.4, cause: null,
          createdAt: "2026-12-12T00:00:00Z",
        },
      },
    };
    const { handler, innerCalls } = await buildGoverned(billing);
    // $0.50 parent - $0.40 gauntlet booking = exactly $0.10 remaining (float subtraction dust
    // must not refuse the exact fit; anything above still refuses).
    const admitted = await handler(input(0.1), ctx) as { runId?: string };
    expect(innerCalls()).toBe(1);
    expect(admitted.runId).toBe("child-run");
    await expect(handler(input(0.100001), ctx)).rejects.toThrow(/remaining cost reservation/);
    expect(innerCalls()).toBe(1);
  });
});

// ── PR#78 review regressions (billing level) ────────────────────────────────────────────────

/** Minimal CAS shared-state fake: enough RuntimeService for the billing primitives. */
function fakeSharedStateService() {
  let stored: unknown;
  let version = 0;
  const receipts = new Map<string, { fingerprint: string; result: unknown }>();
  const service = {
    async readSharedState() { return { state: version === 0 ? {} : structuredClone(stored), version }; },
    async updateSharedState(_caller: unknown, req: { threadId?: string; update: { snapshot: unknown }; expectedVersion: number; idempotencyKey?: string }) {
      // Model the store contract (thread 34): idempotency is checked before the CAS — a repeat
      // of the same key+fingerprint returns the recorded receipt even after the version moved;
      // the same key with a different fingerprint is already_exists.
      const fingerprint = JSON.stringify({ threadId: req.threadId ?? EXPERTS_BILLING_THREAD, update: req.update, expectedVersion: req.expectedVersion ?? null });
      const key = req.idempotencyKey;
      if (key) {
        const prior = receipts.get(key);
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new ServiceError("already_exists", "idempotency key was used for a different request");
          return structuredClone(prior.result);
        }
      }
      if (req.expectedVersion !== version) throw new ServiceError("failed_precondition", "shared state version conflict");
      stored = structuredClone(req.update.snapshot);
      version += 1;
      const result = { state: structuredClone(stored), version };
      if (key) receipts.set(key, { fingerprint, result: structuredClone(result) });
      return result;
    },
    async readProjection() { return { rows: [] }; },
  };
  return { service: service as never, snapshot: () => stored as BillingState, version: () => version };
}

const gauntletRow = (over: Partial<BillingReservation>): BillingReservation => ({
  id: "case-escalate:v2:3:ESC:r1", kind: "case-gauntlet", runId: "run-1", assignmentId: "assign-1", attempt: 1,
  sessionId: null, model: "gauntlet", inputTokens: 0, reservedOutputTokens: 100000,
  prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 }, status: "reserved", costUsd: 0.4, cause: null,
  createdAt: "2026-12-12T00:00:00Z", ...over,
});

describe("PR#78 billing regressions", () => {
  test("reservation key encodes (caseId, requestId) as an unambiguous tuple (thread 11)", () => {
    const a = caseGauntletReservationId("A", "B:C");
    const b = caseGauntletReservationId("A:B", "C");
    expect(a).not.toBe(b);
    expect(parseCaseGauntletReservationId(a)).toEqual({ caseId: "A", requestId: "B:C" });
    expect(parseCaseGauntletReservationId(b)).toEqual({ caseId: "A:B", requestId: "C" });
    expect(parseCaseGauntletReservationId("case-escalate:A:B:C")).toBeUndefined();
  });

  test("case token counting matches the case ID exactly (thread 18)", async () => {
    const { service, snapshot } = fakeSharedStateService();
    await reserveGauntletCall(service, SYSTEM, {
      id: caseGauntletReservationId("A:B", "r1"), caseId: "A:B", runId: null, assignmentId: null, attempt: null,
      requestedTokens: 100, tokenCeilingTokens: 100, priorTokens: 0, priorCostUsd: null, childReservedUsd: 0, prices: null,
    });
    expect(caseGauntletTokensForCase(snapshot(), "A")).toBe(0);
    expect(caseGauntletTokensForCase(snapshot(), "A:B")).toBe(100);
    expect(caseGauntletTokensForCase(snapshot(), "A:B", caseGauntletReservationId("A:B", "r1"))).toBe(0);
  });

  test("parent bookings are limited to the current Assignment attempt (thread 19)", () => {
    const state: BillingState = { schema: 1, reservations: { [gauntletRow({}).id]: gauntletRow({}) } };
    expect(gauntletBookedForAssignment(state, "assign-1", "run-2", 2)).toMatchObject({ knownUsd: 0, unknown: false, tokens: 0 });
    expect(gauntletBookedForAssignment(state, "assign-1", "run-2", 1)).toMatchObject({ knownUsd: 0.4, tokens: 100000 });
    // Run-ID match still binds regardless of attempt naming.
    expect(gauntletBookedForAssignment(state, "assign-other", "run-1", 2).tokens).toBe(100000);
  });

  test("settled gauntlet rows store and fold the checkpoint's actual USD (thread 7)", async () => {
    const { service, snapshot } = fakeSharedStateService();
    const id = caseGauntletReservationId("ESC-USD", "r1");
    await reserveGauntletCall(service, SYSTEM, {
      id, caseId: "ESC-USD", runId: "run-1", assignmentId: "assign-1", attempt: 1,
      requestedTokens: 1000, tokenCeilingTokens: 1000, priorTokens: 0, priorCostUsd: 0, childReservedUsd: 0,
      prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    });
    // 100 tokens at $4/M would price to $0.0004; the checkpoint says $0.40. The fold must use $0.40.
    const settled = await settleGauntletCall(service, SYSTEM, id, { inputTokens: 0, outputTokens: 100, source: "provider" }, 0.4, "checkpoint");
    expect(settled.actualCostUsd).toBe(0.4);
    expect(bookedCostUsd(settled)).toBe(0.4);
    expect(gauntletBookedForAssignment(snapshot(), "assign-1", "run-1", 1)).toMatchObject({ knownUsd: 0.4, unknown: false });
    // Invalid/missing checkpoint USD stays unknown, never repriced from tokens.
    const id2 = caseGauntletReservationId("ESC-USD", "r2");
    await reserveGauntletCall(service, SYSTEM, {
      id: id2, caseId: "ESC-USD", runId: "run-1", assignmentId: "assign-1", attempt: 1,
      requestedTokens: 1000, tokenCeilingTokens: 100000, priorTokens: 0, priorCostUsd: 0, childReservedUsd: 0,
      prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    });
    const settledUnknown = await settleGauntletCall(service, SYSTEM, id2, { inputTokens: 0, outputTokens: 100, source: "provider" }, null, "checkpoint without USD");
    expect(bookedCostUsd(settledUnknown)).toBeNull();
    expect(gauntletBookedForAssignment(snapshot(), "assign-1", "run-1", 1).unknown).toBe(true);
  });

  test("claim recomputes the clamp from the CAS snapshot and grants one spawn right (threads 13/14)", async () => {
    const { service, snapshot } = fakeSharedStateService();
    const claim = (requestId: string) => reserveGauntletCall(service, SYSTEM, {
      id: caseGauntletReservationId("ESC-CAS", requestId), caseId: "ESC-CAS", runId: null, assignmentId: null, attempt: null,
      requestedTokens: 5000, tokenCeilingTokens: 5000, priorTokens: 0, priorCostUsd: null, childReservedUsd: 0, prices: null,
    });
    const first = await claim("req-1");
    expect(first).toMatchObject({ claimed: true, clampTokens: 5000 });
    // A second distinct request cannot book past the exhausted ceiling even though it asked for 5000.
    await expect(claim("req-2")).rejects.toThrow(/no remaining|ceiling/i);
    // A repeat of the first request reuses the row and does not re-claim.
    const repeat = await claim("req-1");
    expect(repeat).toMatchObject({ claimed: false, clampTokens: 5000 });
    expect(Object.keys(snapshot().reservations)).toHaveLength(1);
    // Identity conflict: same request id, different parent binding.
    await expect(reserveGauntletCall(service, SYSTEM, {
      id: caseGauntletReservationId("ESC-CAS", "req-1"), caseId: "ESC-CAS", runId: "run-x", assignmentId: "assign-x", attempt: 1,
      requestedTokens: 5000, tokenCeilingTokens: 5000, priorTokens: 0, priorCostUsd: null, childReservedUsd: 0, prices: null,
    })).rejects.toThrow(/identity|different parent/i);
    // Released (proven no-dispatch) rows reactivate with a fresh clamp and a fresh claim.
    await releaseModelCall(service, SYSTEM, first.reservation.id, "proven no dispatch");
    const retried = await claim("req-1");
    expect(retried).toMatchObject({ claimed: true, clampTokens: 5000 });
    expect(snapshot().reservations[first.reservation.id]!.status).toBe("reserved");
  });
});

// ── PR#78 review regressions (server + component level) ────────────────────────────────────

test("reservation-key encoding prevents cross-case collisions end to end (thread 11)", async () => {
  const fake = fakeGauntlet("ok", { tokens: 10, costUsd: 0.001 });
  const workspace = await gauntletWorkspace();
  await bootWithGauntlet(fake, async ({ app, client }) => {
    await openFrozenCase(client, "A");
    await openFrozenCase(client, "A:B");
    const first = await client.invoke("case.escalate", { caseId: "A", requestId: "B:C", workspacePath: workspace, ceilingTokens: 100 }) as unknown as EscalateResult;
    const second = await client.invoke("case.escalate", { caseId: "A:B", requestId: "C", workspacePath: workspace, ceilingTokens: 100 }) as unknown as EscalateResult;
    expect(first.reservationId).toBe(caseGauntletReservationId("A", "B:C"));
    expect(second.reservationId).toBe(caseGauntletReservationId("A:B", "C"));
    expect(fake.calls.spawn).toBe(2);
    expect((await ledgerOf(app)).filter((r) => r.kind === "case-gauntlet")).toHaveLength(2);
  });
}, 120_000);

test("concurrent distinct requests: one claim wins the ceiling, the loser refuses (threads 13/14)", async () => {
  const fake = fakeGauntlet("pending");
  const workspace = await gauntletWorkspace();
  await bootWithGauntlet(fake, async ({ app, client }) => {
    await openFrozenCase(client, "ESC-RACE");
    const invoke = (requestId: string) => client.invoke("case.escalate", { caseId: "ESC-RACE", requestId, workspacePath: workspace, ceilingTokens: 5000 }) as unknown as EscalateResult;
    const results = await Promise.allSettled([invoke("req-a"), invoke("req-b")]);
    const fulfilled = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<EscalateResult>[];
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(fulfilled[0]!.value.clampTokens).toBe(5000);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/no remaining|ceiling/i);
    expect(fake.calls.spawn).toBe(1);
    const rows = (await ledgerOf(app)).filter((r) => r.kind === "case-gauntlet");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reservedOutputTokens).toBe(5000);
  }, { trackTimeoutMs: 400 });
}, 120_000);

test("concurrent identical requests spawn exactly once (thread 13)", async () => {
  const fake = fakeGauntlet("pending");
  const workspace = await gauntletWorkspace();
  await bootWithGauntlet(fake, async ({ app, client }) => {
    await openFrozenCase(client, "ESC-SAME");
    const invoke = () => client.invoke("case.escalate", { caseId: "ESC-SAME", requestId: "req-same", workspacePath: workspace, ceilingTokens: 5000 }) as unknown as EscalateResult;
    const [a, b] = await Promise.all([invoke(), invoke()]);
    expect(a.reservationId).toBe(b.reservationId);
    expect(fake.calls.spawn).toBe(1);
    const rows = (await ledgerOf(app)).filter((r) => r.kind === "case-gauntlet");
    expect(rows).toHaveLength(1);
    expect(["reserved", "reconciled-unknown"]).toContain(rows[0]!.status);
  }, { trackTimeoutMs: 400 });
}, 120_000);

test("tracking deadline bounds a pending spend read and late results are ignored (thread 8)", async () => {
  const fake = fakeGauntlet("late");
  const workspace = await gauntletWorkspace();
  await bootWithGauntlet(fake, async ({ app, client }) => {
    await openFrozenCase(client, "ESC-LATE");
    const accepted = await client.invoke("case.escalate", { caseId: "ESC-LATE", requestId: "req-late", workspacePath: workspace, ceilingTokens: 3000 }) as unknown as EscalateResult;
    expect(await waitUntil(async () => (await ledgerOf(app)).some((r) => r.id === accepted.reservationId && r.status === "reconciled-unknown"))).toBe(true);
    // The late ok read (600ms) must not overwrite the deadline booking.
    await Bun.sleep(900);
    const row = (await ledgerOf(app)).find((r) => r.id === accepted.reservationId)!;
    expect(row.status).toBe("reconciled-unknown");
    expect(row.usage).toMatchObject({ outputTokens: 3000 });
  }, { trackTimeoutMs: 200 });
}, 120_000);

test("boot sweep reconciles an interrupted reservation from its checkpoint (threads 3/10/20)", async () => {
  const fake = fakeGauntlet("ok", { tokens: 777, costUsd: 0.01 });
  const workspace = await gauntletWorkspace();
  await withTempHome(async (home) => {
    const start = () => startServer({ port: 0, home, devAuth: true, executionPosture: "uncontained-local", gauntletRunner: fake.runner, gauntletPollMs: 10 });
    const app1 = await start();
    const reservationId = caseGauntletReservationId("ESC-BOOT", "req-boot");
    await reserveGauntletCall(app1.runtime.service, SYSTEM, {
      id: reservationId, caseId: "ESC-BOOT", runId: null, assignmentId: null, attempt: null,
      requestedTokens: 5000, tokenCeilingTokens: 5000, priorTokens: 0, priorCostUsd: null, childReservedUsd: 0, prices: null,
    });
    const checkpointPath = gauntletCheckpointPath(workspace, reservationId);
    await mkdir(dirname(checkpointPath), { recursive: true });
    await writeFile(checkpointPath, JSON.stringify({ budget_spent: { tokens: 777, cost_usd: 0.01 } }));
    const { runId } = await app1.runtime.service.startRun(SYSTEM, {
      agent: "agent.cognitive",
      input: { eventType: "case.escalation.accepted", payload: { caseId: "ESC-BOOT", reservationId, workspacePath: workspace, configPath: generatedGauntletConfigPath(workspace, reservationId), checkpointPath, clampTokens: 5000, criterionHash: "c".repeat(64), referenceLockDigest: `sha256:${"0".repeat(64)}` } } as never,
      idempotencyKey: "boot-seed-accepted",
    });
    for (;;) {
      const run = await app1.runtime.service.getRun(SYSTEM, { runId });
      if (run.status === "completed") break;
      if (run.status === "failed") throw new Error("seed accepted record failed");
      await Bun.sleep(15);
    }
    await app1.stop();
    const app2 = await start();
    try {
      expect(await waitUntil(async () => (await ledgerOf(app2)).some((r) => r.id === reservationId && r.status === "settled"))).toBe(true);
      const row = (await ledgerOf(app2)).find((r) => r.id === reservationId)!;
      expect(row.usage).toMatchObject({ outputTokens: 777 });
      expect(row.actualCostUsd).toBe(0.01);
      expect(await waitUntil(async () => (await allEvents(app2)).some((e) => e.eventType === "case.escalation.recorded" && e.payload.reservationId === reservationId && e.payload.outcome === "settled"))).toBe(true);
    } finally {
      await app2.stop();
    }
  });
}, 180_000);

test("contained runner passes a sandbox-relative config path and reads durable output after restart (threads 1/2/3/10)", async () => {
  const workspace = await gauntletWorkspace();
  const reservationId = caseGauntletReservationId("ESC-CONT", "req-cont");
  const checkpointPath = gauntletCheckpointPath(workspace, reservationId);
  const specs: unknown[] = [];
  const fakePort = {
    async spawn(spec: unknown) { specs.push(spec); return { id: "spawn-1" }; },
    async readLines(_id: string, sink: (line: string) => void) { sink(JSON.stringify({ run_id: "g-run-1", budget_spent: { tokens: 42, cost_usd: 0.003 } })); },
    async exited() { return { reason: "exited", exitCode: 0, signalCode: null, at: new Date().toISOString(), residualPids: [], nsKnown: true, outputBytes: 10, stderr: "" }; },
    async write() {},
    async kill() {},
  };
  const runner1 = containedGauntletRunner({ port: fakePort as never, binaryPath: "/usr/local/bin/gauntlet" });
  const spawned = await runner1.spawn({
    reservationId, caseId: "ESC-CONT", workspacePath: workspace,
    configPath: generatedGauntletConfigPath(workspace, reservationId), checkpointPath,
    intent: "probe", clampTokens: 100, leaseRunId: reservationId,
  });
  expect(spawned.spawnId).toBe("spawn-1");
  const spec = specs[0] as { argv: string[]; cwd: string; restrictions: { filesystem: string[] } };
  expect(spec.argv[3]).toBe(relative(workspace, generatedGauntletConfigPath(workspace, reservationId)).split("\\").join("/"));
  expect(spec.restrictions.filesystem).toEqual(["workspace:ro"]);
  expect(spec.cwd).toBe(workspace);
  const exitPath = join(dirname(checkpointPath), "runner-exit.json");
  expect(await waitUntil(async () => existsSync(exitPath))).toBe(true);
  // A fresh runner (post-restart, empty process map) reconciles from the durable mirror.
  const runner2 = containedGauntletRunner({ port: fakePort as never, binaryPath: "/usr/local/bin/gauntlet" });
  const spend = await runner2.readSpend({ reservationId, caseId: "ESC-CONT", workspacePath: workspace, configPath: generatedGauntletConfigPath(workspace, reservationId), checkpointPath, spawnId: "spawn-1" });
  expect(spend).toMatchObject({ state: "terminal", outcome: "ok", tokens: 42, costUsd: 0.003, gauntletRunId: "g-run-1" });
}, 120_000);

// Component-level harness: a fake RuntimeService with CAS shared state, an event array the
// recording agent appends to, and injectable recorder/spend failures.
function fakeRuntimeHarness(opts: {
  failRecords?: ReadonlyMap<string, number>;
  parentEvents?: readonly { eventType: string; payload: Record<string, unknown> }[];
  childInputs?: Readonly<Record<string, unknown>>;
  spendFailures?: number;
  assignmentRunId?: string;
  /** Per-eventType count of startRun calls that reject before any run is allocated. */
  failStarts?: ReadonlyMap<string, number>;
  /** Run record returned by getRun for otherwise-unknown runs (expertModel harness). */
  runRecord?: { agent: string; input: Record<string, unknown>; startedBy?: string };
  /** Successive runId bindings returned by successive state() calls (stale-snapshot leg). */
  assignmentRunIds?: readonly (string | null)[];
} = {}) {
  let stored: unknown;
  let version = 0;
  let runSeq = 0;
  const eventsArr: { eventType: string; payload: Record<string, unknown> }[] = [];
  const runs = new Map<string, { status: string; input: Record<string, unknown> }>();
  const failRecords = new Map(opts.failRecords ?? []);
  const failStarts = new Map(opts.failStarts ?? []);
  const startKeys = new Map<string, { fingerprint: string; runId: string }>();
  let stateCalls = 0;
  const spendEntries: { reservationId: string; tokens: number; costUsd: number | null }[] = [];
  let spendCalls = 0;
  const service = {
    async readSharedState() { return { state: version === 0 ? {} : structuredClone(stored), version }; },
    async updateSharedState(_caller: unknown, req: { update: { snapshot: unknown }; expectedVersion: number }) {
      if (req.expectedVersion !== version) throw new ServiceError("failed_precondition", "shared state version conflict");
      stored = structuredClone(req.update.snapshot);
      version += 1;
      return {};
    },
    async readProjection() { return { rows: [] }; },
    async *events(_caller: unknown, filter?: { runId?: string }) {
      const source = filter?.runId ? (opts.parentEvents ?? []) : eventsArr;
      for (const event of source) yield { ...event, payload: structuredClone(event.payload) };
    },
    async startRun(_caller: unknown, req: { input: { eventType: string; payload: Record<string, unknown> }; idempotencyKey?: string }) {
      // Runtime start idempotency (runtime-bun service.ts): same key + same input fingerprint
      // returns the original run (even terminal-failed); same key + different input rejects.
      const startKey = req.idempotencyKey;
      const fingerprint = JSON.stringify(req.input);
      if (startKey) {
        const prior = startKeys.get(startKey);
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new Error(`idempotency key ${startKey} was used for a different request`);
          return { runId: prior.runId };
        }
      }
      const rejectedStarts = failStarts.get(req.input.eventType) ?? 0;
      if (rejectedStarts > 0) {
        failStarts.set(req.input.eventType, rejectedStarts - 1);
        throw new Error("start rejected before allocation");
      }
      const runId = `harness-run-${(runSeq += 1)}`;
      if (startKey) startKeys.set(startKey, { fingerprint, runId });
      const outcomeKey = req.input.payload.outcome ? `${req.input.eventType}:${String(req.input.payload.outcome)}` : undefined;
      const failKey = outcomeKey && failRecords.has(outcomeKey) ? outcomeKey : req.input.eventType;
      const fails = failRecords.get(failKey) ?? 0;
      if (fails > 0) {
        failRecords.set(failKey, fails - 1);
        runs.set(runId, { status: "failed", input: req.input as unknown as Record<string, unknown> });
      } else {
        runs.set(runId, { status: "completed", input: req.input as unknown as Record<string, unknown> });
        eventsArr.push({ eventType: req.input.eventType, payload: structuredClone(req.input.payload) });
      }
      return { runId };
    },
    async getRun(_caller: unknown, req: { runId: string }) {
      const child = opts.childInputs?.[req.runId];
      if (child) return { status: "completed", startedBy: "wb-agent:builder", input: child };
      if (opts.runRecord) return { status: "completed", startedBy: opts.runRecord.startedBy ?? "wb-agent:builder", agent: opts.runRecord.agent, input: opts.runRecord.input };
      return runs.get(req.runId) ?? { status: "completed", startedBy: "system", input: {} };
    },
  };
  const assignment = {
    id: "assign-1", runId: opts.assignmentRunId ?? "run-real", attempt: 1, expertId: "builder", conversationId: "conv-1", teamId: null, depth: 0, purpose: "p", acceptance: ["a"],
    execution: {
      tools: ["read"], assignmentId: "assign-1", conversationId: "conv-1", rlm: { providerId: "fake" },
      budget: { contextTokens: 32000, maxOutputTokens: 400, totalTokens: 100000, maxCostUsd: 0.5, prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
    },
  };
  const experts = {
    service,
    caller: (tenant: string) => ({ actor: { id: "system", kind: "system" }, tenant }),
    state: async () => {
      const seq = opts.assignmentRunIds;
      const runId = seq ? seq[Math.min(stateCalls++, seq.length - 1)] : assignment.runId;
      return { assignments: { [assignment.id]: { ...assignment, runId } } };
    },
    invocation: async () => assignment,
    recordGauntletSpend: async (_tenant: string, _assignmentId: string, entry: { reservationId: string; tokens: number; costUsd: number | null }) => {
      spendCalls += 1;
      if (spendCalls <= (opts.spendFailures ?? 0)) throw new Error("expert ledger unavailable");
      if (!spendEntries.some((candidate) => candidate.reservationId === entry.reservationId)) spendEntries.push(entry);
    },
  };
  const criterion = freezeCriterion({ version: 1, requiredChecks: ["unit"], observed: ["x"], unobserved: [], guardrails: [], protectedInvariants: [] });
  eventsArr.push({ eventType: "criterion.frozen", payload: { caseId: "ESC-H", criterion: criterion as unknown as Record<string, unknown> } });
  return {
    service: service as never, experts: experts as never, eventsArr, spendEntries,
    snapshot: () => stored as BillingState | undefined,
    spendCalls: () => spendCalls,
  };
}

function harnessComponent(harness: ReturnType<typeof fakeRuntimeHarness>, runner: GauntletRunner) {
  const component = caseEscalateComponent({
    getService: () => harness.service, systemCaller: SYSTEM, operatorCaller: LOCAL_OPERATOR,
    getExperts: () => harness.experts, runner, pollMs: 5, trackTimeoutMs: 5000, sweepOnActivate: false,
  });
  const handlers = new Map<string, (raw: unknown, ctx: unknown) => Promise<unknown>>();
  component.activate({ provide: (c: { id: string }, h: never) => handlers.set(c.id, h) } as never);
  return { component, handler: handlers.get("case.escalate")! };
}
const OPERATOR_CTX = { actor: { id: "operator", kind: "user" }, tenant: "local" };

describe("PR#78 component harness regressions", () => {
  test("a supplied runId that does not belong to the named Assignment is rejected (thread 4)", async () => {
    const workspace = await gauntletWorkspace();
    const harness = fakeRuntimeHarness();
    const fake = fakeGauntlet("ok");
    const { handler } = harnessComponent(harness, fake.runner);
    await expect(handler({ caseId: "ESC-H", requestId: "r-mismatch", workspacePath: workspace, assignmentId: "assign-1", runId: "run-other", ceilingTokens: 1000 }, OPERATOR_CTX)).rejects.toThrow(/does not belong/);
    expect(fake.calls.spawn).toBe(0);
  });

  test("admitted RLM child reservations subtract from the gauntlet USD clamp (thread 12)", async () => {
    const workspace = await gauntletWorkspace();
    const harness = fakeRuntimeHarness({
      parentEvents: [{ eventType: "rlm.child.started", payload: { invocationId: "inv-1", childRunId: "child-1" } }],
      childInputs: { "child-1": { budget: { limit: 0.4 } } },
    });
    const fake = fakeGauntlet("ok", { tokens: 10 });
    const { handler } = harnessComponent(harness, fake.runner);
    const accepted = await handler({ caseId: "ESC-H", requestId: "r-child", workspacePath: workspace, assignmentId: "assign-1", runId: "run-real", ceilingTokens: 1000000, requestedTokens: 1000000 }, OPERATOR_CTX) as unknown as EscalateResult;
    // Remaining USD = $0.50 ceiling - $0.40 child limit = exactly $0.10 in nanodollars.
    expect(accepted.clampTokens).toBe(25000);
    expect(fake.calls.spawn).toBe(1);
  });

  test("pre-spawn recorder failure releases as proven no-dispatch and stays retryable (thread 16)", async () => {
    const workspace = await gauntletWorkspace();
    const harness = fakeRuntimeHarness({ failRecords: new Map([["case.escalation.accepted", 4]]) });
    const fake = fakeGauntlet("ok", { tokens: 10 });
    const { handler } = harnessComponent(harness, fake.runner);
    const input = { caseId: "ESC-H", requestId: "r-rec", workspacePath: workspace, ceilingTokens: 5000 };
    await expect(handler(input, OPERATOR_CTX)).rejects.toThrow(/dispatch record failed/);
    expect(fake.calls.spawn).toBe(0);
    const reservationId = caseGauntletReservationId("ESC-H", "r-rec");
    expect(harness.snapshot()?.reservations[reservationId]?.status).toBe("released");
    const accepted = await handler(input, OPERATOR_CTX) as unknown as EscalateResult;
    expect(accepted.reservationId).toBe(reservationId);
    expect(fake.calls.spawn).toBe(1);
    expect(await waitUntil(async () => harness.snapshot()?.reservations[reservationId]?.status === "settled")).toBe(true);
  });

  test("outcome publication retries after billing settled, without re-spawn or double spend (threads 6/9)", async () => {
    const workspace = await gauntletWorkspace();
    const harness = fakeRuntimeHarness({ failRecords: new Map([["case.escalation.recorded", 4]]) });
    const fake = fakeGauntlet("ok", { tokens: 10, costUsd: 0.001 });
    const { component, handler } = harnessComponent(harness, fake.runner);
    const accepted = await handler({ caseId: "ESC-H", requestId: "r-outcome", workspacePath: workspace, ceilingTokens: 5000 }, OPERATOR_CTX) as unknown as EscalateResult;
    expect(await waitUntil(async () => harness.snapshot()?.reservations[accepted.reservationId]?.status === "settled")).toBe(true);
    // The finalizer exhausted its record retries: billing is settled, outcome event missing.
    expect(harness.eventsArr.some((e) => e.eventType === "case.escalation.recorded")).toBe(false);
    await component.sweep();
    const recorded = harness.eventsArr.filter((e) => e.eventType === "case.escalation.recorded" && e.payload.reservationId === accepted.reservationId);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.payload).toMatchObject({ outcome: "settled", tokensSpent: 10 });
    expect(fake.calls.spawn).toBe(1);
    expect(harness.spendEntries).toHaveLength(0); // unbound path: no assignment spend destination
  });

  test("transient spend writeback failures retry to success in the finalizer (thread 6)", async () => {
    const workspace = await gauntletWorkspace();
    const harness = fakeRuntimeHarness({ spendFailures: 2 });
    const fake = fakeGauntlet("ok", { tokens: 10, costUsd: 0.001 });
    const { handler } = harnessComponent(harness, fake.runner);
    await handler({ caseId: "ESC-H", requestId: "r-spend", workspacePath: workspace, assignmentId: "assign-1", runId: "run-real", ceilingTokens: 5000 }, OPERATOR_CTX);
    expect(await waitUntil(async () => harness.eventsArr.some((e) => e.eventType === "case.escalation.recorded"))).toBe(true);
    const recorded = harness.eventsArr.find((e) => e.eventType === "case.escalation.recorded")!;
    expect(recorded.payload.assignmentSpend).toBe("recorded-expert-ledger");
    expect(harness.spendCalls()).toBe(3);
    expect(harness.spendEntries).toHaveLength(1);
  });
});

test("child admission and gauntlet escalation share one fence, gated at the admission commit (threads 17/40)", async () => {
  const workspace = await gauntletWorkspace();
  const parentEvents: { eventType: string; payload: Record<string, unknown> }[] = [];
  const childInputs: Record<string, unknown> = {};
  const harness = fakeRuntimeHarness({ parentEvents, childInputs });
  // The stub base's invoke IS the admission commit point: it blocks on the gate, then records
  // the child's started fact (what the runtime commits atomically with admission) and returns.
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let innerCalls = 0;
  const { RLM_CAPABILITIES: CAPS } = await import("@godspeedai/cognate-runtime-api");
  const { createRlmRegistry: mkRegistry } = await import("@godspeedai/cognate-runtime-bun");
  const { governedRlmComponent: mkGoverned } = await import("../src/capabilities/rlmGoverned.ts");
  const registry = mkRegistry();
  registry.register({
    provider: {
      id: "fake",
      async probe() {
        return {
          capabilities: { maxDepth: 2, contextDecomposition: true, providerInternalSubagents: false, streaming: false, isolation: "none" as const, resultDelivery: "return" as const, cancellation: "none" as const, paymentMetering: "unreported" as const },
          toolPolicy: "bridge-only" as const, executable: null,
        };
      },
      async invoke() { return { runId: "child-run" }; },
      async inspect() { return { status: "failed" } as never; },
      async cancel() {},
    } as never,
    label: "Fake",
    portGovernance: { world: "local", reach: { filesystem: "none", network: "none", process: "group-kill", lifetime: "parent-death" }, evidence: "none" } as never,
  });
  const baseStub: Component = {
    id: "rlm-base-stub",
    provides: Object.values(CAPS).map((id) => ({ id, version: "1.0.0" })),
    activate(fiber) {
      for (const contract of baseStub.provides ?? []) {
        fiber.provide(contract, (async (raw: unknown) => {
          if (contract.id !== CAPS.invoke) return { invocationId: "inv", runId: "child-run", status: "running" } as never;
          innerCalls += 1;
          await gate; // admission commit gate (thread 40: before commit, not after)
          const invocationId = (raw as { invocationId?: string }).invocationId ?? "inv-1";
          parentEvents.push({ eventType: "rlm.child.started", payload: { invocationId, childRunId: "child-1" } });
          childInputs["child-1"] = { budget: { limit: 0.4 } };
          return { invocationId, runId: "child-run", status: "running" } as never;
        }) as never);
      }
    },
  };
  const governed = mkGoverned({ base: baseStub, registry, getExperts: () => harness.experts, operator: LOCAL_OPERATOR.actor, operatorTenant: LOCAL_OPERATOR.tenant });
  const rlmHandlers = new Map<string, (raw: unknown, ctx: unknown) => Promise<unknown>>();
  await governed.activate({ provide: (c: { id: string }, h: never) => rlmHandlers.set(c.id, h) } as never);
  const rlmInvoke = rlmHandlers.get(CAPS.invoke)!;

  const fake = fakeGauntlet("ok", { tokens: 10 });
  const { handler: escalate } = harnessComponent(harness, fake.runner);
  const rlmCtx = { actor: { id: "wb-agent:builder", kind: "agent" }, tenant: "local", runId: "run-real" };
  const rlmInput = { requestId: "child-req", providerId: "fake", task: { purpose: "Investigate" }, authority: { tools: ["read"], mode: "read-only" }, budget: { limit: 0.4 } };

  let escalateSettled = false;
  try {
    const childP = rlmInvoke(rlmInput, rlmCtx);
    expect(await waitUntil(async () => innerCalls > 0)).toBe(true);
    const escalateP = escalate(
      { caseId: "ESC-H", requestId: "r-fence", workspacePath: workspace, assignmentId: "assign-1", runId: "run-real", ceilingTokens: 1000000, requestedTokens: 1000000 },
      OPERATOR_CTX,
    ).then((v) => { escalateSettled = true; return v; }, (e) => { escalateSettled = true; throw e; }) as unknown as Promise<EscalateResult>;
    await Bun.sleep(400);
    // Neither fulfilled nor rejected: escalation is queued on the shared parent fence.
    expect(escalateSettled).toBe(false);
    expect(fake.calls.spawn).toBe(0);
    releaseGate();
    const admitted = await childP as { runId?: string };
    expect(admitted.runId).toBe("child-run");
    const accepted = await escalateP;
    // $0.50 - $0.40 admitted child = $0.10 -> 25000 tokens at $4/M (nanodollar-exact).
    expect(accepted.clampTokens).toBe(25000);
    expect(fake.calls.spawn).toBe(1);
  } finally {
    releaseGate();
  }
}, 120_000);

// ── Round-2 (PR#78) regression legs ─────────────────────────────────────────────────────────

test("renderClampedGauntletConfig keeps scanning the budget block across blank lines (thread 21)", () => {
  const source = ["---", "budget:", "  max_rounds: 8", "", "  max_tokens: 2000000", "  max_cost_usd: 25", "state:", "  backend: postgres", "---", "", "# GAUNTLET.md", ""].join("\n");
  const rendered = renderClampedGauntletConfig(source, { maxTokens: 5000, maxCostUsd: 0.1 });
  expect(rendered.match(/max_tokens:/g)).toHaveLength(1);
  expect(rendered).toMatch(/max_tokens:\s*5000/);
  expect(rendered.match(/max_cost_usd:/g)).toHaveLength(1);
  expect(rendered).toMatch(/max_cost_usd:\s*0\.1/);
});

describe("PR#78 round-2 component regressions", () => {
  test("invalid checkpoint USD normalizes to unknown while valid tokens settle (thread 24)", async () => {
    const workspace = await gauntletWorkspace();
    const harness = fakeRuntimeHarness();
    const runner: GauntletRunner = {
      async spawn() { return { spawnId: "s-neg", gauntletRunId: "g-neg" }; },
      async readSpend() { return { state: "terminal", outcome: "ok", tokens: 10, costUsd: -5, gauntletRunId: "g-neg" }; },
    };
    const { handler } = harnessComponent(harness, runner);
    const accepted = await handler({ caseId: "ESC-H", requestId: "r-negusd", workspacePath: workspace, ceilingTokens: 5000 }, OPERATOR_CTX) as unknown as EscalateResult;
    expect(await waitUntil(async () => harness.snapshot()?.reservations[accepted.reservationId]?.status === "settled")).toBe(true);
    const row = harness.snapshot()!.reservations[accepted.reservationId]!;
    expect(row.usage).toMatchObject({ outputTokens: 10 });
    expect(row.actualCostUsd).toBeNull();
  });

  test("a stale spawn-refused outcome cannot satisfy reconciliation after a successful retry (thread 25)", async () => {
    const workspace = await gauntletWorkspace();
    const harness = fakeRuntimeHarness({ failRecords: new Map([["case.escalation.recorded:settled", 4]]) });
    let spawns = 0;
    const runner: GauntletRunner = {
      async spawn(req) {
        spawns += 1;
        if (spawns === 1) throw new Error("spawn refused by port");
        await mkdir(dirname(req.checkpointPath), { recursive: true });
        await writeFile(req.checkpointPath, JSON.stringify({ budget_spent: { tokens: 10, cost_usd: 0.001 } }));
        return { spawnId: "s-ok", gauntletRunId: "g-ok" };
      },
      async readSpend(req) {
        try {
          const parsed = JSON.parse(await readFile(req.checkpointPath, "utf8")) as { budget_spent?: { tokens?: number; cost_usd?: number | null } };
          return { state: "terminal", outcome: "ok", tokens: parsed.budget_spent!.tokens!, costUsd: parsed.budget_spent!.cost_usd ?? null, gauntletRunId: "g-ok" };
        } catch { return { state: "unreadable", reason: "no checkpoint" }; }
      },
    };
    const { component, handler } = harnessComponent(harness, runner);
    const input = { caseId: "ESC-H", requestId: "r-refused", workspacePath: workspace, ceilingTokens: 5000 };
    await expect(handler(input, OPERATOR_CTX)).rejects.toThrow(/spawn refused/);
    const accepted = await handler(input, OPERATOR_CTX) as unknown as EscalateResult;
    // Second dispatch settles billing but its outcome publication exhausts recorder attempts;
    // the only recorded outcome so far is the stale spawn-refused from the first dispatch.
    expect(await waitUntil(async () => harness.snapshot()?.reservations[accepted.reservationId]?.status === "settled")).toBe(true);
    const before = harness.eventsArr.filter((e) => e.eventType === "case.escalation.recorded" && e.payload.reservationId === accepted.reservationId);
    expect(before.map((e) => e.payload.outcome)).toEqual(["spawn-refused"]);
    await component.sweep();
    const after = harness.eventsArr.filter((e) => e.eventType === "case.escalation.recorded" && e.payload.reservationId === accepted.reservationId);
    expect(after.at(-1)?.payload.outcome).toBe("settled");
    expect(spawns).toBe(2);
  });

  test("spend repair publishes a distinct recovery status and later sweeps recognize it (thread 26)", async () => {
    const workspace = await gauntletWorkspace();
    const harness = fakeRuntimeHarness({ spendFailures: 3 });
    const fake = fakeGauntlet("ok", { tokens: 10, costUsd: 0.001 });
    const { component, handler } = harnessComponent(harness, fake.runner);
    await handler({ caseId: "ESC-H", requestId: "r-repair", workspacePath: workspace, assignmentId: "assign-1", runId: "run-real", ceilingTokens: 5000 }, OPERATOR_CTX);
    expect(await waitUntil(async () => harness.eventsArr.some((e) => e.eventType === "case.escalation.recorded"))).toBe(true);
    const first = harness.eventsArr.find((e) => e.eventType === "case.escalation.recorded")!;
    expect(String(first.payload.assignmentSpend)).toMatch(/^failed:/);
    await component.sweep();
    const recorded = harness.eventsArr.filter((e) => e.eventType === "case.escalation.recorded");
    expect(recorded).toHaveLength(2);
    expect(recorded[1]!.payload).toMatchObject({ writeback: "spend-repaired", assignmentSpend: "recorded-expert-ledger" });
    expect(harness.spendEntries).toHaveLength(1);
    await component.sweep();
    expect(harness.eventsArr.filter((e) => e.eventType === "case.escalation.recorded")).toHaveLength(2);
  });

  test("parent binding is re-read inside the fence so newly admitted children clamp the grant (thread 27)", async () => {
    const workspace = await gauntletWorkspace();
    const harness = fakeRuntimeHarness({
      assignmentRunIds: [null, "run-real"],
      parentEvents: [{ eventType: "rlm.child.started", payload: { invocationId: "inv-late", childRunId: "child-late" } }],
      childInputs: { "child-late": { budget: { limit: 0.4 } } },
    });
    const fake = fakeGauntlet("ok", { tokens: 10 });
    const { handler } = harnessComponent(harness, fake.runner);
    const accepted = await handler({ caseId: "ESC-H", requestId: "r-stale", workspacePath: workspace, assignmentId: "assign-1", ceilingTokens: 1000000, requestedTokens: 1000000 }, OPERATOR_CTX) as unknown as EscalateResult;
    expect(accepted.clampTokens).toBe(25000);
  });
});

describe("PR#78 round-2 billing regressions", () => {
  const claimBase = {
    runId: null as string | null, assignmentId: null as string | null, attempt: null as number | null,
    requestedTokens: 1000, tokenCeilingTokens: 1000, priorTokens: 0, priorCostUsd: null as number | null,
    childReservedUsd: 0, prices: null as null,
  };

  test("token-only parents are not blocked by unknown prior USD (thread 31)", async () => {
    const { service } = fakeSharedStateService();
    const first = await reserveGauntletCall(service, SYSTEM, { ...claimBase, id: caseGauntletReservationId("ESC-TOK", "r1"), caseId: "ESC-TOK", tokenCeilingTokens: 100, requestedTokens: 100 });
    await settleGauntletCall(service, SYSTEM, first.reservation.id, { inputTokens: 0, outputTokens: 10, source: "provider" }, null, "checkpoint without USD");
    const second = await reserveGauntletCall(service, SYSTEM, { ...claimBase, id: caseGauntletReservationId("ESC-TOK", "r2"), caseId: "ESC-TOK", tokenCeilingTokens: 100, requestedTokens: 100 });
    expect(second.clampTokens).toBe(90);
  });

  test("a configured USD ceiling is enforced even without token pricing (threads 32/33)", async () => {
    const { service, snapshot } = fakeSharedStateService();
    // Prior USD unverifiable (prior model spend exists, no prices to value it): refuse.
    await expect(reserveGauntletCall(service, SYSTEM, {
      ...claimBase, id: caseGauntletReservationId("ESC-USD32", "r1"), caseId: "ESC-USD32",
      maxCostUsd: 0.5, priorTokens: 10, priorCostUsd: null,
    })).rejects.toThrow(/cannot be verified|unverifiable/i);
    // No prior spend: the full remaining USD limit is booked and handed to the runner...
    const claim = await reserveGauntletCall(service, SYSTEM, {
      ...claimBase, id: caseGauntletReservationId("ESC-USD32", "r1"), caseId: "ESC-USD32", maxCostUsd: 0.5,
    });
    expect(claim.usdLimitUsd).toBe(0.5);
    expect(bookedCostUsd(claim.reservation)).toBe(0.5);
    expect(snapshot().reservations[claim.reservation.id]!.reservedCostUsd).toBe(0.5);
    // ...and with pricing, the booked limit is min(remaining, requested-priced) — the same
    // amount the generated config grants, so concurrent grants cannot exceed the ceiling.
    const priced = await reserveGauntletCall(service, SYSTEM, {
      ...claimBase, id: caseGauntletReservationId("ESC-USD33", "r1"), caseId: "ESC-USD33",
      requestedTokens: 25000, tokenCeilingTokens: 1000000, maxCostUsd: 0.5, priorCostUsd: 0,
      prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    });
    expect(priced.clampTokens).toBe(25000);
    expect(priced.usdLimitUsd).toBe(0.1);
    expect(bookedCostUsd(priced.reservation)).toBe(0.1);
  });

  test("concurrent claimants get exactly one spawn right under store idempotency (thread 34)", async () => {
    const { service, snapshot } = fakeSharedStateService();
    const claim = () => reserveGauntletCall(service, SYSTEM, {
      ...claimBase, id: caseGauntletReservationId("ESC-RACE2", "r1"), caseId: "ESC-RACE2",
      requestedTokens: 5000, tokenCeilingTokens: 5000,
    });
    const [a, b] = await Promise.all([claim(), claim()]);
    expect([a.claimed, b.claimed].filter(Boolean)).toHaveLength(1);
    expect(a.reservation.id).toBe(b.reservation.id);
    expect(Object.keys(snapshot().reservations)).toHaveLength(1);
  });
});

test("expert model admission folds gauntlet and in-flight bookings without double counting (thread 29)", async () => {
  const priorEvent = {
    eventType: "run.invocation", metadata: { capability: "expert.model.generate" },
    payload: { input: { request: { messages: [{ role: "user", content: "first" }], maxTokens: 400 } }, result: { usage: { inputTokens: 120, outputTokens: 30 } } },
  };
  const build = async (withGauntlet: boolean) => {
    const harness = fakeRuntimeHarness({
      parentEvents: [priorEvent as never],
      runRecord: { agent: "agent.expert", input: { assignmentId: "assign-1", attempt: 1 } },
    });
    if (withGauntlet) {
      await reserveGauntletCall(harness.service, SYSTEM, {
        id: caseGauntletReservationId("ESC-MODEL", "r1"), caseId: "ESC-MODEL", runId: "run-real", assignmentId: "assign-1", attempt: 1,
        requestedTokens: 200000, tokenCeilingTokens: 1000000, priorTokens: 150, priorCostUsd: 0.00036, childReservedUsd: 0,
        maxCostUsd: 0.5, prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
      });
    }
    let providerCalls = 0;
    const component = expertModelGenerateComponent({ release: async () => {},
      secrets: {} as never,
      getService: () => harness.service,
      authorize: async () => ({ contextTokens: 32000, maxOutputTokens: 400, maxCostUsd: 0.5, prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } }),
      providerFactory: (route) => ({
        id: route.providerId, model: route.model,
        features: { generate: true, stream: false, tool_use: true, structured_output: false, multimodal_input: false, context_limit: 32000 },
        async generate() { providerCalls += 1; return { message: { role: "assistant" as const, content: "ok" }, toolCalls: [], finishReason: "stop" as const, model: route.model, usage: { inputTokens: 10, outputTokens: 10 } }; },
        async *stream() {},
      }) as never,
    });
    const handlers = new Map<string, (raw: unknown, ctx: unknown) => Promise<unknown>>();
    component.activate({ provide: (c: { id: string }, h: never) => handlers.set(c.id, h) } as never);
    const handler = handlers.get("expert.model.generate")!;
    const ctx = { actor: { id: "wb-agent:builder", kind: "agent" }, tenant: "local", runId: "run-real" };
    const input = { route: { providerId: "fake", baseURL: "https://fake.invalid/v1", protocol: "openai-compatible", model: "fake-model" }, request: { messages: [{ role: "user", content: "second" }] } };
    return { handler, input, ctx, calls: () => providerCalls };
  };
  const blocked = await build(true);
  await expect(blocked.handler(blocked.input, blocked.ctx)).rejects.toThrow(/cost budget exhausted/i);
  expect(blocked.calls()).toBe(0);
  const allowed = await build(false);
  await allowed.handler(allowed.input, allowed.ctx);
  expect(allowed.calls()).toBe(1);
}, 120_000);

test("recordGauntletSpend receipts stay stable across retry timestamps (thread 35)", async () => {
  await withExpertApp(
    async (route) => ({ message: { role: "assistant" as const, content: "Bounded." }, toolCalls: [], finishReason: "stop" as const, model: route.model, usage: { inputTokens: 10, outputTokens: 10 } }),
    async (t) => {
      await t.client.invoke("experts.seed", {} as never);
      await configureDefaultRoutes(t);
      const converse = await invoke(t, "expert.converse", { expertId: "builder", workspaceId: t.workspaceId, message: "Do bounded work." } as never) as { assignmentId: string };
      const assignment = await waitForAssignment(t, converse.assignmentId, (a) => a.status === "reconciliation-required");
      const expertsSvc = new ExpertsService(t.app.runtime.service, SYSTEM);
      const entry = { reservationId: "case-escalate:v2:3:ESC:receipt", tokens: 10, costUsd: 0.01 };
      await expertsSvc.recordGauntletSpend("local", assignment.id, { ...entry, at: "2026-01-01T00:00:00Z" });
      // Retry with a fresh timestamp: same receipt, resolves, still one entry with the first `at`.
      await expertsSvc.recordGauntletSpend("local", assignment.id, { ...entry, at: "2026-01-02T00:00:00Z" });
      const spend = (await t.state()).assignments[assignment.id]!.gauntletSpend ?? [];
      expect(spend).toHaveLength(1);
      expect(spend[0]).toMatchObject({ tokens: 10, costUsd: 0.01, at: "2026-01-01T00:00:00Z" });
      // Changing the charged amount for the same reservation still rejects.
      await expect(expertsSvc.recordGauntletSpend("local", assignment.id, { ...entry, costUsd: 0.02, at: "2026-01-03T00:00:00Z" })).rejects.toThrow(/Idempotency/);
    },
  );
}, 180_000);

test("periodic sweep repairs terminal writebacks without a restart (thread 36)", async () => {
  const fake = fakeGauntlet("ok");
  const workspace = await gauntletWorkspace();
  await withTempHome(async (home) => {
    const app = await startServer({ port: 0, home, devAuth: true, executionPosture: "uncontained-local", gauntletRunner: fake.runner, gauntletPollMs: 10, gauntletSweepIntervalMs: 50 });
    try {
      const reservationId = caseGauntletReservationId("ESC-INT", "req-int");
      await reserveGauntletCall(app.runtime.service, SYSTEM, {
        id: reservationId, caseId: "ESC-INT", runId: null, assignmentId: null, attempt: null,
        requestedTokens: 5000, tokenCeilingTokens: 5000, priorTokens: 0, priorCostUsd: null, childReservedUsd: 0, prices: null,
      });
      await settleGauntletCall(app.runtime.service, SYSTEM, reservationId, { inputTokens: 0, outputTokens: 42, source: "provider" }, 0.004, "seeded settle");
      const { runId } = await app.runtime.service.startRun(SYSTEM, {
        agent: "agent.cognitive",
        input: { eventType: "case.escalation.accepted", payload: { caseId: "ESC-INT", reservationId, workspacePath: workspace, configPath: generatedGauntletConfigPath(workspace, reservationId), checkpointPath: gauntletCheckpointPath(workspace, reservationId), clampTokens: 5000, criterionHash: "c".repeat(64), referenceLockDigest: `sha256:${"0".repeat(64)}` } } as never,
        idempotencyKey: "interval-seed-accepted",
      });
      for (;;) {
        const run = await app.runtime.service.getRun(SYSTEM, { runId });
        if (run.status === "completed") break;
        if (run.status === "failed") throw new Error("seed accepted record failed");
        await Bun.sleep(15);
      }
      // No invoke, no restart: the interval sweep publishes the missing outcome.
      expect(await waitUntil(async () => (await allEvents(app)).some((e) => e.eventType === "case.escalation.recorded" && e.payload.reservationId === reservationId && e.payload.outcome === "settled"))).toBe(true);
    } finally {
      await app.stop();
    }
  });
}, 180_000);
