// What an approval, a grant, a permission, a replaced lead, a standing duty and an offer may and may not do. Whole Workbenches, no services.
import { expect, test } from "bun:test";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import type { ModelResponse } from "@godspeedai/cognate-capabilities";
import type { Json } from "@godspeedai/cognate-events";
import { LOCAL_OPERATOR } from "../src/server.ts";
import { progress } from "../src/experts/arrangement.ts";
import { stepsGiven } from "../src/experts/service.ts";
import { caseThread } from "../src/institutions/store.ts";
import type { Question } from "../src/institutions/authority.ts";
import { handmade, host, stepOf, tick, two } from "./cell-helpers.ts";
import { withExpertApp, type ExpertTestApp, type FakeResponder } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { answer, DAY, give, go, items, loop, mandateOf, office, officeHeld, quiet, start, terms, type Any } from "./standing-helpers.ts";
import { seaForgeBook, type Book } from "./support/seaForgeBook.ts";

const casesOf = async (app: ExpertTestApp, id: string): Promise<Any[]> => (await go(app, "institution.read", { institutionId: id })).cases;
const record = async (app: ExpertTestApp, caseId: string): Promise<Any> => (await loop(app).institutions.read<Any>("local", caseThread(caseId))).record!;
const eventually = async (what: () => Promise<boolean> | boolean, turn: () => Promise<unknown>, said: string) => {
  for (const end = Date.now() + 30_000; Date.now() < end; ) { await turn(); if (await what()) return; await Bun.sleep(50); }
  throw new Error(`never: ${said}`);
};

test("FED-6: an approval is for the request with its resource claims, and a changed one under the same name does not run on it", async () => {
  await host(async ({ plant, book, supplier, invite }) => {
    await go(plant, "resource.set", { resource: "van", amount: 5, why: "Vans" });
    book.policy = (q: Question) => (q.operation === "cell.work.accept" ? "ask" : "allow");
    const peer = await handmade("fed6").join((await invite({ uses: [{ resource: "van", amount: 2 }] })).code);
    const one = { claims: [{ resource: "van", amount: 1 }] };
    expect(await peer.ask("r", one)).toMatchObject({ ok: false, later: true, refused: "Waiting for a person to allow this" });
    const first = (await items(plant)).find((i) => i.kind === "authority")!;
    await answer(plant, first, "allow");
    // Changed before the approved request was taken up, by either field that says what is claimed.
    for (const changed of [{ claims: [{ resource: "van", amount: 2 }] }, { uses: [{ resource: "van", amount: 1 }] }, {}]) {
      expect(await peer.ask("r", changed)).toMatchObject({ ok: false, later: true, refused: "Waiting for a person to allow this" });
    }
    expect(await casesOf(plant, supplier)).toEqual([]);
    // The one that was approved runs, once, with what it said.
    expect((await peer.ask("r", one)).ok).toBe(true);
    expect((await peer.ask("r", one)).ok).toBe(true);
    const cases = await casesOf(plant, supplier);
    expect(cases).toHaveLength(1);
    expect((await record(plant, cases[0]!.caseId)).origin.claims).toEqual([{ resource: "van", amount: 1 }]);
    expect(await peer.ask("r", { claims: [{ resource: "van", amount: 2 }] })).toMatchObject({ ok: false, refused: expect.stringContaining("something else was asked") });
  });
});

test("FED-4: an empty grant stays empty on every later hand-over, while each cell still holds its own mandatory reservation", async () => {
  const books = ["b", "c"].map(seaForgeBook), d = handmade("d"), far = d.serve(() => null);
  const relay = (name: string) => ({ ...manifest([step("forward", "Next")]), namespace: name });
  try {
    await withExpertApp(quiet, (c) => withExpertApp(quiet, async (b) => {
      const invite = async (app: ExpertTestApp, institutionId: string, uses: Any[]) => go(app, "cell.invite", { institutionId, name: "Caller", url: `http://127.0.0.1:${app.app.cellPort}`, workspaceId: app.workspaceId, limits: { open: 5, perDay: 20 }, uses, expiresAt: new Date(Date.now() + DAY).toISOString() });
      for (const app of [b, c]) await go(app, "resource.set", { resource: "gpu", amount: 9, why: "GPUs" });
      const toD = await go(c, "cell.join", { code: far.code("Leaf"), name: "C" });
      const leaf = await start(c, "Leaf", relay("leaf"), [holds("Next", "institution", toD.participant)]);
      const toC = await go(b, "cell.join", { code: (await invite(c, leaf, [{ resource: "gpu", amount: 3 }])).code, name: "B" });
      const middle = await start(b, "Middle", relay("middle"), [holds("Next", "institution", toC.participant)]);
      const peer = await handmade("a").join((await invite(b, middle, [{ resource: "gpu", amount: 2 }])).code);
      // What is granted upstream and what is held here do not meet.
      expect((await peer.ask("disjoint", { originClaims: [{ resource: "db", amount: 1 }] })).ok).toBe(true);
      await eventually(() => far.heard.some((h) => h.kind === "ask"), async () => { await tick(b); await tick(c); }, "asked of the last cell");
      expect(far.heard.find((h) => h.kind === "ask")!.body.originClaims).toEqual([]);
      for (const [app, id, reserved] of [[b, middle, 2], [c, leaf, 3]] as const) {
        const kept = await record(app, (await casesOf(app, id))[0]!.caseId);
        expect(kept.origin.claims).toEqual([]);
        expect(kept.claims).toEqual([{ resource: "gpu", amount: reserved }]);
      }
      // An empty grant allows no explicit claim; asking for nothing grants nothing.
      expect(await peer.ask("claims-more", { originClaims: [], claims: [{ resource: "gpu", amount: 1 }] })).toMatchObject({ ok: false, refused: expect.stringContaining("does not allow 1 of gpu") });
      expect((await peer.ask("asks-nothing", { claims: [] })).ok).toBe(true);
      const nothing = (await casesOf(b, middle)).find((x) => x.facts.shelf === "asks-nothing")!;
      expect((await record(b, nothing.caseId)).origin.claims).toEqual([]);
    }, { cellPort: 0, workAuthority: books[0]!.port }), { cellPort: 0, workAuthority: books[1]!.port });
  } finally { far.stop(); }
});

/** SEA-Forge decides and records, and Workbench is stopped before the answer gets to it. Then its policy changes. */
const loseOne = (book: Book, operation: string) => {
  const rule = book.port.rule, lost: string[] = [];
  book.port.rule = async (q, approval) => {
    const said = await rule(q, approval);
    if (lost.length || q.operation !== operation) return said;
    lost.push("allowed" in said ? "allow" : "other");
    book.policy = (x: Question) => (x.operation === operation ? "deny" : "allow");
    return new Promise<never>(() => {});
  };
  return lost;
};

for (const operation of ["cell.work.accept", "cell.work.step"] as const) {
  test(`FED-5: an allow from ${operation} that a restart lost does not start anything once the policy refuses, and both sides say so`, async () => {
    await two(async ({ shop, plant, wire, supplier, mine, books, turn }) => {
      const lost = loseOne(books.plant, operation);
      await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "A" }, text: "Fill A" });
      await eventually(() => lost.length > 0, turn, "SEA-Forge decided");
      await plant.restart();
      wire.state.target = plant.app.cellPort!;
      await eventually(async () => /SEA-Forge does not allow it/.test(String((await stepOf(shop, mine)).note)), turn, "the asking side reports the stop");
      expect(lost).toEqual(["allow"]);
      expect((await stepOf(shop, mine)).note).toContain("SEA-Forge does not allow it");
      const there = await casesOf(plant, supplier);
      if (operation === "cell.work.accept") expect(there).toEqual([]);
      else {
        expect([there[0]!.status, there[0]!.reason]).toEqual(["stopped", expect.stringContaining("SEA-Forge does not allow it")]);
        expect(there[0]!.steps.map((s: Any) => s.status)).toEqual(["failed", "pending"]);
      }
      expect(books.plant.denied(operation).length).toBeGreaterThan(0);
    });
  });
}

test("ORCH-3: a replacement named without an account does not let the former lead back in, even with a fresh digest", async () => {
  await withExpertApp(quiet, async (app) => {
    const model = { ...manifest([step("approve", "Manager", { requires_person: true })]), namespace: "lead" };
    const id = await start(app, "Lead", model, [holds("Manager", "person", "Mara", "", "actor:mara")]);
    await go(app, "institution.open_case", { institutionId: id, facts: {}, text: "Approve it" });
    await go(app, "institution.rebind", { institutionId: id, role: "Manager", binding: holds("Manager", "person", "Nia"), openCases: "move", expectedRevision: 1 });
    const c = (await casesOf(app, id))[0]!, shown = c.steps.find((s: Any) => s.interaction === "approve");
    const decide = (actorId: string) => loop(app).institutions.command("institution.decide", { institutionId: id, caseId: c.caseId, interaction: "approve", decision: "done", expectedDigest: shown.digest }, { tenant: LOCAL_OPERATOR.tenant, actor: { id: actorId, kind: "user" } } as unknown as HandlerContext);
    await expect(decide("actor:mara")).rejects.toThrow("actor:mara is not authorized");
    expect((await casesOf(app, id))[0]!.status).toBe("waiting");
    expect(await decide("actor:nia")).toMatchObject({ status: "done" });
  });
});

const say = (content: string): ModelResponse => ({ message: { role: "assistant", content }, toolCalls: [], finishReason: "stop", model: "m" });
const call = (name: string, args: Json): ModelResponse => ({ message: { role: "assistant", content: "" }, toolCalls: [{ id: crypto.randomUUID(), name, arguments: args }], finishReason: "tool_calls", model: "m" });
/** The first Expert's answer is held back, so that something can happen before the stage's next step is given out. */
function held() {
  let release!: () => void, calls = 0;
  const gate = new Promise<void>((done) => { release = done; });
  const responder: FakeResponder = async () => { if (++calls === 1) await gate; return say("Did it."); };
  return { responder, release, get reached() { return calls > 0; } };
}

for (const how of ["expires", "is ended", "is revised"] as const) {
  test(`MAND-4: when the duty ${how} between two Expert delegations of one stage, the next one goes by that`, async () => {
    const lead = held();
    await withExpertApp(lead.responder, async (app) => {
      await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
      const model = { ...manifest([step("draft", "Writer"), step("pack", "Packer", { after: ["draft"] }), step("settle", "Manager", { kind: "settlement", after: ["pack"], requires_person: true })], { policies: [{ name: "Keep the shelves full", modality: "Obligation" }] }), namespace: "stage" };
      const id = await start(app, "Stage", model, [holds("Writer", "expert", "Ann"), holds("Packer", "expert", "Bob"), holds("Manager", "person", "Mara", "", "operator")]);
      const until = Date.now() + (how === "expires" ? 8_000 : DAY);
      const duty = await give(app, id, { facts: { stock: 1, shelf: "A" }, expiresAt: new Date(until).toISOString() });
      await go(app, "mandate.observe", { source: "shop", type: "shelf.empty", eventId: "e1", facts: { shelf: "A" } });
      await eventually(() => lead.reached, () => tick(app), "the first step given out");
      const children = async () => Object.values((await app.state()).assignments).filter((a) => a.parentId);
      expect(await children()).toHaveLength(1);
      if (how === "expires") await Bun.sleep(Math.max(0, until - Date.now()) + 100);
      else if (how === "is ended") await go(app, "mandate.manage", { mandateId: duty, action: "end" });
      else await go(app, "mandate.manage", { mandateId: duty, action: "revise", terms: { direction: "Keep the cold shelves full", doneWhen: ["The cold shelf was looked at"] }, why: "Cold first" });
      lead.release();
      if (how === "is revised") {
        await eventually(async () => (await children()).length === 2, () => Bun.sleep(1), "the second delegation");
        const second = (await children()).find((x) => x.stepId!.endsWith("pack"))!;
        expect(second.execution.instructions).toContain("Keep the cold shelves full");
        expect(second.acceptance).toContain("The cold shelf was looked at");
        expect((await mandateOf(app, duty)).history.at(-1).terms.direction).toBe("Keep the shelves full");
      } else {
        const stage = async () => (await casesOf(app, id))[0]!;
        await eventually(async () => Object.values((await app.state()).assignments).every((x) => !["queued", "running", "waiting"].includes(x.status)), () => Bun.sleep(1), "the stage is over");
        await tick(app);
        expect(await children()).toHaveLength(1);
        const root = Object.values((await app.state()).assignments).find((x) => !x.parentId)!;
        expect(root.handoff!.output).toContain(how === "expires" ? "has run out" : "has ended");
        expect((await stage()).steps.find((s: Any) => s.interaction === "pack")!.status).not.toBe("done");
      }
    });
  });
}

test("FED-15: work goes only to a connected cell whose offer makes what the step needs, and nowhere once none does", async () => {
  const offers: Record<string, string> = { bricks: "brick", crates: "crate" };
  const peers = Object.keys(offers).map((name) => {
    const server = handmade(name).serve((kind) => (kind === "offers" ? { ok: true, institution: "Supplier", steps: [{ id: "make", kind: "work", resource: offers[name] }], open: name === "bricks" ? 9 : 3, today: 9, free: [], taking: true, expiresAt: new Date(Date.now() + DAY).toISOString() } : null));
    return { name, server };
  });
  const asked = (name: string) => peers.find((p) => p.name === name)!.server.heard.filter((h) => h.kind === "ask").length;
  const book = seaForgeBook("shop");
  try {
    await withExpertApp(quiet, async (shop) => {
      for (const p of peers) await go(shop, "cell.join", { code: p.server.code("Supplier"), name: "Shop" });
      const model = { ...manifest([step("deliver", "Supplier", { resource: "crate" }), step("settle", "Manager", { kind: "settlement", after: ["deliver"] })]), namespace: "shop" };
      const mine = await start(shop, "Shop", model, [holds("Supplier", "institution", "cell:any:Supplier"), holds("Manager", "person", "Theo")]);
      await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "A" }, text: "Fill A" });
      // The one that makes bricks has more room, and gets nothing.
      await eventually(() => asked("crates") > 0, () => tick(shop), "asked of the one that makes crates");
      expect(asked("bricks")).toBe(0);
      offers.crates = "barrel";
      await go(shop, "institution.open_case", { institutionId: mine, facts: { shelf: "B" }, text: "Fill B" });
      await eventually(async () => String((await casesOf(shop, mine)).find((c) => c.facts.shelf === "B")!.steps[0].note).includes("No connected machine offers Supplier"), () => tick(shop), "placed nowhere");
      expect(asked("bricks")).toBe(0);
    }, { cellPort: 0, workAuthority: book.port });
  } finally { for (const p of peers) p.server.stop(); }
});

const ctxOf = (actorId: string) => ({ tenant: LOCAL_OPERATOR.tenant, actor: { id: actorId, kind: "user" } }) as unknown as HandlerContext;

test("MAND-1: only the person who answers for a duty starts it, starts it again or changes its terms; anybody may pause it", async () => {
  await withExpertApp(quiet, async (app) => {
    const id = await start(app, "Office", office(), officeHeld), l = loop(app);
    const as = (who: string, capability: string, input: unknown) => l.institutions.command(capability, input as never, ctxOf(who)) as Promise<Any>;
    const p = await go(app, "mandate.propose", { institutionId: id, ...terms(app) });
    await expect(as("actor:hal", "mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest })).rejects.toThrow("actor:hal is not authorized");
    expect((await mandateOf(app, p.mandateId)).status).toBe("proposed");
    await as("operator", "mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest });
    await expect(as("actor:hal", "mandate.manage", { mandateId: p.mandateId, action: "revise", terms: { direction: "Something else" }, why: "I want it" })).rejects.toThrow("actor:hal is not authorized");
    await as("actor:hal", "mandate.manage", { mandateId: p.mandateId, action: "pause" });
    await expect(as("actor:hal", "mandate.manage", { mandateId: p.mandateId, action: "resume" })).rejects.toThrow("actor:hal is not authorized");
    // Paused by a fault, it asks a person. Answering is the same act by another way in.
    const at = `institutions:mandate:${p.mandateId}`, kept = (await l.institutions.read<Any>("local", at));
    await l.institutions.write("local", at, { ...kept.record!, paused: { ...kept.record!.paused, why: "failures" } }, kept.version);
    await l.institutions.standing.index("local", (w) => { w.asks[p.mandateId] = true; });
    const asked = (await items(app)).find((i: Any) => i.mandateId === p.mandateId)!;
    for (const choice of asked.choices.map((c: Any) => c.id).filter((c: string) => ["resume", "more", "renew", "leave"].includes(c)))
      await expect(as("actor:hal", "institution.answer", { item: asked.id, choice, expectedDigest: asked.digest })).rejects.toThrow("actor:hal is not authorized");
    expect(asked.choices.some((c: Any) => c.id === "resume")).toBe(true);
    expect((await mandateOf(app, p.mandateId)).status).toBe("paused");
    await as("operator", "mandate.manage", { mandateId: p.mandateId, action: "resume" });
    expect((await mandateOf(app, p.mandateId)).status).toBe("active");
  });
});

test("ORCH-3: whether a step applies is said by its holder, not by an account that never held the role", async () => {
  await withExpertApp(quiet, async (app) => {
    const model = { ...manifest([step("approve", "Manager", { requires_person: true, when: "risk = high" })]), namespace: "held" };
    const id = await start(app, "Held", model, [holds("Manager", "person", "Mara", "", "actor:mara")]);
    await go(app, "institution.open_case", { institutionId: id, facts: {}, text: "Approve it" });
    const c = (await casesOf(app, id))[0]!, shown = c.steps.find((s: Any) => s.interaction === "approve");
    expect(shown.status).toBe("waiting");
    const say = (who: string) => loop(app).institutions.command("institution.decide", { institutionId: id, caseId: c.caseId, interaction: "approve", decision: "skip", expectedDigest: shown.digest }, ctxOf(who));
    await expect(say("actor:hal")).rejects.toThrow("actor:hal is not authorized");
    expect((await casesOf(app, id))[0]!.steps[0].status).toBe("waiting");
    await say("actor:mara");
    expect((await casesOf(app, id))[0]!.steps[0].status).toBe("skipped");
  });
});

test("MAND-4: work that names a duty it does not belong to is not begun", async () => {
  await withExpertApp(quiet, async (app) => {
    await app.client.invoke("model.configure", { providerId: "fake", baseURL: "https://fake-provider.invalid/v1", protocol: "openai-compatible", model: "m", apiKey: "" } as never);
    const before = Object.keys((await app.state()).assignments).length;
    const teamId = Object.keys((await app.state()).teams)[0]!;
    await expect(go(app, "team.converse", { teamId, message: "Do it", commandId: crypto.randomUUID(), mandate: { mandateId: "mandate-none", caseId: "case-none" } })).rejects.toThrow("does not belong to");
    expect(Object.keys((await app.state()).assignments)).toHaveLength(before);
  });
});
