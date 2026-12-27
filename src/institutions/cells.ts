// Work between two cells. A cell is one Workbench with its own people, rules and records. A person in one cell invites another
// to give work to one named institution, within limits and until a date. What happens to that work is decided where it is done:
// the asking cell can neither move it nor settle it, and an answer it cannot verify is no answer.
//
// Every message is signed with the sender's Ed25519 key and names its receiver; the keys were exchanged once, in the invitation.
// Asking is safe to repeat (the case is named after the request), so a lost answer is asked for again. There is no broker: the
// waiting step is itself the durable record of what is still owed. Transport security is the network's: HTTPS, as
// `tailscale serve` gives, or loopback.
//
// Whether anything may be sent, accepted or gone on with is SEA-Forge's to decide, on each side its own (`authority.ts`).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, timingSafeEqual, verify } from "node:crypto";
import type { HandlerContext } from "@godspeedai/cognate-kernel-api";
import { canonicalJson } from "../canonicalJson.ts";
import { text } from "../experts/state.ts";
import type { SecretStore } from "../secrets.ts";
import { digestOfText, operationId, question, type Held, type Question, type Ruling, type WorkAuthority } from "./authority.ts";
import { readFacts, sha256, words } from "./manifest.ts";
import { heldOf, type AttentionItem, type Claim, type Resources, type Work } from "./mandates.ts";
import { apart, MAX_CHAIN, type InstitutionsService, type Returned } from "./service.ts";
import { caseThread, cellsThread, resourcesThread, workThread } from "./store.ts";
import type { Facts, Institution, InstitutionCase } from "./types.ts";

type Input = Record<string, unknown>;
type Kind = "join" | "ask" | "offers" | "ended";
interface Envelope { readonly v: 1; readonly from: string; readonly to: string; readonly kind: Kind | "answer"; readonly at: string; readonly re?: string; readonly body: Input }
export interface Signed { readonly envelope: Envelope; readonly signature: string }
interface Limits { readonly open: number; readonly perDay: number }
/** A cell that may ask us. `uses` is what each case for it takes up of the things there is only so much of. `url`: where to tell it something, when it said. */
interface Guest { readonly id: string; name: string; cellId: string | null; publicKey: string | null; readonly secretDigest: string; readonly joinBy: string; readonly institutionId: string; readonly workspaceId: string; limits: Limits; readonly uses?: readonly Claim[]; expiresAt: string; readonly by: string; status: "invited" | "active" | "withdrawn"; opened: { day: string; count: number }; url?: string; heard?: string }
/** A cell we may ask. `permission` is the name the other side knows it by: one cell may let us ask several of its teams. */
interface Host { readonly cellId: string; readonly permission?: string; readonly name: string; readonly url: string; readonly publicKey: string; readonly institution: string; readonly worldRef: string; expiresAt: string; readonly by: string; status: "active" | "left" }
/** A question SEA-Forge wants a person to answer. */
interface Wait { readonly q: Question; readonly approval: string; readonly until: string | null; readonly since: string; readonly about: About; answered?: true }
export interface About { readonly title: string; readonly asks: string; readonly institutionId: string; readonly caseId: string | null }
/** Still to be done after a case has ended: to have it settled, or to tell the other cell. */
type Owed = { readonly settle: { readonly caseId: string; readonly key: string }; readonly since: string } | { readonly tell: { readonly guest?: string; readonly host?: string; readonly body: Input }; readonly since: string };
interface Record_ { readonly schema: 1; guests: Record<string, Guest>; hosts: Record<string, Host>; waits?: Record<string, Wait>; owed?: Record<string, Owed> }
export type Said = Returned | { readonly waiting: string } | { readonly refused: string; readonly receipt?: unknown };
interface Ask { readonly requestId: string; readonly text: string; readonly facts: Facts; readonly doneWhen: readonly string[]; readonly chain: readonly string[] }
/** What another cell says it can do for us now. */
interface Offer { readonly institution: string; readonly steps: readonly { readonly id: string; readonly kind: string }[]; readonly open: number; readonly today: number; readonly free: readonly { readonly resource: string; readonly needs: number; readonly free: number }[]; readonly taking: boolean; readonly expiresAt: string }

const KEY = "institutions:cell-key", FRESH_MS = 5 * 60_000, MAX_BODY = 256 * 1024, JOIN_MS = 60 * 60_000, YEAR_MS = 366 * 86_400_000, MAX_WORKERS = 50, MAX_GUESTS = 500;
/** How long an answer from SEA-Forge is waited for on the spot. After that the work waits and the rest of Workbench goes on. */
const SOON_MS = 1_500;
/** What another cell offered is used for this long after it was heard. */
const OFFER_MS = 5 * 60_000;
/** A cell that has not asked for this long has lost what was held for it. */
export const LOST_MS = 24 * 3_600_000;
const HEARD_MS = 10 * 60_000, PER_MINUTE = 600, TELL_MS = 7 * 86_400_000;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/, WORLD = /^world:[^\s@]+@sha256:[0-9a-f]{64}$/;
const OFF = "Work for other machines needs SEA-Forge to decide about it and RealityTrace to check how it ended. Neither is switched on here. Set COGNATE_GOVERNANCE=sea-forge and the COGNATE_REALITYTRACE_ settings, as the page Connect two machines describes, and start Workbench again";
export const ANY = "cell:any:";
/** What a request is, whoever sends it and however often. */
const requestOf = (b: Input): string => sha256({ requestId: b.requestId, text: b.text, facts: b.facts, doneWhen: b.doneWhen, chain: b.chain });
const lines = (all: readonly string[]): string => `${all.join("\n")}\n`;
const cellIdOf = (publicKey: string): string => `cell_${createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex").slice(0, 32)}`;
const keyOf = (publicKey: string) => createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
/** What was said is kept by who said it, so that no cell can speak for another. */
const said = (participant: string, requestId: string): string => `${participant.slice("cell:".length).split("/")[0]!} ${requestId}`;
const limitsIn = (raw: unknown): Limits => { const l = (raw ?? {}) as Input; return { open: whole(l.open, "Cases open at once", 20), perDay: whole(l.perDay, "Cases a day", 500) }; };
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

/** How a case has to end, fixed when it is allowed: every step is over, and nobody settled or checked their own work. */
export const expectedOf = (i: Institution, caseId: string, request: string): string => lines([`case ${caseId}`, `request ${request}`, "ended done", ...i.manifest.interactions.map((x) => `step ${x.id} over`), ...apart(i.manifest).map((pair) => `apart ${pair}`)]);
/** How it did end, from its own record. */
const foundOf = (i: Institution, c: InstitutionCase): string => lines([
  `case ${c.caseId}`, `request ${c.request ?? ""}`, `ended ${c.status === "done" && !c.closed ? "done" : "given up"}`,
  ...i.manifest.interactions.map((x) => `step ${x.id} ${["done", "skipped"].includes(c.steps[x.id]!.status) ? "over" : "open"}`),
  ...apart(i.manifest, c, i.revisions.find((r) => r.revision === c.revision)!.bindings).map((pair) => `apart ${pair}`), `record ${recordOf(c)}`,
]);
/** The case as it is kept, without what was decided about it since. */
const recordOf = (c: InstitutionCase): string => sha256({ ...c, permits: undefined });
const sentExpected = (request: string, cellId: string): string => lines([`request ${request}`, `answered by ${cellId}`, "ended done"]);
const sentFound = (request: string, cellId: string, ended: string, receipt?: unknown): string => lines([`request ${request}`, ...(receipt ? [`answered by ${cellId}`, `answer ${sha256(receipt)}`] : []), `ended ${ended}`]);

interface Key { readonly cellId: string; readonly publicKey: string; readonly sign: (e: Envelope) => Signed }

export class Cells {
  #key: Promise<Key> | undefined;
  /** What the other cells said last. Lost at a restart, and then simply asked for again. */
  readonly #said = new Map<string, { said: Said; next: number; wait: number; asking: boolean; shape: string }>();
  /** What SEA-Forge said last to each question that is still open. */
  readonly #asked = new Map<string, { said?: Ruling; busy: boolean; next: number; wait: number }>();
  readonly #offers = new Map<string, { offer: Offer | null; at: number; tried: number }>();
  readonly #met = new Map<string, { minute: number; count: number }>();
  /** What is being settled or told, and when what did not work is tried again. */
  readonly #jobs = new Map<string, { busy?: Promise<void>; next: number; wait: number }>();
  readonly #up: number; #idle = false; #stopped = false;
  /** Without `authority` nothing is sent and nothing is accepted. One machine by itself does not need it. */
  constructor(readonly institutions: InstitutionsService, readonly secrets: SecretStore, readonly tenant: string, readonly authority: WorkAuthority | undefined, readonly now: () => number = Date.now, readonly send: typeof fetch = fetch) { this.#up = now(); }
  async stop(): Promise<void> { this.#stopped = true; await Promise.race([Promise.allSettled([...this.#jobs.values()].map((j) => j.busy)), Bun.sleep(3_000)]); }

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
    const got = await this.institutions.read<Record_>(this.tenant, cellsThread), record = got.record ?? { schema: 1 as const, guests: {}, hosts: {} }, before = got.record ? canonicalJson(record) : "", result = change(record);
    if (canonicalJson(record) !== before) { await this.institutions.write(this.tenant, cellsThread, record, got.version); this.#idle = false; }
    return result;
  }
  private iso(): string { return new Date(this.now()).toISOString(); }

  // ── what a person does ──
  async command(capability: string, input: Input, ctx: HandlerContext): Promise<unknown> {
    switch (capability) {
      case "cell.list": return this.list();
      case "cell.invite": return this.institutions.exclusive(() => this.invite(input, ctx));
      case "cell.join": return this.join(input, ctx);
      case "cell.renew": return this.institutions.exclusive(() => this.renew(input));
      case "cell.withdraw": return this.institutions.exclusive(() => this.withdraw(input, ctx));
      default: throw new Error(`Unsupported cell capability ${capability}`);
    }
  }
  private async list() {
    const { cellId } = await this.key(), r = await this.records(), now = this.iso();
    const state = (x: { status: string; expiresAt: string }) => (x.status === "active" && x.expiresAt <= now ? "expired" : x.status);
    const offers = new Map(await Promise.all(Object.entries(r.hosts).map(async ([key, h]) => [key, h.status === "active" ? await this.offer(key, h) : null] as const)));
    return {
      cellId, ready: this.authority !== undefined, ...(this.authority ? {} : { because: OFF }),
      mayAskUs: Object.values(r.guests).map((g) => ({ id: g.id, name: g.name, cellId: g.cellId, institutionId: g.institutionId, limits: g.limits, uses: g.uses ?? [], expiresAt: g.expiresAt, status: state(g), openedToday: g.opened.day === now.slice(0, 10) ? g.opened.count : 0 })),
      // An offer that is old, or from a cell that takes nothing now, is not shown as one.
      weMayAsk: Object.entries(r.hosts).map(([key, h]) => ({ participant: `cell:${key}`, cellId: h.cellId, name: h.name, institution: h.institution, worldRef: h.worldRef, url: h.url, expiresAt: h.expiresAt, status: state(h), offer: offers.get(key) ?? null })),
    };
  }
  /** What a cell offers now, asked for again when it is a minute old. Null when it has not been heard from, or takes nothing. */
  private async offer(key: string, host: Host): Promise<Offer | null> {
    let at = this.#offers.get(key);
    if (!at) this.#offers.set(key, at = { offer: null, at: 0, tried: -Infinity });
    if (this.now() - at.tried >= 60_000) {
      const known = at; known.tried = this.now();
      await Promise.race([Bun.sleep(SOON_MS), this.exchange(host, "offers", { permission: host.permission }).then(async (got) => {
        if (!got) { known.tried = this.now() - 55_000; return; }
        known.at = this.now(); known.offer = got.answer.ok === true ? readOffer(got.answer) : null;
        const until = known.offer?.expiresAt;
        if (until && until !== host.expiresAt) await this.institutions.exclusive(() => this.change((r) => { if (r.hosts[key]) r.hosts[key]!.expiresAt = until; }));
      }).catch(() => undefined)]);
    }
    return at.offer?.taking && at.offer.expiresAt > this.iso() && this.now() - at.at < OFFER_MS ? at.offer : null;
  }
  /** A connected cell that offers this team and has room for a case now, the one with the most room first. */
  async place(institution: string): Promise<string | undefined> {
    const found = await Promise.all(Object.entries((await this.records()).hosts).filter(([, h]) => h.status === "active" && h.institution === institution).map(async ([key, h]) => ({ key, offer: await this.offer(key, h) })));
    const best = found.flatMap((f) => (f.offer && Math.min(f.offer.open, f.offer.today) > 0 && f.offer.free.every((x) => x.free >= x.needs) ? [{ key: f.key, room: f.offer.open }] : [])).sort((x, y) => y.room - x.room || x.key.localeCompare(y.key))[0];
    // One case is not given to a place that was counted for another: the next one asks again.
    if (best) this.#offers.delete(best.key);
    return best && `cell:${best.key}`;
  }
  private async invite(input: Input, ctx: HandlerContext) {
    if (!this.authority) throw new Error(OFF);
    const { record } = await this.institutions.institution(ctx.tenant, input.institutionId), expiresAt = this.until(input.expiresAt), { cellId, publicKey } = await this.key();
    if (record.status !== "active") throw new Error("Start the organization before inviting anyone to it");
    const uses = (Array.isArray(input.uses) ? input.uses.slice(0, 8) : []).map((u: Input): Claim => ({ resource: words(u?.resource, "A resource", 120), amount: whole(u?.amount, "The amount", 1_000_000) }));
    const secret = randomBytes(32).toString("base64url"), id = `guest-${randomBytes(8).toString("hex")}`, url = address(input.url);
    const guest: Guest = { id, name: words(input.name, "name", 100), cellId: null, publicKey: null, secretDigest: sha256(secret), joinBy: new Date(this.now() + JOIN_MS).toISOString(), institutionId: record.institutionId, workspaceId: text(input.workspaceId, "workspaceId", 200), limits: limitsIn(input.limits), ...(uses.length ? { uses } : {}), expiresAt, by: ctx.actor.id, status: "invited", opened: { day: "", count: 0 } };
    await this.change((r) => {
      // The oldest that can no longer ask make room. One that is asked for again then gets no answer, like a stranger.
      const over = Object.values(r.guests).filter((g) => g.status === "withdrawn" || (g.status === "invited" && g.joinBy <= this.iso())).slice(0, Math.max(0, Object.keys(r.guests).length + 1 - MAX_GUESTS));
      for (const g of over) delete r.guests[g.id];
      if (Object.keys(r.guests).length >= MAX_GUESTS) throw new Error(`${MAX_GUESTS} cells may ask here already. Withdraw one first`);
      r.guests[id] = guest;
    });
    return { id, code: Buffer.from(JSON.stringify({ v: 1, url, cellId, publicKey, id, secret, institution: record.title, worldRef: record.worldRef, expiresAt: guest.expiresAt })).toString("base64url"), joinBy: guest.joinBy };
  }
  private until(raw: unknown): string { const until = Date.parse(String(raw)); if (!Number.isFinite(until) || until <= this.now() || until > this.now() + YEAR_MS) throw new Error("Say until when, at most a year ahead"); return new Date(until).toISOString(); }
  /** The same cell goes on under the same name, so nothing that names it has to change. */
  private async renew(input: Input) {
    const id = text(input.id, "id", 100), expiresAt = this.until(input.expiresAt), limits = input.limits === undefined ? undefined : limitsIn(input.limits);
    return this.change((r) => {
      const g = r.guests[id];
      if (!g) throw new Error("There is no such cell. The machine that does the work is where a permission is renewed");
      if (g.status !== "active") throw new Error(g.status === "invited" ? "It has not joined yet" : "That permission was withdrawn. Invite the machine again");
      g.expiresAt = expiresAt; if (limits) g.limits = limits;
      return { id, expiresAt, limits: g.limits };
    });
  }
  private async join(input: Input, ctx: HandlerContext) {
    if (!this.authority) throw new Error(OFF);
    let code: Input;
    try { code = JSON.parse(Buffer.from(words(input.code, "code", 4_000), "base64url").toString("utf8")) as Input; } catch { throw new Error("That invitation cannot be read. Copy all of it"); }
    const me = await this.key(), publicKey = String(code.publicKey), cellId = String(code.cellId), url = address(code.url);
    if (code.v !== 1 || cellId !== cellIdOf(publicKey)) throw new Error("That invitation is not whole. Ask for a new one");
    if (cellId === me.cellId) throw new Error("This is your own invitation. Use it in the other cell");
    const said = await this.exchange({ url, cellId, publicKey }, "join", { id: code.id, secret: code.secret, publicKey: me.publicKey, name: words(input.name, "name", 100), ...(input.url ? { url: address(input.url) } : {}) });
    if (said === null) throw new Error("The other cell cannot be reached. Nothing was joined");
    if (said.answer.ok !== true) throw new Error(`The other cell refused: ${String(said.answer.refused).slice(0, 200)}`);
    const host: Host = { cellId, permission: words(code.id, "id", 100), name: words(input.hostName ?? code.institution, "hostName", 100), url, publicKey, institution: words(code.institution, "institution", 100), worldRef: words(code.worldRef, "worldRef", 300), expiresAt: new Date(String(code.expiresAt)).toISOString(), by: ctx.actor.id, status: "active" };
    // Joining the same team again keeps its name, whoever holds a role by it. Another team of that cell gets a name of its own.
    const key = await this.institutions.exclusive(() => this.change((r) => {
      const same = Object.entries(r.hosts).find(([, h]) => h.cellId === cellId && h.institution === host.institution && h.worldRef === host.worldRef)?.[0], key = same ?? (r.hosts[cellId] ? `${cellId}/${host.permission}` : cellId);
      r.hosts[key] = host;
      return key;
    }));
    this.#offers.delete(key);
    return { participant: `cell:${key}`, institution: host.institution, expiresAt: host.expiresAt };
  }
  /** Ends it from either side. What the other cell still has going here is stopped, not only refused from now on. */
  private async withdraw(input: Input, ctx: HandlerContext) {
    const id = text(input.id, "id", 200), found = await this.change((r) => { const g = r.guests[id], h = r.hosts[id]; if (g) g.status = "withdrawn"; if (h) h.status = "left"; return g ?? h; });
    if (!found) throw new Error("There is no such cell");
    let stopped = 0;
    if ("limits" in found && found.cellId) for (const caseId of await this.openFor(found)) {
      await this.institutions.standing.close(ctx.tenant, caseId, "The cell that asked for this may no longer ask", ctx); stopped++;
    }
    return { id, status: "withdrawn", stopped };
  }

  /** The cases that are open here under one permission. */
  private async openFor(g: Guest): Promise<string[]> { return Object.entries((await this.work()).open).flatMap(([id, c]) => (c.cell === g.cellId && c.institutionId === g.institutionId ? [id] : [])); }
  private async work(): Promise<Pick<Work, "open">> { return (await this.institutions.read<Work>(this.tenant, workThread)).record ?? { open: {} }; }
  /** What is free of one resource. Nothing is, while nobody has said how much there is. */
  private async free(resource: string): Promise<number> { return ((await this.institutions.read<Resources>(this.tenant, resourcesThread)).record?.capacity[resource]?.amount ?? 0) - (heldOf(await this.work()).get(resource) ?? 0); }
  /** Why a case may not take up what it needs now, when that is so. What another case holds is never given twice. */
  async short(claims: readonly Claim[]): Promise<string | undefined> { for (const c of claims) if ((await this.free(c.resource)) < c.amount) return `${c.resource} is all in use`; return undefined; }

  async mayAsk(cellId: string): Promise<boolean> { return Object.values((await this.records()).guests).some((g) => g.cellId === cellId && g.status === "active"); }

  // ── what SEA-Forge decides ──
  /**
   * One question, with one answer however often it is asked. SEA-Forge is waited for only a moment; then the work waits, says so,
   * and the next turn looks again. No answer is never a yes. What it wants a person to decide is kept until somebody has.
   */
  async leave(asked: Question, about: About): Promise<{ readonly allowed: Held } | { readonly refused: string } | { readonly waiting: string }> {
    const port = this.authority;
    if (!port) return { waiting: "Waiting: SEA-Forge, which decides about work between machines, is switched off here" };
    const wait = (await this.records()).waits?.[asked.id], q = wait?.q ?? asked;
    let at = this.#asked.get(q.id);
    if (!at) this.#asked.set(q.id, at = { busy: false, next: 0, wait: 1_000 });
    if (!at.busy && this.now() >= at.next) {
      const known = at; known.busy = true;
      const asking = this.ruling(port, q, wait).catch((e: unknown): Ruling => ({ silent: e instanceof Error ? e.message : String(e) })).then((said) => { known.said = said; known.busy = false; known.wait = Math.min(known.wait * 2, 15_000); known.next = this.now() + known.wait; });
      await Promise.race([asking, Bun.sleep(SOON_MS)]);
    }
    const said = at.said;
    if (!said) return { waiting: "Waiting for SEA-Forge to say whether this may go ahead" };
    if ("silent" in said) return { waiting: /unreachable/.test(said.silent) ? "Waiting: SEA-Forge cannot be reached, and nothing goes ahead without it" : `Waiting: SEA-Forge gave no answer that can be used (${said.silent})` };
    if ("approval" in said) {
      if (!wait) await this.change((r) => { (r.waits ??= {})[q.id] = { q, approval: said.approval, until: said.until, since: this.iso(), about }; });
      return { waiting: "Waiting for a person to allow this" };
    }
    this.#asked.delete(q.id);
    if (wait) await this.change((r) => { delete r.waits![q.id]; });
    return "allowed" in said ? { allowed: { ...said.allowed, question: q } } : said;
  }
  private async ruling(port: WorkAuthority, q: Question, wait: Wait | undefined): Promise<Ruling> {
    if (!wait) return port.rule(q);
    const now = await port.standing(wait.approval);
    if (now === "approved" || now === "used") return port.rule(q, wait.approval);
    if (now === "rejected") return { refused: "The person SEA-Forge asked did not allow it" };
    if (now === "expired") return { refused: "Nobody answered SEA-Forge in time, so it is not allowed" };
    return now === "pending" ? { approval: wait.approval, until: wait.until } : { silent: "it does not say where the approval stands" };
  }
  /** What SEA-Forge wants a person to decide, for the one list of what needs somebody. */
  async matters(): Promise<AttentionItem[]> {
    const waits = Object.values((await this.records()).waits ?? {}).filter((w) => !w.answered && !(w.until && w.until <= this.iso()));
    return Promise.all(waits.map(async (w): Promise<AttentionItem> => {
      const { record: i } = await this.institutions.institution(this.tenant, w.about.institutionId);
      return {
        id: `authority:${w.q.id}`, kind: "authority", at: w.since, title: w.about.title, asks: w.about.asks, because: "SEA-Forge wants a person to decide this one", institutionId: i.institutionId, institution: i.title, worldRef: i.worldRef,
        mandateId: null, caseId: w.about.caseId, step: null, role: null, facts: {}, evidence: [], recommend: null, digest: sha256({ q: w.q, approval: w.approval }),
        choices: [{ id: "allow", label: "Allow it", then: "This goes ahead, once. Nothing else is allowed by it" }, { id: "refuse", label: "Do not allow it", then: "It is not done, and whoever waits for it is told" }],
      };
    }));
  }
  async answer(input: Input): Promise<unknown> {
    const item = (await this.matters()).find((m) => m.id === input.item), choice = input.choice;
    if (!item) throw new Error("That has been settled already. Nothing was changed");
    if (input.expectedDigest !== item.digest) throw new Error("This has changed since it was shown to you. Look again; nothing was changed");
    if (choice !== "allow" && choice !== "refuse") throw new Error("That is not one of the choices");
    const id = item.id.slice("authority:".length), wait = (await this.records()).waits![id]!;
    if (!this.authority) throw new Error(OFF);
    await this.authority.resolve(wait.approval, choice === "allow" ? "approved" : "rejected");
    await this.change((r) => { r.waits![id]!.answered = true; });
    this.#asked.delete(id);
    return { status: choice === "allow" ? "allowed" : "refused" };
  }
  /** Whether a cell's work may still go on, looked up without a record, just before a person's answer moves it. */
  async still(q: Question): Promise<"yes" | "no" | "unknown"> { return this.authority ? Promise.race([this.authority.still(q), Bun.sleep(5_000).then(() => "unknown" as const)]) : "unknown"; }
  /** The question about taking on a case for `asker`, here at the edge or when a team here hands it on. */
  accepting(asker: string, about: readonly unknown[], there: Institution, caseId: string, request: string, more: Question["claims"] = {}): { q: Question; expected: string } {
    const expected = expectedOf(there, caseId, request);
    return { expected, q: question("cell.work.accept", `cell:${asker}/institution:${there.institutionId}`, asker, about, { ...more, request, case: caseId, revision: there.revision, expects: digestOfText(expected) }) };
  }

  // ── asking ──
  private async exchange(host: { readonly url: string; readonly cellId: string; readonly publicKey: string }, kind: Kind, body: Input): Promise<{ answer: Input; receipt: Signed } | null> {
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
  private async host(participant: string): Promise<Host | undefined> { const h = (await this.records()).hosts[participant.slice("cell:".length)]; return h?.status === "active" ? h : undefined; }
  /** SEA-Forge is asked before anything about this work leaves. */
  async maySend(participant: string, ask: Ask, step: string, about: Omit<About, "asks">, asker?: string): ReturnType<Cells["leave"]> {
    const host = await this.host(participant), me = await this.key();
    if (!host) return { refused: "This machine is no longer connected to the one that holds it" };
    const request = requestOf(ask as unknown as Input), expected = sentExpected(request, host.cellId);
    const said = await this.leave(question("cell.work.send", `cell:${host.cellId}`, me.cellId, [host.cellId, ask.requestId, request], { request, case: about.caseId ?? "", step, ...(host.permission ? { permission: host.permission } : {}), expires: host.expiresAt, expects: digestOfText(expected), ...(asker ? { for_cell: asker } : {}) }), { ...about, asks: `May this be given to ${host.name}, on another machine?` });
    return "allowed" in said ? { allowed: { ...said.allowed, expected } } : said;
  }
  /** Never waits for the network: it says what is known, and asks again in the background when it is time to. */
  async ask(participant: string, ask: Ask, sent: Held, childId?: string): Promise<Said> {
    const host = await this.host(participant), key = said(participant, ask.requestId);
    if (!host) return { refused: "this cell is no longer connected to the one that holds it" };
    // Whether a permission that ran out still covers this is for the other cell to say: it knows what it had accepted in time.
    const at = this.#said.get(key) ?? { said: { waiting: `Asked ${host.name}` } as Said, next: 0, wait: 1_000, asking: false, shape: "" };
    this.#said.set(key, at);
    if (!at.asking && this.now() >= at.next && !("refused" in at.said) && !("childId" in at.said && ["done", "closed"].includes(at.said.status))) {
      at.asking = true;
      const { operationId: op, decisionId, ledgerEntry, worldRef } = sent;
      void this.exchange(host, "ask", { ...ask, permission: host.permission, had: childId, decision: { operationId: op, decisionId, ledgerEntry, worldRef } }).then(async (got) => {
        const said = got ? readAnswer(got.answer, got.receipt, host.name, { request: requestOf(ask as unknown as Input), accept: operationId("cell.work.accept", [(await this.key()).cellId, host.cellId, ask.requestId, requestOf(ask as unknown as Input)]) }) : { waiting: `${host.name} cannot be reached. Nothing is done here in its place` }, shape = canonicalJson("waiting" in said ? said : { ...said, receipt: null });
        // The longer nothing changes, the less often it is asked.
        at.wait = shape === at.shape ? Math.min(at.wait * 2, 60_000) : 1_000;
        // Unless it was told meanwhile that the work was given up: that is the last word.
        if (this.#said.get(key) === at) { at.said = said; at.shape = shape; }
        at.next = this.now() + at.wait; at.asking = false;
      });
    }
    return at.said;
  }
  forget(participant: string, requestId: string): void { this.#said.delete(said(participant, requestId)); }
  /** Keeps with the permission to send how the request ended, so that it can be settled. */
  ended(sent: Held, participant: string, ended: string, receipt?: unknown): void { sent.found ??= sentFound(String(sent.question.claims.request), participant.slice("cell:".length).split("/")[0]!, ended, receipt); }

  // ── what is still owed when a case has ended ──
  /** A case ended here. What was allowed for it is settled, and a cell that asked for it, or was asked, and has not heard is told. */
  async over(c: InstitutionCase): Promise<void> {
    const permits = Object.entries(c.permits ?? {}).filter(([key, p]) => p.held?.expected && !p.held.settled && !key.startsWith("step:")), since = this.iso();
    const tells: [string, Owed][] = [];
    if (c.closed && c.origin?.kind === "cell" && c.request) {
      const guest = Object.values((await this.records()).guests).find((g) => g.cellId === c.origin!.id && g.institutionId === c.institutionId && g.url);
      if (guest) tells.push([`tell ${c.caseId}`, { tell: { guest: guest.id, body: { requestId: c.origin.step, childId: c.caseId, reason: c.reason } }, since }]);
    }
    if (c.closed) for (const [n, run] of Object.entries(c.runs)) {
      const held = c.permits?.[`send:${n}:${run.try}`]?.held;
      if (held && !held.found && run.cell) tells.push([`tell ${c.caseId}:${n}:${run.try}`, { tell: { host: run.cell.slice("cell:".length), body: { requestId: `${c.caseId}:${n}:${run.try}`, reason: c.reason } }, since }]);
    }
    const waits = Object.values((await this.records()).waits ?? {}).filter((w) => w.about.caseId === c.caseId);
    if (!permits.length && !tells.length && !waits.length) return;
    await this.change((r) => {
      const owed = (r.owed ??= {});
      for (const [key] of permits) owed[`${c.caseId} ${key}`] ??= { settle: { caseId: c.caseId, key }, since };
      for (const [key, tell] of tells) owed[key] ??= tell;
      for (const w of waits) delete r.waits![w.q.id];
    });
  }
  /** A request ended while its case goes on. */
  async owe(caseId: string, key: string): Promise<void> { await this.change((r) => { (r.owed ??= {})[`${caseId} ${key}`] ??= { settle: { caseId, key }, since: this.iso() }; }); }
  /** The loop's turn. It reads one record when something may be owed, and nothing otherwise. */
  async turn(): Promise<void> {
    if (this.#idle || this.#stopped) return;
    this.#idle = true;
    const r = await this.records(), holding = Object.values(r.guests).filter((g) => g.uses?.length && g.cellId);
    if (Object.keys(r.owed ?? {}).length || holding.length) this.#idle = false;
    for (const [key, owed] of Object.entries(r.owed ?? {})) {
      const job = this.#jobs.get(key) ?? { next: 0, wait: 500 };
      this.#jobs.set(key, job);
      if (job.busy || this.now() < job.next) continue;
      job.busy = ("settle" in owed ? this.settle(key, owed.settle) : this.tell(key, owed)).then((done) => { if (done) this.#jobs.delete(key); }, (e: unknown) => { if (!this.#stopped) console.warn(`[cells] ${key}: ${e instanceof Error ? e.message : String(e)}`); }).finally(() => { job.busy = undefined; job.wait = Math.min(job.wait * 2, 60_000); job.next = this.now() + job.wait; });
    }
    // The one rule by which something held for another cell becomes free without it: that cell has not asked for a day, counted only
    // while this one was there to hear it. The case is given up with it, so that nothing goes on using what somebody else now has.
    for (const g of holding) if (this.now() - Math.max(Date.parse(g.heard ?? "") || 0, this.#up) > LOST_MS) for (const caseId of await this.openFor(g)) {
      await this.institutions.exclusive(() => this.institutions.standing.close(this.tenant, caseId, `${g.name}, which asked for this, has not been heard from for a day. What was kept for it is free again`, asPerson(this.tenant, g.by)));
    }
  }
  private async tell(key: string, owed: Extract<Owed, { tell: unknown }>): Promise<boolean> {
    const r = await this.records(), g = r.guests[owed.tell.guest ?? ""], h = r.hosts[owed.tell.host ?? ""], to = g?.url && g.cellId && g.publicKey ? { url: g.url, cellId: g.cellId, publicKey: g.publicKey } : h;
    // Any answer will do: it was heard. One that stays silent hears it when it asks next.
    const over = !to || this.now() - Date.parse(owed.since) > TELL_MS || (await this.exchange(to, "ended", { ...owed.tell.body, permission: h?.permission })) !== null;
    if (over) await this.institutions.exclusive(() => this.change((x) => { delete x.owed?.[key]; }));
    return over;
  }
  /** RealityTrace compares, SEA-Forge settles, and each is written down before the next, so that a stop repeats neither. */
  private async settle(name: string, { caseId, key }: { readonly caseId: string; readonly key: string }): Promise<boolean> {
    const port = this.authority, held = async () => { const got = await this.institutions.read<InstitutionCase>(this.tenant, caseThread(caseId)); return { c: got.record, version: got.version, held: got.record?.permits?.[key]?.held }; };
    const keep = (change: (h: Held) => void) => this.institutions.exclusive(async () => { const now = await held(); if (!now.held) return; change(now.held); await this.institutions.write(this.tenant, caseThread(caseId), now.c, now.version); });
    const drop = async () => { await this.institutions.exclusive(() => this.change((r) => { delete r.owed?.[name]; })); return true; };
    let at = await held();
    if (!at.c || !at.held?.expected || at.held.settled) return drop();
    if (!port) return false;
    if (!at.held.found) {
      const over = at.c.closed || at.c.status === "done";
      if (!over) return key.startsWith("send:") ? drop() : false;
      const { record } = await this.institutions.institution(this.tenant, at.c.institutionId), c = at.c;
      await keep((h) => { h.found = key === "accept" ? foundOf(record, c) : sentFound(String(h.question.claims.request), "", "given up here"); });
      at = await held();
    }
    if (!at.held!.seen) { const seen = await port.observe(at.held!); await keep((h) => { h.seen = seen; }); at = await held(); }
    const settled = await port.settle(at.held!, at.held!.seen!);
    await keep((h) => { h.settled = settled; });
    return drop();
  }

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
