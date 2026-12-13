// Journey J-COG-AFFORDANCE-field (CognitiveOS convergence 3 · #111): the bounded read capability
// that exposes a Case's current affordance field. Read-only by construction: it folds durable case
// events through the EXISTING resolver (`deriveCase` -> `resolveAffordances`) over the fixed
// `CASE_OPERATIONS` catalogue — no store, no second catalogue, no mutation. Blocked moves carry the
// resolver's own reasons, an unknown Case is refused, and an evaluated move named without an
// applicable Frozen Criterion is refused rather than reported as reachable.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { bootApp, withTempHome } from "./helpers.ts";

describe("J-COG-AFFORDANCE-field", () => {
  test("a revised criterion cannot reuse another criterion's candidate, and an empty check set is not evidence", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const root = join(home, "repo");
        await mkdir(root);
        const input = { caseId: "revision", worldId: "local", root };
        const spec = { version: 1, requiredChecks: ["unit"], observed: [], unobserved: [], guardrails: [], protectedInvariants: [] };
        await client.invoke("case.open", { caseId: input.caseId, desiredOutcome: "verify the active criterion" });
        const { worldHash: parentWorldHash } = await client.invoke("world.freeze", { ...input, kind: "baseline" }) as { worldHash: string };
        const freeze = async (requiredChecks: string[]) => {
          const { criterionHash } = await client.invoke("criterion.freeze", { caseId: input.caseId, spec: { ...spec, requiredChecks } }) as { criterionHash: string };
          const { worldHash } = await client.invoke("world.freeze", { ...input, kind: "candidate", parentWorldHash, criterionHash }) as { worldHash: string };
          return worldHash;
        };
        const old = await freeze(["unit"]);
        await client.invoke("criterion.freeze", { caseId: input.caseId, spec });
        await client.invoke("verification.run", { ...input, candidateHash: old, checks: [{ id: "unit", argv: ["true"] }] });
        await expect(client.invoke("affordance.field", { caseId: input.caseId, operation: "settle" })).rejects.toThrow(/no frozen criterion applies/);
        await expect(client.invoke("world.settle", { caseId: input.caseId, candidateHash: old })).rejects.toThrow(/no-evidence/);

        const empty = await freeze([]);
        const derived = await client.invoke("case.derive", { caseId: input.caseId }) as any;
        expect(derived.case.settlementReachable).toBe(false);
        expect(derived.evidence).toEqual([]);
        expect(derived.case.field.blocked.find((b: any) => b.id === "settle")?.blockedBy).toContain("missing:evidence.recorded");
        await expect(client.invoke("world.settle", { caseId: input.caseId, candidateHash: empty })).rejects.toThrow(/no-evidence/);
      } finally {
        await app.stop();
      }
    });
  }, 60_000);

  test("unknown eligibility blocks caller claims while an evaluated move still requires a criterion", async () => {
    await withTempHome(async (home) => {
      const { app, client } = await bootApp(home);
      try {
        const repo = join(home, "repo");
        await mkdir(repo, { recursive: true });
        await writeFile(join(repo, "a.txt"), "a");

        await client.invoke("case.open", { caseId: "F1", desiredOutcome: "expose the bounded affordance field" });
        const baseline = (await client.invoke("world.freeze", { caseId: "F1", kind: "baseline", worldId: "local", root: repo })) as { worldHash: string };
        expect(baseline.worldHash).toMatch(/^[0-9a-f]{64}$/);

        // No host eligibility source exists yet: even a plausible move is explicitly unverified.
        const field = (await client.invoke("affordance.field", { caseId: "F1" })) as any;
        expect(field.current).toHaveLength(0);
        expect(field.primary).toBeUndefined();
        expect(field.blocked.find((b: any) => b.id === "propose-change").blockedBy).toContain("capability-eligibility-unverified:tool.edit");
        // The remaining moves retain the existing resolver's intelligible reasons.
        const run = field.blocked.find((b: any) => b.id === "run-verification");
        expect(run.blockedBy).toEqual(expect.arrayContaining(["missing:candidate.exists", "missing:criterion.frozen"]));
        expect(run.reachableNow).toBeUndefined();
        expect(field.blocked.find((b: any) => b.id === "settle").blockedBy).toContain("missing:verification.passed");
        expect(field.blocked.find((b: any) => b.id === "inspect-failure").blockedBy).toContain("missing:verification.failed");

        // -- refusals: unknown case; evaluated move with no applicable criterion; unbounded operation --
        await expect(client.invoke("affordance.field", { caseId: "ghost" })).rejects.toThrow(/unknown case ghost/);
        await expect(client.invoke("affordance.field", { caseId: "F1", operation: "run-verification" })).rejects.toThrow(/evaluated move and no frozen criterion/);
        await expect(client.invoke("affordance.field", { caseId: "F1", operation: "do-something-else" })).rejects.toThrow(/unknown operation do-something-else/);
        // A non-evaluated move resolves normally (the catalogue is the bound, not a caller list).
        expect(((await client.invoke("affordance.field", { caseId: "F1", operation: "propose-change" })) as any).current).toHaveLength(0);
        // Caller-supplied lists cannot establish or expand host-verified eligibility.
        const narrowed = (await client.invoke("affordance.field", { caseId: "F1", availableCapabilities: [] })) as any;
        expect(narrowed.current).toHaveLength(0);
        const claims = {
          caseId: "F1", availableCapabilities: ["tool.edit", "tool.bash", "tool.read", "world.settle"],
          budgetRemaining: { unit: "usd", amount: 10 }, directOperator: true, paymentCleared: ["propose-change", "settle"],
        };
        const spoofed = await client.invoke("affordance.field", claims) as any;
        expect((await client.invoke("case.derive", claims) as any).case.field).toEqual(field);
        expect(spoofed).toEqual(narrowed);
        expect((spoofed.blocked.find((b: any) => b.id === "propose-change") as any).blockedBy).toContain("capability-eligibility-unverified:tool.edit");

        // -- with a Frozen Criterion the field matches case.derive exactly (one resolver, no fork) ---
        const { criterionHash } = (await client.invoke("criterion.freeze", { caseId: "F1", spec: { version: 1, requiredChecks: ["unit"], observed: [], unobserved: [], guardrails: [], protectedInvariants: [] } })) as { criterionHash: string };
        const withCriterion = (await client.invoke("affordance.field", { caseId: "F1" })) as any;
        expect((withCriterion.blocked.find((b: any) => b.id === "run-verification") as any).blockedBy).not.toContain("missing:criterion.frozen");
        const derived = (await client.invoke("case.derive", { caseId: "F1" })) as any;
        expect(withCriterion).toEqual(derived.case.field);
        // An evaluated move under an applicable criterion resolves rather than refusing.
        expect(((await client.invoke("affordance.field", { caseId: "F1", operation: "run-verification" })) as any).blocked.some((b: any) => b.id === "run-verification")).toBe(true);

        // Local promotion is an explicit human decision. Tools still require runtime eligibility.
        await writeFile(join(repo, "a.txt"), "b");
        const candidate = (await client.invoke("world.freeze", { caseId: "F1", kind: "candidate", worldId: "local", root: repo, parentWorldHash: baseline.worldHash, criterionHash })) as { worldHash: string };
        await client.invoke("verification.run", { caseId: "F1", worldId: "local", root: repo, candidateHash: candidate.worldHash, checks: [{ id: "unit", argv: ["true"] }] });
        const settled = (await client.invoke("affordance.field", { caseId: "F1" })) as any;
        expect(settled.current.map((a: any) => a.id)).toEqual(["settle"]);
        expect(settled.current[0].authorityRequired).toBe(true);
        expect(settled.primary).toBe("settle");
        expect(settled.blocked.find((a: any) => a.id === "run-verification").blockedBy).toContain("capability-eligibility-unverified:tool.bash");
        expect(await client.invoke("affordance.field", { ...claims, operation: "settle" })).toEqual(settled);
        expect((await client.invoke("case.derive", claims) as any).case.field).toEqual(settled);

        // Another Case moves the global settled head. The local fold alone still looks green.
        await client.invoke("case.open", { caseId: "F2", desiredOutcome: "advance the baseline" });
        await writeFile(join(repo, "a.txt"), "new head");
        await client.invoke("world.freeze", { caseId: "F2", kind: "baseline", worldId: "local", root: repo });
        const stale = await client.invoke("affordance.field", { caseId: "F1" }) as any;
        expect(stale.blocked.find((a: any) => a.id === "settle")?.blockedBy).toContain("missing:candidate.current");
        const after = await client.invoke("case.derive", { caseId: "F1" }) as any;
        expect(after.case.field).toEqual(stale);
        expect(after.case.settlementReachable).toBe(false);
        await expect(client.invoke("world.settle", { caseId: "F1", candidateHash: candidate.worldHash })).rejects.toThrow(/stale-parent/);
      } finally {
        await app.stop();
      }
    });
  }, 180_000);
});
