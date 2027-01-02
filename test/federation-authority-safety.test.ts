import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "../src/canonicalJson.ts";
import { startServer } from "../src/server.ts";
import type { WorkAuthority } from "../src/institutions/authority.ts";
import { changeDigest, type Change } from "../src/institutions/changes.ts";
import { isAuthorizedDecider } from "../src/institutions/conflicts.ts";
import { Cells } from "../src/institutions/cells.ts";
import type { SecretStore } from "../src/secrets.ts";
import { handmade, host, line, tick, until } from "./cell-helpers.ts";
import { seaForgeBook } from "./support/seaForgeBook.ts";
import { go, loop, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { withExpertApp } from "./expert-helpers.ts";

const memSecrets = (): SecretStore => {
  const m = new Map<string, string>();
  return {
    get: async (k) => m.get(k),
    put: async (k, v) => { m.set(k, v); },
    delete: async (k) => { m.delete(k); },
  };
};

test("ARCH-3: startServer rejects workAuthority override when governance is off or NODE_ENV is production", async () => {
  const home = mkdtempSync(join(tmpdir(), "arch3-guard-"));
  const prevGov = process.env.COGNATE_GOVERNANCE;
  const prevEnv = process.env.NODE_ENV;
  const fakeAuth = seaForgeBook("fake").port as WorkAuthority;
  try {
    process.env.COGNATE_GOVERNANCE = "off";
    await expect(startServer({ home, port: 0, workAuthority: fakeAuth, devAuth: true })).rejects.toThrow(/workAuthority override/);

    delete process.env.COGNATE_GOVERNANCE;
    process.env.NODE_ENV = "production";
    await expect(startServer({ home, port: 0, workAuthority: fakeAuth, devAuth: true })).rejects.toThrow(/workAuthority override/);
  } finally {
    if (prevGov === undefined) delete process.env.COGNATE_GOVERNANCE; else process.env.COGNATE_GOVERNANCE = prevGov;
    if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    rmSync(home, { recursive: true, force: true });
  }
});

test("BUR-2: isAuthorizedDecider binds holder and actorId, and duplicate-title institution cannot approve via change.answer", async () => {
  const decider = { institution: "Ops Team", institutionId: "inst-a", role: "Lead", holder: "Alice", actorId: "alice" };
  expect(isAuthorizedDecider(decider, [{ role: "Lead", substrate: "person", participant: "Alice", actorId: "alice", instructions: "", reason: "" }], "alice")).toBe(true);
  expect(isAuthorizedDecider(decider, [{ role: "Lead", substrate: "person", participant: "Bob", actorId: "alice", instructions: "", reason: "" }], "alice")).toBe(false);
  expect(isAuthorizedDecider(decider, [{ role: "Lead", substrate: "person", participant: "Alice", actorId: "bob", instructions: "", reason: "" }], "bob")).toBe(false);

  // Two distinct active institutions with the exact same title and same role held by different people.
  await withExpertApp(quiet, async (app) => {
    const teamA = await start(app, "Ops Team", office("ops-a"), [
      { role: "Clerk", substrate: "program", participant: "facts.present", instructions: "shelf", reason: "" },
      { role: "Manager", substrate: "person", participant: "Alice", actorId: "alice", instructions: "", reason: "" },
    ] as never);
    const teamB = await start(app, "Ops Team", office("ops-b"), [
      { role: "Clerk", substrate: "program", participant: "facts.present", instructions: "shelf", reason: "" },
      { role: "Manager", substrate: "person", participant: "Bob", actorId: "bob", instructions: "", reason: "" },
    ] as never);
    expect(teamA).not.toBe(teamB);
    const { institutions } = loop(app);
    const instA = (await institutions.institution("local", teamA)).record;
    const changeId = "chg-bur2-dup";
    const dupChange: Change = {
      schema: 1,
      id: changeId,
      kind: "duty.new",
      by: { institution: teamA, title: instA.title, case: null, step: null, holder: "Alice" },
      target: { id: teamA, title: instA.title },
      reason: "test",
      shows: "test",
      evidence: [],
      answers: null,
      digest: "",
      status: "waiting",
      outcome: "change",
      because: "test",
      decidedBy: { institution: "Ops Team", institutionId: teamA, role: "Manager", holder: "Alice", actorId: "alice" },
      at: new Date().toISOString(),
    };
    const dupDigest = changeDigest(dupChange);
    dupChange.digest = dupDigest;
    await institutions.write("local", `institutions:change:${changeId}`, dupChange, 0);
    // Bob (Manager of the OTHER "Ops Team") must be refused on both direct changes.answer and RPC change.answer.
    await expect(
      institutions.standing.changes.answer("local", changeId, "decline", "no", { actor: { id: "bob", kind: "human" }, tenant: "local" } as never),
    ).rejects.toThrow(/Only .* may answer/);
    await expect(
      institutions.standing.changes.answerCall(
        { changeId, choice: "decline", expectedDigest: dupDigest },
        { actor: { id: "bob", kind: "user" }, tenant: "local" } as never,
      ),
    ).rejects.toThrow(/Only .* may answer/);
    // Alice (Manager of teamA) succeeds via change.answer handler.
    const ok = await institutions.standing.changes.answerCall(
      { changeId, choice: "decline", expectedDigest: dupDigest },
      { actor: { id: "alice", kind: "user" }, tenant: "local" } as never,
    ) as Any;
    expect(ok.status).toBe("declined");
  });
});

test("FED-4: repeated same-resource claims and conflicting claims/uses are refused, and originClaims caps onward scope", async () => {
  await host(async ({ invite }) => {
    const inv = await invite({ limits: { open: 4, perDay: 10 }, uses: [{ resource: "gpu", amount: 3 }] });
    const peer = await handmade("caller").join(inv.code);
    expect(peer.joined.ok).toBe(true);

    const repeated = await peer.ask("req-dup", {
      claims: [{ resource: "gpu", amount: 2 }, { resource: "gpu", amount: 2 }],
    });
    expect(repeated.ok).toBe(false);
    expect(String(repeated.refused)).toContain("does not allow 4 of gpu");

    const conflicting = await peer.ask("req-conflict", {
      claims: [{ resource: "gpu", amount: 1 }],
      uses: [{ resource: "gpu", amount: 2 }],
    });
    expect(conflicting.ok).toBe(false);
    expect(String(conflicting.refused)).toContain("conflicting");

    const widened = await peer.ask("req-widen", {
      originClaims: [{ resource: "gpu", amount: 1 }],
      claims: [{ resource: "gpu", amount: 2 }],
    });
    expect(widened.ok).toBe(false);
    expect(String(widened.refused)).toContain("does not allow 2 of gpu");
  });
});

test("FED-4: 3-cell onward remote handoff carries originClaims and caps effective claims on Cell C", async () => {
  const bookA = seaForgeBook("cell-a");
  const bookB = seaForgeBook("cell-b");
  const bookC = seaForgeBook("cell-c");
  const day = 86_400_000;
  const shopModel = manifest([step("deliver", "Supplier"), step("check", "Manager", { kind: "review", reviews: "deliver", after: ["deliver"] })], { namespace: "shop3" });
  const relayModel = manifest([step("forward", "Next")], { namespace: "relay3" });

  await withExpertApp(quiet, (cellC) => withExpertApp(quiet, (cellB) => withExpertApp(quiet, async (cellA) => {
    const wireB = line(cellB.app.cellPort!);
    const wireC = line(cellC.app.cellPort!);
    try {
      await go(cellB, "resource.set", { resource: "gpu", amount: 5, why: "Cell B capacity" });
      await go(cellC, "resource.set", { resource: "gpu", amount: 5, why: "Cell C capacity" });
      const leaf = await start(cellC, "Leaf", office("leaf"), officeHeld);
      const invBC = await go(cellC, "cell.invite", {
        institutionId: leaf, name: "RelayB", url: wireC.url, workspaceId: cellC.workspaceId,
        limits: { open: 3, perDay: 10 }, uses: [{ resource: "gpu", amount: 3 }],
        expiresAt: new Date(Date.now() + day).toISOString(),
      });
      const joinedBC = await go(cellB, "cell.join", { code: invBC.code, name: "CellB" });
      const relay = await start(cellB, "Relay", relayModel, [holds("Next", "institution", joinedBC.participant)]);

      const invAB = await go(cellB, "cell.invite", {
        institutionId: relay, name: "OriginA", url: wireB.url, workspaceId: cellB.workspaceId,
        limits: { open: 3, perDay: 10 }, uses: [{ resource: "gpu", amount: 1 }],
        expiresAt: new Date(Date.now() + day).toISOString(),
      });
      const joinedAB = await go(cellA, "cell.join", { code: invAB.code, name: "CellA" });
      const origin = await start(cellA, "Origin", shopModel, [holds("Supplier", "institution", joinedAB.participant), holds("Manager", "person", "Theo")]);

      await go(cellA, "institution.open_case", { institutionId: origin, facts: { shelf: "Z" }, text: "Three-hop gpu work" });
      const turn = async () => {
        for (let i = 0; i < 3; i++) { await tick(cellA); await tick(cellB); await Bun.sleep(40); }
        await tick(cellC);
      };
      await until(async () => ((await go(cellC, "institution.read", { institutionId: leaf })).cases as Any[]).length === 1, turn);
      const leafCase = ((await go(cellC, "institution.read", { institutionId: leaf })).cases as Any[])[0]!;
      const stored = (await loop(cellC).institutions.read<Any>("local", `institutions:case:${leafCase.caseId}`)).record;
      // What was handed on stays capped at 1; what it takes up at C is the 3 that C's own permission says.
      expect(stored?.origin.claims).toEqual([{ resource: "gpu", amount: 1 }]);
      expect(stored?.claims).toEqual([{ resource: "gpu", amount: 3 }]);
    } finally {
      await wireB.stop();
      await wireC.stop();
    }
  }, { cellPort: 0, workAuthority: bookA.port }), { cellPort: 0, workAuthority: bookB.port }), { cellPort: 0, workAuthority: bookC.port });
}, 30_000);

test("FED-5: delayed allow from waiting turn cannot authorize unstarted step after revocation", async () => {
  await withExpertApp(quiet, async (app) => {
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const fakePort: WorkAuthority = {
      worldRef: "world:test@sha256:" + "a".repeat(64),
      async rule(q) {
        calls++;
        if (calls === 1) {
          await firstGate;
          return { allowed: { operationId: q.id, decisionId: "d1", ledgerEntry: "01ARZ3NDEKTSV4RRFFQ69G5FAV", worldRef: this.worldRef, at: new Date().toISOString() } };
        }
        return { refused: "revoked" };
      },
      async standing() { return "pending"; },
      async resolve() {},
      async observe() { return {} as never; },
      async submit() { return {} as never; },
      async recheck() { return []; },
      async settle() { return { status: "settled" } as never; },
    };
    const { institutions } = loop(app);
    const cells = new Cells(institutions, memSecrets(), "local", fakePort);
    const raw = await institutions.read<Record<string, unknown>>("local", "institutions:cells");
    await institutions.write("local", "institutions:cells", {
      schema: 1,
      guests: {
        g1: {
          id: "g1", name: "Peer", cellId: "cell_peer", publicKey: "k", secretDigest: "s",
          joinBy: new Date(Date.now() + 86_400_000).toISOString(), institutionId: "inst-1",
          workspaceId: app.workspaceId, limits: { open: 2, perDay: 5 },
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "operator",
          status: "active", opened: { day: "2026-12-30", count: 0 },
        },
      },
      hosts: {},
    }, raw.version);

    const slot: Record<string, unknown> = {};
    const c = { caseId: "case-fed5", institutionId: "inst-1", text: "t", openedAt: new Date().toISOString(), request: "r1", origin: { kind: "cell", id: "cell_peer", step: "s1", chain: [], permission: "g1" } } as never;
    const inst = { institutionId: "inst-1", title: "T", revision: 1, worldRef: fakePort.worldRef } as never;

    const first = await cells.mayStep(c, inst, "step1", slot, "start");
    expect("waiting" in first).toBe(true);
    releaseFirst();
    await Bun.sleep(20);
    const second = await cells.mayStep(c, inst, "step1", slot, "start");
    expect("refused" in second).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

test("FED-11: unacknowledged ended notification is retained past 7 days while offline and delivered once peer returns", async () => {
  await withExpertApp(quiet, async (app) => {
    const { institutions } = loop(app);
    const peer = handmade("peer");
    let online = false;
    let delivered = 0;
    const server = peer.serve((kind) => {
      if (!online) return null;
      if (kind === "ended") delivered++;
      return { ok: true };
    });
    try {
      const code = server.code("inst-p");
      const meta = JSON.parse(Buffer.from(code, "base64url").toString()) as Any;
      let now = Date.parse("2026-12-01T00:00:00Z");
      const cells = new Cells(institutions, memSecrets(), "local", undefined, () => now);
      const raw = await institutions.read<Record<string, unknown>>("local", "institutions:cells");
      await institutions.write("local", "institutions:cells", {
        schema: 1,
        guests: {},
        hosts: {
          [meta.cellId]: {
            cellId: meta.cellId, name: "Peer", url: meta.url, publicKey: meta.publicKey,
            institution: "inst-p", worldRef: meta.worldRef,
            expiresAt: "2027-01-01T00:00:00Z", by: "operator", status: "active",
          },
        },
        owed: {
          "tell req-1": { tell: { host: meta.cellId, body: { requestId: "req-1", reason: "lost" } }, since: "2026-12-01T00:00:00Z" },
        },
      }, raw.version);

      now += 10 * 86_400_000;
      await cells.turn();
      await Bun.sleep(40);
      const afterTenDays = await institutions.read<{ owed?: Record<string, unknown> }>("local", "institutions:cells");
      expect(afterTenDays.record?.owed?.["tell req-1"]).toBeDefined();
      expect(delivered).toBe(0);

      online = true;
      now += 120_000;
      await cells.turn();
      await Bun.sleep(60);
      expect(delivered).toBe(1);
      const afterDelivery = await institutions.read<{ owed?: Record<string, unknown> }>("local", "institutions:cells");
      expect(afterDelivery.record?.owed?.["tell req-1"]).toBeUndefined();
    } finally {
      server.stop();
    }
  });
});

test("review fixes: actor-only rebind revokes former actor and empty claims cannot bypass guest.uses", async () => {
  expect(
    isAuthorizedDecider(
      { role: "Manager", holder: "Alice", institution: "Ops", institutionId: "inst-1", actorId: "old-alice" },
      [{ role: "Manager", substrate: "person", participant: "Alice", actorId: "new-alice", instructions: "", reason: "" }],
      "old-alice",
    ),
  ).toBe(false);
  expect(
    isAuthorizedDecider(
      { role: "Manager", holder: "Alice", institution: "Ops", institutionId: "inst-1", actorId: "old-alice" },
      [{ role: "Manager", substrate: "person", participant: "Alice", actorId: "new-alice", instructions: "", reason: "" }],
      "new-alice",
    ),
  ).toBe(false);

  // Empty claims: [] must not skip a guest's configured resource reservation.
  await host(async ({ plant, invite }) => {
    await go(plant, "resource.set", { resource: "gpu", amount: 0, why: "no capacity" });
    const inv = await invite({ limits: { open: 2, perDay: 5 }, uses: [{ resource: "gpu", amount: 1 }] });
    const peer = await handmade("empty-claims-peer").join(inv.code);
    expect(peer.joined.ok).toBe(true);
    const res = await peer.ask("empty-claims", { claims: [] });
    expect(res.ok).toBe(false);
    expect(String(res.refused)).toMatch(/gpu/i);
  });
}, 30_000);

test("review fixes: slow valid authority (1.8s > SOON_MS) completes and persisted approval poll is accepted", async () => {
  await withExpertApp(quiet, async (app) => {
    let calls = 0;
    let approvalState: "pending" | "approved" = "pending";
    const slowPort: WorkAuthority = {
      worldRef: "world:test@sha256:" + "b".repeat(64),
      async rule(q, approval) {
        calls++;
        if (approval) {
          return { allowed: { operationId: q.id, decisionId: "d-app", ledgerEntry: "01ARZ3NDEKTSV4RRFFQ69G5FAV", worldRef: this.worldRef, at: new Date().toISOString() } };
        }
        await Bun.sleep(1_800);
        return { allowed: { operationId: q.id, decisionId: "d-slow", ledgerEntry: "01ARZ3NDEKTSV4RRFFQ69G5FAW", worldRef: this.worldRef, at: new Date().toISOString() } };
      },
      async standing() { return approvalState; },
      async resolve() {},
      async observe() { return {} as never; },
      async submit() { return {} as never; },
      async recheck() { return []; },
      async settle() { return { status: "settled" } as never; },
    };
    const approvalPort: WorkAuthority = {
      worldRef: "world:test@sha256:" + "c".repeat(64),
      async rule(q, approval) {
        if (approval) {
          return { allowed: { operationId: q.id, decisionId: "d-wait-ok", ledgerEntry: "01ARZ3NDEKTSV4RRFFQ69G5FAX", worldRef: this.worldRef, at: new Date().toISOString() } };
        }
        return { approval: "ap-1", until: new Date(Date.now() + 60_000).toISOString() };
      },
      async standing() { return approvalState; },
      async resolve() {},
      async observe() { return {} as never; },
      async submit() { return {} as never; },
      async recheck() { return []; },
      async settle() { return { status: "settled" } as never; },
    };
    const { institutions } = loop(app);
    const cellsSlow = new Cells(institutions, memSecrets(), "local", slowPort);
    const raw = await institutions.read<Record<string, unknown>>("local", "institutions:cells");
    await institutions.write("local", "institutions:cells", {
      schema: 1,
      guests: {
        g1: {
          id: "g1", name: "Peer", cellId: "cell_peer", publicKey: "k", secretDigest: "s",
          joinBy: new Date(Date.now() + 86_400_000).toISOString(), institutionId: "inst-1",
          workspaceId: app.workspaceId, limits: { open: 2, perDay: 5 },
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "operator",
          status: "active", opened: { day: "2026-12-30", count: 0 },
        },
      },
      hosts: {},
    }, raw.version);
    const c = { caseId: "case-slow", institutionId: "inst-1", text: "t", openedAt: new Date().toISOString(), request: "r-s", origin: { kind: "cell", id: "cell_peer", step: "s1", chain: [], permission: "g1" } } as never;
    const inst = { institutionId: "inst-1", title: "T", revision: 1, worldRef: slowPort.worldRef } as never;
    const slowRes = await cellsSlow.mayStep(c, inst, "step1", {}, "start");
    expect("allowed" in slowRes).toBe(true);
    expect(calls).toBe(1);

    let now = Date.now();
    const cellsAppr = new Cells(institutions, memSecrets(), "local", approvalPort, () => now);
    const c2 = { caseId: "case-appr", institutionId: "inst-1", text: "t", openedAt: new Date(now).toISOString(), request: "r-a", origin: { kind: "cell", id: "cell_peer", step: "s1", chain: [], permission: "g1" } } as never;
    const slot2: Record<string, unknown> = {};
    const waitRes = await cellsAppr.mayStep(c2, inst, "step1", slot2, "start");
    expect("waiting" in waitRes).toBe(true);
    approvalState = "approved";
    now += 5_000;
    const okRes = await cellsAppr.mayStep(c2, inst, "step1", slot2, "start");
    expect("allowed" in okRes).toBe(true);
  });
}, 30_000);

test("follow-up review fixes: removed actorId fails closed, stale waiting change can be withdrawn, stale approval wait is forgotten, and multi-team host key wakes", async () => {
  // 1. Removed actorId must fail closed (never fall back to storedActor or participant).
  expect(
    isAuthorizedDecider(
      { role: "Manager", holder: "Alice", institution: "Ops", institutionId: "inst-1", actorId: "old-alice" },
      [{ role: "Manager", substrate: "person", participant: "Alice", instructions: "", reason: "" }],
      "old-alice",
    ),
  ).toBe(false);
  expect(
    isAuthorizedDecider(
      { role: "Manager", holder: "Alice", institution: "Ops", institutionId: "inst-1", actorId: "old-alice" },
      [{ role: "Manager", substrate: "person", participant: "Alice", instructions: "", reason: "" }],
      "Alice",
    ),
  ).toBe(false);
  // Legacy name-only binding (no actorId on either side) remains allowed.
  expect(
    isAuthorizedDecider(
      { role: "Manager", holder: "Alice", institution: "Ops", institutionId: "inst-1" },
      [{ role: "Manager", substrate: "person", participant: "Alice", instructions: "", reason: "" }],
      "alice",
    ),
  ).toBe(true);

  await withExpertApp(quiet, async (app) => {
    const l = loop(app);
    const { institutions } = l;

    // 2. Stale approval in leave() forgets the persisted wait so open-limit slots are not leaked.
    const stalePort: WorkAuthority = {
      worldRef: "world:test@sha256:" + "d".repeat(64),
      async rule(q, approval) {
        if (approval) {
          return {
            allowed: {
              operationId: q.id,
              decisionId: "d-old",
              ledgerEntry: "01ARZ3NDEKTSV4RRFFQ69G5FAY",
              worldRef: this.worldRef,
              at: "2020-01-01T00:00:00.000Z",
            },
          };
        }
        return { approval: "ap-stale", until: new Date(Date.now() + 60_000).toISOString() };
      },
      async standing() { return "approved"; },
      async resolve() {},
      async observe() { return {} as never; },
      async submit() { return {} as never; },
      async recheck() { return []; },
      async settle() { return { status: "settled" } as never; },
    };
    const cells = new Cells(institutions, memSecrets(), "local", stalePort);
    const raw = await institutions.read<Record<string, unknown>>("local", "institutions:cells");
    await institutions.write("local", "institutions:cells", {
      schema: 1,
      guests: {
        g1: {
          id: "g1", name: "Peer", cellId: "cell_peer", publicKey: "k", secretDigest: "s",
          joinBy: new Date(Date.now() + 86_400_000).toISOString(), institutionId: "inst-1",
          workspaceId: app.workspaceId, limits: { open: 1, perDay: 5 },
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "operator",
          status: "active", opened: { day: "2026-12-30", count: 0 },
        },
      },
      hosts: {
        "cell_peer/second": {
          id: "cell_peer/second", name: "Peer 2", cellId: "cell_peer", url: "http://127.0.0.1:9",
          permission: "second", publicKey: "k", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), status: "active",
        },
      },
      waits: {
        "wait-stale-1": {
          q: {
            id: "wait-stale-1", who: "inst-1", step: "accept", kind: "accept", worldRef: stalePort.worldRef,
            context: { caseId: null, institution: "inst-1", revision: 1, step: "accept", kind: "accept" },
          },
          approval: "ap-stale",
          until: new Date(Date.now() + 60_000).toISOString(),
          since: new Date().toISOString(),
          about: { kind: "accept", label: "Accept peer ask" },
        },
      },
      owed: {
        "tell multi-team": {
          tell: { host: "cell_peer/second", body: { requestId: "r-mt", reason: "lost" } },
          since: new Date().toISOString(),
        },
      },
    }, raw.version);

    const leaveRes = await (cells as unknown as {
      leave(asked: Record<string, unknown>, turn: number, about: Record<string, unknown>): Promise<Record<string, unknown>>;
    }).leave({
      id: "wait-stale-1", who: "inst-1", step: "accept", kind: "accept", worldRef: stalePort.worldRef,
      context: { caseId: null, institution: "inst-1", revision: 1, step: "accept", kind: "accept" },
    }, 1, { kind: "accept", label: "Accept peer ask" });
    expect(leaveRes).toEqual({ stale: true });
    const afterLeave = await institutions.read<{ waits?: Record<string, unknown> }>("local", "institutions:cells");
    expect(afterLeave.record?.waits?.["wait-stale-1"]).toBeUndefined();

    // 3. met() wakes backed-off jobs keyed by host entry <cellId>/second when guest g1 (same cellId) contacts us.
    const peer = handmade("multi-team-peer");
    let online = false;
    let delivered = 0;
    const server = peer.serve((kind) => {
      if (!online) return null;
      if (kind === "ended") delivered++;
      return { ok: true };
    });
    try {
      const code = server.code("inst-p2");
      const meta = JSON.parse(Buffer.from(code, "base64url").toString()) as Any;
      const hostKey = `${meta.cellId}/second`;
      let now = Date.parse("2026-12-01T00:00:00Z");
      const wakeCells = new Cells(institutions, memSecrets(), "local", undefined, () => now);
      const curRaw = await institutions.read<Record<string, unknown>>("local", "institutions:cells");
      await institutions.write("local", "institutions:cells", {
        schema: 1,
        guests: {
          gWake: {
            id: "gWake", name: "Peer", cellId: meta.cellId, publicKey: meta.publicKey, secretDigest: "s",
            joinBy: "2027-01-01T00:00:00Z", institutionId: "inst-1",
            workspaceId: app.workspaceId, limits: { open: 1, perDay: 5 },
            expiresAt: "2027-01-01T00:00:00Z", by: "operator",
            status: "active", opened: { day: "2026-12-01", count: 0 },
          },
        },
        hosts: {
          [hostKey]: {
            cellId: meta.cellId, name: "Peer 2", url: meta.url, publicKey: meta.publicKey,
            institution: "inst-p2", worldRef: meta.worldRef,
            expiresAt: "2027-01-01T00:00:00Z", by: "operator", status: "active",
          },
        },
        owed: {
          "tell multi-team": {
            tell: { host: hostKey, body: { requestId: "r-mt", reason: "lost" } },
            since: "2026-12-01T00:00:00Z",
          },
        },
      }, curRaw.version);

      // First turn fails and backs off the job.
      await wakeCells.turn();
      await Bun.sleep(40);
      expect(delivered).toBe(0);

      // Peer comes back and contacts us via met("gWake"); without advancing clock past backoff, next turn delivers.
      online = true;
      await (wakeCells as unknown as { met(id: string): Promise<unknown> }).met("gWake");
      await wakeCells.turn();
      await Bun.sleep(60);
      expect(delivered).toBe(1);
    } finally {
      server.stop();
    }

    // 4. Stale waiting change after actorId rebind refuses approve/decline and allows operator withdraw releasing suppression.
    const instId = await start(app, "Ops", office("ops"), [
      officeHeld[0]!,
      holds("Manager", "person", "Alice", "", "alice-old"),
    ]);
    const nowIso = new Date().toISOString();
    const changeId = "change-stale-decider-1";
    const change: Change = {
      schema: 1, id: changeId, kind: "resource.change",
      by: { institution: instId, title: "Ops", case: null, step: null, holder: "Ops" },
      target: { id: "gpu", title: "gpu" }, terms: { amount: 2 },
      reason: "Need room", shows: "capacity", evidence: [], answers: null, digest: "",
      at: nowIso, status: "waiting", outcome: "change", because: "Needs Manager",
      decidedBy: { institution: "Ops", institutionId: instId, role: "Manager", holder: "Alice", actorId: "alice-old" },
    };
    const staleDigest = changeDigest(change);
    change.digest = staleDigest;
    const chGot = await institutions.read("local", `institutions:change:${changeId}`);
    await institutions.write("local", `institutions:change:${changeId}`, change, chGot.version);
    const idsGot = await institutions.read<{ ids: string[] }>("local", "institutions:changes");
    await institutions.write("local", "institutions:changes", { ids: [...(idsGot.record?.ids ?? []), changeId] }, idsGot.version);

    const rev = (await go(app, "institution.read", { institutionId: instId })).institution.revision;
    await go(app, "institution.rebind", {
      institutionId: instId, expectedRevision: rev, role: "Manager",
      binding: holds("Manager", "person", "Alice", "", "alice-new"),
    });

    const asOld = { tenant: "local", actor: { id: "alice-old", kind: "user" as const } };
    const asNew = { tenant: "local", actor: { id: "alice-new", kind: "user" as const } };
    const asOp = { tenant: "local", actor: { id: "operator", kind: "user" as const } };
    await expect(institutions.command("change.answer", { changeId, expectedDigest: staleDigest, choice: "approve" }, asOld as never)).rejects.toThrow(/not authorized/);
    await expect(institutions.command("change.answer", { changeId, expectedDigest: staleDigest, choice: "approve" }, asNew as never)).rejects.toThrow(/not authorized/);
    await expect(institutions.command("change.answer", { changeId, expectedDigest: staleDigest, choice: "decline" }, asNew as never)).rejects.toThrow(/not authorized/);

    const withdrawn = await institutions.command("change.answer", { changeId, expectedDigest: staleDigest, choice: "withdraw", note: "Role holder actor changed" }, asOp as never);
    expect(withdrawn).toEqual({ changeId, status: "withdrawn" });
    const afterChange = await institutions.read<{ status: string }>("local", `institutions:change:${changeId}`);
    expect(afterChange.record?.status).toBe("withdrawn");
    const held = await institutions.read<{ id: string; how: string }>("local", `institutions:declined:${createHash("sha256").update(canonicalJson({ kind: "resource.change", target: "gpu", to: null, rest: { words: [] } })).digest("hex").slice(0, 40)}`);
    expect(held.record?.how).toBe("over");
  });
}, 30_000);

test("FED-4: a cell that writes a smaller amount still takes up what its permission says", async () => {
  await host(async ({ plant, invite }) => {
    await go(plant, "resource.set", { resource: "van", amount: 1, why: "One van" });
    const inv = await invite({ limits: { open: 4, perDay: 10 }, uses: [{ resource: "van", amount: 1 }] });
    const peer = await handmade("empty-origin-peer").join(inv.code);
    expect(peer.joined.ok).toBe(true);
    const first = await peer.ask("van-req-1", { originClaims: [{ resource: "van", amount: 0.000001 }] });
    expect(first.ok).toBe(true);
    const second = await peer.ask("van-req-2", { originClaims: [{ resource: "van", amount: 0.000001 }] });
    expect(second.ok).toBe(false);
    expect(String(second.refused)).toMatch(/van/i);
  });
}, 30_000);

test("VER-1-06: absent or empty originClaims never erase Cell C local guest.uses reservation", async () => {
  // Direct peer.ask with explicit originClaims: [] against guest.uses van:1, capacity 1.
  await host(async ({ plant, invite }) => {
    await go(plant, "resource.set", { resource: "van", amount: 1, why: "One van" });
    const inv = await invite({ limits: { open: 4, perDay: 10 }, uses: [{ resource: "van", amount: 1 }] });
    const peer = await handmade("empty-origin-peer").join(inv.code);
    expect(peer.joined.ok).toBe(true);
    const first = await peer.ask("van-req-1", { originClaims: [] });
    expect(first.ok).toBe(true);
    const second = await peer.ask("van-req-2", { originClaims: [] });
    expect(second.ok).toBe(false);
    expect(String(second.refused)).toMatch(/van/i);
  });

  // 3-cell handoff where Cell A -> Cell B carries NO upstream claims, and Cell C requires guest.uses van:1 (capacity 1).
  const bookA = seaForgeBook("ver106-a");
  const bookB = seaForgeBook("ver106-b");
  const bookC = seaForgeBook("ver106-c");
  const day = 86_400_000;
  const shopModel = manifest([step("deliver", "Supplier"), step("check", "Manager", { kind: "review", reviews: "deliver", after: ["deliver"] })], { namespace: "shop106" });
  const relayModel = manifest([step("forward", "Next")], { namespace: "relay106" });

  await withExpertApp(quiet, (cellC) => withExpertApp(quiet, (cellB) => withExpertApp(quiet, async (cellA) => {
    const wireB = line(cellB.app.cellPort!);
    const wireC = line(cellC.app.cellPort!);
    try {
      await go(cellC, "resource.set", { resource: "van", amount: 1, why: "Cell C single van" });
      const leaf = await start(cellC, "Leaf106", manifest([step("look", "Clerk"), step("settle", "Gate", { kind: "settlement", after: ["look"] })], { namespace: "leaf106", roles: [{ name: "Clerk" }, { name: "Gate" }, { name: "Manager" }] }), [holds("Clerk", "program", "facts.present", "shelf"), holds("Gate", "program", "facts.compare", "stock >= 0"), holds("Manager", "person", "Mara", "", "operator")]);
      const invBC = await go(cellC, "cell.invite", {
        institutionId: leaf, name: "RelayB106", url: wireC.url, workspaceId: cellC.workspaceId,
        limits: { open: 3, perDay: 10 }, uses: [{ resource: "van", amount: 1 }],
        expiresAt: new Date(Date.now() + day).toISOString(),
      });
      const joinedBC = await go(cellB, "cell.join", { code: invBC.code, name: "CellB106" });
      const relay = await start(cellB, "Relay106", relayModel, [holds("Next", "institution", joinedBC.participant)]);

      const invAB = await go(cellB, "cell.invite", {
        institutionId: relay, name: "OriginA106", url: wireB.url, workspaceId: cellB.workspaceId,
        limits: { open: 3, perDay: 10 },
        expiresAt: new Date(Date.now() + day).toISOString(),
      });
      const joinedAB = await go(cellA, "cell.join", { code: invAB.code, name: "CellA106" });
      const origin = await start(cellA, "Origin106", shopModel, [holds("Supplier", "institution", joinedAB.participant), holds("Manager", "person", "Theo")]);

      await go(cellA, "institution.open_case", { institutionId: origin, facts: { shelf: "Z", stock: 1 }, text: "First van job" });
      const turn = async () => {
        for (let i = 0; i < 3; i++) { await tick(cellA); await tick(cellB); await Bun.sleep(40); }
        await tick(cellC);
      };
      await until(async () => ((await go(cellC, "institution.read", { institutionId: leaf })).cases as Any[]).length === 1, turn);
      const leafCase = ((await go(cellC, "institution.read", { institutionId: leaf })).cases as Any[])[0]!;
      const stored = (await loop(cellC).institutions.read<Any>("local", `institutions:case:${leafCase.caseId}`)).record;
      expect(stored?.claims).toEqual([{ resource: "van", amount: 1 }]);
    } finally {
      await wireB.stop();
      await wireC.stop();
    }
  }, { cellPort: 0, workAuthority: bookA.port }), { cellPort: 0, workAuthority: bookB.port }), { cellPort: 0, workAuthority: bookC.port });
}, 30_000);
