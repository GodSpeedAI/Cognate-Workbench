// Integration & live settlement tests for #327 (EVID-1, EVID-3, EVID-4):
// 1. Real cross-machine (two Workbench cells over signed /cell/v1) EVID-1 negative (overlapping worker) & positive (distinct worker).
// 2. Real Workbench server EVID-3 test keeping proposed/allowed/done/settled/accepted apart in persisted records & projections.
// 3. Live SEA-Forge + RealityTrace + bwrap EVID-4 correlated runtime trace for a real settled case + independent mutation of
//    CEP criterion and underlying RealityTrace observation ledger.
import { expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RealityTraceCli } from "../src/settlement/realitytrace.ts";
import { criterionDigest, settledBeforeRecorded, verifyCriterionIntegrity } from "../src/institutions/authority.ts";
import { caseThread } from "../src/institutions/store.ts";
import { withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { shopModel, stepOf, tick } from "./cell-helpers.ts";
import { seaForgeBook } from "./support/seaForgeBook.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { liveSettlementTest, startLiveCell, until, type LiveCell } from "./liveSettlement.ts";
import { answer, DAY, decide, go, items, loop, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";

test("J-EVIDENCE: EVID-1 cross-machine overlapping worker refuses self-settlement while distinct worker succeeds", async () => {
  const farAuth = seaForgeBook("far-evid1"), nearAuth = seaForgeBook("near-evid1");
  await withExpertApp(quiet, (plant) => withExpertApp(quiet, async (shop) => {
    // Plant has two teams: one where the authenticated operator does the work (overlapping with Shop's settler),
    // and one where a distinct program/worker performs the work (positive control).
    const plantOverlapModel = {
      ...manifest([
        step("make", "Maker", { kind: "work", requires_person: true }),
        step("verify", "Gate", { kind: "settlement", after: ["make"] }),
      ], { policies: [{ name: "Keep full", modality: "Obligation" }] }),
      roles: [{ name: "Maker" }, { name: "Gate" }],
      namespace: "evid1-far-overlap",
      world_ref: "world:evid1-far-overlap@sha256:1",
    };
    const supplierOverlap = await start(plant, "SupplierOverlap", plantOverlapModel, [
      holds("Maker", "person", "Alice Remote", "", "shared-alice"),
      holds("Gate", "program", "facts.present", "shelf"),
    ]);
    const supplierDistinct = await start(plant, "SupplierDistinct", {
      ...manifest([
        step("make", "Maker", { kind: "work" }),
        step("verify", "Gate", { kind: "settlement", after: ["make"] }),
      ], { policies: [{ name: "Keep full", modality: "Obligation" }] }),
      roles: [{ name: "Maker" }, { name: "Gate" }],
      namespace: "evid1-far-distinct",
      world_ref: "world:evid1-far-distinct@sha256:1",
    }, [
      holds("Maker", "program", "facts.present", "shelf"),
      holds("Gate", "program", "facts.compare", "stock >= 0"),
    ]);
    const url = `http://127.0.0.1:${plant.app.cellPort}`;
    const inv1 = await go(plant, "cell.invite", {
      institutionId: supplierOverlap, name: "Shop1", url, workspaceId: plant.workspaceId,
      limits: { open: 5, perDay: 10 }, expiresAt: new Date(Date.now() + DAY).toISOString(),
    });
    const inv2 = await go(plant, "cell.invite", {
      institutionId: supplierDistinct, name: "Shop2", url, workspaceId: plant.workspaceId,
      limits: { open: 5, perDay: 10 }, expiresAt: new Date(Date.now() + DAY).toISOString(),
    });
    const joinedOverlap = await go(shop, "cell.join", { code: inv1.code, name: "ShopCell1", url: `http://127.0.0.1:${shop.app.cellPort}` });
    const joinedDistinct = await go(shop, "cell.join", { code: inv2.code, name: "ShopCell2", url: `http://127.0.0.1:${shop.app.cellPort}` });

    const shopM = (ns: string) => ({
      ...shopModel,
      interactions: [
        step("deliver", "Supplier", { kind: "work" }),
        step("settle", "Manager", { kind: "settlement", after: ["deliver"], requires_person: true }),
      ],
      roles: [{ name: "Supplier" }, { name: "Manager" }],
      namespace: ns,
      world_ref: `world:${ns}@sha256:1`,
    });
    const shopOverlap = await start(shop, "ShopOverlap", shopM("shop-overlap"), [
      holds("Supplier", "institution", joinedOverlap.participant),
      holds("Manager", "person", "Boss Local", "", "shared-alice"),
    ]);
    const shopDistinct = await start(shop, "ShopDistinct", shopM("shop-distinct"), [
      holds("Supplier", "institution", joinedDistinct.participant),
      holds("Manager", "person", "Boss Local"),
    ]);

    // Case 1 (NEGATIVE): Same federated human ("actor:shared-alice") works on Plant under "Alice Remote",
    // then tries to settle on Shop under different role label "Boss Local" -> REFUSED across machines!
    const { caseId: overlapCase } = await go(shop, "institution.open_case", { institutionId: shopOverlap, facts: { shelf: "OVERLAP" }, text: "Overlap" });
    await until(async () => { await tick(shop); await tick(plant); return (await go(plant, "institution.read", { institutionId: supplierOverlap })).cases.length === 1; }, Boolean, "plant received overlap case");
    const plantCase1 = (await go(plant, "institution.read", { institutionId: supplierOverlap })).cases[0];
    await decide(plant, { institutionId: supplierOverlap, caseId: plantCase1.caseId, interaction: "make", decision: "done", note: "made by shared-alice on plant" });
    await until(async () => { await tick(plant); await tick(shop); return (await stepOf(shop, shopOverlap)).status === "done"; }, Boolean, "shop received overlap work");
    // Who worked on the other machine is known only once the work is back. Then shared-alice is not even asked to settle it, and cannot.
    const overlapView = (await go(shop, "institution.read", { institutionId: shopOverlap })).cases.find((c: Any) => c.caseId === overlapCase);
    expect(overlapView).toMatchObject({ status: "stopped", reason: expect.stringContaining("settle needs somebody else: Boss Local had a hand in deliver") });
    await expect(decide(shop, { institutionId: shopOverlap, caseId: overlapCase, interaction: "settle", decision: "done", note: "shared-alice self-settle" })).rejects.toThrow("not waiting");

    // Case 2 (POSITIVE): Distinct remote worker completes work on Plant, human "operator" settles on Shop -> DONE & SETTLED!
    const { caseId: distinctCase } = await go(shop, "institution.open_case", { institutionId: shopDistinct, facts: { shelf: "DISTINCT", stock: 1 }, text: "Distinct" });
    await until(async () => { await tick(shop); await tick(plant); return (await stepOf(shop, shopDistinct)).status === "done"; }, Boolean, "shop received distinct work");
    const distinctResult = await decide(shop, { institutionId: shopDistinct, caseId: distinctCase, interaction: "settle", decision: "done", note: "settled by distinct human" });
    expect(String(distinctResult.status)).toBe("done");
    expect(distinctResult.reason).toBe("");
    // Wait for Shop's background send-permit settlement to commit before asserting settled (EVID-3).
    const finalView = await until(
      async () => {
        await tick(shop);
        return (await go(shop, "institution.read", { institutionId: shopDistinct })).cases.find((c: Any) => c.caseId === distinctCase);
      },
      (c: Any) => c?.settlement === "settled",
      "shop distinct case settlement committed",
    );
    expect(finalView).toMatchObject({ status: "done", settlement: "settled", accepted: "none", permission: "allowed" });
  }, { cellPort: 0, workAuthority: nearAuth.port, operatorId: "shared-alice" }), { cellPort: 0, workAuthority: farAuth.port, operatorId: "shared-alice" });
}, 60_000);

const policy = (resources: readonly string[]): string => `version: "0.1"
rules:
${resources.map((r, n) => `  - { name: cell-${n}, verdict: allow, actor_role: service, operation_kind: cognate_capability, resources: ["${r}"] }`).join("\n")}
  - { name: workbench-capabilities, verdict: allow, actor_role: service, operation_kind: cognate_capability, subjects: ["actor:local/operator", "actor:local/system"] }
  - { name: workbench-actions, verdict: allow, actor_role: service, operation_kind: cognate_action }
  - { name: evidence, verdict: allow, actor_role: service, operation_kind: evidence_mutation }
  - { name: settlement, verdict: allow, actor_role: service, operation_kind: settlement_declaration }
  - { name: operator-approves, verdict: allow, actor_role: operator, operation_kind: approval_resolution }
`;

async function ledger(cell: LiveCell): Promise<Any[]> {
  const files = (await readdir(cell.root, { recursive: true })).filter((f) => f.endsWith(".jsonl"));
  return (await Promise.all(files.map(async (f) => (await readFile(join(cell.root, f), "utf8")).split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as Any] : []; } catch { return []; } })))).flat();
}

liveSettlementTest("J-EVIDENCE: EVID-4 correlated pre-work CEP criterion -> RealityTrace observation -> SEA-Forge settlement + independent criterion & observation mutation detection", async () => {
  const far = await startLiveCell("evid4-far", { policy: policy([]), ledgerSigning: true });
  const near = await startLiveCell("evid4-near", { policy: policy([]), ledgerSigning: true });
  const under = (c: LiveCell) => ({ cellPort: 0, executionPosture: "contained" as const, externalAuthority: c.externalAuthority, realitytrace: c.realitytrace, containmentConfig: c.containmentConfig });
  try {
    await withExpertApp(quiet, (plant) => withExpertApp(quiet, async (shop) => {
      const supplier = await start(plant, "Supplier", office("evid4"), officeHeld);
      const url = `http://127.0.0.1:${plant.app.cellPort}`;
      const { code } = await go(plant, "cell.invite", {
        institutionId: supplier, name: "Shop", url, workspaceId: plant.workspaceId,
        limits: { open: 5, perDay: 10 }, expiresAt: new Date(Date.now() + DAY).toISOString(),
      });
      const joined = await go(shop, "cell.join", { code, name: "ShopCell", url: `http://127.0.0.1:${shop.app.cellPort}` });
      const mine = await start(shop, "Shop", shopModel, [holds("Supplier", "institution", joined.participant), holds("Manager", "person", "Theo")]);
      const me = (await go(shop, "cell.list", {})).cellId as string;
      const there = (await go(plant, "cell.list", {})).cellId as string;
      await writeFile(join(near.root, "policy.yaml"), policy([`cell:${there}`]));
      await writeFile(join(far.root, "policy.yaml"), policy([`cell:${me}/institution:${supplier}`]));
      const when = (what: () => Promise<boolean>, said: string) => until(async () => { await tick(shop); await tick(plant); return what(); }, Boolean, said);

      // 1. REAL SETTLED CASE: correlated trace from pre-work CEP criterion -> RealityTrace observation -> SEA-Forge settlement.
      await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "E4A" }, text: "Trace A" });
      await when(async () => (await items(plant)).some((i) => i.step === "settle"), "plant waiting settle A");
      await answer(plant, (await items(plant)).find((i) => i.step === "settle")!, "done");
      await when(async () => (await stepOf(shop, mine)).status === "done", "settled A");

      const plantCaseA = (await go(plant, "institution.read", { institutionId: supplier })).cases.find((c: Any) => c.facts.shelf === "E4A");
      const recA = (await loop(plant).institutions.read<Any>("local", caseThread(plantCaseA.caseId))).record!;
      const heldA = recA.permits.accept.held;
      // Pre-work CEP criterion is persisted, valid, and committed BEFORE work started.
      expect(heldA.criterion).toMatchObject({ cep_version: "1.0.0", profile_id: "godspeed.evaluation_criterion", case_id: plantCaseA.caseId, revision: 1 });
      expect(verifyCriterionIntegrity(heldA)).toEqual({ ok: true, criterionDigest: criterionDigest(heldA.criterion), expectedDigest: heldA.criterion.expected_digest });
      const toMs = (v: unknown) => (typeof v === "number" ? v : Date.parse(String(v)));
      expect(Date.parse(heldA.criterion.committed_at)).toBeLessThanOrEqual(toMs(plantCaseA.steps[0].startedAt));
      expect(Date.parse(heldA.at)).toBeLessThanOrEqual(toMs(plantCaseA.steps[0].startedAt));
      // SEA-Forge ledger holds the pre-work authority_request with criterion_id, criterion_revision, criterion_digest, expects;
      // the evidence_packet carrying cep_criterion; and the final settlement_packet.
      const farRows = (await ledger(far)).map((r) => JSON.stringify(r)).filter((s) => s.includes(heldA.operationId));
      expect(farRows.some((s) => s.includes(heldA.criterion.criterion_id) && s.includes(criterionDigest(heldA.criterion)))).toBe(true);
      expect(farRows.some((s) => s.includes('"godspeed.evaluation_criterion"') && s.includes(heldA.seen.evidenceId))).toBe(true);
      expect(farRows.some((s) => s.includes('"settlement_packet"') && s.includes('"settled"'))).toBe(true);
      // RealityTrace ledger holds the observation and evidence row for this settled case.
      const rt = new RealityTraceCli(far.realitytrace);
      const repos = (await rt.run(["repo", "list"])) as { repos: { repo_id: string }[] };
      const repoId = repos.repos[0]!.repo_id;
      const rowsBefore = await rt.ledger(repoId);
      const evRowBefore = rowsBefore.find((r) => r.record_kind === "evidence.created" && JSON.stringify(r.payload).includes(heldA.seen.evidenceId));
      expect(evRowBefore).toBeDefined();
      const evItemBefore = (evRowBefore!.payload.evidence as Any[]).find((e) => e.evidence_id === heldA.seen.evidenceId);
      expect(evItemBefore).toBeDefined();
      const recordedBefore = { row: { evidence: evItemBefore, position: { ledger_id: evRowBefore!.ledger_id, append_ordinal: evRowBefore!.append_ordinal } }, question: {} };
      // The asking cell's own settled record (the permission to send) is checked against its own ledger and holds.
      await answer(shop, (await items(shop)).find((i) => i.step === "settle")!, "done");
      await when(async () => (await go(shop, "institution.read", { institutionId: mine })).cases.some((c: Any) => c.facts.shelf === "E4A" && c.settlement === "settled" && c.reason === ""), "shop shows A settled");

      // 2. AFTER SETTLEMENT: the criterion and the observation of this settled case A are changed, each on its own, and the product says so.
      const thread = caseThread(plantCaseA.caseId);
      const shownA = async () => (await go(plant, "institution.read", { institutionId: supplier })).cases.find((c: Any) => c.caseId === plantCaseA.caseId);
      expect(await shownA()).toMatchObject({ status: "done", settlement: "settled" });
      const countedSettled = async (): Promise<number> => (await go(plant, "organization.overview", {})).derived.find((t: Any) => t.team === supplier).observedState.settled;
      const before = await countedSettled(); expect(before).toBeGreaterThan(0);
      const changedIs = async (change: (held: Any) => void, said: string) => {
        const kept = (await loop(plant).institutions.read<Any>("local", thread)).record!, changed = structuredClone(kept);
        change(changed.permits.accept.held);
        await loop(plant).institutions.write("local", thread, changed, (await loop(plant).institutions.read<Any>("local", thread)).version);
        const view = await shownA();
        expect(view.settlement).toBe("rejected");
        expect(view.reason).toContain(said);
        // Nor does the page over all teams count it, for what is or for what is supposed.
        expect(await countedSettled()).toBe(before - 1);
        // Nor is it shown as settled among the cases that may be cited.
        const cited = (await go(plant, "organization.overview", { institutionId: supplier })).cases.find((c: Any) => c.id === plantCaseA.caseId);
        expect(cited.settlement).toBe("rejected");
        expect(cited.reason).toContain(said);
        // The same case told to another team is not told as settled either.
        // (This second reader has no RealityTrace: what the record itself shows is still reported, and nothing reads as settled.)
        expect((await loop(plant).institutions.returned("local", changed as never)).settlement).not.toBe("settled");
        await loop(plant).institutions.write("local", thread, kept, (await loop(plant).institutions.read<Any>("local", thread)).version);
        expect(await shownA()).toMatchObject({ settlement: "settled" });
      };
      // The exact criterion.
      await changedIs((h) => { h.criterion.required_lines = h.criterion.required_lines.slice(1); }, "criterion: criterion_expected_mismatch");
      await changedIs((h) => { h.criterion.committed_at = new Date(0).toISOString(); }, "criterion: criterion_digest_mismatch");
      // The criterion and the digest kept beside it rewritten together: SEA-Forge's signed question still shows it.
      await changedIs((h) => { h.criterion.revision = 99; h.question.claims.criterion_revision = 99; h.question.claims.criterion_digest = criterionDigest(h.criterion); }, "SEA-Forge signed");

      // What the case keeps about the observation, against what RealityTrace's own ledger says.
      await changedIs((h) => { h.seen.recorded.digest = "0".repeat(64); }, "observation: RealityTrace's record has changed");
      await changedIs((h) => { h.seen.recorded.at[0].append_ordinal = 999_999; }, "observation: RealityTrace no longer has the record");
      await changedIs((h) => { h.found = "case nothing\n"; }, "observation: what was found no longer holds");
      // The one line taken out that was not expected: what was found now reads like what was expected.
      await changedIs((h) => { expect(h.found).not.toBe(h.expected); h.found = h.expected; }, "observation: RealityTrace has no record that matches it");
      // Every expected line is still there, and yet it is not what was looked at.
      await changedIs((h) => { h.found += "and something nobody saw\n"; }, "observation: RealityTrace has no record that matches it");
      // Settled before 0.7.1, without the position: the same ledger still proves it, and still refuses it once it is changed.
      {
        const before = JSON.parse(JSON.stringify(heldA)); delete before.seen.recorded;
        expect(settledBeforeRecorded(before, rowsBefore)).toBeUndefined();
        expect(settledBeforeRecorded({ ...before, found: `${before.found}more\n` }, rowsBefore)).toContain("no record that matches");
        expect(settledBeforeRecorded({ ...before, expected: "other\n" }, rowsBefore)).toContain("no record that matches");
        // Part of a digest is not the digest.
        expect(settledBeforeRecorded({ ...before, seen: { ...before.seen, targetDigest: before.seen.targetDigest.slice(0, 20) } }, rowsBefore)).toContain("no record that matches");
        // Evidence of another observation does not stand for it, real as both are.
        const foreign = rowsBefore.filter((r) => r.record_kind === "evidence.created").map((r) => ({ ...r, payload: JSON.parse(JSON.stringify(r.payload).replaceAll(before.seen.observationId, "01ANOTHEROBSERVATION000000").replaceAll(before.seen.evidenceId, "01ANOTHEREVIDENCE000000000")) }));
        expect(settledBeforeRecorded(before, [...rowsBefore, ...foreign])).toBeUndefined();
        expect(settledBeforeRecorded({ ...before, seen: { ...before.seen, evidenceId: "01ANOTHEREVIDENCE000000000" } }, [...rowsBefore, ...foreign])).toContain("no record that matches");
        expect(settledBeforeRecorded(before, rowsBefore.filter((r) => !JSON.stringify(r.payload).includes(before.seen.observationId)))).toContain("no record that matches");
      }

      // The exact RealityTrace observation: the ledger records retained at settlement, one of them the observation itself.
      const retained = heldA.seen.recorded.at as { ledger_id: string; append_ordinal: number }[];
      const observation = rowsBefore.find((r) => r.record_kind !== "evidence.created" && retained.some((p) => p.ledger_id === r.ledger_id && p.append_ordinal === r.append_ordinal) && JSON.stringify(r.payload).includes(heldA.seen.observationId));
      expect(observation).toBeDefined();
      expect(JSON.stringify(observation!.payload)).toContain(heldA.seen.targetDigest);
      const rtFiles = (await readdir(far.rtData, { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
      const holding = (await Promise.all(rtFiles.map(async (f) => { const file = join(f.parentPath, f.name); return { file, buf: await readFile(file) }; }))).filter((x) => x.buf.includes(heldA.seen.observationId) && x.buf.includes(heldA.seen.targetDigest));
      expect(holding.length).toBeGreaterThan(0);
      const other = heldA.seen.targetDigest.replace(/[0-9a-f](?=[^0-9a-f]*$)/, (c: string) => (c === "0" ? "1" : "0"));
      try {
        for (const x of holding) await writeFile(x.file, Buffer.from(x.buf.toString("latin1").replaceAll(heldA.seen.targetDigest, other), "latin1"));
        const view = await shownA();
        // Either RealityTrace still reads its ledger and the record differs, or it refuses to read it. Neither is shown as settled.
        expect(["rejected", "pending"]).toContain(view.settlement);
        expect(view.reason).toMatch(/observation: RealityTrace|could not be checked/);
        console.log(`EVID-4 observation change reported as ${view.settlement}: ${view.reason}`);
      } finally {
        for (const x of holding) await writeFile(x.file, x.buf);
      }
      expect(await shownA()).toMatchObject({ settlement: "settled" });

      // 3. MUTATING THE CEP CRITERION AFTER ALLOW IS EXPLICITLY DETECTED AND REFUSES SETTLEMENT!
      await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "E4B" }, text: "Trace B" });
      await when(async () => (await items(plant)).some((i) => i.step === "settle"), "plant waiting settle B");
      const plantCaseB = (await go(plant, "institution.read", { institutionId: supplier })).cases.find((c: Any) => c.facts.shelf === "E4B");
      const gotB = await loop(plant).institutions.read<Any>("local", caseThread(plantCaseB.caseId));
      // Mutate ONLY the CEP criterion revision (keeping expected text untouched!) -> must be detected!
      gotB.record!.permits.accept.held.criterion = { ...gotB.record!.permits.accept.held.criterion, revision: 99 };
      await loop(plant).institutions.write("local", caseThread(plantCaseB.caseId), gotB.record!, gotB.version);
      await answer(plant, (await items(plant)).find((i) => i.step === "settle")!, "done");
      await when(async () => Boolean((await loop(plant).institutions.read<Any>("local", caseThread(plantCaseB.caseId))).record?.permits?.accept?.held?.trouble), "criterion mutation trouble recorded");
      const recB = (await loop(plant).institutions.read<Any>("local", caseThread(plantCaseB.caseId))).record!;
      expect(recB.permits.accept.held.settlement).toBeUndefined();
      expect(recB.permits.accept.held.trouble).toContain("Criterion mismatch (criterion_digest_mismatch)");
      // Case is done locally, yet NEVER marked settled because settlement did not succeed!
      const viewB = (await go(plant, "institution.read", { institutionId: supplier })).cases.find((c: Any) => c.caseId === plantCaseB.caseId);
      expect(viewB).toMatchObject({ status: "done", settlement: "pending" });
    }, under(near)), under(far));
  } finally { await near.stop(); await far.stop(); }
}, 180_000);
