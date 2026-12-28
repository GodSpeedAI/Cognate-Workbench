// Taking back the terms under which familiar held checks start by themselves brings the question back to a person.
// An event that was already heard stays one event, whatever the terms are, so it does not ask twice.
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunReport, evaluateAdoption } from "../scripts/watch-held.ts";
import { LOCAL_OPERATOR, startServer } from "../src/server.ts";
import { office, officeHeld } from "./standing-helpers.ts";

type Any = Record<string, any>;

test("after the terms are taken back a fresh held check asks a person again, and one already heard does not ask twice", async () => {
  const home = await mkdtemp(join(tmpdir(), "held-rollback-")), work = await mkdtemp(join(tmpdir(), "held-rollback-work-"));
  const server = await startServer({ home, port: 0, devAuth: true });
  try {
    const go = async (capability: string, input: unknown = {}): Promise<Any> => (await server.runtime.service.invoke(LOCAL_OPERATOR, { capability, input: input as never })) as Any;
    const { workspaceId } = await go("workspace.select", { path: work });
    const p = await go("institution.propose", { title: "Releases", manifest: { ...(office("releases") as Any), policies: [{ name: "Let releases be checked", modality: "Obligation" }] }, bindings: [{ ...officeHeld[0], instructions: "repository" }, officeHeld[1]] });
    await go("institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest });
    const give = async (when?: string): Promise<{ mandateId: string; digest: string }> => {
      const t = await go("mandate.propose", { institutionId: p.institutionId, title: "Held checks of releases", direction: "Checks of a release do not wait unseen", serves: { kind: "policy", name: "Let releases be checked" }, owner: "Manager",
        watches: [{ kind: "event", source: "github", type: "checks.held", ...(when ? { when } : {}) }], doneWhen: ["Somebody said whether the checks may start"], facts: {}, workspaceId, limits: { open: 5, perDay: 10, tokens: 1000, payment: 0 }, intervene: "risk = high", endWhen: "settled >= 1000", evidence: "evidence_recorded = true", expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
      await go("mandate.activate", { mandateId: t.mandateId, expectedDigest: t.digest });
      return { mandateId: t.mandateId as string, digest: t.digest as string };
    };
    const dutyOf = async (mandateId: string): Promise<Any> => (await go("mandate.list", { includeEnded: true })).mandates.find((m: Any) => m.mandateId === mandateId);
    const held = (eventId: string, familiar = "yes") => go("mandate.observe", { source: "github", type: "checks.held", eventId, facts: { familiar, repository: "example/one" } });
    const questions = async (): Promise<number> => (await go("institution.attention")).items.length;
    const comes = async (n: number): Promise<number> => { for (let i = 0; i < 60 && (await questions()) < n; i++) await Bun.sleep(250); await Bun.sleep(1000); return questions(); };

    const old = await give();
    expect(evaluateAdoption(await dutyOf(old.mandateId), old.digest).adopted).toBe(false); // baseline wakes for all
    await held("one");
    expect(await comes(1)).toBe(1); // as it was: every held check asks
    await go("mandate.manage", { mandateId: old.mandateId, action: "end" });

    const better = await give("familiar = no"), before = await questions();
    const adoptedDuty = await dutyOf(better.mandateId);
    expect(adoptedDuty.approvedBy).toBe(LOCAL_OPERATOR.actor.id);
    expect(adoptedDuty.approvedDigest).toBe(better.digest);
    expect(typeof adoptedDuty.approvedAt).toBe("string");
    const adoption = evaluateAdoption(adoptedDuty, better.digest);
    expect(adoption.adopted).toBe(true);
    await held("two");
    expect(await comes(before + 1)).toBe(before); // familiar: no question
    await held("three", "no");
    expect(await comes(before + 1)).toBe(before + 1); // not familiar: still asks
    await go("mandate.manage", { mandateId: better.mandateId, action: "end" });

    const restored = await give();
    expect(evaluateAdoption(await dutyOf(restored.mandateId), restored.digest).adopted).toBe(false);
    const after = await questions();
    await held("one");
    expect(await comes(after + 1)).toBe(after); // heard before
    await held("four");
    expect(await comes(after + 1)).toBe(after + 1); // fresh: a person is asked again

    // Settle the fresh question via the operator attention answer path and build a structured run report.
    const attentionItems = (await go("institution.attention")).items as Any[];
    const freshItem = attentionItems.find((i) => i.step !== undefined && i.digest)!;
    expect(freshItem).toBeTruthy();
    await go("institution.decide", {
      institutionId: freshItem.institutionId,
      caseId: freshItem.caseId,
      interaction: freshItem.step,
      decision: freshItem.choices[0].id,
      note: "Checked and approved",
      expectedDigest: freshItem.digest,
    });
    const report = buildRunReport({
      workbenchRevision: "test-rev",
      recordedAt: new Date().toISOString(),
      mode: "rolled_back",
      adoptionReceipt: adoption.adopted ? adoption.receipt : null,
      burden: { heldEvents: 4, questionsAsked: 3, familiarAutoStarted: 1, unfamiliarAsked: 1 },
      matters: [
        { id: "one", outcome: "unsettled", settledBy: null },
        { id: "two", outcome: "auto_started", settledBy: "watch-held" },
        { id: "three", outcome: "unsettled", settledBy: null },
        { id: "four", outcome: "settled", settledBy: LOCAL_OPERATOR.actor.id },
      ],
      rollback: { withdrawnAt: new Date().toISOString(), previousDigest: better.digest, freshEventAskedAgain: true, autoStartsAfterWithdrawal: 0 },
    });
    expect(report.adoptionReceipt?.approvedDigest).toBe(better.digest);
    expect(report.adoptionReceipt?.approvedBy).toBe(LOCAL_OPERATOR.actor.id);
    expect(report.settlement.settledCount).toBe(1);
    expect(report.settlement.settledBy).toEqual([LOCAL_OPERATOR.actor.id]);
    expect(report.rollback?.freshEventAskedAgain).toBe(true);
    expect(report.rollback?.autoStartsAfterWithdrawal).toBe(0);
  } finally { await server.stop?.(); rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
}, 120_000);
