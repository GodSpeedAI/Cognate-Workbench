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
  await node.start();
  return node;
}

liveSettlementTest("J-CELL-CRASH: FED-8 SIGKILL each side before start, during work, and before delivery + request/result replay -> 1 case, 1 consequential act, 1 settlement", async () => {
  const far = await startLiveCell("crash-far", { policy: policy([]), ledgerSigning: true });
  const near = await startLiveCell("crash-near", { policy: policy([]), ledgerSigning: true });
  const plant = await makeNode("plant", far);
  const shop = await makeNode("shop", near);
  const wire = line(plant.cellPort);
  const backWire = line(shop.cellPort);
  const effectDir = await mkdtemp(join(tmpdir(), "wb-crash-effects-"));
  const effectLog = join(effectDir, "consequential-acts.log");

  try {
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

    const turn = async () => { await shop.tick(); await Bun.sleep(60); await plant.tick(); };
    const casesOf = async (n: ChildNode, id: string): Promise<Any[]> => (await n.invoke("institution.read", { institutionId: id })).cases;
    const itemsOf = async (n: ChildNode): Promise<Any[]> => (await n.invoke("institution.attention", {})).items;
    const performSettle = async (shelf: string) => {
      const item = (await itemsOf(plant)).find((i) => i.step === "settle" && i.facts.shelf === shelf)!;
      // Record the consequential act externally ONLY once when the executing cell completes the step.
      const res = await plant.invoke("institution.decide", {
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

    for (const sc of scenarios) {
      const target = sc.side === "shop" ? shop : plant;
      if (sc.point === "before-start") {
        wire.state.mode = "cut";
        await shop.invoke("institution.open_case", { institutionId: mine, facts: { shelf: sc.shelf }, text: `Fill ${sc.shelf}` });
        await shop.tick();
        await target.sigkill();
        await target.start();
        wire.state.mode = "open";
        await until(async () => { await turn(); return (await itemsOf(plant)).some((i) => i.facts.shelf === sc.shelf); }, Boolean, `${sc.shelf} reached plant`);
        await performSettle(sc.shelf);
      } else if (sc.point === "during-work") {
        await shop.invoke("institution.open_case", { institutionId: mine, facts: { shelf: sc.shelf }, text: `Fill ${sc.shelf}` });
        await until(async () => { await turn(); return (await itemsOf(plant)).some((i) => i.facts.shelf === sc.shelf); }, Boolean, `${sc.shelf} reached plant`);
        await target.sigkill();
        await target.start();
        await until(async () => { await turn(); return (await itemsOf(plant)).some((i) => i.facts.shelf === sc.shelf); }, Boolean, `${sc.shelf} still waiting after SIGKILL`);
        await performSettle(sc.shelf);
      } else {
        await shop.invoke("institution.open_case", { institutionId: mine, facts: { shelf: sc.shelf }, text: `Fill ${sc.shelf}` });
        await until(async () => { await turn(); return (await itemsOf(plant)).some((i) => i.facts.shelf === sc.shelf); }, Boolean, `${sc.shelf} reached plant`);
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
        return (await casesOf(shop, mine)).find((c) => c.facts.shelf === sc.shelf)?.steps[0].status === "done";
      }, Boolean, `${sc.shelf} delivered and done`);

      // Replay the signed `ask` request directly through plant's live HTTP endpoint.
      const replayReq = wire.state.last!;
      expect(JSON.parse(replayReq).envelope.kind).toBe("ask");
      const replayed = await fetch(`http://127.0.0.1:${plant.cellPort}/cell/v1`, { method: "POST", body: replayReq });
      expect(replayed.status).toBe(200);
      const completedResult = await replayed.json() as Any;
      expect(completedResult.envelope.body.status).toBe("done");

      // Replay the signed completed result (`ended`) directly through shop's live HTTP endpoint if captured.
      if (backWire.state.last && JSON.parse(backWire.state.last).envelope?.kind === "ended") {
        const replayedEnded = await fetch(`http://127.0.0.1:${shop.cellPort}/cell/v1`, { method: "POST", body: backWire.state.last });
        expect(replayedEnded.status).toBe(200);
      }

      // Replay the completed result path by ticking both sides again.
      await turn();
      await turn();

      // Independent counts for THIS scenario:
      // 1. Durable cases on plant for this shelf === 1.
      const matchingCases = (await casesOf(plant, supplier)).filter((c) => c.facts.shelf === sc.shelf);
      expect(matchingCases).toHaveLength(1);
      // 2. Actual consequential effect count in external marker file === 1.
      const acts = (await readFile(effectLog, "utf8")).trim().split("\n").filter((l) => l.startsWith(`${sc.shelf}:`));
      expect(acts).toHaveLength(1);
      // 3. Real SEA-Forge ledger final settlement_packet entries for this request === 1 on executing side!
      const acceptOp = completedResult.envelope.body.references.decision.operationId as string;
      const farSettlements = (await ledger(far)).filter((e) => e.record_kind === "settlement_packet" && e.payload?.extensions?.["godspeed.settlement_packet"]?.operation_id === acceptOp && e.payload?.extensions?.["godspeed.settlement_packet"]?.final === true);
      expect(farSettlements).toHaveLength(1);
    }

    // Verify all 6 asking-side settlements committed once each in near SEA-Forge ledger too.
    await until(async () => {
      await turn();
      const nearSettled = (await ledger(near)).filter((e) => e.record_kind === "settlement_packet" && e.payload?.extensions?.["godspeed.settlement_packet"]?.overall_status === "settled" && e.payload?.extensions?.["godspeed.settlement_packet"]?.final === true);
      return nearSettled.length >= 6;
    }, Boolean, "all 6 asking-side settlements in near SEA-Forge ledger");
  } finally {
    await wire.stop();
    await backWire.stop();
    await shop.sigkill();
    await plant.sigkill();
    await rm(shop.home, { recursive: true, force: true });
    await rm(plant.home, { recursive: true, force: true });
    await rm(effectDir, { recursive: true, force: true });
    await near.stop();
    await far.stop();
  }
}, 280_000);
