// Work between two machines with a real SEA-Forge (with ledger_signing), a real RealityTrace and real containment on BOTH sides.
// What each decided and how each settled is read back from its own ledger, not from what Workbench says about it.
// Covers FED-2, FED-3, FED-4, FED-5 (revocation + PolicyRule.expires_at), FED-6 (escalation retained throughout),
// FED-7 (cryptographic ledger proof verification), FED-9 (live outage & waiting), and FED-15 (live discovery & placement).
import { expect } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { wrongReferences } from "../src/institutions/cells.ts";
import { buildAuthorityRequest, type GovernedOperation } from "@godspeedai/cognate-runtime-bun";
import { sha256 } from "../src/institutions/manifest.ts";
import { withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { handmade, shopModel, stepOf, tick } from "./cell-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { liveSettlementTest, startLiveCell, until, type LiveCell } from "./liveSettlement.ts";
import { answer, DAY, go, items, loop, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";

interface CellRule { readonly resource: string; readonly ask?: true; readonly expiresAt?: string }

/** As `docs/how-to/connect-two-machines.md` gives it: Workbench's own work by name, work with other machines only where it is written down. */
const policy = (cells: readonly CellRule[]): string => `version: "0.1"
rules:
${cells.map((c, n) => `  - { name: cell-${n}, verdict: allow, ${c.ask ? "requires_approval: true, " : ""}${c.expiresAt ? `expires_at: "${c.expiresAt}", ` : ""}actor_role: service, operation_kind: cognate_capability, resources: ["${c.resource}"] }`).join("\n")}
  - { name: workbench-capabilities, verdict: allow, actor_role: service, operation_kind: cognate_capability, subjects: ["actor:local/operator", "actor:local/system"] }
  - { name: workbench-actions, verdict: allow, actor_role: service, operation_kind: cognate_action }
  - { name: evidence, verdict: allow, actor_role: service, operation_kind: evidence_mutation }
  - { name: settlement, verdict: allow, actor_role: service, operation_kind: settlement_declaration }
  - { name: operator-approves, verdict: allow, actor_role: operator, operation_kind: approval_resolution }
`;
/** Every ledger line of a cell, wherever its server keeps them. */
async function ledger(cell: LiveCell): Promise<Any[]> {
  const files = (await readdir(cell.root, { recursive: true })).filter((f) => f.endsWith(".jsonl"));
  return (await Promise.all(files.map(async (f) => (await readFile(join(cell.root, f), "utf8")).split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as Any] : []; } catch { return []; } })))).flat();
}
const about = async (cell: LiveCell, operation: string): Promise<string[]> => (await ledger(cell)).map((l) => JSON.stringify(l)).filter((l) => l.includes(operation));

async function live(
  run: (x: {
    shop: ExpertTestApp;
    plant: ExpertTestApp;
    far: LiveCell;
    near: LiveCell;
    supplier: string;
    mine: string;
    guest: string;
    me: string;
    there: string;
    allow: {
      send: (on: boolean) => Promise<void>;
      take: (how: "no" | "yes" | "ask" | { expiresAt: string }, extra?: readonly CellRule[]) => Promise<void>;
    };
    when: (what: () => Promise<boolean>, said: string) => Promise<unknown>;
  }) => Promise<void>,
  opts: { readonly limits?: { open: number; perDay: number }; readonly uses?: { resource: string; amount: number }[]; readonly bindings?: (participant: string) => Any[]; readonly model?: ReturnType<typeof office>; readonly held?: typeof officeHeld } = {},
): Promise<void> {
  const far = await startLiveCell("wb-far", { policy: policy([]), ledgerSigning: true });
  const near = await startLiveCell("wb-near", { policy: policy([]), ledgerSigning: true });
  const under = (c: LiveCell) => ({ cellPort: 0, executionPosture: "contained" as const, externalAuthority: c.externalAuthority, realitytrace: c.realitytrace, containmentConfig: c.containmentConfig });
  try {
    await withExpertApp(quiet, (plant) => withExpertApp(quiet, async (shop) => {
      const supplier = await start(plant, "Supplier", opts.model ?? office("supplier"), opts.held ?? officeHeld);
      const url = `http://127.0.0.1:${plant.app.cellPort}`;
      const { code, id: guest } = await go(plant, "cell.invite", {
        institutionId: supplier, name: "The shop", url, workspaceId: plant.workspaceId,
        limits: opts.limits ?? { open: 3, perDay: 9 }, ...(opts.uses ? { uses: opts.uses } : {}),
        expiresAt: new Date(Date.now() + DAY).toISOString(),
      });
      const joined = await go(shop, "cell.join", { code, name: "Shop cell", url: `http://127.0.0.1:${shop.app.cellPort}` });
      const mine = await start(shop, "Shop", shopModel, (opts.bindings?.(joined.participant) ?? [holds("Supplier", "institution", joined.participant), holds("Manager", "person", "Theo")]) as never);
      const me = (await go(shop, "cell.list", {})).cellId as string;
      const there = (await go(plant, "cell.list", {})).cellId as string;
      const taking = `cell:${me}/institution:${supplier}`;
      const allow = {
        send: (on: boolean) => writeFile(join(near.root, "policy.yaml"), policy(on ? [{ resource: `cell:${there}` }] : [])),
        take: (how: "no" | "yes" | "ask" | { expiresAt: string }, extra: readonly CellRule[] = []) => {
          const base: CellRule[] = how === "no" ? [] : typeof how === "object" ? [{ resource: taking, expiresAt: how.expiresAt }] : [{ resource: taking, ...(how === "ask" ? { ask: true as const } : {}) }];
          return writeFile(join(far.root, "policy.yaml"), policy([...base, ...extra]));
        },
      };
      const when = (what: () => Promise<boolean>, said: string) => until(async () => { await tick(shop); await tick(plant); return what(); }, Boolean, said);
      await run({ shop, plant, far, near, supplier, mine, guest, me, there, allow, when });
    }, under(near)), under(far));
  } finally { await near.stop(); await far.stop(); }
}
const fill = (app: ExpertTestApp, id: string, shelf: string) => go(app, "institution.open_case", { institutionId: id, facts: { shelf }, text: `Fill ${shelf}` });
const casesOf = async (app: ExpertTestApp, id: string): Promise<Any[]> => (await go(app, "institution.read", { institutionId: id })).cases;
const last = async (app: ExpertTestApp, id: string, shelf: string): Promise<Any> => (await casesOf(app, id)).find((c) => c.facts.shelf === shelf)!;
const record = async (app: ExpertTestApp, caseId: string): Promise<Any> => (await loop(app).institutions.read<Any>("local", `institutions:case:${caseId}`)).record!;

liveSettlementTest("J-CELL-AUTHORITY: FED-2/FED-3/FED-6/FED-7 authorized ordering, executing refusal, bound escalation retained throughout, and cryptographic ledger proofs", async () => {
  await live(async ({ shop, plant, far, near, supplier, mine, me, allow, when }) => {
    // FED-3: Neither policy names the other machine. Asking SEA-Forge refuses first, nothing leaves.
    await fill(shop, mine, "A");
    await when(async () => (await stepOf(shop, mine)).status === "failed", "refused at the sender");
    expect((await stepOf(shop, mine)).note).toBe("deliver was not sent: SEA-Forge does not allow it");
    // Allowed at sender, still refused by executing SEA-Forge -> 0 cases opened, refusal recorded and told.
    await allow.send(true);
    await answer(shop, (await items(shop))[0]!, "again");
    await when(async () => (await stepOf(shop, mine)).status === "failed", "refused at the receiver");
    expect((await stepOf(shop, mine)).note).toBe("deliver was refused: SEA-Forge does not allow it");
    expect(await casesOf(plant, supplier)).toEqual([]);
    expect((await about(far, "op-cell-work-accept")).some((l) => l.includes('"deny"'))).toBe(true);

    // FED-6: Escalation policy (`ask`) is RETAINED THROUGHOUT!
    await allow.take("ask");
    await answer(shop, (await items(shop))[0]!, "again");
    await when(async () => (await items(plant)).some((i) => i.kind === "authority"), "asked of a person");
    // Survives SEA-Forge restart while still waiting visibly.
    await far.down(); await far.up();
    const askedAccept = (await items(plant)).find((i) => i.kind === "authority")!;
    expect(askedAccept).toMatchObject({ kind: "authority", asks: "May Supplier take this on for Shop cell, on another machine?" });
    expect(await casesOf(plant, supplier)).toEqual([]);
    await answer(plant, askedAccept, "allow");
    // Escalation policy stays `ask`: approve look, then settle start, then settle answer (never switching to auto-allow!).
    await when(async () => (await items(plant)).some((i) => i.kind === "authority" && String(i.asks).includes("May look go ahead")), "look escalated");
    await answer(plant, (await items(plant)).find((i) => i.kind === "authority" && String(i.asks).includes("May look go ahead"))!, "allow");
    await when(async () => (await items(plant)).some((i) => i.kind === "authority" && String(i.asks).includes("May settle go ahead")), "settle escalated");
    await answer(plant, (await items(plant)).find((i) => i.kind === "authority" && String(i.asks).includes("May settle go ahead"))!, "allow");
    await when(async () => (await items(plant)).some((i) => i.step === "settle"), "taken on");
    expect(await casesOf(plant, supplier)).toHaveLength(1);

    // FED-9 (during active work): SEA-Forge away when person answers -> refuses safely, nothing lost.
    const settleStep = (await items(plant)).find((i) => i.step === "settle")!;
    await far.down();
    await expect(answer(plant, settleStep, "done", "Two boxes sent")).rejects.toThrow(/unreachable|cannot be reached/);
    await far.up();
    // Escalation policy is STILL active: answering `settle` escalates, approve it, then answer completes.
    await expect(answer(plant, settleStep, "done", "Two boxes sent")).rejects.toThrow(/Waiting for a person to allow this/);
    await when(async () => (await items(plant)).some((i) => i.kind === "authority" && String(i.asks).includes("May the answer to settle")), "settle answer escalated");
    await answer(plant, (await items(plant)).find((i) => i.kind === "authority" && String(i.asks).includes("May the answer to settle"))!, "allow");
    await answer(plant, (await items(plant)).find((i) => i.step === "settle")!, "done", "Two boxes sent");
    await when(async () => (await stepOf(shop, mine)).status === "done", "done and settled there");

    // Verify FED-6 single-use approval binding in real SEA-Forge ledger:
    // Policy still has requires_approval: true; one accept approval consumed; presenting it for a different request is refused!
    expect(await readFile(join(far.root, "policy.yaml"), "utf8")).toContain("requires_approval: true");
    const farLedger = await ledger(far), nearLedger = await ledger(near);
    const { caseId: shopCaseA } = await last(shop, mine, "A");
    const bodyA = (await stepOf(shop, mine)).receipt.envelope.body as Any, refsA = bodyA.references as Any;
    const usedApprovalId = (await record(plant, (await casesOf(plant, supplier))[0]!.caseId)).permits.accept.held.approvalId as string;
    expect(usedApprovalId).toMatch(/^apr-/);
    // Present the already-consumed approval for a DIFFERENT operation directly to real SEA-Forge -> refused!
    const otherOp = { kind: "capability", claims: { request: sha256({ other: true }) }, request: { operation: "invoke", actor: { id: "op-cell-work-accept-other-request", kind: "service" }, tenant: me, scopeId: me, capability: { id: `cell:${me}/institution:${supplier}`, version: "1.0.0" }, providerId: "institutions:native", correlationId: "op-cell-work-accept-other-request" } } as unknown as GovernedOperation;
    const otherBuilt = buildAuthorityRequest(otherOp, far.worldRef, new Date(), { approvalId: usedApprovalId });
    const reuseRuling = await far.externalAuthority.client.requestDecision(otherBuilt.envelope);
    expect(reuseRuling.disposition).not.toBe("allow");

    // FED-2: Verify both real SEA-Forge ledgers hold committed allow entries for the EXACT request, BEFORE transmission and BEFORE execution!
    const plantCaseA = await record(plant, (await casesOf(plant, supplier))[0]!.caseId);
    const shopCaseRecA = await record(shop, shopCaseA);
    const sendPermit = Object.values<Any>(shopCaseRecA.permits).find((p) => p.held?.settlement?.status === "settled")?.held ?? Object.values<Any>(shopCaseRecA.permits).at(-1)!.held;
    const reqHashA = sendPermit.question.claims.request as string;
    expect(plantCaseA.permits.accept.held.question.claims.request).toBe(reqHashA);
    const nearAllow = nearLedger.find((e) => e.entry_ulid === sendPermit.ledgerEntry);
    const farAllow = farLedger.find((e) => e.entry_ulid === refsA.decision.ledgerEntry);
    expect(nearAllow).toBeDefined();
    expect(farAllow).toBeDefined();
    expect(JSON.stringify(nearAllow)).toContain(reqHashA);
    expect(JSON.stringify(farAllow)).toContain(reqHashA);
    expect(Date.parse(nearAllow!.committed_at)).toBeLessThanOrEqual(Date.parse(farAllow!.committed_at));
    expect(Date.parse(farAllow!.committed_at)).toBeLessThanOrEqual(Date.parse(plantCaseA.openedAt));

    // FED-7: Verify real SEA-Forge cryptographic ledger proofs AND refusal of nonexistent, altered, and substituted records!
    const entry = (id: string) => farLedger.map((l) => JSON.stringify(l)).find((l) => l.includes(id));
    for (const id of [refsA.decision.ledgerEntry, refsA.evidence.ledgerEntry, refsA.settlement.ledgerEntry, ...refsA.steps.map((s: Any) => s.ledgerEntry)]) expect([id, entry(id) !== undefined]).toEqual([id, true]);
    expect(refsA.decision.proof).toBeDefined();
    expect(refsA.settlement.proof).toBeDefined();
    expect(refsA.settlement.packet.extensions["godspeed.settlement_packet"].evidence_ledger_entries).toContain(refsA.evidence.ledgerEntry);

    // Switch to direct allow for Case B to test live FED-7 tampering/substitution rejection + RealityTrace tampering.
    await allow.take("yes");
    await fill(shop, mine, "B");
    await when(async () => (await items(plant)).some((i) => i.facts.shelf === "B"), "B taken on");
    await answer(plant, (await items(plant)).find((i) => i.facts.shelf === "B")!, "done", "B done");
    await when(async () => (await last(shop, mine, "B")).steps[0].status === "done", "B done");
    const bodyB = (await last(shop, mine, "B")).steps[0].receipt.envelope.body as Any;
    const hostTrust = JSON.parse(await readFile(far.ledgerTrustPath, "utf8"));
    const wantedA = { request: refsA.request as string, accept: refsA.decision.operationId.replace(/-approved$/, "") as string, caseId: bodyA.childId as string, worlds: [far.worldRef], asker: me, ledgerTrust: hostTrust };
    // Genuine live SEA-Forge answer verifies cleanly.
    expect(wrongReferences(bodyA, wantedA)).toBeUndefined();
    // 1. Nonexistent syntactically valid ULID (decision, evidence, settlement) -> refused!
    expect(typeof wrongReferences({ ...bodyA, references: { ...refsA, decision: { ...refsA.decision, ledgerEntry: "01KZZZZZZZZZZZZZZZZZZZZZZZ" } } }, wantedA)).toBe("string");
    expect(typeof wrongReferences({ ...bodyA, references: { ...refsA, evidence: { ...refsA.evidence, ledgerEntry: "01KZZZZZZZZZZZZZZZZZZZZZZZ" } } }, wantedA)).toBe("string");
    expect(typeof wrongReferences({ ...bodyA, references: { ...refsA, settlement: { ...refsA.settlement, ledgerEntry: "01KZZZZZZZZZZZZZZZZZZZZZZZ" } } }, wantedA)).toBe("string");
    // 2. Altered evidenceId or altered settlement packet -> refused!
    expect(typeof wrongReferences({ ...bodyA, references: { ...refsA, evidence: { ...refsA.evidence, evidenceId: "sxr-altered-live" } } }, wantedA)).toBe("string");
    expect(typeof wrongReferences({ ...bodyA, references: { ...refsA, settlement: { ...refsA.settlement, packet: { ...refsA.settlement.packet, evidence: [{ evidence_id: "sxr-altered-live" }] } } } }, wantedA)).toBe("string");
    // 3. Substituted real SEA-Forge-signed records from Case B into Case A -> refused!
    expect(typeof wrongReferences({ ...bodyA, references: { ...refsA, decision: bodyB.references.decision } }, wantedA)).toBe("string");
    expect(typeof wrongReferences({ ...bodyA, references: { ...refsA, settlement: bodyB.references.settlement } }, wantedA)).toBe("string");

    // Asking side settles its own sends on RealityTrace + near SEA-Forge.
    const permits = async () => Object.entries<Any>((await record(shop, shopCaseA)).permits), sends = async () => (await permits()).flatMap(([key, p]) => (p.held?.settlement && !key.includes("#") ? [p.held] : []));
    // One try can use several permissions, when it goes out again under a new yes. However many there were, each of them is settled.
    await when(async () => (await permits()).every(([, p]) => !p.held?.expected || p.held.settlement), "every permission settled");
    // Settled by SEA-Forge, each with an entry of its own. One that was given up has none.
    const all = (await permits()).flatMap(([, p]) => (p.held?.expected ? [p.held.settlement] : []));
    expect(all.length).toBeGreaterThanOrEqual(2); expect(all.every((x: Any) => x.ledgerEntry)).toBe(true); expect(new Set(all.map((x: Any) => x.ledgerEntry)).size).toBe(all.length);
    await when(async () => (await sends()).length === 2, "settled here");
    expect((await sends()).map((h) => h.settlement.status)).toEqual(["rejected", "settled"]);
    const sent = (await sends())[1]!;
    expect((await about(near, sent.settlement.ledgerEntry)).length).toBeGreaterThan(0);

    // RealityTrace tampering on executing side is refused before submission.
    await fill(shop, mine, "C");
    await when(async () => (await items(plant)).some((i) => i.facts.shelf === "C"), "C taken on");
    const c = (await last(plant, supplier, "C")).caseId as string, { institutions } = loop(plant);
    const client = far.externalAuthority.client as Any, submit = client.submitEvidence;
    client.submitEvidence = async () => ({ ok: false, errorClass: "unreachable", error: "held back" });
    await answer(plant, (await items(plant)).find((i) => i.facts.shelf === "C")!, "done", "Sent");
    await when(async () => (await record(plant, c)).permits.accept.held.trouble !== undefined, "seen, and not handed in yet");
    const got = await institutions.read<Any>("local", `institutions:case:${c}`), mine_ = got.record!.permits.accept.held as Any, changed = { ...mine_.seen, row: { ...mine_.seen.row, evidence: { ...mine_.seen.row.evidence, direction: "contradicts" } } } as Any;
    expect(changed).not.toEqual(mine_.seen);
    mine_.seen = changed; await institutions.write("local", `institutions:case:${c}`, got.record, got.version);
    client.submitEvidence = submit;
    await when(async () => /not what RealityTrace recorded/.test(String((await record(plant, c)).permits.accept.held.trouble)), "not taken for evidence");
    expect((await record(plant, c)).permits.accept.held.settlement).toBeUndefined();
    expect((await last(shop, mine, "C")).steps[0].status).toBe("working");
  });
}, 280_000);

liveSettlementTest("J-CELL-AUTHORITY: FED-4/FED-5/FED-9/FED-15 live scope, immediate revocation & real SEA-Forge policy expiry, outage waiting, and live discovery placement", async () => {
  const twoStepModel = { ...manifest([step("look", "Clerk"), step("pack", "Packer", { after: ["look"] }), step("settle", "Manager", { kind: "settlement", after: ["pack"], requires_person: true })]), namespace: "supplier" };
  const twoStepHeld = [holds("Clerk", "program", "facts.present", "shelf"), holds("Packer", "person", "Pia"), holds("Manager", "person", "Mara")];
  await live(async ({ shop, plant, far, supplier, mine, me, guest, allow, when }) => {
    await allow.send(true);
    // FED-15: Live discovery-to-placement via cell:any:Supplier with real SEA-Forge!
    await go(plant, "resource.set", { resource: "van", amount: 5, why: "Five vans" });
    await allow.take("yes");
    await fill(shop, mine, "D1");
    await when(async () => (await items(plant)).some((i) => i.facts.shelf === "D1" && i.step === "pack"), "D1 placed via live discovery");
    expect(await casesOf(plant, supplier)).toHaveLength(1);

    // FED-4 (live SEA-Forge): wrong team refused with 0 cases opened; excess open limit refused; handed-on scope refused until allowed.
    const other = await start(plant, "Other", office("other"), officeHeld);
    const invDirect = await go(plant, "cell.invite", { institutionId: supplier, name: "Direct", url: `http://127.0.0.1:${plant.app.cellPort}`, workspaceId: plant.workspaceId, limits: { open: 1, perDay: 5 }, expiresAt: new Date(Date.now() + DAY).toISOString() });
    const directPeer = handmade("direct"), joinedDirect = await directPeer.join(invDirect.code);
    await allow.take("yes", [{ resource: `cell:${directPeer.cellId}/institution:${supplier}` }]);
    expect(await joinedDirect.ask("wrong-team", { institutionId: other })).toMatchObject({ ok: false, refused: expect.stringContaining("not for that team") });
    expect(await casesOf(plant, other)).toEqual([]);
    expect((await joinedDirect.ask("ok-one")).ok).toBe(true);
    expect(await joinedDirect.ask("too-many")).toMatchObject({ ok: false, later: true, refused: expect.stringContaining("as much open") });
    // Handed-on scope under real SEA-Forge: Front allowed for directPeer, Supplier NOT allowed -> refused until policy permits it!
    const front = await start(plant, "Front", { ...manifest([step("deliver", "Supplier"), step("settle", "Manager", { kind: "settlement", after: ["deliver"], requires_person: true })]), namespace: "front" }, [holds("Supplier", "institution", supplier), holds("Manager", "person", "Nora")]);
    const invFront = await go(plant, "cell.invite", { institutionId: front, name: "FrontCaller", url: `http://127.0.0.1:${plant.app.cellPort}`, workspaceId: plant.workspaceId, limits: { open: 2, perDay: 5 }, expiresAt: new Date(Date.now() + DAY).toISOString() });
    const frontPeer = handmade("front-peer"), joinedFront = await frontPeer.join(invFront.code);
    await allow.take("yes", [{ resource: `cell:${frontPeer.cellId}/institution:${front}` }]); // note: Supplier NOT allowed for frontPeer!
    const beforeSupCount = (await casesOf(plant, supplier)).length;
    await joinedFront.ask("hand-deny");
    await when(async () => (await casesOf(plant, front)).some((c) => c.status === "stopped"), "handoff denied by SEA-Forge");
    expect((await casesOf(plant, front))[0]!.reason).toContain("was not handed on");
    expect(await casesOf(plant, supplier)).toHaveLength(beforeSupCount);

    // FED-5 (real SEA-Forge PolicyRule.expires_at expiry!): rule expires in 2.5s; D1 finishes pack AFTER expiry -> settle MUST NOT start!
    const expiresAt = new Date(Date.now() + 2_500).toISOString();
    await allow.take({ expiresAt });
    // Wait until real SEA-Forge rule expires.
    await Bun.sleep(3_000);
    const beforeSettleStarts = (await ledger(far)).filter((e) => JSON.stringify(e).includes('"step":"settle"')).length;
    // Answering pack now triggers settle -> SEA-Forge refuses because PolicyRule.expires_at has passed!
    await expect(answer(plant, (await items(plant)).find((i) => i.facts.shelf === "D1" && i.step === "pack")!, "done", "Packed")).resolves.toMatchObject({ status: "stopped", reason: expect.stringContaining("no longer allows") });
    await when(async () => String((await last(shop, mine, "D1")).steps[0].note).includes("no longer allows"), "both sides report stop after SEA-Forge expiry");
    const afterSettleStarts = (await ledger(far)).filter((e) => JSON.stringify(e).includes('"step":"settle"')).length;
    expect(afterSettleStarts).toBe(beforeSettleStarts);

    // FED-5 (revocation on unstarted step inside 5-minute window — no aging!):
    await allow.take("yes");
    await fill(shop, mine, "REV");
    await when(async () => (await items(plant)).some((i) => i.facts.shelf === "REV" && i.step === "pack"), "REV reached pack");
    // Revoke immediately in real SEA-Forge policy.yaml (well inside 5 minutes!)
    await allow.take("no");
    const revCase = await last(plant, supplier, "REV");
    await expect(answer(plant, (await items(plant)).find((i) => i.facts.shelf === "REV" && i.step === "pack")!, "done", "Packed")).resolves.toMatchObject({ status: "stopped", reason: expect.stringContaining("no longer allows") });
    await when(async () => String((await last(shop, mine, "REV")).steps[0].note).includes("no longer allows"), "both sides report stop after revocation");
    expect((await record(plant, revCase.caseId)).steps.settle.status).toBe("pending"); // settle NEVER started

    // FED-9 (live SEA-Forge outage: fresh work attempted while SEA-Forge is down -> 0 starts, visible waiting state DURING outage, recovery when back):
    await allow.take("yes");
    const casesBeforeOutage = (await casesOf(plant, supplier)).length;
    // Bind a direct cell host for outage test (cell:any discovery itself requires peer reachable).
    const directHost = (await go(shop, "cell.list", {})).weMayAsk[0]!.participant as string;
    await go(shop, "institution.rebind", { institutionId: mine, role: "Supplier", binding: holds("Supplier", "institution", directHost), expectedRevision: 1 });
    await far.down();
    await fill(shop, mine, "OUTAGE");
    await until(async () => { await tick(shop); return String((await last(shop, mine, "OUTAGE")).steps[0].note).includes("SEA-Forge cannot be reached"); }, Boolean, "visible waiting state during SEA-Forge outage");
    // Read plant's durable store directly during the outage (plant's own API is also fail-closed while far SEA-Forge is stopped): 0 new cases opened!
    const storedSupDuringOutage = (await loop(plant).institutions.read<Any>("local", `institutions:record:${supplier}`)).record!;
    expect(storedSupDuringOutage.caseIds).toHaveLength(casesBeforeOutage); // NOTHING started during outage!
    await far.up();
    await when(async () => (await items(plant)).some((i) => i.facts.shelf === "OUTAGE" && i.step === "pack"), "recovered after SEA-Forge returned");
    expect(await casesOf(plant, supplier)).toHaveLength(casesBeforeOutage + 1);

    // FED-15: Remote withdrawal prevents placement immediately without restarting shop!
    await go(shop, "institution.rebind", { institutionId: mine, role: "Supplier", binding: holds("Supplier", "institution", "cell:any:Supplier"), expectedRevision: 2 });
    await go(plant, "cell.withdraw", { id: guest });
    await fill(shop, mine, "WITHDRAWN");
    await when(async () => String((await last(shop, mine, "WITHDRAWN")).steps[0].note).includes("No connected machine offers Supplier"), "withdrawn offer not used without restart");
    void me;
  }, { limits: { open: 5, perDay: 20 }, uses: [{ resource: "van", amount: 1 }], bindings: () => [holds("Supplier", "institution", "cell:any:Supplier"), holds("Manager", "person", "Theo")], model: twoStepModel, held: twoStepHeld });
}, 280_000);

liveSettlementTest("J-CELL-AUTHORITY: FED-4/FED-5/FED-6 interrupted authorisation after revocation and expiry, changed claims, and an empty grant", async () => {
  await live(async ({ shop, plant, far, supplier, mine, allow, when }) => {
    await allow.send(true);
    const client = far.externalAuthority.client as Any, real = client.requestDecision.bind(client);
    /** The real SEA-Forge commits its answer; Workbench is interrupted before it keeps the permit; then `then` happens. */
    const interrupt = (operation: string, then: () => Promise<unknown>) => {
      const lost: string[] = [];
      client.requestDecision = async (envelope: Any) => {
        const decided = await real(envelope);
        if (lost.length || envelope.extensions["godspeed.authority_request"].operation_name !== operation) return decided;
        lost.push(decided.disposition);
        await then();
        throw new Error("interrupted before the permit was kept");
      };
      return lost;
    };
    for (const how of ["revoked", "expired"] as const) {
      const expiresAt = Date.now() + 8_000;
      await allow.take(how === "revoked" ? "yes" : { expiresAt: new Date(expiresAt).toISOString() });
      const lost = interrupt("cell.work.step", () => (how === "revoked" ? allow.take("no") : Bun.sleep(Math.max(0, expiresAt - Date.now()) + 500)));
      await fill(shop, mine, how);
      // Both sides report the stop.
      await when(async () => String((await last(shop, mine, how)).steps[0].note).includes("SEA-Forge does not allow it"), `the asking side reports the stop when ${how}`);
      expect(lost).toEqual(["allow"]);
      const there = await last(plant, supplier, how);
      expect([there.status, there.reason]).toEqual(["stopped", expect.stringContaining("SEA-Forge does not allow it")]);
      // The unstarted step stays unstarted.
      expect(there.steps.map((s: Any) => s.status)).toEqual(["failed", "pending"]);
    }
    client.requestDecision = real;

    // FED-6: other claims under the same request name do not run on the approval of the first.
    await go(plant, "resource.set", { resource: "van", amount: 5, why: "Vans" });
    const invite = (institutionId: string, uses: Any[]) => go(plant, "cell.invite", { institutionId, name: "Direct", url: `http://127.0.0.1:${plant.app.cellPort}`, workspaceId: plant.workspaceId, limits: { open: 5, perDay: 20 }, uses, expiresAt: new Date(Date.now() + DAY).toISOString() });
    const peer = handmade("claims"), joined = await peer.join((await invite(supplier, [{ resource: "van", amount: 2 }])).code);
    await allow.take("no", [{ resource: `cell:${peer.cellId}/institution:${supplier}`, ask: true }]);
    const one = { claims: [{ resource: "van", amount: 1 }] }, before = (await casesOf(plant, supplier)).length;
    expect(await joined.ask("r", one)).toMatchObject({ ok: false, refused: "Waiting for a person to allow this" });
    await answer(plant, (await items(plant)).find((i) => i.kind === "authority")!, "allow");
    expect(await joined.ask("r", { claims: [{ resource: "van", amount: 2 }] })).toMatchObject({ ok: false, refused: "Waiting for a person to allow this" });
    expect(await casesOf(plant, supplier)).toHaveLength(before);
    await when(async () => (await joined.ask("r", one)).ok === true, "the approved request runs");
    expect(await casesOf(plant, supplier)).toHaveLength(before + 1);

    // FED-4: what is granted upstream and held here do not meet; the next receiver is handed an empty grant, not none.
    const next = handmade("next"), served = next.serve(() => null);
    try {
      const to = await go(plant, "cell.join", { code: served.code("Leaf"), name: "Next" });
      const middle = await start(plant, "Middle", { ...manifest([step("forward", "Next")]), namespace: "middle" }, [holds("Next", "institution", to.participant)]);
      const a = handmade("upstream"), asking = await a.join((await invite(middle, [{ resource: "van", amount: 1 }])).code);
      await allow.take("no", [{ resource: `cell:${a.cellId}/institution:${middle}` }, { resource: `cell:${next.cellId}` }]);
      expect((await asking.ask("disjoint", { originClaims: [{ resource: "db", amount: 1 }] })).ok).toBe(true);
      await when(async () => served.heard.some((h) => h.kind === "ask"), "handed on");
      expect(served.heard.find((h) => h.kind === "ask")!.body.originClaims).toEqual([]);
    } finally { served.stop(); }
  });
}, 280_000);
