import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { requestReceipt, recoverReceipt } from "../src/settlement/receiptRelay.ts";
import { createSettlementOrchestrator } from "../src/settlement/orchestrator.ts";
import { provenReceipt } from "./support/receiptProof.ts";

const world = `world:workbench@sha256:${"a".repeat(64)}`;

/** How the fake relay answers a first call (`first`) and a `--recover` call (`recover`). `proof:false` answers like a gateway without ledger_signing. */
interface RelayPlan { readonly first: "receipt" | "fail" | "hang"; readonly recover: "receipt" | "fail" | "hang"; readonly proof?: boolean; readonly operation?: string }

async function setupRig(plan: RelayPlan) {
  // The relay is a security boundary (Cognate refuses an untrusted path): a directory under the repo, never world-writable /tmp.
  const parent = join(import.meta.dir, "../.tmp");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "receipt-orch-"));
  const socketPath = join(dir, "sea.sock");
  const relayBin = join(dir, "relay.sh");
  const seen: string[] = [];
  const buffers = new Map<unknown, string>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open(s) { buffers.set(s, ""); },
      data(s, chunk) {
        const buf = (buffers.get(s) ?? "") + chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) { buffers.set(s, buf); return; }
        const req = JSON.parse(buf.slice(0, nl)) as { verb: string; operation_id?: string; envelope?: { envelope_id?: string } };
        if (req.verb === "authority_evidence") {
          seen.push("evidence");
          s.write(JSON.stringify({ ok: true, operation_id: req.operation_id ?? "op", envelope_id: req.envelope?.envelope_id ?? "env", items: 1, ledger_entry: "ledger-evidence" }) + "\n");
        } else {
          seen.push("legacy");
          s.write(JSON.stringify({ ok: false, error_class: "unexpected", error: "unexpected legacy settlement" }) + "\n");
        }
      },
      close(s) { buffers.delete(s); },
    },
  });
  const proven = provenReceipt({ operation: plan.operation ?? "op", world });
  const { proof: _proof, ...bare } = proven.response;
  const answer = JSON.stringify(plan.proof === false ? { ...bare, proof_unavailable: "ledger_signing_not_configured" } : proven.response);
  await writeFile(`${socketPath}.ledger-trust.json`, JSON.stringify(proven.trust));
  const log = JSON.stringify(join(dir, "relay.log"));
  const reqLog = JSON.stringify(join(dir, "relay.req"));
  const answerOr = (kind: string) => (kind === "receipt" ? `printf '%s\\n' '${answer}'` : kind === "hang" ? "sleep 4" : "exit 1");
  const writeRelay = async (p: RelayPlan) => {
    await writeFile(relayBin, `#!/bin/sh\nIFS= read -r REQ\necho "$* $REQ" >> ${reqLog}\ncase "$*" in\n  *--recover*) echo recover >> ${log}; ${answerOr(p.recover)} ;;\n  *) echo dedicated >> ${log}; ${answerOr(p.first)} ;;\nesac\n`);
    await chmod(relayBin, 0o755);
  };
  await writeRelay(plan);
  return {
    seen, socketPath, relayBin, dir, pinPath: join(dir, "pin.json"), reconfigure: writeRelay,
    relayRequests: async () => (await Bun.file(join(dir, "relay.req")).text().catch(() => "")).trim().split("\n").filter(Boolean),
    relayCalls: async () => (await Bun.file(join(dir, "relay.log")).text().catch(() => "")).trim().split("\n").filter(Boolean),
    close: async () => { server.stop(true); await rm(dir, { recursive: true, force: true }); },
  };
}

type Rig = Awaited<ReturnType<typeof setupRig>>;

/** One ended run, a fake runtime service and an orchestrator wired to the fake SEA socket and relay. */
function harness(rig: Rig, run: { agent: string; capability: string }) {
  const runId = "r"; let position = 0;
  const event = (eventType: string, payload: unknown, metadata?: unknown) => ({ position: position++, eventType, payload, metadata, runId });
  const events = [event("workbench.proof.declared", { workspaceId: "w", argv: ["true"], cwd: "." }), event("run.started", { input: { workspaceId: "w" } }, { agent: run.agent }), event("run.invocation", {}, { ok: true, capability: run.capability, decision: { authority: { operationId: "op", worldRef: world, decisionEnvelopeId: "env-authority_decision-op" } } }), event("run.completed", {}), event("workbench.settlement.evidence", { runId, workspaceId: "w", exitCode: 0, targetDigest: "digest", evidenceId: "e", row: { evidence: { evidence_id: "e" }, position: { ledger_id: "l", append_ordinal: 0 } }, question: {} })];
  const states = new Map<string, { version: number; state: unknown }>();
  const service = {
    events: (_: unknown, filter: { runId?: string; afterPosition?: number } = {}) => (async function* () { for (const e of events) if ((!filter.runId || e.runId === filter.runId) && (filter.afterPosition === undefined || e.position > filter.afterPosition)) yield e; })(),
    async readSharedState(_: unknown, { threadId }: { threadId: string }) { return states.get(threadId) ?? { version: 0, state: {} }; },
    async updateSharedState(_: unknown, request: { threadId: string; update: { snapshot: unknown } }) { if (states.has(request.threadId)) throw new Error("conflict"); states.set(request.threadId, { version: 1, state: request.update.snapshot }); },
  };
  const recorded: { type: string; payload: Record<string, unknown> }[] = [];
  const crash = { recordFails: false };
  const options = { authority: { socketPath: rig.socketPath, service: { actor_id: "cognate-service", role: "service" } }, realitytrace: {}, containment: {}, getService: () => service, systemCaller: {}, record: async (batch: { type: string; payload: Record<string, unknown> }[]) => { if (crash.recordFails) throw new Error("process died before the result record committed"); for (const e of batch) { recorded.push(e); events.push(event(e.type, e.payload)); } } };
  const relay = { bin: rig.relayBin, socket: rig.socketPath, serverUid: 993, ledgerTrust: { publishedPath: `${rig.socketPath}.ledger-trust.json`, pinPath: rig.pinPath } };
  return { runId, recorded, options, states, crash, dedicated: () => createSettlementOrchestrator({ ...options, receiptRelay: relay } as never), legacy: () => createSettlementOrchestrator(options as never) };
}

test("dedicated receipt is recorded once and survives a legacy-mode replay", async () => {
  const rig = await setupRig({ first: "receipt", recover: "fail" });
  try {
    const h = harness(rig, { agent: "agent.coding", capability: "tool.edit" });
    await h.dedicated().settleRun(h.runId);
    expect(rig.seen).toEqual(["evidence"]);
    expect(await rig.relayCalls()).toEqual(["dedicated"]);
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]!.payload).toMatchObject({ operationId: "op", worldRef: world, decisionEnvelopeId: "env-authority_decision-op", status: "settled", final: true, receiptRef: "01LEDGER", receiptProjection: { issuer: "sea-forge-authority" } });
    await h.legacy().settleRun(h.runId);
    expect(rig.seen).toEqual(["evidence"]);
  } finally { await rig.close(); }
});

test("lost response with no recoverable receipt produces no receipt and never falls back to legacy", async () => {
  const rig = await setupRig({ first: "fail", recover: "fail" });
  try {
    const h = harness(rig, { agent: "agent.coding", capability: "tool.edit" });
    await h.dedicated().settleRun(h.runId);
    expect(rig.seen).toEqual(["evidence"]);
    expect(await rig.relayCalls()).toEqual(["dedicated", "recover"]);          // retrieval was tried, execution never repeated
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]!.payload).toMatchObject({ operationId: "op", status: "refused", final: false, receiptRef: null });
    expect(h.recorded[0]!.payload.receiptProjection).toBeUndefined();
    expect(String(h.recorded[0]!.payload.receiptRequestId)).toMatch(/^settle:op:/);   // the id a later retrieval needs
    await h.legacy().settleRun(h.runId);
    expect(rig.seen).toEqual(["evidence", "evidence"]);
    expect(h.recorded).toHaveLength(1);
  } finally { await rig.close(); }
});

// ---- #117 D1: peer verification alone is not receipt standing; the committed ledger proof must verify too -------------------

test("a peer-verified receipt without a verifiable ledger proof is never receipt standing", async () => {
  const rig = await setupRig({ first: "receipt", recover: "receipt", proof: false });
  try {
    const h = harness(rig, { agent: "agent.coding", capability: "tool.edit" });
    await h.dedicated().settleRun(h.runId);
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]!.payload).toMatchObject({ status: "refused", final: false, receiptRef: null });
    expect(h.recorded[0]!.payload.receiptProjection).toBeUndefined();
    expect(await rig.relayCalls()).toEqual(["dedicated", "recover"]);          // recovery cannot conjure a proof either
  } finally { await rig.close(); }
});

// ---- #117 D6: delivery lost after commit => retrieve by request id, exactly one settlement, idempotent --------------------

test("a receipt lost after commit is recovered once by request id; no second settlement", async () => {
  const rig = await setupRig({ first: "fail", recover: "receipt" });
  try {
    const h = harness(rig, { agent: "agent.coding", capability: "tool.edit" });
    await h.dedicated().settleRun(h.runId);
    expect(await rig.relayCalls()).toEqual(["dedicated", "recover"]);
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]!.payload).toMatchObject({ operationId: "op", status: "settled", final: true, receiptRef: "01LEDGER" });
    // a fresh orchestrator (restart) and a repeat: the final record makes both no-ops
    await h.dedicated().settleRun(h.runId);
    await h.dedicated().settleRun(h.runId);
    expect(await rig.relayCalls()).toEqual(["dedicated", "recover"]);
    expect(h.recorded).toHaveLength(1);
    expect(rig.seen).toEqual(["evidence"]);
  } finally { await rig.close(); }
});

test("an open record that carries a request id is recovered on the next pass, still without a second settlement", async () => {
  const rig = await setupRig({ first: "fail", recover: "fail" });
  try {
    const h = harness(rig, { agent: "agent.coding", capability: "tool.edit" });
    await h.dedicated().settleRun(h.runId);
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]!.payload).toMatchObject({ final: false });
    await rig.reconfigure({ first: "fail", recover: "receipt" });             // the relay is reachable again
    await h.dedicated().settleRun(h.runId);
    expect(await rig.relayCalls()).toEqual(["dedicated", "recover", "recover"]);   // one execution, ever
    expect(rig.seen).toEqual(["evidence"]);
    expect(h.recorded).toHaveLength(2);
    expect(h.recorded[1]!.payload).toMatchObject({ status: "settled", final: true, receiptRef: "01LEDGER" });
  } finally { await rig.close(); }
});

// ---- #118: a governed recursive operation (rlm.invoke) settles through this same orchestrator, with the same gates -----------

test("an Expert run's rlm.invoke operation settles through the dedicated receipt path", async () => {
  const rig = await setupRig({ first: "receipt", recover: "fail" });
  try {
    const h = harness(rig, { agent: "agent.expert", capability: "rlm.invoke" });
    await h.dedicated().settleRun(h.runId);
    expect(rig.seen).toEqual(["evidence"]);
    expect(await rig.relayCalls()).toEqual(["dedicated"]);
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]!.payload).toMatchObject({ operationId: "op", capability: "rlm.invoke", status: "settled", final: true, receiptRef: "01LEDGER" });
  } finally { await rig.close(); }
});

test("no gate is loosened: other capabilities of an Expert run, and other agents, are not settled", async () => {
  for (const run of [{ agent: "agent.expert", capability: "tool.edit" }, { agent: "agent.cognitive", capability: "rlm.invoke" }, { agent: "agent.coding", capability: "model.generate" }]) {
    const rig = await setupRig({ first: "receipt", recover: "fail" });
    try {
      const h = harness(rig, run);
      await h.dedicated().settleRun(h.runId);
      expect(rig.seen, JSON.stringify(run)).toEqual([]);
      expect(await rig.relayCalls(), JSON.stringify(run)).toEqual([]);
      expect(h.recorded, JSON.stringify(run)).toEqual([]);
    } finally { await rig.close(); }
  }
});

// ---- #117 recovery identity: durable before the send; a crash between send and result commit still recovers, never re-executes ------------

test("a crash after the send and before the result record commits is recovered after a restart, with no second execution", async () => {
  for (const agent of [{ agent: "agent.coding", capability: "tool.edit" }, { agent: "agent.expert", capability: "rlm.invoke" }]) {
    const rig = await setupRig({ first: "receipt", recover: "receipt" });
    try {
      const h = harness(rig, agent);
      h.crash.recordFails = true;                       // the process dies after the relay answered, before the record commits
      await h.dedicated().settleRun(h.runId);           // settleRun's failure is swallowed by the queue, as at a crash
      expect(h.recorded).toEqual([]);
      expect(await rig.relayCalls()).toEqual(["dedicated"]);
      // the recovery identity was made durable with the claim BEFORE the send, and is the id the relay saw
      const claim = [...h.states.values()].map((v) => v.state as { requestId?: string; actorId?: string }).find((st) => st.requestId);
      expect(claim).toMatchObject({ actorId: "cognate-service" });
      expect(claim!.requestId).toMatch(/^settle:op:[0-9a-f-]{36}$/);
      expect((await rig.relayRequests())[0]).toContain(`"request_id":"${claim!.requestId}"`);
      // restart: a fresh orchestrator, nothing remembered but the durable log and claim
      h.crash.recordFails = false;
      await h.dedicated().settleRun(h.runId);
      expect(await rig.relayCalls()).toEqual(["dedicated", "recover"]);
      expect((await rig.relayRequests())[1]).toContain(`--recover ${claim!.requestId}`);
      expect(rig.seen).toEqual(["evidence"]);            // nothing executed or submitted twice
      expect(h.recorded).toHaveLength(1);
      expect(h.recorded[0]!.payload).toMatchObject({ operationId: "op", status: "settled", final: true, receiptRef: "01LEDGER" });
      await h.dedicated().settleRun(h.runId);            // idempotent
      expect(await rig.relayCalls()).toEqual(["dedicated", "recover"]);
    } finally { await rig.close(); }
  }
});

test("a relay still down after the restart keeps the operation open and never re-executes", async () => {
  const rig = await setupRig({ first: "receipt", recover: "fail" });
  try {
    const h = harness(rig, { agent: "agent.coding", capability: "tool.edit" });
    h.crash.recordFails = true;
    await h.dedicated().settleRun(h.runId);
    h.crash.recordFails = false;
    await h.dedicated().settleRun(h.runId);
    expect(h.recorded).toEqual([]);
    await rig.reconfigure({ first: "fail", recover: "receipt" });
    await h.dedicated().settleRun(h.runId);
    expect(await rig.relayCalls()).toEqual(["dedicated", "recover", "recover"]);
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]!.payload).toMatchObject({ status: "settled", final: true });
  } finally { await rig.close(); }
});

// ---- Cognate 0.26.0 reads the relay deadline from receiptRelay.timeoutMs ------------------------------------------------------------

test("a timeout override reaches both the settle and the recover relay exchange", async () => {
  const rig = await setupRig({ first: "hang", recover: "hang" });
  try {
    const settings = { bin: rig.relayBin, socket: rig.socketPath, serverUid: 993, ledgerTrust: { publishedPath: `${rig.socketPath}.ledger-trust.json`, pinPath: rig.pinPath } };
    const op = { operationId: "op", worldRef: world, decisionEnvelopeId: "env-authority_decision-op" };
    const actor = { actor_id: "cognate-service", role: "service" };
    for (const call of [() => requestReceipt(settings, op, actor, 400), () => recoverReceipt(settings, `settle:op:${crypto.randomUUID()}`, op, actor, 400)]) {
      const t0 = Date.now();
      await expect(call()).rejects.toThrow(/receipt exchange failed/);
      expect(Date.now() - t0).toBeLessThan(3000);       // the 125 s dependency default would have waited out the 4 s relay
    }
  } finally { await rig.close(); }
});
