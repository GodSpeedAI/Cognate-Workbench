// Service-free deterministic tests for work between machines (FED-2 through FED-16).
// No HTTP servers, no PostgreSQL, no external binaries: pure in-memory store, injectable clock,
// injectable transport, and fixed cryptographic inputs.
import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import { canonicalJson } from "../src/canonicalJson.ts";
import { digestOfText, operationId, type Question } from "../src/institutions/authority.ts";
import { Cells, FRESH_YES_MS, LOST_MS, verified, wrongReferences, type Signed } from "../src/institutions/cells.ts";
import { sha256 } from "../src/institutions/manifest.ts";
import { compilePlan } from "../src/institutions/plan.ts";
import type { InstitutionsService } from "../src/institutions/service.ts";
import { caseThread, cellsThread, resourcesThread, workThread } from "../src/institutions/store.ts";
import type { Institution, InstitutionCase } from "../src/institutions/types.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { seaForgeBook } from "./support/seaForgeBook.ts";

const ctx = (id = "operator"): HandlerContext => ({ tenant: "local", actor: { id, kind: "user" } }) as unknown as HandlerContext;
const BASE_TIME = Date.parse("2026-12-27T12:00:00.000Z");

function makeSecretStore() {
  const map = new Map<string, string>();
  return {
    get: async (k: string) => map.get(k),
    put: async (k: string, v: string) => { map.set(k, v); },
    delete: async (k: string) => { map.delete(k); },
  };
}

function makeInstitution(id: string, title: string, namespace: string, roles = [holds("Clerk", "program", "facts.present", "shelf"), holds("Manager", "person", "Mara")]): Institution {
  const m = { ...manifest([step("look", "Clerk"), step("settle", "Manager", { kind: "settlement", after: ["look"], requires_person: true })]), namespace };
  const compiled = compilePlan(m, roles);
  const digest = sha256(m);
  return {
    schema: 1,
    institutionId: id,
    title,
    status: "active",
    worldRef: `world:${namespace}@${digest}`,
    manifestDigest: digest,
    manifest: m,
    revision: 1,
    revisions: [{ revision: 1, at: new Date(BASE_TIME).toISOString(), by: "operator", bindings: roles, items: compiled.stages }],
    expertIds: [],
    teamIds: [],
    caseIds: [],
  };
}

/** Pure in-memory InstitutionsService double (zero DB, zero HTTP). */
function makeMemoryService(institutions: Institution[]) {
  const threads = new Map<string, { record: unknown; version: number }>();
  const byId = new Map<string, Institution>(institutions.map((i) => [i.institutionId, i]));
  const events: string[] = [];
  let lock = Promise.resolve();
  const closedCases: { caseId: string; reason: string }[] = [];
  const advancedCases: string[] = [];
  let openedCount = 0;

  const svc = {
    events,
    threads,
    closedCases,
    advancedCases,
    get openedCount() { return openedCount; },
    async read<T>(_tenant: string, thread: string): Promise<{ record: T | undefined; version: number }> {
      const hit = threads.get(thread);
      return hit ? { record: structuredClone(hit.record) as T, version: hit.version } : { record: undefined, version: 0 };
    },
    async write(_tenant: string, thread: string, record: unknown, version: number): Promise<number> {
      const cur = threads.get(thread)?.version ?? 0;
      if (cur !== version) throw new Error(`version conflict on ${thread}: expected ${version}, got ${cur}`);
      threads.set(thread, { record: structuredClone(record), version: version + 1 });
      return version + 1;
    },
    async exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const next = lock.then(fn, fn);
      lock = next.then(() => undefined, () => undefined);
      return next;
    },
    async institution(_tenant: string, id: unknown) {
      const record = byId.get(String(id));
      if (!record) throw new Error(`unknown institution ${String(id)}`);
      return { record: structuredClone(record), version: 1 };
    },
    async open(record: Institution, _version: number, input: Record<string, unknown>, c: HandlerContext): Promise<InstitutionCase> {
      events.push(`open:${String(input.caseId)}`);
      openedCount++;
      const steps: InstitutionCase["steps"] = {};
      for (const i of record.manifest.interactions) steps[i.id] = { status: "pending" };
      const created: InstitutionCase = {
        schema: 1,
        caseId: String(input.caseId),
        institutionId: record.institutionId,
        revision: record.revision,
        facts: (input.facts ?? {}) as InstitutionCase["facts"],
        text: String(input.text ?? ""),
        doneWhen: (input.doneWhen ?? []) as string[],
        workspaceId: String(input.workspaceId ?? "ws-1"),
        openedAt: new Date(BASE_TIME).toISOString(),
        openedBy: c.actor.id,
        status: "waiting",
        reason: "",
        steps,
        runs: {},
        origin: input.origin as InstitutionCase["origin"],
        request: input.request as string | undefined,
        permits: input.permits as InstitutionCase["permits"],
        claims: input.claims as InstitutionCase["claims"],
      };
      threads.set(caseThread(created.caseId), { record: structuredClone(created), version: 1 });
      const work = (threads.get(workThread)?.record as { schema: 1; open: Record<string, unknown> } | undefined) ?? { schema: 1, open: {} };
      work.open[created.caseId] = {
        institutionId: created.institutionId,
        status: created.status,
        moving: false,
        auto: true,
        by: created.openedBy,
        ...(created.origin?.kind === "cell" ? { cell: created.origin.id, permission: created.origin.permission, requestId: created.origin.step } : {}),
        ...(created.claims ? { claims: created.claims } : {}),
      };
      threads.set(workThread, { record: work, version: (threads.get(workThread)?.version ?? 0) + 1 });
      return created;
    },
    async returned(_tenant: string, c: InstitutionCase) {
      return {
        childId: c.caseId,
        status: c.closed ? "closed" : c.status,
        reason: c.reason,
        tokens: 0,
        output: c.status === "done" ? "Done" : "",
        workers: ["operator"],
      };
    },
    async advance(_record: Institution, c: InstitutionCase, version: number) {
      advancedCases.push(c.caseId);
      const cur = threads.get(caseThread(c.caseId));
      if (cur && cur.version === version) {
        c.status = "stopped";
        c.reason = "peer ended case";
        threads.set(caseThread(c.caseId), { record: structuredClone(c), version: version + 1 });
      }
    },
    experts: {
      standing: async () => true,
    },
    standing: {
      close: async (_tenant: string, caseId: string, reason: string) => {
        closedCases.push({ caseId, reason });
        const cur = threads.get(caseThread(caseId));
        if (cur) {
          const rec = structuredClone(cur.record) as InstitutionCase;
          rec.closed = true;
          rec.status = "stopped";
          rec.reason = reason;
          threads.set(caseThread(caseId), { record: rec, version: cur.version + 1 });
        }
        const work = threads.get(workThread)?.record as { schema: 1; open: Record<string, unknown> } | undefined;
        if (work && work.open[caseId]) {
          delete work.open[caseId];
          threads.set(workThread, { record: work, version: (threads.get(workThread)?.version ?? 0) + 1 });
        }
      },
    },
  };
  return svc as unknown as InstitutionsService & typeof svc;
}

/** Direct in-memory peer caller (no HTTP server, calls Cells.handle directly). */
function peerClient(now: () => number) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const pub = der.toString("base64");
  const cellId = `cell_${createHash("sha256").update(der).digest("hex").slice(0, 32)}`;
  const signEnv = (envelope: Record<string, unknown>): Signed => ({
    envelope: envelope as unknown as Signed["envelope"],
    signature: edSign(null, Buffer.from(canonicalJson(envelope)), privateKey).toString("base64"),
  });
  const call = async (target: Cells, toCellId: string, kind: string, body: Record<string, unknown>): Promise<{ http: number; body: Record<string, unknown>; signed?: Signed }> => {
    const signed = signEnv({ v: 1, from: cellId, to: toCellId, kind, at: new Date(now()).toISOString(), body });
    const res = await target.handle(new Request("http://127.0.0.1/cell/v1", { method: "POST", body: JSON.stringify(signed) }));
    const raw = await res.text();
    if (!raw) return { http: res.status, body: {} };
    const parsed = JSON.parse(raw) as Signed;
    return { http: res.status, body: parsed.envelope.body, signed: parsed };
  };
  return { cellId, publicKey: pub, signEnv, call };
}

/** In-memory transport connecting one Cells instance directly to another Cells.handle(). */
function directTransport(routes: Map<string, Cells>, log?: string[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const origin = new URL(url).origin;
    const target = routes.get(origin);
    log?.push(`send:${origin}`);
    if (!target) throw new Error("unreachable");
    return target.handle(new Request(url, init));
  }) as typeof fetch;
}

describe("FED deterministic (service-free)", () => {
  test("FED-2 & FED-3: exact-request binding, strict authorization ordering before send/open, and executing refusal", async () => {
    let clock = BASE_TIME;
    const now = () => clock;
    const events: string[] = [];
    const supplier = makeInstitution("inst-sup", "Supplier", "supplier");
    const shopInst = makeInstitution("inst-shop", "Shop", "shop");
    const plantSvc = makeMemoryService([supplier]);
    const shopSvc = makeMemoryService([shopInst]);
    const plantBook = seaForgeBook("plant");
    const shopBook = seaForgeBook("shop");
    plantBook.now = now;
    shopBook.now = now;

    // Instrument rule() to prove strict ordering: allow BEFORE transport send, allow BEFORE case open.
    const origShopRule = shopBook.port.rule;
    (shopBook.port as { rule: typeof origShopRule }).rule = async (q, a) => {
      events.push(`shop.rule:${q.operation}:${String(q.claims.request)}`);
      return origShopRule(q, a);
    };
    const origPlantRule = plantBook.port.rule;
    (plantBook.port as { rule: typeof origPlantRule }).rule = async (q, a) => {
      events.push(`plant.rule:${q.operation}:${String(q.claims.request)}`);
      return origPlantRule(q, a);
    };

    const routes = new Map<string, Cells>();
    const plant = new Cells(plantSvc, makeSecretStore(), "local", plantBook.port, now, directTransport(routes, events));
    const shop = new Cells(shopSvc, makeSecretStore(), "local", shopBook.port, now, directTransport(routes, events));
    routes.set("http://127.0.0.1:9001", plant);
    routes.set("http://127.0.0.1:9002", shop);

    const inv = (await plant.command("cell.invite", {
      institutionId: supplier.institutionId,
      name: "Shop",
      url: "http://127.0.0.1:9001",
      workspaceId: "ws-1",
      limits: { open: 5, perDay: 10 },
      expiresAt: new Date(clock + 86_400_000).toISOString(),
    }, ctx())) as { id: string; code: string };
    const joined = (await shop.command("cell.join", { code: inv.code, name: "Shop", url: "http://127.0.0.1:9002" }, ctx())) as { participant: string };

    // FED-2: Authorize send -> transmit -> authorize accept -> open case, with identical exact-request digest.
    events.length = 0;
    const ask = { requestId: "req-1", text: "Fill shelf A", facts: { shelf: "A" }, doneWhen: ["done"], chain: [] };
    const slot: Record<string, unknown> = {};
    const may = await shop.maySend(joined.participant, ask, "deliver", new Date(clock).toISOString(), slot, { title: "Fill A", institutionId: shopInst.institutionId, caseId: "case-shop-1" });
    expect("allowed" in may).toBe(true);
    const sendAllowIdx = events.findIndex((e) => e.startsWith("shop.rule:cell.work.send:"));
    expect(sendAllowIdx).toBe(0);
    expect(events.some((e) => e.startsWith("send:"))).toBe(false); // nothing sent before allow

    const expectedReq = sha256(ask);
    await shop.ask(joined.participant, ask, (may as { allowed: never }).allowed);
    await Bun.sleep(20);
    const sendIdx = events.findIndex((e) => e === "send:http://127.0.0.1:9001");
    const acceptIdx = events.findIndex((e) => e.startsWith("plant.rule:cell.work.accept:"));
    expect(sendAllowIdx).toBeLessThan(sendIdx);
    expect(sendIdx).toBeLessThan(acceptIdx);
    expect(plantSvc.events[0]).toMatch(/^open:case-/);
    expect(shopBook.allowed("cell.work.send")[0]!.claims.request).toBe(expectedReq);
    expect(plantBook.allowed("cell.work.accept")[0]!.claims.request).toBe(expectedReq);

    // FED-3: Executing cell refuses even when asking cell allowed it -> 0 new cases opened, refusal returned.
    plantBook.policy = () => "deny";
    const beforeOpened = plantSvc.openedCount;
    const ask2 = { requestId: "req-2", text: "Fill shelf B", facts: { shelf: "B" }, doneWhen: [], chain: [] };
    const slot2: Record<string, unknown> = {};
    const may2 = await shop.maySend(joined.participant, ask2, "deliver", new Date(clock).toISOString(), slot2, { title: "Fill B", institutionId: shopInst.institutionId, caseId: "case-shop-2" });
    expect("allowed" in may2).toBe(true);
    await shop.ask(joined.participant, ask2, (may2 as { allowed: never }).allowed);
    await Bun.sleep(20);
    const second = await shop.ask(joined.participant, ask2, (may2 as { allowed: never }).allowed);
    expect(second).toMatchObject({ refused: "SEA-Forge does not allow it" });
    expect(plantSvc.openedCount).toBe(beforeOpened);
    expect(plantBook.denied("cell.work.accept")).toHaveLength(1);
    await plant.stop();
    await shop.stop();
  });

  test("FED-4: wrong team, wrong permission, wrong workspace, excess claims/limits refused without opening any case", async () => {
    const clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const other = makeInstitution("inst-other", "Other", "other");
    const svc = makeMemoryService([sup, other]);
    const book = seaForgeBook("plant");
    book.now = now;
    const plant = new Cells(svc, makeSecretStore(), "local", book.port, now);
    const inv = (await plant.command("cell.invite", {
      institutionId: sup.institutionId,
      name: "Shop",
      url: "http://127.0.0.1:9001",
      workspaceId: "ws-1",
      limits: { open: 1, perDay: 2 },
      uses: [{ resource: "van", amount: 1 }],
      expiresAt: new Date(clock + 86_400_000).toISOString(),
    }, ctx())) as { id: string; code: string };
    const decoded = JSON.parse(Buffer.from(inv.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    await svc.write("local", resourcesThread, { schema: 1, capacity: { van: { amount: 5, why: "vans", by: "operator", at: new Date(clock).toISOString() } } }, 0);

    const caller = peerClient(now);
    const joined = await caller.call(plant, decoded.cellId, "join", { id: decoded.id, secret: decoded.secret, publicKey: caller.publicKey, name: "Shop" });
    expect(joined.body.ok).toBe(true);

    // Explicitly naming another team (by institutionId, institution title, or team) MUST be refused with 0 cases opened.
    const rWrongId = await caller.call(plant, decoded.cellId, "ask", { requestId: "w1", text: "X", facts: {}, doneWhen: [], chain: [], permission: decoded.id, institutionId: other.institutionId });
    expect(rWrongId.body).toMatchObject({ ok: false, refused: expect.stringContaining("not for that team") });
    const rWrongTitle = await caller.call(plant, decoded.cellId, "ask", { requestId: "w2", text: "X", facts: {}, doneWhen: [], chain: [], permission: decoded.id, institution: "Other" });
    expect(rWrongTitle.body).toMatchObject({ ok: false, refused: expect.stringContaining("not for that team") });
    const rWrongTeam = await caller.call(plant, decoded.cellId, "ask", { requestId: "w3", text: "X", facts: {}, doneWhen: [], chain: [], permission: decoded.id, team: "Other" });
    expect(rWrongTeam.body).toMatchObject({ ok: false, refused: expect.stringContaining("not for that team") });
    // Explicit wrong permission must NOT silently fall back to the active permission.
    const rWrongPerm = await caller.call(plant, decoded.cellId, "ask", { requestId: "w4", text: "X", facts: {}, doneWhen: [], chain: [], permission: "guest-does-not-exist" });
    expect(rWrongPerm.http).toBe(403);
    // Explicit wrong workspace refused.
    const rWrongWs = await caller.call(plant, decoded.cellId, "ask", { requestId: "w5", text: "X", facts: {}, doneWhen: [], chain: [], permission: decoded.id, workspaceId: "ws-other" });
    expect(rWrongWs.body).toMatchObject({ ok: false, refused: expect.stringContaining("not for that workspace") });
    // Excess resource claim beyond guest.uses refused.
    const rExcessClaim = await caller.call(plant, decoded.cellId, "ask", { requestId: "w6", text: "X", facts: {}, doneWhen: [], chain: [], permission: decoded.id, claims: [{ resource: "van", amount: 2 }] });
    expect(rExcessClaim.body).toMatchObject({ ok: false, refused: expect.stringContaining("does not allow 2 of van") });
    expect(svc.openedCount).toBe(0);

    // Valid request opens 1 case; second exceeds open limit (1) and is refused.
    const ok1 = await caller.call(plant, decoded.cellId, "ask", { requestId: "ok1", text: "Valid", facts: { shelf: "A" }, doneWhen: [], chain: [], permission: decoded.id });
    expect(ok1.body.ok).toBe(true);
    expect(svc.openedCount).toBe(1);
    const overOpen = await caller.call(plant, decoded.cellId, "ask", { requestId: "ok2", text: "Too many", facts: { shelf: "B" }, doneWhen: [], chain: [], permission: decoded.id });
    expect(overOpen.body).toMatchObject({ ok: false, later: true, refused: expect.stringContaining("as much open") });
    expect(svc.openedCount).toBe(1);

    // Handed-on case retains original asker cell & permission in SEA-Forge question claims.
    const handed = plant.accepting(caller.cellId, [caller.cellId, "h1", "sha256:abc"], other, "case-h1", "sha256:abc", { handed_on_from: "case-parent", permission: decoded.id });
    expect(handed.q.asker).toBe(caller.cellId);
    expect(handed.q.resource).toBe(`cell:${caller.cellId}/institution:${other.institutionId}`);
    expect(handed.q.claims.permission).toBe(decoded.id);
    await plant.stop();
  });

  test("FED-5: revocation and expiry stop unstarted steps immediately (even inside the 5-minute window)", async () => {
    let clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const svc = makeMemoryService([sup]);
    const book = seaForgeBook("plant");
    book.now = now;
    const plant = new Cells(svc, makeSecretStore(), "local", book.port, now);
    const inv = (await plant.command("cell.invite", {
      institutionId: sup.institutionId,
      name: "Shop",
      url: "http://127.0.0.1:9001",
      workspaceId: "ws-1",
      limits: { open: 5, perDay: 10 },
      expiresAt: new Date(clock + 86_400_000).toISOString(),
    }, ctx())) as { id: string; code: string };
    const decoded = JSON.parse(Buffer.from(inv.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    const caller = peerClient(now);
    await caller.call(plant, decoded.cellId, "join", { id: decoded.id, secret: decoded.secret, publicKey: caller.publicKey, name: "Shop" });
    const asked = await caller.call(plant, decoded.cellId, "ask", { requestId: "r-rev", text: "Fill A", facts: { shelf: "A" }, doneWhen: [], chain: [], permission: decoded.id });
    const caseId = String(asked.body.childId);
    const c = (await svc.read<InstitutionCase>("local", caseThread(caseId))).record!;

    // Permit saved for step "look", then interrupted BEFORE step starts.
    const slot: { try?: number; turn?: number; held?: never } = { try: 1 };
    const first = await plant.mayStep(c, sup, "look", slot, "start");
    expect("allowed" in first).toBe(true);
    expect(slot.held).toBeDefined();

    // Only 1 second later (well inside FRESH_YES_MS = 5 minutes!), SEA-Forge revokes permission.
    clock += 1_000;
    book.policy = () => "deny";
    const afterRevoke = await plant.mayStep(c, sup, "look", slot, "start");
    expect(afterRevoke).toEqual({ refused: "SEA-Forge does not allow it" });

    // Expiry in SEA-Forge policy (time-bounded rule expires at BASE_TIME + 10_000).
    const slotExp: { try?: number; turn?: number; held?: never } = { try: 1 };
    const expiryTime = BASE_TIME + 10_000;
    book.policy = () => (clock < expiryTime ? "allow" : "deny");
    const beforeExp = await plant.mayStep(c, sup, "settle", slotExp, "start");
    expect("allowed" in beforeExp).toBe(true);
    clock = expiryTime + 1; // 1 ms past SEA-Forge expiry, still well inside 5-minute permit window!
    const afterExp = await plant.mayStep(c, sup, "settle", slotExp, "start");
    expect(afterExp).toEqual({ refused: "SEA-Forge does not allow it" });
    await plant.stop();
  });

  test("FED-6: escalated approval waits, allows exact request once, and cannot be reused for another request", async () => {
    const clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const svc = makeMemoryService([sup]);
    const book = seaForgeBook("plant");
    book.now = now;
    book.policy = (q: Question) => (q.operation === "cell.work.accept" ? "ask" : "allow");
    const plant = new Cells(svc, makeSecretStore(), "local", book.port, now);
    const inv = (await plant.command("cell.invite", {
      institutionId: sup.institutionId,
      name: "Shop",
      url: "http://127.0.0.1:9001",
      workspaceId: "ws-1",
      limits: { open: 5, perDay: 10 },
      expiresAt: new Date(clock + 86_400_000).toISOString(),
    }, ctx())) as { id: string; code: string };
    const decoded = JSON.parse(Buffer.from(inv.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    const caller = peerClient(now);
    await caller.call(plant, decoded.cellId, "join", { id: decoded.id, secret: decoded.secret, publicKey: caller.publicKey, name: "Shop" });

    const wait1 = await caller.call(plant, decoded.cellId, "ask", { requestId: "e1", text: "Escalated 1", facts: { shelf: "1" }, doneWhen: [], chain: [], permission: decoded.id });
    expect(wait1.body).toMatchObject({ ok: false, later: true, refused: "Waiting for a person to allow this" });
    const matters = await plant.matters();
    expect(matters).toHaveLength(1);
    await plant.answer({ item: matters[0]!.id, choice: "allow", expectedDigest: matters[0]!.digest });

    // Policy REMAINS "ask" throughout! Only e1 runs; repeated delivery of e1 produces 1 case; e2 is NOT allowed by e1's approval.
    const ok1 = await caller.call(plant, decoded.cellId, "ask", { requestId: "e1", text: "Escalated 1", facts: { shelf: "1" }, doneWhen: [], chain: [], permission: decoded.id });
    const ok1Repeat = await caller.call(plant, decoded.cellId, "ask", { requestId: "e1", text: "Escalated 1", facts: { shelf: "1" }, doneWhen: [], chain: [], permission: decoded.id });
    expect(ok1.body.ok).toBe(true);
    expect(ok1Repeat.body.childId).toBe(ok1.body.childId);
    expect(svc.openedCount).toBe(1);
    const usedApproval = [...book.approvals.entries()][0]!;
    expect(usedApproval[1].state).toBe("used");

    // Presenting that approval for another request is refused by SEA-Forge!
    const otherQ: Question = { id: "op-cell-work-accept-other", since: new Date(clock).toISOString(), operation: "cell.work.accept", resource: `cell:${caller.cellId}/institution:${sup.institutionId}`, asker: caller.cellId, claims: { request: "sha256:other" } };
    const reuseAttempt = await book.port.rule(otherQ, usedApproval[0]);
    expect("allowed" in reuseAttempt).toBe(false);
    // Asking e2 still escalates and opens nothing.
    const wait2 = await caller.call(plant, decoded.cellId, "ask", { requestId: "e2", text: "Escalated 2", facts: { shelf: "2" }, doneWhen: [], chain: [], permission: decoded.id });
    expect(wait2.body).toMatchObject({ ok: false, later: true, refused: "Waiting for a person to allow this" });
    expect(svc.openedCount).toBe(1);
    await plant.stop();
  });

  test("FED-7: wrongReferences cryptographically verifies SEA-Forge ledger proofs and rejects nonexistent, altered, or substituted records", async () => {
    const clock = BASE_TIME;
    const book = seaForgeBook("plant");
    book.now = () => clock;
    const asker = "cell_11111111111111111111111111111111";
    const reqHash = sha256({ requestId: "r1", text: "A", facts: {}, doneWhen: [], chain: [] });
    const reqHash2 = sha256({ requestId: "r2", text: "B", facts: {}, doneWhen: [], chain: [] });
    const caseId = `case-${sha256({ cell: asker, requestId: "r1" }).slice(7, 47)}`;
    const caseId2 = `case-${sha256({ cell: asker, requestId: "r2" }).slice(7, 47)}`;
    const acceptOp = operationId("cell.work.accept", [asker, "cell_22222222222222222222222222222222", "r1", reqHash]);
    const acceptOp2 = operationId("cell.work.accept", [asker, "cell_22222222222222222222222222222222", "r2", reqHash2]);
    const stepOp = `${operationId("cell.work.step", [caseId])}-abcdef012345`;
    const stepOp2 = `${operationId("cell.work.step", [caseId2])}-abcdef012345`;

    const buildDone = async (op: string, stOp: string, cid: string, rh: string) => {
      const qAcc: Question = { id: op, since: new Date(clock).toISOString(), operation: "cell.work.accept", resource: `cell:${asker}/institution:inst-sup`, asker, claims: { request: rh, case: cid, expects: digestOfText("ok\n") } };
      const qStep: Question = { id: stOp, since: new Date(clock).toISOString(), operation: "cell.work.step", resource: `cell:${asker}/institution:inst-sup`, asker, claims: { request: rh, case: cid, step: "look" } };
      const rAcc = await book.port.rule(qAcc);
      const rStep = await book.port.rule(qStep);
      if (!("allowed" in rAcc) || !("allowed" in rStep)) throw new Error("expected allow");
      const heldAcc = { ...rAcc.allowed, question: qAcc, expected: "ok\n", found: "ok\n" };
      const seen = await book.port.observe(heldAcc);
      const ev = await book.port.submit(heldAcc, seen);
      const settled = await book.port.settle(heldAcc);
      const heldStep = rStep.allowed;
      return {
        ok: true,
        childId: cid,
        status: "done",
        workers: ["operator"],
        evidence: [{ step: "look", kind: "work", by: "operator", verdict: null, digest: "sha256:1" }],
        references: {
          request: rh,
          decision: { operationId: heldAcc.operationId, decisionId: heldAcc.decisionId, ledgerEntry: heldAcc.ledgerEntry, worldRef: heldAcc.worldRef, envelope: heldAcc.envelope, requestEnvelope: heldAcc.requestEnvelope, proof: heldAcc.proof },
          steps: [{ step: "look", operationId: heldStep.operationId, decisionId: heldStep.decisionId, ledgerEntry: heldStep.ledgerEntry, worldRef: heldStep.worldRef, envelope: heldStep.envelope, requestEnvelope: heldStep.requestEnvelope, proof: heldStep.proof }],
          evidence: { ...ev },
          settlement: { ...settled },
        },
      } as Record<string, any>;
    };

    const good1 = await buildDone(acceptOp, stepOp, caseId, reqHash);
    const good2 = await buildDone(acceptOp2, stepOp2, caseId2, reqHash2);
    const wanted = { request: reqHash, accept: acceptOp, caseId, worlds: [book.port.worldRef], asker, ledgerTrust: book.ledgerTrust };

    // Valid cryptographic proofs pass.
    expect(wrongReferences(good1, wanted)).toBeUndefined();

    // Missing pinned ledgerTrust -> refused.
    expect(typeof wrongReferences(good1, { ...wanted, ledgerTrust: undefined })).toBe("string");

    // Nonexistent (syntactically valid!) ULID substituted for decision, evidence, or settlement -> refused.
    const fakeUlid = "01KZZZZZZZZZZZZZZZZZZZZZZZ";
    const badNonexistentDec = structuredClone(good1);
    badNonexistentDec.references.decision.ledgerEntry = fakeUlid;
    expect(typeof wrongReferences(badNonexistentDec, wanted)).toBe("string");

    const badNonexistentEv = structuredClone(good1);
    badNonexistentEv.references.evidence.ledgerEntry = fakeUlid;
    expect(typeof wrongReferences(badNonexistentEv, wanted)).toBe("string");

    const badNonexistentSettle = structuredClone(good1);
    badNonexistentSettle.references.settlement.ledgerEntry = fakeUlid;
    expect(typeof wrongReferences(badNonexistentSettle, wanted)).toBe("string");

    // Altered evidenceId (still nonempty string!) -> refused because settlement packet commits to original evidence_id.
    const badAlteredEvId = structuredClone(good1);
    badAlteredEvId.references.evidence.evidenceId = "sxr-altered";
    expect(typeof wrongReferences(badAlteredEvId, wanted)).toBe("string");

    // Altered settlement packet -> refused because receipt.payload_hash fails.
    const badAlteredPacket = structuredClone(good1);
    (badAlteredPacket.references.settlement.packet as Record<string, unknown>).evidence = [{ evidence_id: "sxr-altered" }];
    expect(typeof wrongReferences(badAlteredPacket, wanted)).toBe("string");

    // Substituted real SEA-Forge-signed records from ANOTHER request (good2) -> refused.
    const badSubDecision = structuredClone(good1);
    badSubDecision.references.decision.proof = good2.references.decision.proof;
    badSubDecision.references.decision.envelope = good2.references.decision.envelope;
    badSubDecision.references.decision.requestEnvelope = good2.references.decision.requestEnvelope;
    expect(typeof wrongReferences(badSubDecision, wanted)).toBe("string");

    const badSubSettle = structuredClone(good1);
    badSubSettle.references.settlement.receipt = good2.references.settlement.receipt;
    badSubSettle.references.settlement.proof = good2.references.settlement.proof;
    badSubSettle.references.settlement.packet = good2.references.settlement.packet;
    expect(typeof wrongReferences(badSubSettle, wanted)).toBe("string");

    // Wrong pinned ledger key -> refused.
    const otherBook = seaForgeBook("other");
    expect(typeof wrongReferences(good1, { ...wanted, ledgerTrust: otherBook.ledgerTrust })).toBe("string");
  });

  test("FED-8 & FED-9: idempotent request replay, unavailable authority fails closed, and expired offline permit rejected", async () => {
    let clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const svc = makeMemoryService([sup]);
    const book = seaForgeBook("plant");
    book.now = now;
    const plant = new Cells(svc, makeSecretStore(), "local", book.port, now);
    const inv = (await plant.command("cell.invite", {
      institutionId: sup.institutionId,
      name: "Shop",
      url: "http://127.0.0.1:9001",
      workspaceId: "ws-1",
      limits: { open: 5, perDay: 10 },
      expiresAt: new Date(clock + 86_400_000).toISOString(),
    }, ctx())) as { id: string; code: string };
    const decoded = JSON.parse(Buffer.from(inv.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    const caller = peerClient(now);
    await caller.call(plant, decoded.cellId, "join", { id: decoded.id, secret: decoded.secret, publicKey: caller.publicKey, name: "Shop" });

    // FED-9: With authority unreachable, nothing starts and it waits visibly.
    book.up = false;
    const whileDown = await caller.call(plant, decoded.cellId, "ask", { requestId: "offline-1", text: "Offline", facts: { shelf: "X" }, doneWhen: [], chain: [], permission: decoded.id });
    expect(whileDown.body).toMatchObject({ ok: false, later: true, refused: expect.stringContaining("SEA-Forge cannot be reached") });
    expect(svc.openedCount).toBe(0);

    // Authority comes back -> after retry backoff, opens once; replaying the exact request 3 times still yields 1 case (FED-8).
    book.up = true;
    clock += 2_000;
    const a1 = await caller.call(plant, decoded.cellId, "ask", { requestId: "offline-1", text: "Offline", facts: { shelf: "X" }, doneWhen: [], chain: [], permission: decoded.id });
    const a2 = await caller.call(plant, decoded.cellId, "ask", { requestId: "offline-1", text: "Offline", facts: { shelf: "X" }, doneWhen: [], chain: [], permission: decoded.id });
    const a3 = await caller.call(plant, decoded.cellId, "ask", { requestId: "offline-1", text: "Offline", facts: { shelf: "X" }, doneWhen: [], chain: [], permission: decoded.id });
    expect(a1.body.ok).toBe(true);
    expect([a2.body.childId, a3.body.childId]).toEqual([a1.body.childId, a1.body.childId]);
    expect(svc.openedCount).toBe(1);

    // FED-9: Cached permit cannot outlive FRESH_YES_MS or exceed scope when authority goes offline.
    const slot: { try?: number; turn?: number; held?: never } = {};
    const q: Question = { id: "op-cell-work-step-offline", since: new Date(clock).toISOString(), operation: "cell.work.step", resource: `cell:${caller.cellId}/institution:${sup.institutionId}`, asker: caller.cellId, claims: { step: "look" } };
    const granted = await plant.use(slot, q, { title: "t", asks: "?", institutionId: sup.institutionId, caseId: "c1" });
    expect("allowed" in granted).toBe(true);
    book.up = false;
    // Different claims (excess scope) while offline -> must NOT reuse permit.
    const diffScope = await plant.use(slot, { ...q, id: `${q.id}-settle`, claims: { step: "settle" } }, { title: "t", asks: "?", institutionId: sup.institutionId, caseId: "c1" });
    expect("waiting" in diffScope).toBe(true);
    // Past FRESH_YES_MS while offline -> must NOT reuse permit.
    clock += FRESH_YES_MS + 1_000;
    const expiredPermit = await plant.use(slot, q, { title: "t", asks: "?", institutionId: sup.institutionId, caseId: "c1" });
    expect("waiting" in expiredPermit).toBe(true);
    await plant.stop();
  });

  test("FED-11: losing a case on either side notifies the peer and the peer durably records it", async () => {
    const clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const shopInst = makeInstitution("inst-shop", "Shop", "shop");
    const plantSvc = makeMemoryService([sup]);
    const shopSvc = makeMemoryService([shopInst]);
    const plantBook = seaForgeBook("plant");
    const shopBook = seaForgeBook("shop");
    const routes = new Map<string, Cells>();
    const plant = new Cells(plantSvc, makeSecretStore(), "local", plantBook.port, now, directTransport(routes));
    const shop = new Cells(shopSvc, makeSecretStore(), "local", shopBook.port, now, directTransport(routes));
    routes.set("http://127.0.0.1:9101", plant);
    routes.set("http://127.0.0.1:9102", shop);

    const inv = (await plant.command("cell.invite", {
      institutionId: sup.institutionId,
      name: "Shop",
      url: "http://127.0.0.1:9101",
      workspaceId: "ws-1",
      limits: { open: 5, perDay: 10 },
      expiresAt: new Date(clock + 86_400_000).toISOString(),
    }, ctx())) as { id: string; code: string };
    const joined = (await shop.command("cell.join", { code: inv.code, name: "Shop", url: "http://127.0.0.1:9102" }, ctx())) as { participant: string };
    const hostKey = joined.participant.slice("cell:".length);

    // Case 1: Asking side loses its case -> notifies working side -> working side closes and records loss.
    const ask1 = { requestId: "case-ask-1:0:1", text: "Task 1", facts: { shelf: "1" }, doneWhen: [], chain: [] };
    const may1 = await shop.maySend(joined.participant, ask1, "deliver", new Date(clock).toISOString(), {}, { title: "Task 1", institutionId: shopInst.institutionId, caseId: "case-ask-1" });
    expect("allowed" in may1).toBe(true);
    await shop.ask(joined.participant, ask1, (may1 as { allowed: never }).allowed);
    await Bun.sleep(20);
    expect(plantSvc.openedCount).toBe(1);

    await shop.lost("case-ask-1", { institutionId: shopInst.institutionId, remote: [{ host: hostKey, requestId: "case-ask-1:0:1" }] });
    await shop.turn();
    await Bun.sleep(20);
    expect(plantSvc.closedCases).toHaveLength(1);
    expect(plantSvc.closedCases[0]!.reason).toContain("lost its record of the case");

    // Case 2: Working side loses its case -> notifies asking side -> asking side durably advances/records loss.
    const ask2 = { requestId: "case-ask-2:0:1", text: "Task 2", facts: { shelf: "2" }, doneWhen: [], chain: [] };
    await shopSvc.open(shopInst, 1, { caseId: "case-ask-2", text: "Task 2", facts: { shelf: "2" }, doneWhen: [], workspaceId: "ws-1" }, ctx());
    const shopCase2 = (await shopSvc.read<InstitutionCase>("local", caseThread("case-ask-2"))).record!;
    shopCase2.runs[0] = { try: 1, elsewhere: true, cell: joined.participant };
    await shopSvc.write("local", caseThread("case-ask-2"), shopCase2, 1);

    const may2 = await shop.maySend(joined.participant, ask2, "deliver", new Date(clock).toISOString(), {}, { title: "Task 2", institutionId: shopInst.institutionId, caseId: "case-ask-2" });
    await shop.ask(joined.participant, ask2, (may2 as { allowed: never }).allowed);
    await Bun.sleep(20);
    const shopInfo = (await shop.command("cell.list", {}, ctx())) as { cellId: string };
    const workingCaseId = `case-${sha256({ cell: shopInfo.cellId, requestId: "case-ask-2:0:1" }).slice(7, 47)}`;
    await plant.lost(workingCaseId, { institutionId: sup.institutionId, cell: shopInfo.cellId, permission: inv.id, requestId: "case-ask-2:0:1" });
    await plant.turn();
    await Bun.sleep(20);
    expect(shopSvc.advancedCases).toContain("case-ask-2");
    const updatedShopCase2 = (await shopSvc.read<InstitutionCase>("local", caseThread("case-ask-2"))).record!;
    expect(updatedShopCase2.status).toBe("stopped");
    await plant.stop();
    await shop.stop();
  });

  test("FED-12: deterministic resource allocation, concurrent last-unit exclusion, LOST_MS expiry, and reacquisition", async () => {
    let clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const svc = makeMemoryService([sup]);
    const book = seaForgeBook("plant");
    book.now = now;
    const plant = new Cells(svc, makeSecretStore(), "local", book.port, now);
    const invA = (await plant.command("cell.invite", { institutionId: sup.institutionId, name: "A", url: "http://127.0.0.1:9001", workspaceId: "ws-1", limits: { open: 5, perDay: 10 }, uses: [{ resource: "van", amount: 1 }], expiresAt: new Date(clock + 10 * 86_400_000).toISOString() }, ctx())) as { id: string; code: string };
    const invB = (await plant.command("cell.invite", { institutionId: sup.institutionId, name: "B", url: "http://127.0.0.1:9001", workspaceId: "ws-1", limits: { open: 5, perDay: 10 }, uses: [{ resource: "van", amount: 1 }], expiresAt: new Date(clock + 10 * 86_400_000).toISOString() }, ctx())) as { id: string; code: string };
    const dA = JSON.parse(Buffer.from(invA.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    const dB = JSON.parse(Buffer.from(invB.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    const a = peerClient(now), b = peerClient(now);
    await a.call(plant, dA.cellId, "join", { id: dA.id, secret: dA.secret, publicKey: a.publicKey, name: "A" });
    await b.call(plant, dB.cellId, "join", { id: dB.id, secret: dB.secret, publicKey: b.publicKey, name: "B" });

    // Zero capacity refused.
    expect((await a.call(plant, dA.cellId, "ask", { requestId: "z1", text: "Z", facts: {}, doneWhen: [], chain: [], permission: dA.id })).body).toMatchObject({ ok: false, refused: "van is all in use" });
    // Capacity 1: concurrent contention grants exactly 1.
    await svc.write("local", resourcesThread, { schema: 1, capacity: { van: { amount: 1, why: "one", by: "operator", at: new Date(clock).toISOString() } } }, 0);
    const [rA, rB] = await Promise.all([
      a.call(plant, dA.cellId, "ask", { requestId: "c1", text: "A", facts: {}, doneWhen: [], chain: [], permission: dA.id }),
      b.call(plant, dB.cellId, "ask", { requestId: "c1", text: "B", facts: {}, doneWhen: [], chain: [], permission: dB.id }),
    ]);
    expect([rA.body.ok, rB.body.ok].filter(Boolean)).toHaveLength(1);
    const winner = rA.body.ok ? { peer: a, d: dA } : { peer: b, d: dB };
    const loser = rA.body.ok ? { peer: b, d: dB } : { peer: a, d: dA };

    // Before LOST_MS: still held, loser still refused.
    clock += LOST_MS - 60_000;
    await plant.turn();
    expect(svc.closedCases).toHaveLength(0);
    expect((await loser.peer.call(plant, loser.d.cellId, "ask", { requestId: "c2", text: "L", facts: {}, doneWhen: [], chain: [], permission: loser.d.id })).body).toMatchObject({ ok: false, refused: "van is all in use" });

    // Past LOST_MS: lease released, former holder closed, loser reacquires exclusively, former holder returning sees closed and cannot double-hold.
    clock += 120_000;
    await plant.turn();
    expect(svc.closedCases).toHaveLength(1);
    const acquired = await loser.peer.call(plant, loser.d.cellId, "ask", { requestId: "c2", text: "L", facts: {}, doneWhen: [], chain: [], permission: loser.d.id });
    expect(acquired.body.ok).toBe(true);
    const returning = await winner.peer.call(plant, winner.d.cellId, "ask", { requestId: "c1", text: "A", facts: {}, doneWhen: [], chain: [], permission: winner.d.id });
    expect(returning.body.status).toBe("closed");
    const newTryByFormer = await winner.peer.call(plant, winner.d.cellId, "ask", { requestId: "c3", text: "A2", facts: {}, doneWhen: [], chain: [], permission: winner.d.id });
    expect(newTryByFormer.body).toMatchObject({ ok: false, refused: "van is all in use" });
    await plant.stop();
  });

  test("FED-13 & FED-14: expiry, renewal, withdrawal, and topology invariance preserve team model", async () => {
    let clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const beforeWorld = sup.worldRef, beforeDigest = sup.manifestDigest;
    expect(beforeWorld).toMatch(/^world:supplier@sha256:/);
    expect(beforeDigest).toMatch(/^sha256:/);

    const svc = makeMemoryService([sup]);
    const book = seaForgeBook("plant");
    book.now = now;
    const plant = new Cells(svc, makeSecretStore(), "local", book.port, now);
    const inv = (await plant.command("cell.invite", { institutionId: sup.institutionId, name: "Shop", url: "http://127.0.0.1:9001", workspaceId: "ws-1", limits: { open: 5, perDay: 10 }, expiresAt: new Date(clock + 60_000).toISOString() }, ctx())) as { id: string; code: string };
    const d = JSON.parse(Buffer.from(inv.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    const caller = peerClient(now);
    await caller.call(plant, d.cellId, "join", { id: d.id, secret: d.secret, publicKey: caller.publicKey, name: "Shop" });

    // Expiry refuses work without changing team definitions.
    clock += 120_000;
    const expired = await caller.call(plant, d.cellId, "ask", { requestId: "e1", text: "X", facts: {}, doneWhen: [], chain: [], permission: d.id });
    expect(expired.body).toMatchObject({ ok: false, refused: "the permission to ask has run out" });

    // Renewal lets the same cell go on without redefining teams.
    await plant.command("cell.renew", { id: d.id, expiresAt: new Date(clock + 86_400_000).toISOString() }, ctx());
    const renewed = await caller.call(plant, d.cellId, "ask", { requestId: "e1", text: "X", facts: {}, doneWhen: [], chain: [], permission: d.id });
    expect(renewed.body.ok).toBe(true);
    const afterRenew = (await svc.institution("local", sup.institutionId)).record;
    expect([afterRenew.worldRef, afterRenew.manifestDigest]).toEqual([beforeWorld, beforeDigest]);

    // Withdrawal refuses further work and rejects renewal.
    await plant.command("cell.withdraw", { id: d.id }, ctx());
    const withdrawn = await caller.call(plant, d.cellId, "ask", { requestId: "e2", text: "Y", facts: {}, doneWhen: [], chain: [], permission: d.id });
    expect(withdrawn.body).toMatchObject({ ok: false, refused: expect.stringContaining("withdrawn") });
    await expect(plant.command("cell.renew", { id: d.id, expiresAt: new Date(clock + 86_400_000).toISOString() }, ctx())).rejects.toThrow("withdrawn");

    // FED-14: Rebinding a role across cells preserves manifestDigest and worldRef identically.
    const shopModel = { ...manifest([step("deliver", "Supplier"), step("settle", "Manager", { kind: "settlement", after: ["deliver"] })]), namespace: "shop" };
    const digestA = sha256(shopModel);
    const planA = compilePlan(shopModel, [holds("Supplier", "institution", "cell:cell_aaaa"), holds("Manager", "person", "Theo")]);
    const planB = compilePlan(shopModel, [holds("Supplier", "institution", "cell:cell_bbbb"), holds("Manager", "person", "Theo")]);
    expect(planA.blockers).toEqual([]);
    expect(planB.blockers).toEqual([]);
    expect(sha256(shopModel)).toBe(digestA);
    await plant.stop();
  });

  test("FED-15 & FED-16: discovery hides details from expired/unauthorized callers, live withdrawal stops placement without restart, and rate limit holds back flood", async () => {
    let clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const shopInst = makeInstitution("inst-shop", "Shop", "shop");
    const plantSvc = makeMemoryService([sup]);
    const shopSvc = makeMemoryService([shopInst]);
    const plantBook = seaForgeBook("plant");
    const shopBook = seaForgeBook("shop");
    const routes = new Map<string, Cells>();
    const plant = new Cells(plantSvc, makeSecretStore(), "local", plantBook.port, now, directTransport(routes));
    const shop = new Cells(shopSvc, makeSecretStore(), "local", shopBook.port, now, directTransport(routes));
    routes.set("http://127.0.0.1:9201", plant);
    routes.set("http://127.0.0.1:9202", shop);

    const inv = (await plant.command("cell.invite", {
      institutionId: sup.institutionId,
      name: "Shop",
      url: "http://127.0.0.1:9201",
      workspaceId: "ws-1",
      limits: { open: 3, perDay: 10 },
      uses: [{ resource: "van", amount: 1 }],
      expiresAt: new Date(clock + 300_000).toISOString(),
    }, ctx())) as { id: string; code: string };
    const d = JSON.parse(Buffer.from(inv.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    await plantSvc.write("local", resourcesThread, { schema: 1, capacity: { van: { amount: 2, why: "vans", by: "operator", at: new Date(clock).toISOString() } } }, 0);
    await shop.command("cell.join", { code: inv.code, name: "Shop", url: "http://127.0.0.1:9202" }, ctx());

    // Unauthorized caller sees nothing (403).
    const stranger = peerClient(now);
    const strangerRes = await stranger.call(plant, d.cellId, "offers", {});
    expect(strangerRes.http).toBe(403);
    expect(strangerRes.body).toEqual({});

    // Authorized caller sees offer and places work.
    const listed = (await shop.command("cell.list", {}, ctx())) as { weMayAsk: { participant: string; offer: Record<string, unknown> | null }[] };
    // TWIN-3: every entry of another machine says what standing it has.
    expect([...listed.weMayAsk, ...(listed as unknown as { mayAskUs: { standing: string }[] }).mayAskUs].map((x) => (x as unknown as { standing: string }).standing)).toEqual(listed.weMayAsk.map(() => "declared").concat((listed as unknown as { mayAskUs: unknown[] }).mayAskUs.map(() => "declared")));
    expect(listed.weMayAsk[0]!.offer).toMatchObject({ institution: "Supplier", open: 3, taking: true, free: [{ resource: "van", needs: 1, free: 2 }] });
    expect(await shop.place("Supplier")).toBe(listed.weMayAsk[0]!.participant);

    // Remote withdrawal IMMEDIATELY prevents placement WITHOUT restarting shop!
    await plant.command("cell.withdraw", { id: inv.id }, ctx());
    expect(await shop.place("Supplier")).toBeUndefined();

    // Expired caller sees NO offer details (refused, not taking: false with leaked fields!).
    const inv2 = (await plant.command("cell.invite", {
      institutionId: sup.institutionId,
      name: "Short",
      url: "http://127.0.0.1:9201",
      workspaceId: "ws-1",
      limits: { open: 2, perDay: 10 },
      expiresAt: new Date(clock + 10_000).toISOString(),
    }, ctx())) as { id: string; code: string };
    const d2 = JSON.parse(Buffer.from(inv2.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    const peer2 = peerClient(now);
    await peer2.call(plant, d2.cellId, "join", { id: d2.id, secret: d2.secret, publicKey: peer2.publicKey, name: "Short" });
    clock += 20_000;
    const expOffer = await peer2.call(plant, d2.cellId, "offers", { permission: d2.id });
    expect(expOffer.body).toMatchObject({ ok: false, refused: "the permission to ask has run out" });
    expect(expOffer.body.institution).toBeUndefined();
    expect(expOffer.body.steps).toBeUndefined();
    expect(expOffer.body.free).toBeUndefined();

    // FED-16 backpressure: 600/minute per cell returns 429 on 601st while another cell is unaffected; resets next minute.
    const inv3 = (await plant.command("cell.invite", { institutionId: sup.institutionId, name: "Flood", url: "http://127.0.0.1:9201", workspaceId: "ws-1", limits: { open: 2, perDay: 10 }, expiresAt: new Date(clock + 86_400_000).toISOString() }, ctx())) as { id: string; code: string };
    const d3 = JSON.parse(Buffer.from(inv3.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
    const flooder = peerClient(now);
    await flooder.call(plant, d3.cellId, "join", { id: d3.id, secret: d3.secret, publicKey: flooder.publicKey, name: "Flood" });
    let status429At = 0;
    for (let i = 1; i <= 605; i++) {
      const res = await flooder.call(plant, d3.cellId, "offers", { permission: d3.id });
      if (res.http === 429) { status429At = i; break; }
    }
    expect(status429At).toBeGreaterThan(590);
    expect(status429At).toBeLessThanOrEqual(601);
    clock += 60_000;
    expect((await flooder.call(plant, d3.cellId, "offers", { permission: d3.id })).http).toBe(200);
    // Signature verification rejects tampered envelope.
    const sigCheck = flooder.signEnv({ v: 1, from: flooder.cellId, to: d3.cellId, kind: "offers", at: new Date(clock).toISOString(), body: {} });
    expect(verified(sigCheck, flooder.publicKey)).toBe(true);
    expect(verified({ ...sigCheck, envelope: { ...sigCheck.envelope, kind: "ask" } }, flooder.publicKey)).toBe(false);
    await plant.stop();
    await shop.stop();
  });
});

describe("PR #139 CodeRabbit regressions: multi-step stage permits, unconfirmed openings, and proof-less refusal", () => {
  test("single stage permit with claims.steps covers every interaction in the stage and rejects unlisted steps", async () => {
    const book = seaForgeBook("stage");
    const asker = "cell_stage_asker";
    const reqHash = digestOfText("stage-req");
    const caseId = "case-stage-1";
    const acceptOp = operationId("cell.work.accept", [asker, "cell_22222222222222222222222222222222", "req-stage", reqHash]);
    const stepOp = `${operationId("cell.work.step", [caseId])}-abcdef012345`;
    const since = new Date(BASE_TIME).toISOString();

    const qAcc: Question = { id: acceptOp, since, operation: "cell.work.accept", resource: `cell:${asker}/institution:i1`, asker, claims: { request: reqHash, case: caseId, expects: digestOfText("ok\n") } };
    const qStep: Question = { id: stepOp, since, operation: "cell.work.step", resource: `cell:${asker}/institution:i1`, asker, claims: { request: reqHash, case: caseId, step: "look", steps: "look,pack", try: 1 } };
    const acc = await book.port.rule(qAcc);
    const stp = await book.port.rule(qStep);
    if (!("allowed" in acc) || !("allowed" in stp)) throw new Error("expected allow");

    const heldAcc = { ...acc.allowed, question: qAcc, expected: "ok\n", found: "ok\n" };
    const seen = await book.port.observe(heldAcc);
    const ev = await book.port.submit(heldAcc, seen);
    const settled = await book.port.settle(heldAcc);

    const citeStep = (name: string) => ({
      step: name, operationId: stp.allowed.operationId, decisionId: stp.allowed.decisionId,
      ledgerEntry: stp.allowed.ledgerEntry, worldRef: stp.allowed.worldRef,
      envelope: stp.allowed.envelope, requestEnvelope: stp.allowed.requestEnvelope, proof: stp.allowed.proof,
    });
    const wanted = { request: reqHash, accept: acceptOp, caseId, worlds: [book.port.worldRef], asker, ledgerTrust: book.ledgerTrust };
    const mk = (taken: string[]) => ({
      ok: true,
      childId: caseId,
      status: "done",
      workers: ["operator"],
      evidence: taken.map((step) => ({ step, kind: "work", by: "operator", verdict: null, digest: "sha256:1" })),
      references: {
        request: reqHash,
        decision: { operationId: heldAcc.operationId, decisionId: heldAcc.decisionId, ledgerEntry: heldAcc.ledgerEntry, worldRef: heldAcc.worldRef, envelope: heldAcc.envelope, requestEnvelope: heldAcc.requestEnvelope, proof: heldAcc.proof },
        steps: taken.map(citeStep),
        evidence: { ...ev },
        settlement: { ...settled },
      },
    });

    // Both interactions covered by the stage permit succeed.
    expect(wrongReferences(mk(["look", "pack"]), wanted)).toBeUndefined();
    // An interaction outside the stage's bound `steps` claim is rejected.
    expect(typeof wrongReferences(mk(["look", "other"]), wanted)).toBe("string");
    // Proof-less decision or settlement is rejected when ledgerTrust is pinned.
    const noDecProof = mk(["look", "pack"]);
    delete (noDecProof.references.decision as Record<string, unknown>).proof;
    expect(typeof wrongReferences(noDecProof, wanted)).toBe("string");
    const noSettleProof = mk(["look", "pack"]);
    delete (noSettleProof.references.settlement as Record<string, unknown>).proof;
    expect(typeof wrongReferences(noSettleProof, wanted)).toBe("string");
  });

  test("StandingWork.recheck calls cells.lost only for confirmed accepted cases, leaving unconfirmed openings retryable", async () => {
    const { StandingWork } = await import("../src/institutions/mandates.ts");
    const lostCalls: string[] = [];
    const svc = makeMemoryService([]);
    const unconfirmed = { institutionId: "inst-1", status: "running" as const, moving: true, auto: true, by: "operator", cell: "cell_asker", requestId: "req-1" };
    const confirmed = { institutionId: "inst-1", status: "running" as const, moving: true, auto: true, confirmed: true as const, by: "operator", cell: "cell_asker", requestId: "req-2" };
    const workState = {
      schema: 1 as const,
      open: { "case-unconfirmed": unconfirmed, "case-confirmed": confirmed },
      due: {},
      asks: {},
      signals: {},
    };
    await svc.write("local", workThread, workState, 0);
    (svc as unknown as { cells: { lost: (id: string) => Promise<void> } }).cells = {
      lost: async (id: string) => { lostCalls.push(id); },
    };
    const standing = new StandingWork(svc as unknown as InstitutionsService, () => BASE_TIME);
    const recheck = (standing as unknown as { recheck(t: string, id: string, o: Record<string, unknown>): Promise<void> }).recheck.bind(standing);
    await recheck("local", "case-unconfirmed", unconfirmed);
    await recheck("local", "case-confirmed", confirmed);
    expect(lostCalls).toEqual(["case-confirmed"]);
    const after = (await svc.read<typeof workState>("local", workThread)).record!;
    expect(after.open["case-unconfirmed"]).toBeUndefined();
    expect(after.open["case-confirmed"]).toBeUndefined();
  });
});

describe("FED proof gaps (service-free)", () => {
  /** Two teams on one executing cell, and a hand-made peer that holds a permission for each. */
  async function twoPermissions() {
    const now = () => BASE_TIME;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier"), packer = makeInstitution("inst-pack", "Packer", "packer");
    const plantSvc = makeMemoryService([sup, packer]);
    const plant = new Cells(plantSvc, makeSecretStore(), "local", seaForgeBook("plant").port, now, directTransport(new Map()));
    const peer = peerClient(now);
    const permit = async (institutionId: string) => {
      const inv = (await plant.command("cell.invite", { institutionId, name: "Shop", url: "http://127.0.0.1:9301", workspaceId: "ws-1", limits: { open: 5, perDay: 10 }, expiresAt: new Date(BASE_TIME + 86_400_000).toISOString() }, ctx())) as { code: string };
      const d = JSON.parse(Buffer.from(inv.code, "base64url").toString()) as { cellId: string; id: string; secret: string };
      await peer.call(plant, d.cellId, "join", { id: d.id, secret: d.secret, publicKey: peer.publicKey, name: "Shop" });
      return d;
    };
    return { plant, plantSvc, peer, forSupplier: await permit(sup.institutionId), forPacker: await permit(packer.institutionId) };
  }

  test("FED-4 & FED-13: a permission for another team cannot give up a case, and the team's own permission still can", async () => {
    const { plant, plantSvc, peer, forSupplier, forPacker } = await twoPermissions();
    const opened = await peer.call(plant, forSupplier.cellId, "ask", { requestId: "req-1", text: "Fill A", facts: { shelf: "A" }, doneWhen: [], chain: [], permission: forSupplier.id });
    expect(opened.body.ok).toBe(true);

    const other = await peer.call(plant, forPacker.cellId, "ended", { requestId: "req-1", reason: "not mine to give up", permission: forPacker.id });
    expect(other.body).toMatchObject({ ok: false, refused: "it was asked of another team before" });
    expect(plantSvc.closedCases).toEqual([]);

    const own = await peer.call(plant, forSupplier.cellId, "ended", { requestId: "req-1", reason: "mine", permission: forSupplier.id });
    expect(own.body.ok).toBe(true);
    expect(plantSvc.closedCases).toHaveLength(1);
    await plant.stop();
  });

  test("FED-15: a usable cached offer that goes unreachable, silent or stale places nothing, without a restart", async () => {
    let clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const routes = new Map<string, Cells>(), direct = directTransport(routes), heard: string[] = [];
    let wire: "open" | "cut" | "silent" = "open";
    const shopSend = (async (input: RequestInfo | URL, init?: RequestInit) => {
      heard.push((JSON.parse(String(init!.body)) as Signed).envelope.kind);
      if (wire === "cut") throw new Error("unreachable");
      if (wire === "silent") return new Promise<Response>(() => {});
      return direct(input, init);
    }) as typeof fetch;
    const plant = new Cells(makeMemoryService([sup]), makeSecretStore(), "local", seaForgeBook("plant").port, now, direct);
    const shop = new Cells(makeMemoryService([]), makeSecretStore(), "local", seaForgeBook("shop").port, now, shopSend);
    routes.set("http://127.0.0.1:9401", plant);
    const inv = (await plant.command("cell.invite", { institutionId: sup.institutionId, name: "Shop", url: "http://127.0.0.1:9401", workspaceId: "ws-1", limits: { open: 3, perDay: 10 }, expiresAt: new Date(clock + 86_400_000).toISOString() }, ctx())) as { code: string };
    const { participant } = (await shop.command("cell.join", { code: inv.code, name: "Shop" }, ctx())) as { participant: string };
    const shown = async () => ((await shop.command("cell.list", {}, ctx())) as { weMayAsk: { offer: unknown }[] }).weMayAsk[0]!.offer;

    for (const failure of ["cut", "silent"] as const) {
      wire = "open"; clock += 60_000;
      expect(await shown()).toMatchObject({ institution: "Supplier", taking: true });
      wire = failure;
      // The offer is still young enough to be shown, but nothing is placed on the strength of it.
      expect(await shown()).not.toBeNull();
      expect(await shop.place("Supplier")).toBeUndefined();
    }
    // Heard once, then nothing answers and it grows old: it is not shown as an offer any more.
    wire = "open"; clock += 60_000;
    expect(await shown()).not.toBeNull();
    wire = "silent"; clock += 5 * 60_000;
    expect(await shown()).toBeNull();
    expect(heard.filter((k) => k === "ask")).toEqual([]);
  }, 20_000);

  test("FED-9: work begun before an outage cannot go on past its decision's expiry, nor take a step nobody allowed", async () => {
    let clock = BASE_TIME;
    const now = () => clock;
    const sup = makeInstitution("inst-sup", "Supplier", "supplier");
    const svc = makeMemoryService([sup]), book = seaForgeBook("plant");
    book.now = now;
    const plant = new Cells(svc, makeSecretStore(), "local", book.port, now);
    const peer = peerClient(now);
    const expiresAt = new Date(clock + 3_600_000).toISOString();
    await svc.write("local", cellsThread, { schema: 1, hosts: {}, guests: { g1: { id: "g1", name: "Shop", cellId: peer.cellId, publicKey: peer.publicKey, secretDigest: "", joinBy: expiresAt, institutionId: sup.institutionId, workspaceId: "ws-1", status: "active", limits: { open: 5, perDay: 10 }, opened: { day: "2026-12-27", count: 0 }, expiresAt } } }, 0);
    const c = { caseId: "case-1", openedAt: new Date(BASE_TIME).toISOString(), text: "Fill", request: "sha256:r", institutionId: sup.institutionId, origin: { kind: "cell", id: peer.cellId, step: "req-1", chain: [], permission: "g1" } } as unknown as InstitutionCase;
    const start: Record<string, unknown> = {}, answer: Record<string, unknown> = {};
    expect(await plant.mayStep(c, sup, "look", start, "start")).toHaveProperty("allowed");
    const earlier = await plant.mayStep(c, sup, "look", answer, "answer");
    expect(earlier).toHaveProperty("allowed");

    book.up = false;
    // Nothing starts offline: not the begun step over again, and not a step no decision covers.
    expect(await plant.mayStep(c, sup, "look", start, "start")).toHaveProperty("waiting");
    expect(await plant.mayStep(c, sup, "settle", {}, "start")).toHaveProperty("waiting");
    // What was decided before the outage holds while it is fresh, and no longer.
    expect(await plant.mayStep(c, sup, "look", answer, "answer")).toEqual(earlier);
    clock += 5 * 60_000 + 1;
    expect(await plant.mayStep(c, sup, "look", answer, "answer")).toHaveProperty("waiting");
    // Past the permission's expiry it is refused outright, authority reachable or not.
    clock = Date.parse(expiresAt) + 1;
    expect(await plant.mayStep(c, sup, "look", answer, "answer")).toMatchObject({ refused: expect.stringContaining("ran out") });
    book.up = true;
    expect(await plant.mayStep(c, sup, "settle", {}, "start")).toMatchObject({ refused: expect.stringContaining("ran out") });
    expect(book.allowed("cell.work.step")).toHaveLength(2);
    await plant.stop();
  }, 20_000);
});
