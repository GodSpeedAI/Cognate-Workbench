// Work between two cells. A cell is one Workbench with its own people, rules and records. A person in one cell invites another
// to give work to one named institution, within limits and until a date. What happens to that work is decided where it is done:
// the asking cell can neither move it nor settle it, and an answer it cannot verify is no answer.
//
// Every message is signed with the sender's Ed25519 key and names its receiver; the keys were exchanged once, in the invitation.
// Asking is safe to repeat (the case is named after the request), so a lost answer is asked for again. There is no broker: the
// waiting step is itself the durable record of what is still owed. Transport security is the network's: HTTPS, as
// `tailscale serve` gives, or loopback.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, timingSafeEqual, verify } from "node:crypto";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import { canonicalJson } from "../canonicalJson.ts";
import { text } from "../experts/state.ts";
import type { SecretStore } from "../secrets.ts";
import { readFacts, sha256, words } from "./manifest.ts";
import { MAX_CHAIN, type InstitutionsService, type Returned } from "./service.ts";
import { caseThread, cellsThread } from "./store.ts";
import type { Facts, InstitutionCase } from "./types.ts";

type Input = Record<string, unknown>;
interface Envelope { readonly v: 1; readonly from: string; readonly to: string; readonly kind: "join" | "ask" | "answer"; readonly at: string; readonly re?: string; readonly body: Input }
export interface Signed { readonly envelope: Envelope; readonly signature: string }
/** A cell that may ask us. */
interface Guest { readonly id: string; name: string; cellId: string | null; publicKey: string | null; readonly secretDigest: string; readonly joinBy: string; readonly institutionId: string; readonly workspaceId: string; readonly limits: { readonly open: number; readonly perDay: number }; readonly expiresAt: string; readonly by: string; status: "invited" | "active" | "withdrawn"; opened: { day: string; count: number } }
/** A cell we may ask. */
interface Host { readonly cellId: string; readonly name: string; readonly url: string; readonly publicKey: string; readonly institution: string; readonly worldRef: string; readonly expiresAt: string; readonly by: string; status: "active" | "left" }
interface Record_ { readonly schema: 1; guests: Record<string, Guest>; hosts: Record<string, Host> }
export type Said = Returned | { readonly waiting: string } | { readonly refused: string };
interface Ask { readonly requestId: string; readonly text: string; readonly facts: Facts; readonly doneWhen: readonly string[]; readonly chain: readonly string[] }

const KEY = "institutions:cell-key", FRESH_MS = 5 * 60_000, MAX_BODY = 256 * 1024, JOIN_MS = 60 * 60_000, YEAR_MS = 366 * 86_400_000, MAX_WORKERS = 50, MAX_GUESTS = 500;
const cellIdOf = (publicKey: string): string => `cell_${createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex").slice(0, 32)}`;
const keyOf = (publicKey: string) => createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
export function verified(message: Signed, publicKey: string): boolean {
  try { return message.envelope.from === cellIdOf(publicKey) && verify(null, Buffer.from(canonicalJson(message.envelope)), keyOf(publicKey), Buffer.from(message.signature, "base64")); } catch { return false; }
}
const asPerson = (tenant: string, id: string): HandlerContext => ({ tenant, actor: { id, kind: "user" } }) as unknown as HandlerContext;
const whole = (v: unknown, what: string, max: number): number => { if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > max) throw new Error(`${what} is a whole number from 1 to ${max}`); return v as number; };
/** HTTPS, or this same machine. A name and password in an address would end up in records. */
function address(raw: unknown): string {
  const url = new URL(words(raw, "url", 300)), local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && local)) || url.username || url.password || url.search || url.hash) throw new Error("The address of a cell starts with https://, or names this same machine");
  return url.href.replace(/\/$/, "");
}

interface Key { readonly cellId: string; readonly publicKey: string; readonly sign: (e: Envelope) => Signed }

export class Cells {
  #key: Promise<Key> | undefined;
  /** What the other cells said last. Lost at a restart, and then simply asked for again. */
  readonly #said = new Map<string, { said: Said; next: number; wait: number; asking: boolean; shape: string }>();
  constructor(readonly institutions: InstitutionsService, readonly secrets: SecretStore, readonly tenant: string, readonly now: () => number = Date.now, readonly send: typeof fetch = fetch) {}

  /** Made once, however many ask for it at the same moment. */
  private key(): Promise<Key> { return (this.#key ??= this.makeKey().catch((e: unknown) => { this.#key = undefined; throw e; })); }
  private async makeKey(): Promise<Key> {
    let pem = await this.secrets.get(KEY);
    if (!pem) { pem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }) as string; await this.secrets.put(KEY, pem); }
    const secret = createPrivateKey(pem), publicKey = createPublicKey(secret).export({ format: "der", type: "spki" }).toString("base64");
    return { cellId: cellIdOf(publicKey), publicKey, sign: (envelope) => ({ envelope, signature: sign(null, Buffer.from(canonicalJson(envelope)), secret).toString("base64") }) };
  }
  private async records(): Promise<Record_> { return (await this.institutions.read<Record_>(this.tenant, cellsThread)).record ?? { schema: 1, guests: {}, hosts: {} }; }
  private async change<R>(change: (r: Record_) => R): Promise<R> {
    const got = await this.institutions.read<Record_>(this.tenant, cellsThread), record = got.record ?? { schema: 1 as const, guests: {}, hosts: {} }, result = change(record);
    await this.institutions.write(this.tenant, cellsThread, record, got.version);
    return result;
  }
  private iso(): string { return new Date(this.now()).toISOString(); }

  // ── what a person does ──
  async command(capability: string, input: Input, ctx: HandlerContext): Promise<unknown> {
    switch (capability) {
      case "cell.list": return this.list();
      case "cell.invite": return this.institutions.exclusive(() => this.invite(input, ctx));
      case "cell.join": return this.join(input, ctx);
      case "cell.withdraw": return this.institutions.exclusive(() => this.withdraw(input, ctx));
      default: throw new Error(`Unsupported cell capability ${capability}`);
    }
  }
  private async list() {
    const { cellId } = await this.key(), r = await this.records(), now = this.iso();
    const state = (x: { status: string; expiresAt: string }) => (x.status === "active" && x.expiresAt <= now ? "expired" : x.status);
    return {
      cellId,
      mayAskUs: Object.values(r.guests).map((g) => ({ id: g.id, name: g.name, cellId: g.cellId, institutionId: g.institutionId, limits: g.limits, expiresAt: g.expiresAt, status: state(g), openedToday: g.opened.day === now.slice(0, 10) ? g.opened.count : 0 })),
      weMayAsk: Object.values(r.hosts).map((h) => ({ participant: `cell:${h.cellId}`, cellId: h.cellId, name: h.name, institution: h.institution, worldRef: h.worldRef, url: h.url, expiresAt: h.expiresAt, status: state(h) })),
    };
  }
  private async invite(input: Input, ctx: HandlerContext) {
    const { record } = await this.institutions.institution(ctx.tenant, input.institutionId), limits = (input.limits ?? {}) as Input, until = Date.parse(String(input.expiresAt)), { cellId, publicKey } = await this.key();
    if (record.status !== "active") throw new Error("Start the organization before inviting anyone to it");
    if (!Number.isFinite(until) || until <= this.now() || until > this.now() + YEAR_MS) throw new Error("Say until when, at most a year ahead");
    const secret = randomBytes(32).toString("base64url"), id = `guest-${randomBytes(8).toString("hex")}`, url = address(input.url);
    const guest: Guest = { id, name: words(input.name, "name", 100), cellId: null, publicKey: null, secretDigest: sha256(secret), joinBy: new Date(this.now() + JOIN_MS).toISOString(), institutionId: record.institutionId, workspaceId: text(input.workspaceId, "workspaceId", 200), limits: { open: whole(limits.open, "Cases open at once", 20), perDay: whole(limits.perDay, "Cases a day", 500) }, expiresAt: new Date(until).toISOString(), by: ctx.actor.id, status: "invited", opened: { day: "", count: 0 } };
    await this.change((r) => {
      // The oldest that can no longer ask make room. One that is asked for again then gets no answer, like a stranger.
      const over = Object.values(r.guests).filter((g) => g.status === "withdrawn" || (g.status === "invited" && g.joinBy <= this.iso())).slice(0, Math.max(0, Object.keys(r.guests).length + 1 - MAX_GUESTS));
      for (const g of over) delete r.guests[g.id];
      if (Object.keys(r.guests).length >= MAX_GUESTS) throw new Error(`${MAX_GUESTS} cells may ask here already. Withdraw one first`);
      r.guests[id] = guest;
    });
    return { id, code: Buffer.from(JSON.stringify({ v: 1, url, cellId, publicKey, id, secret, institution: record.title, worldRef: record.worldRef, expiresAt: guest.expiresAt })).toString("base64url"), joinBy: guest.joinBy };
  }
  private async join(input: Input, ctx: HandlerContext) {
    let code: Input;
    try { code = JSON.parse(Buffer.from(words(input.code, "code", 4_000), "base64url").toString("utf8")) as Input; } catch { throw new Error("That invitation cannot be read. Copy all of it"); }
    const me = await this.key(), publicKey = String(code.publicKey), cellId = String(code.cellId), url = address(code.url);
    if (code.v !== 1 || cellId !== cellIdOf(publicKey)) throw new Error("That invitation is not whole. Ask for a new one");
    if (cellId === me.cellId) throw new Error("This is your own invitation. Use it in the other cell");
    const said = await this.exchange({ url, cellId, publicKey }, "join", { id: code.id, secret: code.secret, publicKey: me.publicKey, name: words(input.name, "name", 100) });
    if (said === null) throw new Error("The other cell cannot be reached. Nothing was joined");
    if (said.answer.ok !== true) throw new Error(`The other cell refused: ${String(said.answer.refused).slice(0, 200)}`);
    const host: Host = { cellId, name: words(input.hostName ?? code.institution, "hostName", 100), url, publicKey, institution: words(code.institution, "institution", 100), worldRef: words(code.worldRef, "worldRef", 300), expiresAt: new Date(String(code.expiresAt)).toISOString(), by: ctx.actor.id, status: "active" };
    await this.institutions.exclusive(() => this.change((r) => { r.hosts[cellId] = host; }));
    return { participant: `cell:${cellId}`, institution: host.institution, expiresAt: host.expiresAt };
  }
  /** Ends it from either side. What the other cell still has going here is stopped, not only refused from now on. */
  private async withdraw(input: Input, ctx: HandlerContext) {
    const id = text(input.id, "id", 100), found = await this.change((r) => { const g = r.guests[id], h = r.hosts[id]; if (g) g.status = "withdrawn"; if (h) h.status = "left"; return g ?? h; });
    if (!found) throw new Error("There is no such cell");
    let stopped = 0;
    if ("limits" in found && found.cellId) for (const caseId of await this.institutions.standing.openCases(ctx.tenant, found.cellId)) {
      await this.institutions.standing.close(ctx.tenant, caseId, "The cell that asked for this may no longer ask", ctx); stopped++;
    }
    return { id, status: "withdrawn", stopped };
  }

  async mayAsk(cellId: string): Promise<boolean> { return Object.values((await this.records()).guests).some((g) => g.cellId === cellId && g.status === "active"); }

  // ── asking ──
  private async exchange(host: { readonly url: string; readonly cellId: string; readonly publicKey: string }, kind: "join" | "ask", body: Input): Promise<{ answer: Input; receipt: Signed } | null> {
    const me = await this.key(), message = me.sign({ v: 1, from: me.cellId, to: host.cellId, kind, at: this.iso(), body: JSON.parse(JSON.stringify(body)) as Input });
    try {
      const got = await this.send(`${host.url}/cell/v1`, { method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify(message), signal: AbortSignal.timeout(10_000) });
      const said = await got.text();
      if (said.length > MAX_BODY) return null;
      const receipt = JSON.parse(said) as Signed, e = receipt.envelope;
      // Only the invited cell can say anything about this request. Everything else counts as silence.
      if (!verified(receipt, host.publicKey) || e.v !== 1 || e.kind !== "answer" || e.to !== me.cellId || e.re !== sha256(message.envelope)) return null;
      return { answer: e.body, receipt };
    } catch { return null; }
  }
  /** Never waits for the network: it says what is known, and asks again in the background when it is time to. */
  async ask(participant: string, ask: Ask): Promise<Said> {
    const host = (await this.records()).hosts[participant.slice("cell:".length)];
    if (!host || host.status !== "active") return { refused: "this cell is no longer connected to the one that holds it" };
    // Whether a permission that ran out still covers this is for the other cell to say: it knows what it had accepted in time.
    const at = this.#said.get(ask.requestId) ?? { said: { waiting: `Asked ${host.name}` } as Said, next: 0, wait: 1_000, asking: false, shape: "" };
    this.#said.set(ask.requestId, at);
    if (!at.asking && this.now() >= at.next && !("childId" in at.said && at.said.status === "done")) {
      at.asking = true;
      void this.exchange(host, "ask", ask as unknown as Input).then((got) => {
        const said = got ? readAnswer(got.answer, got.receipt, host.name) : { waiting: `${host.name} cannot be reached. Nothing is done here in its place` }, shape = canonicalJson("childId" in said ? { ...said, receipt: null } : said);
        // The longer nothing changes, the less often it is asked.
        at.wait = shape === at.shape ? Math.min(at.wait * 2, 60_000) : 1_000;
        at.said = said; at.shape = shape; at.next = this.now() + at.wait; at.asking = false;
      });
    }
    return at.said;
  }
  forget(requestId: string): void { this.#said.delete(requestId); }

  // ── being asked ──
  /** The one door other cells have. A message that is not from an invited cell gets no answer that says why. */
  async handle(request: Request): Promise<Response> {
    const no = (status: number) => new Response(null, { status });
    if (request.method !== "POST" || new URL(request.url).pathname !== "/cell/v1") return no(404);
    const me = await this.key();
    let message: Signed, guest: Guest | undefined;
    try {
      const raw = await request.text();
      if (raw.length > MAX_BODY) return no(413);
      message = JSON.parse(raw) as Signed;
      const e = message.envelope;
      if (e.v !== 1 || e.to !== me.cellId || !["join", "ask"].includes(e.kind) || !(Math.abs(this.now() - Date.parse(e.at)) <= FRESH_MS)) return no(403);
      const guests = Object.values((await this.records()).guests);
      guest = e.kind === "join" ? guests.find((g) => g.id === e.body.id) : guests.find((g) => g.cellId === e.from && g.status === "active") ?? guests.find((g) => g.cellId === e.from);
      if (!guest || !verified(message, e.kind === "join" ? String(e.body.publicKey) : guest.publicKey ?? "")) return no(403);
    } catch { return no(400); }
    const { envelope } = message;
    let body: Input;
    try { body = { ok: true, ...(await this.institutions.exclusive(() => (envelope.kind === "join" ? this.joined(guest!.id, envelope) : this.asked(guest!.id, envelope)))) }; }
    catch (error) { body = error instanceof Refused ? { ok: false, refused: error.message, later: error.later } : { ok: false, refused: "It could not be done", later: true }; if (!(error instanceof Refused)) console.warn(`[cells] ${error instanceof Error ? error.message : String(error)}`); }
    return Response.json(me.sign({ v: 1, from: me.cellId, to: envelope.from, kind: "answer", at: this.iso(), re: sha256(envelope), body: JSON.parse(JSON.stringify(body)) as Input }));
  }
  private async joined(id: string, e: Envelope): Promise<Input> {
    await this.change((r) => {
      const g = r.guests[id]!, given = Buffer.from(sha256(String(e.body.secret))), wanted = Buffer.from(g.secretDigest);
      // Its first use binds it to one key; asking again with that key is the same join.
      if (!timingSafeEqual(given, wanted) || (g.status === "active" ? g.cellId !== e.from : g.status !== "invited" || g.joinBy <= this.iso())) throw new Refused("This invitation is used or has run out");
      if (Object.values(r.guests).some((x) => x.id !== id && x.cellId === e.from && x.status === "active")) throw new Refused("This cell is connected already");
      g.status = "active"; g.cellId = e.from; g.publicKey = String(e.body.publicKey); g.name = words(e.body.name, "name", 100);
    });
    return {};
  }
  private async asked(id: string, e: Envelope): Promise<Input> {
    const guest = (await this.records()).guests[id]!, today = this.iso().slice(0, 10), requestId = words(e.body.requestId, "requestId", 300);
    const caseId = `case-${sha256({ cell: e.from, requestId }).slice(7, 47)}`, there = (await this.institutions.read<InstitutionCase>(this.tenant, caseThread(caseId))).record;
    if (guest.status !== "active") throw new Refused("the cell that holds it has withdrawn the permission to ask");
    // What was accepted in time may still be asked about; nothing new is accepted after it.
    if (!there && guest.expiresAt <= this.iso()) throw new Refused("the permission to ask has run out");
    const { record, version } = await this.institutions.institution(this.tenant, guest.institutionId);
    let c = there;
    if (!c) {
      if (record.status !== "active") throw new Refused("the team that holds it is no longer at work");
      if (!(await this.institutions.experts.standing(this.tenant))) throw new Refused("nobody with access stands behind that cell now", true);
      const chain = Array.isArray(e.body.chain) ? e.body.chain.map((x) => words(x, "chain", 100)) : [];
      if (chain.includes(record.institutionId) || chain.length >= MAX_CHAIN) throw new Refused("the teams would be handing the same work round in a circle");
      if ((await this.institutions.standing.openCases(this.tenant, e.from)).size >= guest.limits.open) throw new Refused("it has as much open from here as it allows", true);
      if (guest.opened.day === today && guest.opened.count >= guest.limits.perDay) throw new Refused("it has taken as many cases today as it allows", true);
      const doneWhen = Array.isArray(e.body.doneWhen) ? e.body.doneWhen.slice(0, 12).map((d) => words(d, "doneWhen", 500)) : [];
      await this.change((r) => { const g = r.guests[id]!; g.opened = g.opened.day === today ? { day: today, count: g.opened.count + 1 } : { day: today, count: 1 }; });
      c = await this.institutions.open(record, version, { facts: readFacts(e.body.facts), text: words(e.body.text, "text", 4_000), doneWhen, workspaceId: guest.workspaceId, caseId, origin: { kind: "cell", id: e.from, chain } }, asPerson(this.tenant, guest.by));
    }
    const said = await this.institutions.returned(this.tenant, c);
    // What the other cell may cite: who did each step, what was found, and a digest of the record kept here. The record stays.
    const evidence = record.manifest.interactions.flatMap((i) => { const s = c!.steps[i.id]!; return s.status === "done" ? [{ step: i.id, kind: i.kind, by: s.by ?? null, verdict: s.verdict ?? null, digest: sha256(s) }] : []; });
    return { ...said, worldRef: record.worldRef, revision: c.revision, evidence, record: sha256(c) } as unknown as Input;
  }
}

class Refused extends Error { constructor(message: string, readonly later = false) { super(message); } }

/** Reads a verified answer. Its words are the other cell's: they are kept as such and decide nothing here but this step. */
function readAnswer(a: Input, receipt: Signed, name: string): Said {
  if (a.ok !== true) { const why = String(a.refused ?? "no reason given").slice(0, 300); return a.later === true ? { waiting: `${name} is not taking it now: ${why}` } : { refused: why }; }
  const status = a.status;
  if (typeof a.childId !== "string" || !["running", "waiting", "stopped", "done", "closed"].includes(String(status))) return { waiting: `${name} gave an answer that cannot be read` };
  if (Array.isArray(a.workers) && a.workers.length > MAX_WORKERS) return { refused: `more than ${MAX_WORKERS} took part, so nobody here can tell whether the work was checked by someone else` };
  return {
    childId: a.childId, status: status as Returned["status"], reason: String(a.reason ?? "").slice(0, 600), output: String(a.output ?? "").slice(0, 4_000), tokens: Number.isSafeInteger(a.tokens) && (a.tokens as number) > 0 ? (a.tokens as number) : 0,
    workers: Array.isArray(a.workers) ? a.workers.filter((w): w is string => typeof w === "string").map((w) => w.toLowerCase().replace(/\s+/g, " ")) : [], ...(status === "done" ? { receipt } : {}),
  };
}

/** Its own small listener: other cells reach this and nothing else of Workbench. Off unless a port is given. */
export function serveCells(cells: Cells, port: number): { readonly port: number; stop(): Promise<void> } {
  const server = Bun.serve({ port, hostname: "127.0.0.1", maxRequestBodySize: MAX_BODY, fetch: (request) => cells.handle(request) });
  return { port: server.port!, stop: async () => { await server.stop(true); } };
}
