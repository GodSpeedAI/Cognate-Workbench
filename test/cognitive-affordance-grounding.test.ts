// #111: the affordance field is grounded in the read-only SEA-Forge authority preview and the
// assignment budget. The preview is advisory (never an authorization) and fails closed.
import { describe, expect, test } from "bun:test";
import { CASE_OPERATIONS } from "../src/capabilities/cognitive.ts";
import { CASE_EVENTS } from "../src/cognitive/case.ts";
import { freezeCriterion } from "../src/cognitive/criterion.ts";
import type { PossibleOperation } from "../src/cognitive/affordance.ts";
import { deriveGroundedCase, previewMoves, type AuthorityPreviewPort, type PreviewOptions } from "../src/cognitive/affordanceFacts.ts";
import { profileAuthorize, EXECUTION_PROFILE_CONSTRAINT } from "../src/capabilities/containedProfileAuthority.ts";
import { WORLD_EVENTS } from "../src/cognitive/world.ts";

const facts = { directOperator: true, availableCapabilities: new Set(["tool.bash", "tool.edit", "tool.read"]), recoveryAvailable: true, observerAvailable: true };
const ev = (position: number, eventType: string, payload: Record<string, unknown>) => ({ position, eventType, payload });
const actor = { id: "system", kind: "system" } as never;

const baseline = [ev(1, CASE_EVENTS.opened, { caseId: "c", desiredOutcome: "x" }), ev(2, WORLD_EVENTS.baseline, { caseId: "c", worldHash: "b" })];
function verified(passed = true) {
  const criterion = freezeCriterion({ version: 1, requiredChecks: ["unit"], observed: [], unobserved: [], guardrails: [], protectedInvariants: [] });
  return [...baseline,
    ev(3, CASE_EVENTS.criterion, { caseId: "c", criterion }),
    ev(4, WORLD_EVENTS.candidate, { caseId: "c", candidateHash: "k", parentWorldHash: "b", manifest: { criterionHash: criterion.criterionHash } }),
    ev(5, CASE_EVENTS.verification, { caseId: "c", candidateHash: "k", criterionHash: criterion.criterionHash, checkId: "unit", passed })];
}
/** Fake port: answers by the capability named in the envelope; records every call. */
function fakePort(answers: Record<string, { outcome: string; reasons?: string[] } | "throw" | "hang">) {
  const calls: string[] = [];
  const port: AuthorityPreviewPort = {
    async previewAuthority(envelope) {
      const text = JSON.stringify(envelope);
      const key = Object.keys(answers).find((k) => text.includes(k)) ?? "";
      calls.push(key);
      const a = answers[key];
      if (a === "throw") throw new Error("boom");
      if (a === "hang") return new Promise(() => {});
      return (a ?? { outcome: "indeterminate", reasons: ["no-answer"] }) as never;
    },
  };
  const opts = (extra: Partial<PreviewOptions> = {}): PreviewOptions => ({ port, worldRef: "world-1", actor, tenant: "local", ...extra });
  return { port, calls, opts };
}
const ctx = (f = facts) => ({ operations: CASE_OPERATIONS, facts: f });

describe("authority preview grounds the field", () => {
  test("would_allow makes the move available", async () => {
    const p = fakePort({ "tool.edit": { outcome: "would_allow", reasons: [] } });
    const c = await deriveGroundedCase("c", baseline, ctx(), { preview: p.opts() });
    expect(c.field.current.map((m) => m.id)).toEqual(["propose-change"]);
  });
  test("requires_approval blocks with human-authority-required", async () => {
    const p = fakePort({ "tool.edit": { outcome: "requires_approval", reasons: ["approval_required"] } });
    const c = await deriveGroundedCase("c", baseline, ctx(), { preview: p.opts() });
    expect(c.field.current).toEqual([]);
    expect(c.field.blocked.find((m) => m.id === "propose-change")?.blockedBy).toEqual(["human-authority-required"]);
  });
  test("would_deny blocks and carries the reasons", async () => {
    const p = fakePort({ "tool.edit": { outcome: "would_deny", reasons: ["policy_denied"] } });
    const c = await deriveGroundedCase("c", baseline, ctx(), { preview: p.opts() });
    expect(c.field.blocked.find((m) => m.id === "propose-change")?.blockedBy).toEqual(["authority-denied:policy_denied"]);
  });
  test("indeterminate, errors, malformed answers and timeouts all fail closed", async () => {
    for (const answer of [{ outcome: "indeterminate", reasons: ["unknown_verb"] }, "throw", { outcome: "allow" }, "hang"] as const) {
      const p = fakePort({ "tool.edit": answer as never });
      const c = await deriveGroundedCase("c", baseline, ctx(), { preview: p.opts({ timeoutMs: 20 }) });
      expect(c.field.current).toEqual([]);
      expect(c.field.blocked.find((m) => m.id === "propose-change")?.blockedBy).toEqual(["authority-unverified"]);
    }
  });
  test("without a preview port the field is unchanged (no authority facts supplied)", async () => {
    const c = await deriveGroundedCase("c", baseline, ctx(), {});
    expect(c.field.current.map((m) => m.id)).toEqual(["propose-change"]);
  });
});

describe("assignment budget grounds payment", () => {
  const paid: PossibleOperation[] = [{ id: "buy", governed: false, label: "Buy", purpose: "p", advances: "a", payment: { unit: "money", estimate: 5, basis: "quote" } }];
  const run = (budget: () => { unit: string; amount: number } | null) => deriveGroundedCase("c", baseline, { operations: paid, facts }, { budget });
  test("null is payment-unverified; insufficient is unaffordable; sufficient is available", async () => {
    expect((await run(() => null)).field.blocked[0]?.blockedBy).toEqual(["payment-unverified"]);
    expect((await run(() => ({ unit: "money", amount: 2 }))).field.blocked[0]?.blockedBy).toEqual(["unaffordable"]);
    expect((await run(() => ({ unit: "money", amount: 9 }))).field.current.map((m) => m.id)).toEqual(["buy"]);
  });
  test("a failing reader is unknown, never zero or sufficient", async () => {
    const c = await deriveGroundedCase("c", baseline, { operations: paid, facts }, { budget: () => { throw new Error("x"); } });
    expect(c.field.blocked[0]?.blockedBy).toEqual(["payment-unverified"]);
  });
});

describe("bounded preview", () => {
  const many: PossibleOperation[] = Array.from({ length: 20 }, (_, n) => ({ id: `m${n}`, governed: true, label: "m", purpose: "p", advances: "a", capability: `cap${n}` }));
  test("each move is previewed at most once and calls are capped", async () => {
    const p = fakePort({});
    const m = await previewMoves([...many, ...many], "c", p.opts({ maxCalls: 5 }));
    expect(p.calls).toHaveLength(5);
    expect([...m.keys()]).toHaveLength(5);
  });
  test("only otherwise-reachable moves are previewed, and moves past the cap fail closed", async () => {
    const p = fakePort({ "tool.edit": { outcome: "would_allow", reasons: [] } });
    await deriveGroundedCase("c", baseline, ctx(), { preview: p.opts() });
    expect(p.calls).toEqual(["tool.edit"]);
    const capped = fakePort({ "tool.edit": { outcome: "would_allow", reasons: [] } });
    const c = await deriveGroundedCase("c", baseline, ctx(), { preview: capped.opts({ maxCalls: 0 }) });
    expect(c.field.blocked.find((m) => m.id === "propose-change")?.blockedBy).toEqual(["authority-unverified"]);
  });
});

describe("combined candidate projection", () => {
  test("criterion, authority, payment and capability facts compose in one field", async () => {
    const p = fakePort({ "workbench.case.settle": { outcome: "requires_approval", reasons: [] }, "tool.bash": { outcome: "would_allow", reasons: [] }, "tool.edit": { outcome: "would_deny", reasons: ["no_scope"] } });
    const c = await deriveGroundedCase("c", verified(), ctx(), { preview: p.opts(), budget: () => ({ unit: "money", amount: 1 }) });
    expect(c.field.current.map((m) => m.id)).toEqual(["run-verification"]);
    const why = (id: string) => c.field.blocked.find((m) => m.id === id)?.blockedBy;
    expect(why("settle")).toEqual(["human-authority-required"]);
    expect(why("propose-change")).toEqual(["authority-denied:no_scope"]);
    expect(why("inspect-failure")).toEqual(["missing:verification.failed"]);
    expect(c.field.primary).toBe("run-verification");
    // No criterion applies: evaluated moves are not offered even when the port would allow them.
    const open = fakePort({ "tool.bash": { outcome: "would_allow", reasons: [] }, "tool.edit": { outcome: "would_allow", reasons: [] } });
    const nc = await deriveGroundedCase("c", baseline, ctx(), { preview: open.opts() });
    expect(nc.field.current.map((m) => m.id)).toEqual(["propose-change"]);
    expect(nc.field.blocked.find((m) => m.id === "run-verification")?.blockedBy).toContain("missing:criterion.frozen");
    expect(open.calls).not.toContain("tool.bash");
  });
});

describe("preview is not authorization", () => {
  test("invoking a governed move still calls decide, whatever the preview said", async () => {
    let decides = 0; let previews = 0;
    const digest = `sha256:${"a".repeat(64)}`;
    const authority = {
      async previewAuthority() { previews++; return { outcome: "would_allow", reasons: [] }; },
      async decide() { decides++; return { disposition: "escalate", reason: "needs approval", constraints: [] }; },
    };
    await previewMoves(CASE_OPERATIONS, "c", { port: authority, worldRef: "world-1", actor, tenant: "local" });
    expect(previews).toBeGreaterThan(0);
    const authorize = profileAuthorize({ authority: authority as never, worldRef: "world-1", actor, tenant: "local" });
    await expect(authorize({ executionProfileDigest: digest } as never, "sha256:b", { intentId: "i", runId: "r" } as never, digest)).rejects.toThrow(/rlm-profile-unauthorized/);
    expect(decides).toBe(1);
    expect(EXECUTION_PROFILE_CONSTRAINT).toBe("execution_profile");
  });
});
