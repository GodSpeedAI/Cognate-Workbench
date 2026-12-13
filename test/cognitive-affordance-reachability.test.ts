import { describe, expect, test } from "bun:test";
import { CASE_OPERATIONS } from "../src/capabilities/cognitive.ts";
import { CASE_EVENTS, deriveCase } from "../src/cognitive/case.ts";
import { freezeCriterion } from "../src/cognitive/criterion.ts";
import { resolveAffordances, type PossibleOperation } from "../src/cognitive/affordance.ts";
import { WORLD_EVENTS } from "../src/cognitive/world.ts";

const facts = { directOperator: true, availableCapabilities: new Set(["tool.bash", "tool.edit", "tool.read"]), recoveryAvailable: true, observerAvailable: true };
const event = (position: number, eventType: string, payload: Record<string, unknown>) => ({ position, eventType, payload });

function projection(unobserved: string[], evidence = facts, passed = true) {
  const criterion = freezeCriterion({ version: 1, requiredChecks: ["unit"], observed: [], unobserved, guardrails: [], protectedInvariants: [] });
  return deriveCase("case1", [
    event(1, CASE_EVENTS.opened, { caseId: "case1", desiredOutcome: "verified change" }),
    event(2, WORLD_EVENTS.baseline, { caseId: "case1", worldHash: "baseline" }),
    event(3, CASE_EVENTS.criterion, { caseId: "case1", criterion }),
    event(4, WORLD_EVENTS.candidate, { caseId: "case1", candidateHash: "candidate", parentWorldHash: "baseline", manifest: { criterionHash: criterion.criterionHash } }),
    event(5, CASE_EVENTS.verification, { caseId: "case1", candidateHash: "candidate", criterionHash: criterion.criterionHash, checkId: "unit", passed }),
  ], { operations: CASE_OPERATIONS, facts: evidence });
}

describe("Case settlement affordance", () => {
  test("verified facts expose the bounded next move and the move that unlocks verification", () => {
    const baseline = deriveCase("case1", [
      event(1, CASE_EVENTS.opened, { caseId: "case1", desiredOutcome: "verified change" }),
      event(2, WORLD_EVENTS.baseline, { caseId: "case1", worldHash: "baseline" }),
    ], { operations: CASE_OPERATIONS, facts });
    expect(baseline.field.current.map((move) => move.id)).toEqual(["propose-change"]);
    expect(baseline.field.primary).toBe("propose-change");
    expect(baseline.field.blocked.find((move) => move.id === "run-verification")?.reachableNow).toBe("propose-change");
    expect(projection([], facts, false).field.primary).toBe("inspect-failure");
    const unavailable = projection([], { ...facts, availableCapabilities: new Set() });
    expect(unavailable.field.blocked.find((move) => move.id === "propose-change")?.blockedBy).toContain("capability-unavailable:tool.edit");
  });

  test("a successful observation alone does not establish human authority", () => {
    const agent = projection([], { ...facts, directOperator: false });
    expect(agent.field.blocked.find((move) => move.id === "settle")?.blockedBy).toContain("human-authority-required");
    expect(agent.field.primary).toBe("run-verification");
    expect(agent.field.current.filter((move) => move.id === agent.field.primary)).toHaveLength(1);
  });

  test("blocks settlement when a passing criterion has an unobserved consequence", () => {
    const result = projection(["guest path"]);
    expect(result.settlementReachable).toBe(false);
    expect(result.field.current.some((operation) => operation.id === "settle")).toBe(false);
    expect(result.field.blocked.find((operation) => operation.id === "settle")?.blockedBy).toContain("missing:settlement.reachable");
  });

  test("the settlement condition becomes satisfied after all required observations are covered", () => {
    const result = projection([]);
    expect(result.settlementReachable).toBe(true);
    expect(result.field.current.find((operation) => operation.id === "settle")?.authorityRequired).toBe(true);
  });
});

describe("affordance evidence", () => {
  const op: PossibleOperation = { id: "paid", label: "paid", purpose: "evidence", advances: "evidence", capability: "capability.example", payment: { unit: "usd", estimate: 2, basis: "fixed price" } };
  const base = { holds: new Set<string>(), availableCapabilities: new Set(["capability.example"]), recoveryAvailable: true, observerAvailable: true };

  test("an asserted capability is not eligibility evidence", () => {
    const field = resolveAffordances([op], { ...base, availableCapabilities: null, budgetRemaining: { unit: "usd", amount: 10 } });
    expect(field.current).toHaveLength(0);
    expect(field.blocked[0]?.blockedBy).toContain("capability-eligibility-unverified:capability.example");
  });

  test("a priced move needs a known sufficient budget", () => {
    for (const amount of [NaN, Infinity, -1]) {
      const invalid = resolveAffordances([op], { ...base, budgetRemaining: { unit: "usd", amount } });
      expect(invalid.blocked[0]?.blockedBy).toContain("payment-unverified");
    }
    const unknown = resolveAffordances([op], base);
    expect(unknown.blocked[0]?.blockedBy).toContain("payment-unverified");
    const insufficient = resolveAffordances([op], { ...base, budgetRemaining: { unit: "usd", amount: 1 } });
    expect(insufficient.blocked[0]?.blockedBy).toContain("unaffordable");
    const wrongUnit = resolveAffordances([op], { ...base, budgetRemaining: { unit: "minutes", amount: 100 } });
    expect(wrongUnit.blocked[0]?.blockedBy).toContain("payment-unverified");
    const sufficient = resolveAffordances([op], { ...base, budgetRemaining: { unit: "usd", amount: 2 } });
    expect(sufficient.current.map((move) => move.id)).toEqual(["paid"]);
  });
});
