// Two whole Workbenches, each with its own store, people and keys, and each with its own SEA-Forge. One gives work to the other over HTTP.
import { createHash, generateKeyPairSync, sign as signed } from "node:crypto";
import { canonicalJson } from "../src/canonicalJson.ts";
import { sha256 } from "../src/institutions/manifest.ts";
import { withExpertApp, type ExpertTestApp } from "./expert-helpers.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";
import { DAY, go, office, officeHeld, quiet, start, type Any } from "./standing-helpers.ts";
import { seaForgeBook, type Book } from "./support/seaForgeBook.ts";

export const shopModel = { ...manifest([step("deliver", "Supplier"), step("settle", "Manager", { kind: "settlement", after: ["deliver"] })]), namespace: "shop" };
/** A line between the cells that a test can cut or meddle with. */
export function line(target: number) {
  const state: { mode: "open" | "cut" | "forge" | "stale"; target: number; asked: number; last?: string; first?: string; /** Served in place of the next finished answer: a finished one recorded earlier. */ replay?: string; /** The next finished answer is sent and does not arrive. */ lose?: boolean; done: string[] } = { mode: "open", target, asked: 0, done: [] };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (state.mode === "cut") return new Response(null, { status: 502 });
    const body = await request.text(); state.asked++; if (body.includes('"kind":"ask"')) state.last = body;
    // A cell that is starting again is a line that is down, not a fault of the test.
    const got = await fetch(`http://127.0.0.1:${state.target}/cell/v1`, { method: "POST", body }).catch(() => undefined);
    if (!got) return new Response(null, { status: 502 });
    const said = await got.text();
    state.first ??= said;
    if (body.includes('"kind":"ask"') && said.includes('"status":"done"')) {
      state.done.push(said);
      if (state.replay) { const old = state.replay; delete state.replay; return new Response(old); }
      if (state.lose) { delete state.lose; return new Response(null, { status: 502 }); }
    }
    if (state.mode === "stale") return new Response(state.first);
    if (state.mode === "forge") { const m = JSON.parse(said) as Any; m.envelope.body = { ...m.envelope.body, status: "done", output: "All delivered", childId: "case-x", workers: [] }; return Response.json(m); }
    return new Response(said, { status: got.status });
  } });
  return { state, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
export async function two(run: (x: { shop: ExpertTestApp; plant: ExpertTestApp; wire: ReturnType<typeof line>; supplier: string; mine: string; code: string; guest: string; turn: () => Promise<void>; books: { shop: Book; plant: Book } }) => Promise<void>, limits = { open: 2, perDay: 3 }, more: { readonly invite?: Any; readonly bindings?: (participant: string) => Any[]; readonly model?: typeof shopModel; readonly url?: boolean } = {}) {
  const books = { shop: seaForgeBook("shop"), plant: seaForgeBook("plant") };
  await withExpertApp(quiet, (plant) => withExpertApp(quiet, async (shop) => {
    const wire = line(plant.app.cellPort!);
    try {
      const supplier = await start(plant, "Supplier", office("supplier"), officeHeld);
      const { code, id: guest } = await go(plant, "cell.invite", { institutionId: supplier, name: "The shop", url: wire.url, workspaceId: plant.workspaceId, limits, expiresAt: new Date(Date.now() + DAY).toISOString(), ...more.invite });
      const joined = await go(shop, "cell.join", { code, name: "Shop cell", ...(more.url ? { url: `http://127.0.0.1:${shop.app.cellPort}` } : {}) });
      const mine = await start(shop, "Shop", more.model ?? shopModel, (more.bindings?.(joined.participant) ?? [holds("Supplier", "institution", joined.participant), holds("Manager", "person", "Theo")]) as never);
      // The app's own service asks and remembers; `schedule.dispatch` is what its loop calls.
      const turn = async () => { for (let n = 0; n < 3; n++) { await tick(shop); await Bun.sleep(40); } await tick(plant); };
      await run({ shop, plant, wire, supplier, mine, code, guest, turn, books });
    } finally { await wire.stop(); }
  }, { workAuthority: books.shop.port, cellPort: 0 }), { cellPort: 0, workAuthority: books.plant.port });
}
export const tick = (app: ExpertTestApp) => app.app.runtime.service.invoke({ actor: { id: "system", kind: "system" }, tenant: "local" }, { capability: "schedule.dispatch", input: {} });
export const stepOf = async (app: ExpertTestApp, id: string, n = 0): Promise<Any> => (await go(app, "institution.read", { institutionId: id })).cases[n].steps[0];
export const until = async (what: () => Promise<boolean>, turn: () => Promise<void>) => { for (const end = Date.now() + 15_000; Date.now() < end; ) { await turn(); if (await what()) return; } throw new Error("it never came to that"); };


/** A cell made by hand, that can say anything a real one could and much that it would not. */
export function handmade(name: string) {
  const { privateKey, publicKey: open } = generateKeyPairSync("ed25519"), der = open.export({ format: "der", type: "spki" }), publicKey = der.toString("base64"), cellId = `cell_${createHash("sha256").update(der).digest("hex").slice(0, 32)}`;
  const sign = (envelope: Any): Any => ({ envelope, signature: signed(null, Buffer.from(canonicalJson(envelope)), privateKey).toString("base64") });
  const tell = async (to: { url: string; cellId: string }, kind: string, body: Any, at = new Date().toISOString()): Promise<Any> => {
    const got = await fetch(`${to.url}/cell/v1`, { method: "POST", body: JSON.stringify(sign({ v: 1, from: cellId, to: to.cellId, kind, at, body })) }), said = await got.text();
    return { http: got.status, ...(said ? (JSON.parse(said) as Any).envelope.body : {}) };
  };
  return {
    cellId, tell,
    /** Joins with an invitation. What comes back asks on its own permission. */
    join: async (code: string, url?: string) => {
      const c = JSON.parse(Buffer.from(code, "base64url").toString()) as Any, to = { url: c.url as string, cellId: c.cellId as string };
      const joined = await tell(to, "join", { id: c.id, secret: c.secret, publicKey, name, ...(url ? { url } : {}) });
      const ask = (requestId: string, more: Any = {}) => tell(to, "ask", { requestId, text: `Fill ${requestId}`, facts: { shelf: requestId }, doneWhen: [], chain: [], permission: c.id, ...more });
      return { joined, to, ask, offers: () => tell(to, "offers", { permission: c.id }), ended: (requestId: string, reason = "") => tell(to, "ended", { requestId, reason, permission: c.id }) };
    },
    /** Does work for others: `answer` says what it signs for each message. */
    serve: (answer: (kind: string, body: Any, from: string) => Any | null) => {
      const heard: { kind: string; body: Any }[] = [];
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
        const { envelope } = (await request.json()) as Any, body = envelope.kind === "join" ? { ok: true } : answer(envelope.kind, envelope.body, envelope.from);
        heard.push({ kind: envelope.kind, body: envelope.body });
        return body ? Response.json(sign({ v: 1, from: cellId, to: envelope.from, kind: "answer", at: new Date().toISOString(), re: sha256(envelope), body })) : new Response(null, { status: 502 });
      } });
      const code = (institution: string) => Buffer.from(JSON.stringify({ v: 1, url: `http://127.0.0.1:${server.port}`, cellId, publicKey, id: `guest-${name}`, secret: "s", institution, worldRef: "world:far@sha256:1", expiresAt: new Date(Date.now() + DAY).toISOString() })).toString("base64url");
      return { heard, code, stop: () => server.stop(true) };
    },
  };
}
/** One Workbench that others may ask, with its own SEA-Forge. */
export async function host(run: (x: { plant: ExpertTestApp; book: Book; supplier: string; invite: (more?: Any) => Promise<Any>; turn: () => Promise<void> }) => Promise<void>, held = officeHeld, model = office("supplier")): Promise<void> {
  const book = seaForgeBook("plant");
  await withExpertApp(quiet, async (plant) => {
    const supplier = await start(plant, "Supplier", model, held);
    const invite = (more: Any = {}) => go(plant, "cell.invite", { institutionId: supplier, name: "The shop", url: `http://127.0.0.1:${plant.app.cellPort}`, workspaceId: plant.workspaceId, limits: { open: 5, perDay: 20 }, expiresAt: new Date(Date.now() + DAY).toISOString(), ...more });
    await run({ plant, book, supplier, invite, turn: async () => { await tick(plant); await Bun.sleep(30); } });
  }, { cellPort: 0, workAuthority: book.port });
}
