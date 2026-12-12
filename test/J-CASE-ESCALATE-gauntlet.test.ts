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
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createClient } from "@godspeedai/cognate-client";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { RLM_CAPABILITIES } from "@godspeedai/cognate-runtime-api";
import type { Caller } from "@godspeedai/cognate-runtime-api";
import { createRlmRegistry } from "@godspeedai/cognate-runtime-bun";
import type { Component } from "@godspeedai/cognate-kernel-api";
import { LOCAL_OPERATOR, startServer, type AppServer } from "../src/server.ts";
import { caseEscalateComponent, type GauntletRunner, type GauntletSpend } from "../src/capabilities/caseEscalate.ts";
import { governedRlmComponent } from "../src/capabilities/rlmGoverned.ts";
import { EXPERTS_BILLING_THREAD, isBillingState, type BillingReservation, type BillingState } from "../src/experts/billing.ts";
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
function fakeGauntlet(mode: "ok" | "crash" | "unreadable" = "ok", spend: { tokens: number; costUsd?: number } = { tokens: 321, costUsd: 0.0025 }): FakeGauntlet {
  const calls: FakeGauntlet["calls"] = { preflight: 0, spawn: 0, readSpend: 0 };
  const checkpointFor = (workspacePath: string, reservationId: string) => join(workspacePath, ".gauntlet-wb", reservationId, "checkpoint.json");
  const runner: GauntletRunner = {
    async preflight() { calls.preflight += 1; return { referenceLockDigest: "sha256:fake" }; },
    async spawn(req) {
      calls.spawn += 1;
      calls.lastConfigPath = req.configPath;
      calls.lastIntent = req.intent;
      if (mode === "ok") {
        const path = checkpointFor(req.workspacePath, req.reservationId);
        await mkdir(join(req.workspacePath, ".gauntlet-wb", req.reservationId), { recursive: true });
        await writeFile(path, JSON.stringify({ budget_spent: { tokens: spend.tokens, cost_usd: spend.costUsd ?? null } }));
      }
      return { spawnId: `spawn-${req.reservationId}`, gauntletRunId: `gauntlet-run-${req.reservationId}` };
    },
    async readSpend(req): Promise<GauntletSpend> {
      calls.readSpend += 1;
      if (mode === "crash") return { state: "terminal", outcome: "failed", reason: "fake gauntlet crashed before checkpoint", gauntletRunId: req.gauntletRunId };
      if (mode === "unreadable") return { state: "unreadable", reason: "fake checkpoint unreadable" };
      try {
        const parsed = JSON.parse(await readFile(checkpointFor(req.workspacePath, req.reservationId), "utf8")) as { budget_spent?: { tokens?: unknown; cost_usd?: unknown } };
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

async function bootWithGauntlet(fake: FakeGauntlet, fn: (ctx: { app: AppServer; client: ReturnType<typeof createClient> }) => Promise<void>): Promise<void> {
  await withTempHome(async (home) => {
    const app = await startServer({ port: 0, home, devAuth: true, executionPosture: "uncontained-local", gauntletRunner: fake.runner, gauntletPollMs: 10 });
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
    expect(accepted.reservationId).toBe("case-escalate:ESC-OK:req-ok");
    expect(fake.calls.spawn).toBe(1);
    expect(fake.calls.preflight).toBeGreaterThanOrEqual(1);

    // R7: the clamp landed in the generated per-run gauntlet config, not the workspace original.
    const generated = await readFile(join(workspace, ".gauntlet-wb", accepted.reservationId, "GAUNTLET.md"), "utf8");
    expect(generated).toMatch(/max_tokens:\s*5000/);
    expect(await readFile(join(workspace, "GAUNTLET.md"), "utf8")).toMatch(/max_tokens:\s*2000000/);

    // Completion via reconcile sweep reading the checkpoint: settled at actual tokens.
    expect(await waitUntil(async () => (await ledgerOf(app)).some((r) => r.id === accepted.reservationId && r.status === "settled"))).toBe(true);
    const reservation = (await ledgerOf(app)).find((r) => r.id === accepted.reservationId)!;
    expect(reservation.kind).toBe("case-gauntlet");
    expect(reservation.reservedOutputTokens).toBe(5000);
    expect(reservation.usage).toMatchObject({ inputTokens: 0, outputTokens: 321, source: "provider" });

    // Evidence only (AC4): recorded outcome, and no settlement event anywhere. The recorded
    // event rides the async recording run after the ledger settle, so poll for its fold.
    expect(await waitUntil(async () => (await allEvents(app)).some((e) => e.eventType === "case.escalation.recorded" && e.payload.caseId === "ESC-OK"), 60_000)).toBe(true);
    const events = await allEvents(app);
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
      const generated = await readFile(join(workspace, ".gauntlet-wb", accepted.reservationId, "GAUNTLET.md"), "utf8");
      expect(generated).toMatch(/max_tokens:\s*2410/);
      const reservation = (await ledgerOf(testApp.app)).find((r) => r.id === accepted.reservationId)!;
      expect(reservation.assignmentId).toBe(assignment.id);
      expect(reservation.prices).toEqual({ inputUsdPerMillion: 2, outputUsdPerMillion: 4 });
      expect(reservation.reservedOutputTokens).toBe(2410);
      expect(await waitUntil(async () => (await ledgerOf(testApp.app)).some((r) => r.id === accepted.reservationId && r.status === "settled"))).toBe(true);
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
        "case-escalate:ESC-1:req-g": {
          id: "case-escalate:ESC-1:req-g", kind: "case-gauntlet", runId: "parent-run", assignmentId: "assign-1", attempt: 1,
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
        "case-escalate:ESC-1:req-g": {
          id: "case-escalate:ESC-1:req-g", kind: "case-gauntlet", runId: "parent-run", assignmentId: "assign-1", attempt: 1,
          sessionId: null, model: "gauntlet", inputTokens: 0, reservedOutputTokens: 100000,
          prices: null, status: "reserved", costUsd: null, cause: null, createdAt: "2026-12-12T00:00:00Z",
        },
      },
    };
    const { handler, innerCalls } = await buildGoverned(billing);
    await expect(handler(input(0.05), ctx)).rejects.toThrow(/rlm-budget-unverifiable|unverifiable|cannot be verified/i);
    expect(innerCalls()).toBe(0);
  });
});
