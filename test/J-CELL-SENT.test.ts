// FED-2 with a real SEA-Forge on each side: the moment the request is on the wire, the asking side's ledger already holds an allow for
// exactly what is being sent, and by the time work has started the working side's ledger holds an allow for the same. Both are read
// from the ledgers' own files, dispositions included.
import { expect } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "../src/institutions/manifest.ts";
import { withExpertApp } from "./expert-helpers.ts";
import { shopModel, tick } from "./cell-helpers.ts";
import { holds } from "./institution-fixtures.ts";
import { liveSettlementTest, startLiveCell, until, type LiveCell } from "./liveSettlement.ts";
import { type Any, DAY, go, items, office, officeHeld, quiet, start } from "./standing-helpers.ts";

const policy = (resource: string): string => `version: "0.1"
rules:
  - { name: cell, verdict: allow, actor_role: service, operation_kind: cognate_capability, resources: ["${resource}"] }
  - { name: workbench-capabilities, verdict: allow, actor_role: service, operation_kind: cognate_capability, subjects: ["actor:local/operator", "actor:local/system"] }
  - { name: workbench-actions, verdict: allow, actor_role: service, operation_kind: cognate_action }
  - { name: evidence, verdict: allow, actor_role: service, operation_kind: evidence_mutation }
  - { name: settlement, verdict: allow, actor_role: service, operation_kind: settlement_declaration }
  - { name: operator-approves, verdict: allow, actor_role: operator, operation_kind: approval_resolution }
`;
/** Every ledger line of a cell that names `digest`. */
async function naming(cell: LiveCell, digest: string): Promise<Any[]> {
  const files = (await readdir(cell.root, { recursive: true })).filter((f) => f.endsWith(".jsonl"));
  const lines = (await Promise.all(files.map(async (f) => (await readFile(join(cell.root, f), "utf8")).split("\n")))).flat();
  return lines.filter((l) => l.includes(digest)).map((l) => JSON.parse(l) as Any);
}
const allows = (entries: readonly Any[]) => entries.map((e) => JSON.stringify(e)).filter((e) => /"(decision|disposition|verdict)":"allow"/.test(e));

liveSettlementTest("J-CELL-SENT: each SEA-Forge has committed its allow for the exact request, before it leaves and before work starts", async () => {
  const far = await startLiveCell("wb-sent-far", { policy: policy("none"), ledgerSigning: true }), near = await startLiveCell("wb-sent-near", { policy: policy("none"), ledgerSigning: true });
  const under = (c: LiveCell) => ({ cellPort: 0, executionPosture: "contained" as const, externalAuthority: c.externalAuthority, realitytrace: c.realitytrace, containmentConfig: c.containmentConfig });
  try {
    await withExpertApp(quiet, (plant) => withExpertApp(quiet, async (shop) => {
      // The only way from the asking side to the working side. It looks into the sender's ledger before it lets a request through.
      const crossed: { digest: string; allowedThen: number }[] = [];
      const wire = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
        const body = await request.text(), envelope = (JSON.parse(body) as Any).envelope;
        if (envelope.kind === "ask") {
          const { requestId, text, facts, doneWhen, chain, originPermission, originClaims, claims, uses } = envelope.body as Any;
          // Everything that was sent, as it was sent.
          const digest = sha256(JSON.parse(JSON.stringify({ requestId, text, facts, doneWhen, chain, originPermission, originClaims, claims, uses })));
          crossed.push({ digest, allowedThen: allows(await naming(near, digest)).length });
        }
        const got = await fetch(`http://127.0.0.1:${plant.app.cellPort}/cell/v1`, { method: "POST", body });
        return new Response(await got.text(), { status: got.status });
      } });
      try {
        const supplier = await start(plant, "Supplier", office("supplier"), officeHeld);
        const { code } = await go(plant, "cell.invite", { institutionId: supplier, name: "The shop", url: `http://127.0.0.1:${wire.port}`, workspaceId: plant.workspaceId, limits: { open: 2, perDay: 3 }, expiresAt: new Date(Date.now() + DAY).toISOString() });
        const joined = await go(shop, "cell.join", { code, name: "Shop cell", url: `http://127.0.0.1:${shop.app.cellPort}` });
        const mine = await start(shop, "Shop", shopModel, [holds("Supplier", "institution", joined.participant), holds("Manager", "person", "Theo")]);
        const me = (await go(shop, "cell.list", {})).cellId as string, there = (await go(plant, "cell.list", {})).cellId as string;
        await writeFile(join(near.root, "policy.yaml"), policy(`cell:${there}`));
        await writeFile(join(far.root, "policy.yaml"), policy(`cell:${me}/institution:${supplier}`));
        await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "A" }, text: "Fill A" });
        await until(async () => { for (const app of [shop, plant]) await tick(app); return (await items(plant)).length; }, (n) => n === 1, "the work to start there", 120_000);

        expect(crossed.length).toBeGreaterThan(0);
        const { digest } = crossed[0]!;
        expect(crossed.map((c) => c.digest)).toEqual(crossed.map(() => digest));
        for (const c of crossed) expect(c.allowedThen).toBeGreaterThan(0); // committed there when it left
        const opened = ((await go(plant, "institution.read", { institutionId: supplier })).cases as Any[])[0]!;
        const there_ = await naming(far, digest);
        expect(allows(there_).length).toBeGreaterThan(0);
        const first = Math.min(...there_.filter((e) => /"(decision|disposition|verdict)":"allow"/.test(JSON.stringify(e))).map((e) => Date.parse(e.committed_at)));
        expect(first).toBeLessThanOrEqual(Date.parse(opened.openedAt));
      } finally { wire.stop(true); }
    }, under(near)), under(far));
  } finally { await near.stop(); await far.stop(); }
}, 200_000);
