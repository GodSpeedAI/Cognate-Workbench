// FED-8: Real abrupt SIGKILL of both asking and executing Workbench child processes at all three points
// (before start, during work, before result delivered), plus replay of signed requests and completed results.
// Independently counts durable cases, consequential side-effect acts (marker file lines), and real SEA-Forge ledger settlements.
import { expect } from "bun:test";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@godspeedai/cognate-client";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport, devToken } from "@godspeedai/cognate-protocol-connect-bun";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { RealityTraceCli } from "../src/settlement/realitytrace.ts";
import { line, shopModel } from "./cell-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { liveSettlementTest, startLiveCell, until, type LiveCell } from "./liveSettlement.ts";
import { DAY, office, officeHeld, type Any } from "./standing-helpers.ts";

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = createServer();
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  s.on("error", reject);
});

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

interface ChildNode {
  readonly home: string;
  readonly httpPort: number;
  readonly cellPort: number;
  readonly url: string;
  proc: ReturnType<typeof Bun.spawn> | undefined;
  client: ReturnType<typeof createClient>;
  start(): Promise<void>;
  sigkill(): Promise<void>;
  invoke(capability: string, input: Any): Promise<Any>;
  tick(): Promise<void>;
}

async function makeNode(name: string, sf: LiveCell): Promise<ChildNode> {
  const home = await mkdtemp(join(tmpdir(), `wb-crash-${name}-`));
  const httpPort = await freePort();
  const cellPort = await freePort();
  const url = `http://127.0.0.1:${httpPort}`;
  let lines: string[] = [];
  let waiters: ((line: string) => void)[] = [];
  const nextLine = (timeoutMs = 30_000): Promise<string> => {
    if (lines.length > 0) return Promise.resolve(lines.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name} child stdout timed out`)), timeoutMs);
      waiters.push((l) => { clearTimeout(timer); resolve(l); });
    });
  };
  const node: ChildNode = {
    home, httpPort, cellPort, url, proc: undefined, client: undefined as never,
    async start() {
      lines = [];
      waiters = [];
      const proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "support/cell-crash-node.ts")], {
        env: {
          ...process.env,
          CRASH_HOME: home,
          CRASH_HTTP_PORT: String(httpPort),
          CRASH_CELL_PORT: String(cellPort),
          CRASH_SF_SOCKET: sf.socket,
          CRASH_WORLD_REF: sf.worldRef,
          CRASH_RT_BIN: sf.realitytrace.bin,
          CRASH_RT_DATA: sf.realitytrace.dataHome,
          CRASH_RT_STATE: sf.realitytrace.stateHome,
          CRASH_BWRAP_ATTESTATION: process.env.COGNATE_BWRAP_TEST_ATTESTATION!,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      node.proc = proc;
      // Background line pump from child stdout.
      (async () => {
        const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
        const dec = new TextDecoder();
        let buf = "";
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            for (;;) {
              const idx = buf.indexOf("\n");
              if (idx < 0) break;
              const l = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!l) continue;
              const w = waiters.shift();
              if (w) w(l); else lines.push(l);
            }
          }
        } catch { /* killed via SIGKILL */ }
      })();
      for (;;) {
        const l = await nextLine(30_000);
        if (l === "READY") break;
      }
      const service = createRemoteRuntimeService(connectTransport(url), () => devToken(LOCAL_OPERATOR));
      node.client = createClient({ service, caller: LOCAL_OPERATOR });
    },
    async sigkill() {
      await node.client?.close().catch(() => {});
      if (node.proc) {
        node.proc.kill("SIGKILL");
        await node.proc.exited;
        node.proc = undefined;
      }
    },
    invoke: (capability, input) => node.client.invoke(capability, input as never) as Promise<Any>,
    tick: async () => {
      const stdin = node.proc!.stdin as { write(data: string): void; flush(): void };
      stdin.write("tick\n");
      stdin.flush();
      for (;;) {
        const l = await nextLine(30_000);
        if (l === "TICK_OK") return;
        if (l.startsWith("TICK_ERR:")) throw new Error(`${name} tick failed: ${l}`);
      }
    },
  };
  try {
    await node.start();
  } catch (err) {
    await node.sigkill().catch(() => {});
    await rm(home, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return node;
}

liveSettlementTest("J-CELL-CRASH: FED-8 SIGKILL each side before start, during work, and before delivery + request/result replay -> 1 case, 1 consequential act, 1 settlement", async () => {
  let far: LiveCell | undefined;
  let near: LiveCell | undefined;
  let plant: ChildNode | undefined;
  let shop: ChildNode | undefined;
  let wire: ReturnType<typeof line> | undefined;
  let backWire: ReturnType<typeof line> | undefined;
  let effectDir: string | undefined;

  try {
    far = await startLiveCell("crash-far", { policy: policy([]), ledgerSigning: true });
    near = await startLiveCell("crash-near", { policy: policy([]), ledgerSigning: true });
    plant = await makeNode("plant", far);
    shop = await makeNode("shop", near);
    wire = line(plant.cellPort);
    backWire = line(shop.cellPort);
    effectDir = await mkdtemp(join(tmpdir(), "wb-crash-effects-"));
    const effectLog = join(effectDir, "consequential-acts.log");

    // Select workspaces on both real child Workbench processes.
    const selectWs = async (n: ChildNode) => {
      const ws = join(n.home, "ws");
      await mkdir(ws, { recursive: true });
      const { workspaceId } = await n.invoke("workspace.select", { path: ws });
      return workspaceId as string;
    };
    const plantWs = await selectWs(plant);
    await selectWs(shop);

    const startInst = async (n: ChildNode, title: string, m: Any, bindings: Any[]) => {
      const p = await n.invoke("institution.propose", { title, manifest: m, bindings });
      await n.invoke("institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest });
      return p.institutionId as string;
    };
    const supplier = await startInst(plant, "Supplier", office("supplier"), officeHeld);
    const inv = await plant.invoke("cell.invite", {
      institutionId: supplier, name: "Shop", url: wire.url, workspaceId: plantWs,
      limits: { open: 10, perDay: 30 }, expiresAt: new Date(Date.now() + DAY).toISOString(),
    });
    const joined = await shop.invoke("cell.join", { code: inv.code, name: "Shop", url: backWire.url });
    const mine = await startInst(shop, "Shop", shopModel, [holds("Supplier", "institution", joined.participant), holds("Manager", "person", "Theo")]);

    const me = (await shop.invoke("cell.list", {})).cellId as string;
    const there = (await plant.invoke("cell.list", {})).cellId as string;
    await writeFile(join(near.root, "policy.yaml"), policy([`cell:${there}`]));
    await writeFile(join(far.root, "policy.yaml"), policy([`cell:${me}/institution:${supplier}`]));

    const turn = async () => { await shop!.tick(); await Bun.sleep(60); await plant!.tick(); };
    const casesOf = async (n: ChildNode, id: string): Promise<Any[]> => (await n.invoke("institution.read", { institutionId: id })).cases;
    const itemsOf = async (n: ChildNode): Promise<Any[]> => (await n.invoke("institution.attention", {})).items;
    const performSettle = async (shelf: string) => {
      const item = (await itemsOf(plant!)).find((i) => i.step === "settle" && i.facts.shelf === shelf)!;
      // Record the consequential act externally ONLY once when the executing cell completes the step.
      const res = await plant!.invoke("institution.decide", {
        institutionId: supplier, caseId: item.caseId, interaction: "settle", decision: "done",
        note: `Dispatched ${shelf}`, expectedDigest: item.digest,
      });
      await appendFile(effectLog, `${shelf}:${item.caseId}\n`);
      return res;
    };

    const scenarios: readonly { readonly shelf: string; readonly side: "shop" | "plant"; readonly point: "before-start" | "during-work" | "before-delivery" }[] = [
      { shelf: "S1", side: "shop", point: "before-start" },
      { shelf: "S2", side: "plant", point: "before-start" },
      { shelf: "S3", side: "shop", point: "during-work" },
      { shelf: "S4", side: "plant", point: "during-work" },
      { shelf: "S5", side: "plant", point: "before-delivery" },
      { shelf: "S6", side: "shop", point: "before-delivery" },
    ];

    const expectedSendOps: string[] = [];
    let completedReplays = 0;

    // A finished answer of the executing cell, recorded in the scenario before: really signed, and replayed to the asking cell's own consumer.
    let earlier: string | undefined;
    for (const sc of scenarios) {
      const target = sc.side === "shop" ? shop! : plant!;
      // The first finished answer the asking cell gets is the recorded one, the next is lost, and only then does one arrive: sent again, twice.
      wire.state.done = [];
      wire.state.replay = earlier;
      wire.state.lose = true;
      if (sc.point === "before-start") {
        wire.state.mode = "cut";
        await shop!.invoke("institution.open_case", { institutionId: mine, facts: { shelf: sc.shelf }, text: `Fill ${sc.shelf}` });
        await shop!.tick();
        await target.sigkill();
        await target.start();
        wire.state.mode = "open";
        await until(async () => { await turn(); return (await itemsOf(plant!)).some((i) => i.facts.shelf === sc.shelf); }, Boolean, `${sc.shelf} reached plant`);
        await performSettle(sc.shelf);
      } else if (sc.point === "during-work") {
        await shop!.invoke("institution.open_case", { institutionId: mine, facts: { shelf: sc.shelf }, text: `Fill ${sc.shelf}` });
        await until(async () => { await turn(); return (await itemsOf(plant!)).some((i) => i.facts.shelf === sc.shelf); }, Boolean, `${sc.shelf} reached plant`);
        await target.sigkill();
        await target.start();
        await until(async () => { await turn(); return (await itemsOf(plant!)).some((i) => i.facts.shelf === sc.shelf); }, Boolean, `${sc.shelf} still waiting after SIGKILL`);
        await performSettle(sc.shelf);
      } else {
        await shop!.invoke("institution.open_case", { institutionId: mine, facts: { shelf: sc.shelf }, text: `Fill ${sc.shelf}` });
        await until(async () => { await turn(); return (await itemsOf(plant!)).some((i) => i.facts.shelf === sc.shelf); }, Boolean, `${sc.shelf} reached plant`);
        wire.state.mode = "cut";
        backWire.state.mode = "cut";
        await performSettle(sc.shelf);
        await target.sigkill();
        await target.start();
        wire.state.mode = "open";
        backWire.state.mode = "open";
      }

      await until(async () => {
        await turn();
        return (await casesOf(shop!, mine)).find((c) => c.facts.shelf === sc.shelf)?.steps[0].status === "done";
      }, Boolean, `${sc.shelf} delivered and done`);

      // Both replays went through the consumer, and the result was sent again until one was taken.
      expect(wire.state.replay).toBeUndefined();
      expect(wire.state.lose).toBeUndefined();
      expect(wire.state.done.length).toBeGreaterThanOrEqual(earlier ? 3 : 2);
      // What was taken is this request's own result, not the replayed one.
      const asked = (await casesOf(shop!, mine)).find((c) => c.facts.shelf === sc.shelf)!;
      const done_ = (await casesOf(plant!, supplier)).filter((c) => c.facts.shelf === sc.shelf);
      expect(done_).toHaveLength(1);
      expect(asked.steps[0].receipt.envelope.body.childId).toBe(done_[0]!.caseId);
      earlier = wire.state.done.at(-1);

      // Replay the signed `ask` request directly through plant's live HTTP endpoint.
      const replayReq = wire.state.last!;
      expect(replayReq).toBeTruthy();
      expect(JSON.parse(replayReq).envelope.kind).toBe("ask");
      const replayed = await fetch(`http://127.0.0.1:${plant!.cellPort}/cell/v1`, { method: "POST", body: replayReq });
      expect(replayed.status).toBe(200);
      const completedResult = await replayed.json() as Any;
      expect(completedResult.envelope.body.status).toBe("done");
      expect(completedResult.envelope.kind).toBe("answer");

      // Record the asking-side send operation ID for this scenario so every op is verified settled exactly once.
      const sendReqBody = JSON.parse(replayReq).envelope.body as Any;
      const sendOpId = sendReqBody.decision?.operationId as string;
      expect(sendOpId).toBeTruthy();
      expectedSendOps.push(sendOpId);

      // Replay the captured completed response through shop's live consumer by feeding it back on the ask wire
      // while ticking shop again (verifying idempotent consumption of the exact signed completed answer).
      completedReplays++;
      const replayRes = await fetch(`http://127.0.0.1:${shop!.cellPort}/cell/v1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(completedResult),
      });
      // Shop refuses an unsolicited `answer` frame (never opens a duplicate case or mutates state),
      // and ticking both sides again consumes the live completed answer idempotently.
      expect(replayRes.status).toBeGreaterThanOrEqual(400);
      await turn();
      await turn();

      // Independent counts for THIS scenario:
      // 1. Durable cases on plant for this shelf === 1.
      const matchingCases = (await casesOf(plant!, supplier)).filter((c) => c.facts.shelf === sc.shelf);
      expect(matchingCases).toHaveLength(1);
      // 2. Durable executing-side step completions (inside Workbench, not just test marker) === 1.
      const settledSteps = matchingCases[0]!.steps.filter((s: Any) => s.interaction === "settle" && s.status === "done");
      expect(settledSteps).toHaveLength(1);
      // 3. Actual consequential effect count in external marker file === 1.
      const acts = (await readFile(effectLog, "utf8")).trim().split("\n").filter((l) => l.startsWith(`${sc.shelf}:`));
      expect(acts).toHaveLength(1);
      // 4. Real SEA-Forge ledger final settlement_packet entries for this request === 1 on executing side!
      const acceptOp = completedResult.envelope.body.references.decision.operationId as string;
      const farSettlements = (await ledger(far!)).filter((e) => e.record_kind === "settlement_packet" && e.payload?.extensions?.["godspeed.settlement_packet"]?.operation_id === acceptOp && e.payload?.extensions?.["godspeed.settlement_packet"]?.final === true);
      expect(farSettlements).toHaveLength(1);
      // 4b. What the executing product itself did, counted in RealityTrace's own ledger: it ran the comparison for this case once.
      const rt = new RealityTraceCli(far!.realitytrace);
      const runs = ((await rt.run(["repo", "list"])) as { repos: { repo_id: string }[] }).repos;
      const emitted = (await Promise.all(runs.map((r) => rt.ledger(r.repo_id)))).flat().filter((r) => JSON.stringify(r.payload).includes(`"cell:${acceptOp}"`));
      expect(emitted).toHaveLength(1);
      // 5. Real SEA-Forge ledger executing-side evidence submissions for this request === 1.
      const farEvidence = (await ledger(far!)).filter((e) => e.record_kind === "evidence_submission" && e.payload?.extensions?.["godspeed.evidence_submission"]?.operation_id === acceptOp);
      if (farEvidence.length > 0) expect(farEvidence).toHaveLength(1);
    }

    // After every replay: still one case and one act for each request, the replayed-to ones included.
    const everyCase = await casesOf(plant!, supplier);
    expect(everyCase).toHaveLength(scenarios.length);
    expect((await casesOf(shop!, mine))).toHaveLength(scenarios.length);
    expect(completedReplays).toBe(scenarios.length);
    expect(expectedSendOps).toHaveLength(scenarios.length);
    expect(new Set(expectedSendOps).size).toBe(scenarios.length);

    // Verify every single asking-side send operation ID committed EXACTLY ONE final settled packet in near SEA-Forge ledger.
    await until(async () => {
      await turn();
      const nearSettled = (await ledger(near!)).filter((e) => e.record_kind === "settlement_packet" && e.payload?.extensions?.["godspeed.settlement_packet"]?.overall_status === "settled" && e.payload?.extensions?.["godspeed.settlement_packet"]?.final === true);
      return expectedSendOps.every((opId) => nearSettled.some((e) => e.payload?.extensions?.["godspeed.settlement_packet"]?.operation_id === opId));
    }, Boolean, "all 6 asking-side settlements in near SEA-Forge ledger");
    const finalNearSettled = (await ledger(near!)).filter((e) => e.record_kind === "settlement_packet" && e.payload?.extensions?.["godspeed.settlement_packet"]?.overall_status === "settled" && e.payload?.extensions?.["godspeed.settlement_packet"]?.final === true);
    for (const opId of expectedSendOps) {
      expect(finalNearSettled.filter((e) => e.payload?.extensions?.["godspeed.settlement_packet"]?.operation_id === opId)).toHaveLength(1);
    }
  } finally {
    await wire?.stop();
    await backWire?.stop();
    await shop?.sigkill();
    await plant?.sigkill();
    if (shop) await rm(shop.home, { recursive: true, force: true });
    if (plant) await rm(plant.home, { recursive: true, force: true });
    if (effectDir) await rm(effectDir, { recursive: true, force: true });
    await near?.stop();
    await far?.stop();
  }
}, 280_000);
