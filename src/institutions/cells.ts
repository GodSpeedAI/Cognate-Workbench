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
import { canonicalJson as jcsNfc, verifyAuthorityDecision, verifyReceiptProof, type LedgerTrust } from "@godspeedai/cognate-runtime-bun";
import { canonicalJson } from "../canonicalJson.ts";
import { text } from "../experts/state.ts";
import type { SecretStore } from "../secrets.ts";
import { buildEvaluationCriterion, criterionDigest, digestOfText, operationId, question, type CepEvaluationCriterion, type Held, type Question, type Ruling, type Slot, type WorkAuthority } from "./authority.ts";
import { doer, readFacts, sha256, words } from "./manifest.ts";
import { heldOf, type AttentionItem, type Claim, type Resources, type Work } from "./mandates.ts";
import { apart, digestOf, MAX_CHAIN, type InstitutionsService, type Returned } from "./service.ts";
import { askedThread, caseThread, cellsThread, resourcesThread, workThread } from "./store.ts";
import type { Facts, Institution, InstitutionCase } from "./types.ts";

type Input = Record<string, unknown>;
type Kind = "join" | "ask" | "offers" | "ended";
interface Envelope { readonly v: 1; readonly from: string; readonly to: string; readonly kind: Kind | "answer"; readonly at: string; readonly re?: string; readonly body: Input }
export interface Signed { readonly envelope: Envelope; readonly signature: string }
interface Limits { readonly open: number; readonly perDay: number }
/** A cell that may ask us. `uses` is what each case for it takes up of the things there is only so much of. `url`: where to tell it something, when it said. */
interface Guest { readonly id: string; name: string; cellId: string | null; publicKey: string | null; readonly secretDigest: string; readonly joinBy: string; readonly institutionId: string; readonly workspaceId: string; limits: Limits; readonly uses?: readonly Claim[]; expiresAt: string; readonly by: string; status: "invited" | "active" | "withdrawn"; opened: { day: string; count: number }; url?: string; heard?: string; /** What it gave up before it came here. */ /** Requests whose case was lost here. */ lost?: string[]; dropped?: string[]; /** The permission that took the place of this one when it had run out. */ next?: string }
/** A cell we may ask. `permission` is the name the other side knows it by: one cell may let us ask several of its teams. */
interface Host { readonly cellId: string; readonly permission?: string; readonly name: string; readonly url: string; readonly publicKey: string; readonly institution: string; readonly worldRef: string; expiresAt: string; readonly by: string; status: "active" | "left"; /** The model its SEA-Forge has said it decides under, the latest last. */ worlds?: string[]; /** The pinned Ed25519 ledger signing key of the other cell's SEA-Forge. */ ledgerTrust?: LedgerTrust }
/** A question SEA-Forge wants a person to answer. */
interface Wait { readonly q: Question; readonly approval: string; readonly until: string | null; readonly since: string; readonly about: About; answered?: true }
export interface About { readonly title: string; readonly asks: string; readonly institutionId: string; readonly caseId: string | null }
/** One matter for a person, with what every such item says besides. */
type Matter = AttentionItem & { readonly since: string; readonly who: { readonly institution: string; readonly holder: string }; readonly stake: string; readonly ifNothing: string };
/** Still to be done after a case has ended: to have it settled, or to tell the other cell. */
type Owed = { readonly settle: { readonly caseId: string; readonly key: string }; readonly since: string } | { readonly tell: { readonly guest?: string; readonly host?: string; readonly body: Input }; readonly since: string };
interface Record_ { readonly schema: 1; guests: Record<string, Guest>; hosts: Record<string, Host>; turns?: Record<string, number>; waits?: Record<string, Wait>; owed?: Record<string, Owed> }
export type Said = Returned | { readonly waiting: string } | { readonly refused: string; readonly receipt?: unknown };
interface Ask { readonly requestId: string; readonly text: string; readonly facts: Facts; readonly doneWhen: readonly string[]; readonly chain: readonly string[]; readonly originPermission?: string; readonly originClaims?: readonly Claim[] }
/** What another cell says it can do for us now. */
interface Offer { readonly institution: string; readonly steps: readonly { readonly id: string; readonly kind: string; readonly resource?: string }[]; readonly open: number; readonly today: number; readonly free: readonly { readonly resource: string; readonly needs: number; readonly free: number }[]; readonly taking: boolean; readonly expiresAt: string }

const KEY = "institutions:cell-key", FRESH_MS = 5 * 60_000, MAX_BODY = 512 * 1024, JOIN_MS = 60 * 60_000, YEAR_MS = 366 * 86_400_000, MAX_WORKERS = 50, MAX_GUESTS = 500;
/** How long an answer from SEA-Forge is waited for on the spot. After that the work waits and the rest of Workbench goes on. */
const SOON_MS = 1_500;
/** A yes counts for this long after SEA-Forge gave it. Whatever has not begun by then is asked about again. */
export const FRESH_YES_MS = 5 * 60_000;
/** What starts a step has to have been decided just before. Longer than one question is waited for, and no longer than it has to be. SEA-Forge is on this machine, so both read one clock. */
const START_YES_MS = 10_000;
/** With SEA-Forge switched off new work is refused. What was taken on before stands still: nothing of it starts, and it goes on when SEA-Forge is back. */
const STANDS = "Nothing more is started: SEA-Forge, which decides about work between machines, is switched off here";
/** What another cell offered is used for this long after it was heard. */
const OFFER_MS = 5 * 60_000;
/** A cell that has not asked for this long has lost what was held for it. */
export const LOST_MS = 24 * 3_600_000;
/** So many lost cases of one cell are remembered by name. */
const MAX_LOST = 200;
const HEARD_MS = 10 * 60_000, PER_MINUTE = 600, TELL_MS = 7 * 86_400_000;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/, WORLD = /^world:[^\s@]+@sha256:[0-9a-f]{64}$/;
const OFF = "Work for other machines needs SEA-Forge to decide about it and RealityTrace to check how it ended. Neither is switched on here. Set COGNATE_GOVERNANCE=sea-forge and the COGNATE_REALITYTRACE_ settings, as the page Connect two machines describes, and start Workbench again";
export const ANY = "cell:any:";
/** What a request is, whoever sends it and however often. Every word of it that can change what is taken up is part of it, so an approval is for that and no other. */
const requestOf = (b: Input): string => sha256({ requestId: b.requestId, text: b.text, facts: b.facts, doneWhen: b.doneWhen, chain: b.chain, ...(b.originPermission ? { originPermission: b.originPermission } : {}), ...(b.originClaims !== undefined ? { originClaims: b.originClaims } : {}), ...(b.claims !== undefined ? { claims: b.claims } : {}), ...(b.uses !== undefined ? { uses: b.uses } : {}) });
const LEFT = "This machine is no longer connected to the one that holds it", CHANGED = "it is not what SEA-Forge was asked about before. Try it again";
/** Where the permission to send one try of one stage is kept with its case. */
export const sendKey = (n: string, attempt: number): string => `send:${n}:${attempt}`;
/** The permission a case came in by. One that ran out and was given anew goes on as the one that took its place, and as no other. */
function permissionOf(r: Record_, id: string | undefined, cellId: string | undefined, institutionId: string | undefined): Guest | undefined {
  const theirs = Object.values(r.guests).filter((g) => g.cellId !== null && g.cellId === cellId && (institutionId === undefined || g.institutionId === institutionId));
  // A case from before this was written down.
  if (id === undefined) return theirs.find((g) => g.status === "active") ?? theirs[0];
  let g = r.guests[id];
  for (let n = 0; g?.next && n < MAX_GUESTS; n++) g = r.guests[g.next];
  return g && theirs.includes(g) ? g : undefined;
}
/** The same question, however often it had to be put. */
const same = (a: Question, b: Question): boolean => canonicalJson({ ...a, id: "" }) === canonicalJson({ ...b, id: "" });
/** The rules the other SEA-Forge says it decides under. */
/** What one request was sent under: the permit in force, and those it replaced, each of which is still to be settled. */
export const sentUnder = (c: InstitutionCase, key: string): [string, Held][] => Object.entries(c.permits ?? {}).flatMap(([k, p]): [string, Held][] => ((k === key || k.startsWith(`${key}#`)) && p.held ? [[k, p.held]] : []));
const governsOf = (a: Input): string | undefined => (typeof a.governs === "string" && WORLD.test(a.governs) ? a.governs : undefined);
const HEX64 = /^[0-9a-f]{64}$/;
const ledgerTrustOf = (a: Input): LedgerTrust | undefined => {
  const t = a.ledgerTrust;
  if (!t || typeof t !== "object" || Array.isArray(t)) return undefined;
  const o = t as Input;
  if (typeof o.key_id === "string" && o.key_id && o.algorithm === "ed25519" && typeof o.public_key === "string" && HEX64.test(o.public_key)) {
    return { key_id: o.key_id, algorithm: "ed25519", public_key: o.public_key };
  }
  return undefined;
};
const sha256Domain = (domain: string, body: string): string => `sha256:${createHash("sha256").update(Buffer.concat([Buffer.from(domain, "utf8"), Buffer.from([0]), Buffer.from(body, "utf8")])).digest("hex")}`;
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

/** A team as it was: its rules and who held each role. */
const teamOf = (i: Institution, revision: number): string => digestOf(i.manifestDigest, i.revisions.find((r) => r.revision === revision)!.bindings);
/** How a case has to end, fixed when it is allowed: that team did it, every step is over, and nobody settled or checked their own work. */
export const expectedOf = (i: Institution, caseId: string, request: string): string => lines([`case ${caseId}`, `request ${request}`, `team ${teamOf(i, i.revision)}`, "ended done", ...i.manifest.interactions.map((x) => `step ${x.id} over`), ...apart(i.manifest).map((pair) => `apart ${pair}`)]);
/** How it did end, from its own record. */
const foundOf = (i: Institution, c: InstitutionCase): string => lines([
  `case ${c.caseId}`, `request ${c.request ?? ""}`, `team ${teamOf(i, c.revision)}`, `ended ${c.status === "done" && !c.closed ? "done" : "given up"}`,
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
  readonly #said = new Map<string, { said: Said; next: number; wait: number; asking: boolean; shape: string; at: number ; /** Why it waits, as this machine saw it. What decides goes by this, never by the words of the other one. */ why?: "unreached" | "took-nothing" | undefined}>();
  /** What SEA-Forge has answered and nobody has read yet. It is read once: a second look gets a second answer. */
  readonly #asked = new Map<string, { readonly q: Question; said?: Ruling | { readonly spent: true }; busy: boolean; next: number; wait: number; note: string; at: number }>();
  readonly #offers = new Map<string, { offer: Offer | null; at: number; tried: number }>();
  readonly #met = new Map<string, { minute: number; count: number }>();
  /** What is being settled or told, and when what did not work is tried again. */
  readonly #jobs = new Map<string, { busy?: Promise<void>; next: number; wait: number }>();
  readonly #up: number; #idle = false; #stopped = false;
  #swept = 0;
  /** Without `authority` nothing is sent and nothing is accepted. One machine by itself does not need it. */
  constructor(readonly institutions: InstitutionsService, readonly secrets: SecretStore, readonly tenant: string, readonly authority: WorkAuthority | undefined, readonly now: () => number = Date.now, readonly send: typeof fetch = fetch) { this.#up = now(); }
  async stop(): Promise<void> { this.#stopped = true; await Promise.race([Promise.allSettled([...this.#jobs.values()].map((j) => j.busy)), Bun.sleep(3_000)]); }

  /** Made once, however many ask for it at the same moment. */
  private key(): Promise<Key> { return (this.#key ??= this.makeKey().catch((e: unknown) => { this.#key = undefined; throw e; })); }
  async selfCellId(): Promise<string> { return (await this.key()).cellId; }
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
      mayAskUs: Object.values(r.guests).map((g) => ({ standing: "declared" as const, openedStanding: "observed" as const, id: g.id, name: g.name, cellId: g.cellId, institutionId: g.institutionId, limits: g.limits, uses: g.uses ?? [], expiresAt: g.expiresAt, status: state(g), openedToday: g.opened.day === now.slice(0, 10) ? g.opened.count : 0 })),
      // An offer that is old, or from a cell that takes nothing now, is not shown as one.
      weMayAsk: Object.entries(r.hosts).map(([key, h]) => ({ standing: "declared" as const, participant: `cell:${key}`, cellId: h.cellId, name: h.name, institution: h.institution, worldRef: h.worldRef, url: h.url, expiresAt: h.expiresAt, status: state(h), offer: offers.get(key) ?? null })),
    };
  }
  /** What a cell offers now, asked for again when it is a minute old or when `fresh` is requested (e.g. before placing work). Null when it has not been heard from, refused, or takes nothing. */
  private async offer(key: string, host: Host, fresh = false): Promise<Offer | null> {
    let at = this.#offers.get(key);
    if (!at) this.#offers.set(key, at = { offer: null, at: 0, tried: -Infinity });
    if (fresh || this.now() - at.tried >= 60_000) {
      const known = at; known.tried = this.now();
      let answered = false;
      await Promise.race([Bun.sleep(SOON_MS), this.exchange(host, "offers", { permission: host.permission }).then(async (got) => {
        answered = true;
        if (!got) { known.offer = null; known.at = 0; known.tried = this.now() - 55_000; return; }
        known.at = this.now(); known.offer = got.answer.ok === true ? readOffer(got.answer) : null;
        const until = known.offer?.expiresAt;
        // A later time means it was renewed. That, and joining, are the only times its rules are taken note of.
        const governs = governsOf(got.answer), trust = ledgerTrustOf(got.answer);
        if ((until && until !== host.expiresAt) || (trust && !host.ledgerTrust)) await this.institutions.exclusive(() => this.change((r) => {
          const h = r.hosts[key]; if (!h) return;
          if (until && until !== h.expiresAt) { h.expiresAt = until; if (governs && !h.worlds?.includes(governs)) h.worlds = [...(h.worlds ?? []), governs].slice(-20); }
          if (trust && !h.ledgerTrust) h.ledgerTrust = trust;
        }));
      }).catch(() => { answered = true; known.offer = null; known.at = 0; })]);
      if (fresh && !answered) return null;
    }
    return at.offer?.taking && at.offer.expiresAt > this.iso() && this.now() - at.at < OFFER_MS ? at.offer : null;
  }
  /** A connected cell that offers this team, makes what the step needs and has room for a case now, the one with the most room first. */
  async place(institution: string, needs?: string): Promise<string | undefined> {
    const found = await Promise.all(Object.entries((await this.records()).hosts).filter(([, h]) => h.status === "active" && h.institution === institution).map(async ([key, h]) => ({ key, offer: await this.offer(key, h, true) })));
    const makes = (o: Offer) => o.institution === institution && (needs === undefined || o.steps.some((s) => s.resource?.toLowerCase() === needs.toLowerCase()));
    const best = found.flatMap((f) => (f.offer && makes(f.offer) && Math.min(f.offer.open, f.offer.today) > 0 && f.offer.free.every((x) => x.free >= x.needs) ? [{ key: f.key, room: f.offer.open }] : [])).sort((x, y) => y.room - x.room || x.key.localeCompare(y.key))[0];
    // One case is not given to a place that was counted for another: the next one asks again.
    if (best) this.#offers.delete(best.key);
    return best && `cell:${best.key}`;
  }
  private async invite(input: Input, ctx: HandlerContext) {
    if (!this.authority) throw new Error(OFF);
    const { record } = await this.institutions.institution(ctx.tenant, input.institutionId), expiresAt = this.until(input.expiresAt), { cellId, publicKey } = await this.key();
    if (record.status !== "active") throw new Error("Start the organization before inviting anyone to it");
    const uses = (Array.isArray(input.uses) ? input.uses.slice(0, 8) : []).map((u: Input): Claim => ({ resource: words(u?.resource, "A resource", 120), amount: whole(u?.amount, "The amount", 1_000_000) }));
    if (new Set(uses.map((u) => u.resource)).size !== uses.length) throw new Error("A resource is named twice");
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
    const trust = ledgerTrustOf(said.answer);
    const host: Host = { cellId, permission: words(code.id, "id", 100), name: words(input.hostName ?? code.institution, "hostName", 100), url, publicKey, institution: words(code.institution, "institution", 100), worldRef: words(code.worldRef, "worldRef", 300), expiresAt: new Date(String(code.expiresAt)).toISOString(), by: ctx.actor.id, status: "active", ...(governsOf(said.answer) ? { worlds: [governsOf(said.answer)!] } : {}), ...(trust ? { ledgerTrust: trust } : {}) };
    // Joining the same team again keeps its name, whoever holds a role by it. Another team of that cell gets a name of its own.
    const key = await this.institutions.exclusive(() => this.change((r) => {
      const same = Object.entries(r.hosts).find(([, h]) => h.cellId === cellId && h.institution === host.institution && h.worldRef === host.worldRef)?.[0], key = same ?? (r.hosts[cellId] ? `${cellId}/${host.permission}` : cellId);
      r.hosts[key] = host;
      // The oldest that were left make room, once nothing has to be told to them any more.
      const told = new Set(Object.values(r.owed ?? {}).flatMap((o) => ("tell" in o && o.tell.host ? [o.tell.host] : [])));
      for (const [k] of Object.entries(r.hosts).filter(([k, h]) => h.status === "left" && !told.has(k)).slice(0, Math.max(0, Object.keys(r.hosts).length - MAX_GUESTS))) { delete r.hosts[k]; this.#offers.delete(k); }
      return key;
    }));
    this.#offers.delete(key);
    return { participant: `cell:${key}`, institution: host.institution, expiresAt: host.expiresAt };
  }
  /** Ends it from either side. What is still going on for it, here or there, is stopped, not only refused from now on. */
  private async withdraw(input: Input, ctx: HandlerContext) {
    const id = text(input.id, "id", 200), { guest, host } = await this.change((r) => { const guest = r.guests[id], host = r.hosts[id]; if (guest) guest.status = "withdrawn"; if (host) host.status = "left"; return { guest, host }; });
    if (!guest && !host) throw new Error("There is no such cell");
    let stopped = 0;
    if (guest?.cellId) for (const caseId of await this.openFor(guest)) { await this.institutions.standing.close(ctx.tenant, caseId, "The cell that asked for this may no longer ask", ctx); stopped++; }
    if (host) for (const [caseId, open] of Object.entries((await this.work()).open)) {
      const got = await this.institutions.read<InstitutionCase>(ctx.tenant, caseThread(caseId)), c = got.record;
      const ours = c ? Object.entries(c.runs).flatMap(([n, run]) => (run.cell === `cell:${id}` && !c.permits?.[sendKey(n, run.try)]?.held?.found ? [n] : [])) : [];
      if (!c || !ours.length) continue;
      const { record } = await this.institutions.institution(ctx.tenant, open.institutionId);
      let at = got.version;
      for (const n of ours) await this.letGo(c, n, "The cell that asked for this has ended the connection", async () => { at = await this.institutions.write(ctx.tenant, caseThread(caseId), c, at); });
      await this.institutions.advance(record, c, at, ctx); stopped++;
    }
    return { id, status: "withdrawn", stopped };
  }

  /** The cases that are open here under one permission. */
  private async openFor(g: Guest): Promise<string[]> { const r = await this.records(); return Object.entries((await this.work()).open).flatMap(([id, c]) => (c.cell !== undefined && permissionOf(r, c.permission, c.cell, c.institutionId)?.id === g.id ? [id] : [])); }
  private async work(): Promise<Pick<Work, "open">> { return (await this.institutions.read<Work>(this.tenant, workThread)).record ?? { open: {} }; }
  /** What is free of one resource. Nothing is, while nobody has said how much there is. */
  private async free(resource: string): Promise<number> { return ((await this.institutions.read<Resources>(this.tenant, resourcesThread)).record?.capacity[resource]?.amount ?? 0) - (heldOf(await this.work()).get(resource) ?? 0); }
  /** Why a case may not take up what it needs now, when that is so. What another case holds is never given twice. */
  async short(claims: readonly Claim[]): Promise<string | undefined> { for (const c of claims) if ((await this.free(c.resource)) < c.amount) return `${c.resource} is all in use`; return undefined; }

  async mayAsk(open: { readonly cell?: string; readonly permission?: string; readonly institutionId: string }): Promise<boolean> { return permissionOf(await this.records(), open.permission, open.cell, open.institutionId)?.status === "active"; }

  // ── what SEA-Forge decides ──
  /**
   * The one gate. Nothing for another cell is sent, taken on, begun or answered by a person without coming through here at that moment. What was
   * allowed a moment ago for exactly this still counts; anything older is asked about again, since what SEA-Forge once said it says
   * again for good. Only something that has begun, and is on record as begun, goes on without it.
   */
  async use(slot: Slot, asked: Question, about: About, options?: { readonly fresh?: boolean }): Promise<{ readonly allowed: Held } | { readonly refused: string } | { readonly waiting: string }> {
    const reuse = !options?.fresh;
    if (reuse && this.authority && slot.held && same(slot.held.question, asked) && this.fresh(slot.held.at)) return { allowed: slot.held };
    // Which turn it is stays on record here too: a slot is lost with a refusal to wait or a stop, and an old turn must not be asked again.
    const knownTurn = (await this.records()).turns?.[asked.id];
    slot.turn = Math.max(slot.turn ?? 1, knownTurn ?? 1);
    const currentId = (slot.turn ?? 1) === 1 ? asked.id : `${asked.id}-${slot.turn}`;
    const active = this.#asked.get(currentId);
    const hasWait = Boolean((await this.records()).waits?.[currentId]);
    const hasPendingRuling = Boolean(active && (active.busy || (active.said && !("allowed" in active.said)) || /cannot be reached/.test(active.note)));
    // When re-checking an unstarted step or unsent request, never reuse an earlier permit or delayed allow from a prior turn.
    // Keep polling the same turn while a persisted human approval is pending, a non-allow ruling is unconsumed, or SEA-Forge is unreachable.
    if (!reuse && !hasWait && !hasPendingRuling && (slot.held !== undefined || knownTurn !== undefined || active !== undefined)) {
      if (active) this.#asked.delete(currentId);
      const next = (slot.turn = (slot.turn ?? 1) + 1);
      await this.change((r) => { r.turns = Object.fromEntries([...Object.entries(r.turns ?? {}).filter(([id]) => id !== asked.id), [asked.id, next]].slice(-500)); });
    }
    for (let n = 0; ; n++) {
      if (n > 50) return { waiting: "Waiting: by the clock here every answer of SEA-Forge is an old one. The two clocks do not agree" };
      const waitMs = !reuse && n > 0 ? Math.min(SOON_MS * Math.pow(2, Math.min(n, 2)), 6_000) : !reuse ? Math.min(SOON_MS * 2, 3_000) : SOON_MS;
      const said = await this.leave(asked, slot.turn ?? 1, about, !reuse, waitMs);
      if ("stale" in said) {
        const next = (slot.turn = (slot.turn ?? 1) + 1);
        // While SEA-Forge cannot be reached it is asked less and less often, under whatever name.
        if (said.backoff) this.#asked.set(`${asked.id}-${next}`, { q: { ...asked, id: `${asked.id}-${next}` }, busy: false, next: 0, wait: said.backoff, note: "Waiting for SEA-Forge to say whether this may go ahead", at: this.now() });
        await this.change((r) => { r.turns = Object.fromEntries([...Object.entries(r.turns ?? {}).filter(([id]) => id !== asked.id), [asked.id, next]].slice(-500)); });
        continue;
      }
      if ("allowed" in said) slot.held = said.allowed;
      return said;
    }
  }
  private async turnOf(id: string, slot: Slot): Promise<number> { return Math.max(slot.turn ?? 1, (await this.records()).turns?.[id] ?? 1); }
  private fresh(at: string, within = FRESH_YES_MS): boolean { return this.now() - Date.parse(at) <= within; }
  /**
   * One question, with one answer however often it is asked. SEA-Forge is waited for only a moment; then the work waits, says so,
   * and the next turn looks again. No answer is never a yes. What it wants a person to decide is kept until somebody has.
   */
  private async leave(asked: Question, turn: number, about: About, mustBeFresh = false, waitMs = SOON_MS): Promise<{ readonly allowed: Held } | { readonly refused: string } | { readonly waiting: string } | { readonly stale: true; readonly backoff?: number }> {
    const port = this.authority;
    if (!port) return { waiting: STANDS };
    const q: Question = turn === 1 ? asked : { ...asked, id: `${asked.id}-${turn}` }, wait = (await this.records()).waits?.[q.id], before = wait?.q ?? this.#asked.get(q.id)?.q;
    const forget = async () => { this.#asked.delete(q.id); if (wait) await this.change((r) => { delete r.waits![q.id]; }); };
    // Asked before with something else in it. A yes to that is no yes to this.
    if (before && !same(before, q)) { await forget(); return { refused: CHANGED }; }
    let at = this.#asked.get(q.id);
    const hadCachedSaid = at?.said !== undefined;
    if (!at) this.#asked.set(q.id, at = { q, busy: false, next: 0, wait: 1_000, note: "Waiting for SEA-Forge to say whether this may go ahead", at: 0 });
    at.at = this.now();
    if (!at.said && !at.busy && this.now() >= at.next) {
      const known = at; known.busy = true;
      const asking = this.ruling(port, q, wait).catch((e: unknown): Ruling => ({ silent: e instanceof Error ? e.message : String(e) })).then((said) => { known.said = said; known.busy = false; known.wait = Math.min(known.wait * 2, 15_000); known.next = this.now() + known.wait; });
      await Promise.race([asking, Bun.sleep(waitMs)]);
    }
    const said = at.said;
    at.said = undefined;
    if (!said) return { waiting: at.note };
    // Put to SEA-Forge before, and its answer is not here: it is asked about anew, never again under that name.
    if ("spent" in said) { const { wait: backoff } = at; await forget(); return { stale: true, backoff }; }
    if ("silent" in said && /ledger_integrity|request_id_reused/.test(said.silent)) { await forget(); return { refused: CHANGED }; }
    if ("silent" in said) return { waiting: at.note = /unreachable/.test(said.silent) ? "Waiting: SEA-Forge cannot be reached, and nothing goes ahead without it" : `Waiting: SEA-Forge gave no answer that can be used (${said.silent})` };
    if ("approval" in said) {
      if (!wait) await this.change((r) => { for (const [id, w] of Object.entries(r.waits ??= {})) if (Date.parse(w.until ?? w.since) + TELL_MS < this.now()) delete r.waits[id]; r.waits[q.id] = { q, approval: said.approval, until: said.until, since: this.iso(), about }; });
      return { waiting: at.note = "Waiting for a person to allow this" };
    }
    if ("refused" in said) { await forget(); return said; }
    if (mustBeFresh && hadCachedSaid) { await forget(); return { stale: true }; }
    if (!this.fresh(said.allowed.at, mustBeFresh ? START_YES_MS : FRESH_YES_MS)) { await forget(); return { stale: true }; }
    await forget();
    return { allowed: { ...said.allowed, question: q } };
  }
  /**
   * SEA-Forge answers one name once and repeats that for good, whatever its policy says by then. So each name is written down before
   * it is put to it. If Workbench stops, or the answer is lost, before the permission is kept, the name is not used again and the
   * policy in force is asked.
   */
  private async firstAsk(operation: string): Promise<boolean> {
    const thread = askedThread(operation);
    if ((await this.institutions.read(this.tenant, thread)).version) return false;
    await this.institutions.write(this.tenant, thread, { schema: 1, at: this.iso() }, 0);
    return true;
  }
  private async ruling(port: WorkAuthority, q: Question, wait: Wait | undefined): Promise<Ruling | { readonly spent: true }> {
    if (!wait) return (await this.firstAsk(q.id)) ? port.rule(q) : { spent: true };
    const now = await port.standing(wait.approval);
    if (now === "approved" || now === "used") return (await this.firstAsk(`${q.id}-approved`)) ? port.rule(q, wait.approval) : { spent: true };
    if (now === "rejected") return { refused: "The person SEA-Forge asked did not allow it" };
    if (now === "expired") return { refused: "Nobody answered SEA-Forge in time, so it is not allowed" };
    return now === "pending" ? { approval: wait.approval, until: wait.until } : { silent: "it does not say where the approval stands" };
  }
  private open(w: Wait): boolean { return Date.parse(w.until ?? w.since) + (w.until ? 0 : TELL_MS) > this.now(); }
  /** What SEA-Forge wants a person to decide, for the one list of what needs somebody. */
  async matters(): Promise<Matter[]> {
    const waits = Object.values((await this.records()).waits ?? {}).filter((w) => !w.answered && this.open(w));
    return Promise.all(waits.map(async (w): Promise<Matter> => {
      const { record: i } = await this.institutions.institution(this.tenant, w.about.institutionId);
      return {
        id: `authority:${w.q.id}`, kind: "authority", at: w.since, since: w.since, who: { institution: i.title, holder: "Whoever may approve in SEA-Forge on this machine" }, stake: "Work between two machines waits for it", ifNothing: w.until ? `It is not allowed after ${w.until.slice(0, 16).replace("T", " ")} UTC` : "It goes on waiting", title: w.about.title, asks: w.about.asks, because: "SEA-Forge wants a person to decide this one", institutionId: i.institutionId, institution: i.title, worldRef: i.worldRef,
        mandateId: null, caseId: w.about.caseId, step: null, role: null, facts: {}, evidence: [], standing: "observed", recommend: null, digest: sha256({ q: w.q, approval: w.approval }),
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
    await this.institutions.exclusive(() => this.change((r) => { const w = r.waits?.[id]; if (w) w.answered = true; }));
    this.#asked.delete(id);
    return { status: choice === "allow" ? "allowed" : "refused" };
  }
  /** The question about taking on a case for `asker`, here at the edge or when a team here hands it on. */
  accepting(asker: string, about: readonly unknown[], there: Institution, caseId: string, request: string, more: Question["claims"] = {}): { q: Question; expected: string; criterion: CepEvaluationCriterion } {
    const expected = expectedOf(there, caseId, request), committedAt = there.revisions.at(-1)!.at;
    const criterion = buildEvaluationCriterion({ caseId, operation: "cell.work.accept", revision: there.revision, expected, committedAt });
    return {
      expected, criterion,
      q: question("cell.work.accept", `cell:${asker}/institution:${there.institutionId}`, asker, about, committedAt, {
        ...more, request, case: caseId, revision: there.revision, team: teamOf(there, there.revision),
        expects: criterion.expected_digest, criterion_id: criterion.criterion_id, criterion_revision: criterion.revision, criterion_digest: criterionDigest(criterion),
      }),
    };
  }
  /** Why the permission a case came in by covers no more work, once its time is over. Known here, so it holds with SEA-Forge and the other cell both out of reach. */
  async lapsed(c: InstitutionCase): Promise<string | undefined> {
    const asker = cellOf(c), g = asker === undefined ? undefined : permissionOf(await this.records(), c.origin?.permission, asker, c.origin?.kind === "cell" ? c.institutionId : undefined);
    return g && g.expiresAt <= this.iso() ? `The permission ${g.name} had to ask for this ran out on ${g.expiresAt.slice(0, 10)}. The work under way was stopped` : undefined;
  }
  /**
   * Asked before every step of a case that is for another cell, whoever takes the step, and again when a person's answer is about to
   * move it on: they may have had it for days. It is asked under the very permission the case came in by. Once that has run out no
   * step begins; one that a person already has may still be finished.
   */
  async mayStep(c: InstitutionCase, i: Institution, step: string, slot: Slot, moment: "start" | "answer", stageSteps?: readonly string[]): ReturnType<Cells["use"]> {
    const asker = cellOf(c)!, g = permissionOf(await this.records(), c.origin?.permission, asker, c.origin?.kind === "cell" ? c.institutionId : undefined);
    if (g?.status !== "active") return { refused: "The cell that asked for this may no longer ask" };
    if (g.expiresAt <= this.iso()) return { refused: `The permission ${g.name} had to ask for this ran out on ${g.expiresAt.slice(0, 10)}. Renew it to go on` };
    // A start is retried by itself, further and further apart. A person who answers is there now, so SEA-Forge is asked now.
    const q = question("cell.work.step", `cell:${asker}/institution:${i.institutionId}`, asker, [c.caseId], c.openedAt, { request: c.request ?? "", permission: g.id, expires: g.expiresAt, case: c.caseId, step, ...(stageSteps && stageSteps.length > 1 ? { steps: stageSteps.join(",") } : {}), ...(moment === "answer" ? { moment } : {}), try: slot.try ?? 1, ...(c.permits?.accept?.held ? { accepted: c.permits.accept.held.ledgerEntry } : {}) });
    const turn = await this.turnOf(q.id, slot), before = this.#asked.get(turn === 1 ? q.id : `${q.id}-${turn}`);
    if (moment === "answer" && before && !before.busy) before.next = 0;
    return this.use(slot, q,
      { title: (c.text.split("\n")[0] ?? "").slice(0, 120), asks: moment === "start" ? `May ${step} go ahead for ${g.name}, on another machine?` : `May the answer to ${step} be taken, for ${g.name} on another machine?`, institutionId: i.institutionId, caseId: c.caseId },
      { fresh: moment === "start" });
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
  /** Why nothing goes to that cell any more, when that is so. */
  async left(participant: string): Promise<string | undefined> { return (await this.host(participant)) ? undefined : LEFT; }
  /** Asked before anything about this work leaves, each time, until the other cell has it on record. */
  async maySend(participant: string, ask: Ask, step: string, since: string, slot: Slot, about: Omit<About, "asks">, asker?: string): Promise<Awaited<ReturnType<Cells["use"]>> & { readonly unused?: true }> {
    const host = await this.host(participant), me = await this.key();
    if (!host) return { refused: LEFT };
    // What was sent before may be under way there already. Anything else has not begun, and nobody will decide about it.
    if (!this.authority && !slot.held) return { refused: OFF };
    if (host.expiresAt <= this.iso()) return { refused: `The permission to ask ${host.name} ran out on ${host.expiresAt.slice(0, 10)}. Renew it to go on` };
    const request = requestOf(ask as unknown as Input), expected = sentExpected(request, host.cellId);
    const criterion = buildEvaluationCriterion({ caseId: about.caseId ?? "", operation: "cell.work.send", revision: 1, expected, committedAt: since });
    const inFlight = this.#said.get(said(participant, ask.requestId));
    // Each time it goes out the other cell may begin with it, whatever it said before: every one rests on a yes of that moment. What a
    // person allowed counts for as long as any yes does. Nobody is asked the same each minute only because the other cell is full.
    const byPerson = slot.held?.operationId.endsWith("-approved") === true;
    const retryTransmission = slot.held !== undefined && (!inFlight || (!inFlight.asking && this.now() >= inFlight.next && "waiting" in inFlight.said && (!byPerson || inFlight.why === "unreached")));
    const said_ = await this.use(slot, question("cell.work.send", `cell:${host.cellId}`, me.cellId, [host.cellId, ask.requestId, request], since, { request, case: about.caseId ?? "", step, ...(host.permission ? { permission: host.permission } : {}), expires: host.expiresAt, expects: criterion.expected_digest, criterion_id: criterion.criterion_id, criterion_revision: criterion.revision, criterion_digest: criterionDigest(criterion), ...(asker ? { for_cell: asker } : {}), ...(ask.originPermission ? { origin_permission: ask.originPermission } : {}) }), { ...about, asks: `May this be given to ${host.name}, on another machine?` }, { fresh: retryTransmission || !inFlight });
    // It said that it took nothing, so what was held until now was never used.
    const unused = inFlight !== undefined && !inFlight.asking && inFlight.why === "took-nothing";
    return "allowed" in said_ ? { allowed: slot.held = { ...said_.allowed, expected, criterion }, ...(unused ? { unused } : {}) } : said_;
  }
  /** Never waits for the network: it says what is known, and asks again in the background when it is time to. */
  async ask(participant: string, ask: Ask, sent: Held, childId?: string): Promise<Said> {
    const host = await this.host(participant), key = said(participant, ask.requestId);
    if (!host) return { refused: LEFT };
    if (!this.authority) return { waiting: STANDS };
    // Whether a permission that ran out still covers this is for the other cell to say: it knows what it had accepted in time.
    const at = this.#said.get(key) ?? { said: { waiting: `Asked ${host.name}` } as Said, next: 0, wait: 1_000, asking: false, shape: "", at: 0 };
    this.#said.set(key, at); at.at = this.now();
    if (!at.asking && this.now() >= at.next && !("refused" in at.said) && !("childId" in at.said && ["done", "closed"].includes(at.said.status))) {
      at.asking = true;
      const { operationId: op, decisionId, ledgerEntry, worldRef } = sent;
      void this.exchange(host, "ask", { ...ask, permission: host.permission, had: childId, decision: { operationId: op, decisionId, ledgerEntry, worldRef } }).then(async (got) => {
        const me = await this.key(), request = requestOf(ask as unknown as Input);
        const said = got ? readAnswer(got.answer, got.receipt, host.name, { request, accept: operationId("cell.work.accept", [me.cellId, host.cellId, ask.requestId, request]), caseId: caseFor(me.cellId, ask.requestId), worlds: host.worlds ?? [], asker: me.cellId, ...(host.ledgerTrust ? { ledgerTrust: host.ledgerTrust } : {}) }) : { waiting: `${host.name} cannot be reached. Nothing is done here in its place` }, shape = canonicalJson("waiting" in said ? said : { ...said, receipt: null });
        // The longer nothing changes, the less often it is asked.
        at.wait = shape === at.shape ? Math.min(at.wait * 2, 60_000) : 1_000;
        // Unless it was told meanwhile that the work was given up: that is the last word.
        if (this.#said.get(key) === at) { at.said = said; at.shape = shape; at.why = !got ? "unreached" : got.answer.ok !== true && got.answer.later === true ? "took-nothing" : undefined; }
        at.next = this.now() + at.wait; at.asking = false;
      });
    }
    return at.said;
  }
  forget(participant: string, requestId: string): void { this.#said.delete(said(participant, requestId)); }
  /** Keeps with the permission to send how the request ended, so that it can be settled. */
  ended(sent: Held, participant: string, ended: string, receipt?: unknown): void { sent.found ??= sentFound(String(sent.question.claims.request), participant.slice("cell:".length).split("/")[0]!, ended, receipt); }

  // ── what is still owed when a case has ended ──
  /**
   * What was given to another cell and is not over there is called off: it is told, and what was sent is settled as not done. The
   * telling is written down first, so that a stop in between tells it twice and never not at all.
   */
  async letGo(c: InstitutionCase, n: string, reason: string, save: () => Promise<void>): Promise<void> {
    const run = c.runs[Number(n)], key = sendKey(n, run?.try ?? 1), sent = sentUnder(c, key).filter(([, h]) => !h.found);
    if (!run?.cell || !sent.length) return;
    const requestId = `${c.caseId}:${n}:${run.try}`;
    await this.change((r) => { (r.owed ??= {})[`tell ${requestId}`] ??= { tell: { host: run.cell!.slice("cell:".length), body: { requestId, reason } }, since: this.iso() }; });
    for (const [, held] of sent) this.ended(held, run.cell, "given up here");
    this.forget(run.cell, requestId);
    await save();
    for (const [k] of sent) await this.owe(c.caseId, k);
  }
  /** A case ended here. What was allowed for it is settled, and a cell that asked for it, or was asked, and has not heard is told. */
  async over(c: InstitutionCase): Promise<void> {
    const save = async () => { await this.institutions.write(this.tenant, caseThread(c.caseId), c, (await this.institutions.read<InstitutionCase>(this.tenant, caseThread(c.caseId))).version); };
    if (c.closed) for (const n of Object.keys(c.runs)) await this.letGo(c, n, c.reason, save);
    const permits = Object.entries(c.permits ?? {}).filter(([, p]) => p.held?.expected && !p.held.settlement), since = this.iso(), r = await this.records();
    const guest = c.closed && c.origin?.kind === "cell" && c.request ? permissionOf(r, c.origin.permission, c.origin.id, c.institutionId) : undefined;
    const waits = Object.values(r.waits ?? {}).filter((w) => w.about.caseId === c.caseId);
    for (const w of waits) this.#asked.delete(w.q.id);
    if (!permits.length && !guest?.url && !waits.length) return;
    await this.change((r) => {
      const owed = (r.owed ??= {});
      for (const [key] of permits) owed[`${c.caseId} ${key}`] ??= { settle: { caseId: c.caseId, key }, since };
      if (guest?.url) owed[`tell ${c.caseId}`] ??= { tell: { guest: guest.id, body: { requestId: c.origin!.step, childId: c.caseId, reason: c.reason } }, since };
      for (const w of waits) delete r.waits![w.q.id];
    });
  }
  /** A previously accepted case record was lost on this cell: notify whichever peer was working on or waiting for it. */
  async lost(caseId: string, open: { readonly cell?: string; readonly permission?: string; readonly institutionId: string; readonly requestId?: string; readonly remote?: readonly { readonly host: string; readonly requestId: string }[] }): Promise<void> {
    const r = await this.records(), since = this.iso();
    const guest = open.cell && open.requestId ? permissionOf(r, open.permission, open.cell, open.institutionId) : undefined;
    const remotes = open.remote ?? [];
    if (!guest && !remotes.length) return;
    await this.change((x) => {
      // Kept whether or not that cell can be told: when it asks again, perhaps never having heard that this was taken on, it is told then.
      const theirs = guest && x.guests[guest.id];
      if (theirs && !theirs.lost?.includes(open.requestId!)) theirs.lost = [...(theirs.lost ?? []), open.requestId!].slice(-MAX_LOST);
      const owed = (x.owed ??= {});
      if (guest?.url && open.requestId) owed[`tell ${caseId}`] ??= { tell: { guest: guest.id, body: { requestId: open.requestId, childId: caseId, reason: "The cell working on this lost its record of the case" } }, since };
      for (const rem of remotes) owed[`tell ${rem.requestId}`] ??= { tell: { host: rem.host, body: { requestId: rem.requestId, reason: "The cell that asked for this lost its record of the case" } }, since };
    });
  }
  /** A request ended while its case goes on. */
  async owe(caseId: string, key: string): Promise<void> { await this.change((r) => { (r.owed ??= {})[`${caseId} ${key}`] ??= { settle: { caseId, key }, since: this.iso() }; }); }
  /** The loop's turn. It reads one record when something may be owed, and nothing otherwise. */
  async turn(): Promise<void> {
    if (this.#idle || this.#stopped) return;
    this.#idle = true;
    // What nobody has asked after for an hour is forgotten here. It is on record where it matters, and is asked for again.
    for (const kept of [this.#asked, this.#said] as Map<string, { at: number; busy?: boolean; asking?: boolean }>[]) for (const [key, x] of kept) if (!x.busy && !x.asking && this.now() - x.at > 3_600_000) kept.delete(key);
    for (const [cell, met] of this.#met) if (met.minute < Math.floor(this.now() / 60_000)) this.#met.delete(cell);
    const r = await this.records(), holding = Object.values(r.guests).filter((g) => g.cellId);
    if (Object.keys(r.owed ?? {}).length || holding.length) this.#idle = false;
    for (const [key, owed] of Object.entries(r.owed ?? {})) {
      const job = this.#jobs.get(key) ?? { next: 0, wait: 500 };
      this.#jobs.set(key, job);
      if (job.busy || this.now() < job.next) continue;
      job.busy = ("settle" in owed ? this.settle(key, owed.settle) : this.tell(key, owed)).then((done) => { if (done) this.#jobs.delete(key); }, (e: unknown) => { if (!this.#stopped) console.warn(`[cells] ${key}: ${e instanceof Error ? e.message : String(e)}`); }).finally(() => { job.busy = undefined; job.wait = Math.min(job.wait * 2, 60_000); job.next = this.now() + job.wait; });
    }
    // The one rule by which something held for another cell becomes free without it: that cell has not asked for a day, counted only
    // while this one was there to hear it. The case is given up with it, so that nothing goes on using what somebody else now has.
    // It goes by what is held and by the cell, not by the permission: a cell with a new permission still holds what it took under the old one.
    if (holding.length && this.now() - this.#swept >= 60_000) {
      this.#swept = this.now();
      const heard = new Map<string, number>();
      for (const g of holding) heard.set(g.cellId!, Math.max(heard.get(g.cellId!) ?? this.#up, Date.parse(g.heard ?? "") || 0));
      for (const [caseId, c] of Object.entries((await this.work()).open)) {
        const g = c.cell !== undefined && c.claims?.length ? holding.find((x) => x.cellId === c.cell) : undefined;
        if (!g || c.status === "stopped" || c.status === "done" || this.now() - heard.get(g.cellId!)! <= LOST_MS) continue;
        await this.institutions.exclusive(() => this.institutions.standing.close(this.tenant, caseId, `${g.name}, which asked for this, has not been heard from for a day. What was kept for it is free again`, asPerson(this.tenant, g.by)));
      }
    }
  }
  private async tell(key: string, owed: Extract<Owed, { tell: unknown }>): Promise<boolean> {
    const r = await this.records(), g = r.guests[owed.tell.guest ?? ""], h = r.hosts[owed.tell.host ?? ""], to = g?.url && g.cellId && g.publicKey ? { url: g.url, cellId: g.cellId, publicKey: g.publicKey } : h;
    // Only an answer that says it was taken. Unacknowledged give-up and lost-case notices are kept durably until acknowledged or the peer entry is removed.
    const over = !to || (await this.exchange(to, "ended", { ...owed.tell.body, permission: h?.permission }))?.answer.ok === true;
    if (over) await this.institutions.exclusive(() => this.change((x) => { delete x.owed?.[key]; }));
    return over;
  }
  /** RealityTrace compares, SEA-Forge takes it in and settles, and each is written down before the next. After a stop the one that was not written down is done again, which changes nothing. */
  private async settle(name: string, { caseId, key }: { readonly caseId: string; readonly key: string }): Promise<boolean> {
    const port = this.authority, read = async () => { const got = await this.institutions.read<InstitutionCase>(this.tenant, caseThread(caseId)); return { c: got.record, version: got.version, held: got.record?.permits?.[key]?.held }; };
    const keep = (change: (h: Held) => void) => this.institutions.exclusive(async () => { const now = await read(); if (now.held) { change(now.held); await this.institutions.write(this.tenant, caseThread(caseId), now.c, now.version); } return now; });
    const drop = async () => { await this.institutions.exclusive(() => this.change((r) => { delete r.owed?.[name]; })); return true; };
    // Whoever owes this may still be writing the case. That is over when it is this one's turn.
    let at = await this.institutions.exclusive(read);
    if (!at.c || !at.held?.expected || at.held.settlement) return drop();
    if (!port) return false;
    try {
      if (!at.held.found) {
        const over = at.c.closed || at.c.status === "done";
        if (!over) return key.startsWith("send:") ? drop() : false;
        const { record } = await this.institutions.institution(this.tenant, at.c.institutionId), c = at.c;
        at = await keep((h) => { h.found = key === "accept" ? foundOf(record, c) : sentFound(String(h.question.claims.request), "", "given up here"); });
      }
      if (!at.held!.seen) { const seen = await port.observe(at.held!); at = await keep((h) => { h.seen = seen; }); }
      if (!at.held!.evidence) { const evidence = await port.submit(at.held!, at.held!.seen!); at = await keep((h) => { h.evidence = evidence; }); }
      const settlement = await port.settle(at.held!);
      // What RealityTrace saw is in its own ledger. Here its name is enough from now on.
      at = await keep((h) => { h.settlement = settlement; delete h.trouble; const { row: _row, question: _question, world: _world, ...seen } = h.seen!; h.seen = seen; });
      await this.institutions.exclusive(async () => {
        const fresh = (await this.institutions.read<InstitutionCase>(this.tenant, caseThread(caseId))).record;
        if (!fresh) return;
        const { record } = await this.institutions.institution(this.tenant, fresh.institutionId);
        await this.institutions.standing.moved(record, fresh, asPerson(this.tenant, fresh.openedBy));
      });
      return drop();
    } catch (error) {
      const said = (error instanceof Error ? error.message : String(error)).slice(0, 300), since = (await this.records()).owed?.[name]?.since, late = since !== undefined && this.now() - Date.parse(since) > TELL_MS;
      if (at.held && at.held.trouble !== said) await keep((h) => { h.trouble = said; });
      if (late) {
        if (at.held && !at.held.settlement) {
          at = await keep((h) => { h.settlement = { status: "rejected", envelopeId: "", ledgerEntry: "" }; });
        }
        await this.institutions.exclusive(async () => {
          const fresh = (await this.institutions.read<InstitutionCase>(this.tenant, caseThread(caseId))).record;
          if (!fresh) return;
          const { record } = await this.institutions.institution(this.tenant, fresh.institutionId);
          await this.institutions.standing.moved(record, fresh, asPerson(this.tenant, fresh.openedBy));
        });
        return drop();
      }
      throw error;
    }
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
      if (e.v !== 1 || e.to !== me.cellId || !["join", "ask", "offers", "ended"].includes(e.kind) || !(Math.abs(this.now() - Date.parse(e.at)) <= FRESH_MS)) return no(403);
      const r = await this.records(), guests = Object.values(r.guests), theirs = guests.filter((g) => g.cellId === e.from);
      if (e.kind === "join") guest = guests.find((g) => g.id === e.body.id);
      else if (typeof e.body.permission === "string" && e.body.permission) guest = theirs.find((g) => g.id === e.body.permission);
      else if (e.body.permission === undefined) guest = theirs.find((g) => g.status === "active") ?? theirs[0];
      else guest = undefined;
      // Only a cell we asked ourselves may tell us that it gave something up.
      const key = e.kind === "join" ? String(e.body.publicKey) : guest?.publicKey ?? (e.kind === "ended" ? Object.values(r.hosts).find((h) => h.cellId === e.from)?.publicKey : undefined);
      if (!key || (e.kind !== "ended" && !guest) || !verified(message, key)) return no(403);
      // Nobody can keep this cell from its own work by asking faster than anybody needs to.
      const minute = Math.floor(this.now() / 60_000), met = this.#met.get(e.from);
      if (met?.minute === minute ? ++met.count > PER_MINUTE : !this.#met.set(e.from, { minute, count: 1 })) return no(429);
    } catch { return no(400); }
    const { envelope } = message;
    let body: Input;
    try {
      const meta = { ...(this.authority ? { governs: this.authority.worldRef } : {}), ...((envelope.kind === "join" || envelope.kind === "offers") && this.authority?.ledgerTrust ? { ledgerTrust: this.authority.ledgerTrust } : {}) };
      body = { ok: true, ...meta, ...(await this.institutions.exclusive(() => (envelope.kind === "join" ? this.joined(guest!.id, envelope) : envelope.kind === "ended" ? this.toldEnded(envelope, guest?.id) : envelope.kind === "offers" ? this.offered(guest!.id) : this.asked(guest!.id, envelope)))) };
    }
    catch (error) { body = error instanceof Refused ? { ok: false, refused: error.message, later: error.later } : { ok: false, refused: "It could not be done", later: true }; if (!(error instanceof Refused)) console.warn(`[cells] ${error instanceof Error ? error.message : String(error)}`); }
    return Response.json(me.sign({ v: 1, from: me.cellId, to: envelope.from, kind: "answer", at: this.iso(), re: sha256(envelope), body: JSON.parse(JSON.stringify(body)) as Input }));
  }
  private async joined(id: string, e: Envelope): Promise<Input> {
    await this.change((r) => {
      const g = r.guests[id]!, given = Buffer.from(sha256(String(e.body.secret))), wanted = Buffer.from(g.secretDigest);
      // Its first use binds it to one key; asking again with that key is the same join.
      if (!timingSafeEqual(given, wanted) || (g.status === "active" ? g.cellId !== e.from : g.status !== "invited" || g.joinBy <= this.iso())) throw new Refused("This invitation is used or has run out");
      const before = Object.values(r.guests).find((x) => x.id !== id && x.cellId === e.from && x.institutionId === g.institutionId && x.status === "active");
      if (before && before.expiresAt > this.iso()) throw new Refused("This cell is connected already");
      // One that ran out makes way. What was accepted under it goes on under this one.
      if (before) { before.status = "withdrawn"; before.next = g.id; }
      if (e.body.url !== undefined) g.url = address(e.body.url);
      g.status = "active"; g.cellId = e.from; g.publicKey = String(e.body.publicKey); g.name = words(e.body.name, "name", 100);
    });
    return {};
  }
  /** What an invited cell may know of us: what its own permission covers, and how much of it is free now. */
  private async offered(id: string): Promise<Input> {
    const g = await this.met(id);
    if (g.status !== "active") throw new Refused("the cell that holds it has withdrawn the permission to ask");
    if (g.expiresAt <= this.iso()) throw new Refused("the permission to ask has run out");
    const { record } = await this.institutions.institution(this.tenant, g.institutionId);
    return {
      institution: record.title, steps: record.manifest.interactions.map((i) => ({ id: i.id, kind: i.kind, ...(i.resource ? { resource: i.resource } : {}) })), expiresAt: g.expiresAt,
      open: Math.max(0, g.limits.open - (await this.openFor(g)).length), today: Math.max(0, g.limits.perDay - (g.opened.day === this.iso().slice(0, 10) ? g.opened.count : 0)),
      free: await Promise.all((g.uses ?? []).map(async (u) => ({ resource: u.resource, needs: u.amount, free: Math.max(0, await this.free(u.resource)) }))),
      taking: this.authority !== undefined && record.status === "active" && g.expiresAt > this.iso() && Boolean(await this.institutions.experts.standing(this.tenant)),
    };
  }
  /** The permission, with the time it was last used. That is written now and then only: it is for noticing a day of silence. */
  private async met(id: string): Promise<Guest> {
    const r = await this.records(), g = r.guests[id]!;
    if (g.status === "active" && this.now() - (Date.parse(g.heard ?? "") || 0) > HEARD_MS) await this.change((x) => { x.guests[id]!.heard = this.iso(); });
    for (const [key, owed] of Object.entries(r.owed ?? {})) {
      if ("tell" in owed && (owed.tell.guest === id || (g.cellId && (owed.tell.host === g.cellId || (owed.tell.host ? r.hosts[owed.tell.host]?.cellId === g.cellId : false))))) {
        const job = this.#jobs.get(key);
        if (job && !job.busy) job.next = 0;
      }
    }
    return g;
  }
  /** The other side gave a case up, or lost it. Hearing it twice changes nothing, and it decides nothing but that. */
  private async toldEnded(e: Envelope, guestId?: string): Promise<Input> {
    const requestId = words(e.body.requestId, "requestId", 300), reason = String(e.body.reason ?? "").slice(0, 600), caseId = caseFor(e.from, requestId);
    const mine = (await this.institutions.read<InstitutionCase>(this.tenant, caseThread(caseId))).record;
    const [ours, n, attempt] = requestId.split(":"), got = await this.institutions.read<InstitutionCase>(this.tenant, caseThread(ours!)), c = got.record, run = c?.runs[Number(n)];
    const isHostEnded = Boolean(c && run && String(run.try) === attempt && run.cell?.slice("cell:".length).split("/")[0] === e.from);
    if (isHostEnded) {
      const rec = await this.records();
      const targetKey = run!.cell!.slice("cell:".length);
      const host = rec.hosts[targetKey] ?? Object.values(rec.hosts).find((h) => h.cellId === e.from);
      if (!host || host.status !== "active") throw new Refused("the cell that holds it has withdrawn the permission to ask");
      if (host.expiresAt <= this.iso()) throw new Refused("the permission to ask has run out");
      const me = await this.key(), childId = typeof e.body.childId === "string" && e.body.childId ? e.body.childId.slice(0, 100) : caseFor(me.cellId, requestId);
      this.#said.set(said(run!.cell!, requestId), { said: { childId, status: "closed", reason, output: "", tokens: 0, workers: [] }, next: 0, wait: 1_000, asking: false, shape: "", at: this.now() });
      if (!c!.closed && c!.status !== "done") {
        const { record: inst } = await this.institutions.institution(this.tenant, c!.institutionId);
        await this.institutions.advance(inst, c!, got.version, asPerson(this.tenant, c!.openedBy));
      }
      return {};
    }
    // Guest-initiated ended notice: enforce unqualified withdrawal and expiry refusal before closing `mine` or mutating `dropped`.
    const rec = await this.records();
    const g = (guestId ? rec.guests[guestId] : undefined)
      ?? (typeof e.body.permission === "string" && e.body.permission ? rec.guests[e.body.permission] : undefined)
      ?? (mine?.origin?.permission ? rec.guests[mine.origin.permission] : undefined)
      ?? Object.values(rec.guests).find((x) => x.cellId === e.from && x.status === "active")
      ?? Object.values(rec.guests).find((x) => x.cellId === e.from);
    if (!g || g.cellId !== e.from || g.status !== "active") throw new Refused("the cell that holds it has withdrawn the permission to ask");
    if (g.expiresAt <= this.iso()) throw new Refused("the permission to ask has run out");
    // One cell may hold a permission for each of several teams. Only the one for this team can give its case up.
    if (mine && mine.institutionId !== g.institutionId) throw new Refused("it was asked of another team before");
    if (mine) { await this.institutions.standing.close(this.tenant, caseId, `The cell that asked for this gave it up${reason ? `: ${reason}` : ""}`, asPerson(this.tenant, mine.openedBy)); return {}; }
    // Given up before it ever came here. Should the request still arrive, it is too late.
    await this.change((r) => { for (const [id, w] of Object.entries(r.waits ?? {})) if (w.q.claims.case === caseId) delete r.waits![id]; const gx = r.guests[g.id]; if (gx && gx.status === "active" && !gx.dropped?.includes(requestId)) gx.dropped = [...(gx.dropped ?? []), requestId].slice(-100); });
    return {};
  }
  private async asked(id: string, e: Envelope): Promise<Input> {
    const guest = await this.met(id), today = this.iso().slice(0, 10), requestId = words(e.body.requestId, "requestId", 300), request = requestOf(e.body), me = await this.key();
    const caseId = caseFor(e.from, requestId), there = (await this.institutions.read<InstitutionCase>(this.tenant, caseThread(caseId))).record;
    // Strict unqualified withdrawal and expiry rules: refuse before returning any missing-case response or inspecting existing cases.
    if (guest.status !== "active") throw new Refused("the cell that holds it has withdrawn the permission to ask");
    if (guest.expiresAt <= this.iso()) throw new Refused("the permission to ask has run out");
    if (e.body.institutionId !== undefined && e.body.institutionId !== guest.institutionId) throw new Refused("that permission is not for that team");
    if (e.body.workspaceId !== undefined && e.body.workspaceId !== guest.workspaceId) throw new Refused("that permission is not for that workspace");
    if (there?.request && there.request !== request) throw new Refused("something else was asked under the same name before");
    if (there && there.institutionId !== guest.institutionId) throw new Refused("it was asked of another team before");
    // It was taken on once and is not on record any more. It is said, and never quietly begun again.
    if (!there && typeof e.body.had === "string") return { childId: e.body.had, status: "closed", reason: "That cell has no record of it any more", output: "", tokens: 0, workers: [] };
    if (!there && (Object.values((await this.records()).guests).some((g) => g.cellId === e.from && g.lost?.includes(requestId)) || Object.values((await this.work()).open).some((o) => o.confirmed === true && o.cell === e.from && o.requestId === requestId))) throw new Refused("it took this on and lost its record of the case");
    if (!there && !this.authority) throw new Refused("SEA-Forge, which decides about such work, is switched off there");
    if (!there && Object.values((await this.records()).guests).some((g) => g.cellId === e.from && g.dropped?.includes(requestId))) throw new Refused("it was given up by whoever asked");
    const { record, version } = await this.institutions.institution(this.tenant, guest.institutionId);
    if (e.body.institution !== undefined && e.body.institution !== record.title && e.body.institution !== guest.institutionId) throw new Refused("that permission is not for that team");
    if (e.body.team !== undefined && e.body.team !== record.title && e.body.team !== guest.institutionId) throw new Refused("that permission is not for that team");
    const sumClaims = (rawList: unknown, label: string): Map<string, number> => {
      if (!Array.isArray(rawList)) throw new Refused(`it asked for more than its ${label} allows`);
      const totals = new Map<string, number>();
      for (const raw of rawList) {
        const claim = raw as Input | null;
        if (!claim || typeof claim.resource !== "string" || !claim.resource.trim() || typeof claim.amount !== "number" || !Number.isFinite(claim.amount) || claim.amount <= 0) throw new Refused(`it asked for more than its ${label} allows`);
        totals.set(claim.resource, (totals.get(claim.resource) ?? 0) + claim.amount);
      }
      return totals;
    };
    const localMandatory = new Map<string, number>();
    for (const u of guest.uses ?? []) localMandatory.set(u.resource, (localMandatory.get(u.resource) ?? 0) + u.amount);
    // Separate mandatory local reservations from delegated authority (FED-4):
    // when a grant came with the request, even an empty one, only resources present in both localMandatory and originTotals may be delegated onward or explicitly requested.
    const delegatedAllowed = new Map<string, number>();
    let originTotals: Map<string, number> | undefined;
    if (e.body.originClaims !== undefined) {
      originTotals = sumClaims(e.body.originClaims, "origin permission");
      for (const [res, amt] of localMandatory) {
        if (originTotals.has(res)) delegatedAllowed.set(res, Math.min(amt, originTotals.get(res)!));
      }
    } else {
      for (const [res, amt] of localMandatory) delegatedAllowed.set(res, amt);
    }
    let requestedTotals: Map<string, number> | undefined;
    if (e.body.claims !== undefined && e.body.uses !== undefined) {
      const cTotals = sumClaims(e.body.claims, "permission");
      const uTotals = sumClaims(e.body.uses, "permission");
      if (cTotals.size !== uTotals.size || [...cTotals.entries()].some(([k, v]) => uTotals.get(k) !== v)) {
        throw new Refused("conflicting resource claims");
      }
      requestedTotals = cTotals;
    } else if (e.body.claims !== undefined || e.body.uses !== undefined) {
      requestedTotals = sumClaims(e.body.claims ?? e.body.uses, "permission");
    }
    if (requestedTotals) {
      for (const [res, amt] of requestedTotals) {
        if ((delegatedAllowed.get(res) ?? 0) < amt) throw new Refused(`that permission does not allow ${amt} of ${res}`);
      }
    }
    // Local reservation preserves mandatory local guest.uses even when omitted from originClaims (narrowing shared resources).
    const reservationMap = new Map<string, number>(localMandatory);
    if (originTotals && originTotals.size > 0) {
      for (const [res, amt] of reservationMap) {
        if (originTotals.has(res)) reservationMap.set(res, Math.min(amt, originTotals.get(res)!));
      }
    }
    if (requestedTotals) {
      for (const [res, amt] of requestedTotals) {
        if (amt > 0) reservationMap.set(res, Math.max(reservationMap.get(res) ?? 0, amt));
      }
    }
    const localReservation: Claim[] = [...reservationMap.entries()].filter(([, amt]) => amt > 0).map(([resource, amount]) => ({ resource, amount }));
    // Delegated onward claims never include a local resource absent from the upstream grant. Asking for nothing grants nothing.
    const delegatedSource = requestedTotals ?? delegatedAllowed;
    const delegatedClaims: Claim[] = [...delegatedSource.entries()].filter(([, amt]) => amt > 0).map(([resource, amount]) => ({ resource, amount }));
    let c = there;
    if (!c) {
      if (record.status !== "active") throw new Refused("the team that holds it is no longer at work");
      if (!(await this.institutions.experts.standing(this.tenant))) throw new Refused("nobody with access stands behind that cell now", true);
      const chain = Array.isArray(e.body.chain) ? e.body.chain.map((x) => words(x, "chain", 100)) : [];
      if (chain.includes(record.institutionId) || chain.length >= MAX_CHAIN) throw new Refused("the teams would be handing the same work round in a circle");
      // What still waits for a person's yes has a place too, or it could be asked for without end.
      const pending = Object.values((await this.records()).waits ?? {}).filter((w) => w.q.claims.permission === guest.id && w.about.caseId === null && w.q.claims.case !== caseId && this.open(w)).length;
      if ((await this.openFor(guest)).length + pending >= guest.limits.open) throw new Refused("it has as much open from here as it allows", true);
      if (guest.opened.day === today && guest.opened.count >= guest.limits.perDay) throw new Refused("it has taken as many cases today as it allows", true);
      const short = await this.short(localReservation);
      if (short) throw new Refused(short, true);
      const facts = readFacts(e.body.facts), text = words(e.body.text, "text", 4_000), doneWhen = Array.isArray(e.body.doneWhen) ? e.body.doneWhen.slice(0, 12).map((d) => words(d, "doneWhen", 500)) : [];
      const under = (e.body.decision ?? {}) as Input, { q, expected, criterion } = this.accepting(e.from, [e.from, me.cellId, requestId, request], record, caseId, request, { permission: guest.id, expires: guest.expiresAt }), slot: Slot = {};
      const said = await this.use(slot, q, { title: (text.split("\n")[0] ?? "").slice(0, 120), asks: `May ${record.title} take this on for ${guest.name}, on another machine?`, institutionId: record.institutionId, caseId: null });
      if ("waiting" in said) throw new Refused(said.waiting, true);
      if ("refused" in said) throw new Refused(said.refused);
      await this.change((r) => { const g = r.guests[id]!; g.opened = g.opened.day === today ? { day: today, count: g.opened.count + 1 } : { day: today, count: 1 }; });
      c = await this.institutions.open(record, version, { facts, text, doneWhen, workspaceId: guest.workspaceId, caseId, origin: { kind: "cell", id: e.from, step: requestId, chain, permission: guest.id, claims: delegatedClaims, ...(typeof under.ledgerEntry === "string" && ULID.test(under.ledgerEntry) ? { under: under.ledgerEntry } : {}) }, request, permits: { accept: { ...slot, held: { ...said.allowed, expected, criterion } } }, ...(localReservation.length ? { claims: localReservation } : {}) }, asPerson(this.tenant, guest.by));
    }
    const told = await this.institutions.returned(this.tenant, c), held = c.permits?.accept?.held;
    if (c.status === "done" && !held) throw new Refused("it was done before SEA-Forge decided about work between machines, so nobody can settle it");
    // Done is only said when SEA-Forge here has settled it: the other cell can accept nothing less.
    if (c.status === "done" && !held!.settlement) {
      if (held!.trouble && !(await this.records()).owed?.[`${caseId} accept`]) throw new Refused(`it was done, but SEA-Forge there could not settle it in a week: ${held!.trouble}`);
      return { ...told, status: "running", reason: "It is done, and being settled" } as unknown as Input;
    }
    // A settled record that no longer matches, or cannot be checked, is never told as settled.
    if (c.status === "done" && held!.settlement!.status === "settled" && told.settlement !== "settled") {
      if (told.settlement === "pending") return { ...told, status: "running" } as unknown as Input;
      throw new Refused(told.reason);
    }
    if (c.status === "done" && held!.settlement!.status !== "settled") throw new Refused("it was done, but SEA-Forge did not settle it: what was found is not what was expected");
    // What the other cell may cite: who did each step, what was found, and a digest of the record kept here. The record stays.
    const evidence = record.manifest.interactions.flatMap((i) => { const s = c!.steps[i.id]!; return s.status === "done" ? [{ step: i.id, kind: i.kind, by: s.by ?? null, verdict: s.verdict ?? null, digest: sha256(s) }] : []; });
    return { ...told, worldRef: record.worldRef, revision: c.revision, evidence, record: recordOf(c), ...(held ? { references: referencesOf(request, held, c, record) } : {}) } as unknown as Input;
  }
}

class Refused extends Error { constructor(message: string, readonly later = false) { super(message); } }
/** A case is named after the cell that asked and what it called its request. */
const caseFor = (cellId: string, requestId: string): string => `case-${sha256({ cell: cellId, requestId }).slice(7, 47)}`;
/** The cell a case is for, also when a team here handed it on to another team here. */
export const cellOf = (c: InstitutionCase): string | undefined => (c.origin?.kind === "cell" ? c.origin.id : c.origin?.cell);
const cite = ({ operationId, decisionId, ledgerEntry, worldRef, envelope, requestEnvelope, proof }: Held) => ({
  operationId, decisionId, ledgerEntry, worldRef,
  ...(envelope && requestEnvelope && proof ? { envelope, requestEnvelope, proof } : {}),
});
/** Where SEA-Forge here has it on record: that it was allowed, each step of it, what was found, and how it was settled. One permission covers what one stage does. */
const referencesOf = (request: string, held: Held, c: InstitutionCase, i: Institution) => ({
  request, decision: cite(held), steps: i.revisions.find((r) => r.revision === c.revision)!.items.flatMap((item) => { const p = c.permits?.[`step:${item.interactions[0]!}`]?.held; return p ? item.interactions.map((step) => ({ step, ...cite(p) })) : []; }),
  ...(held.evidence ? { evidence: held.evidence } : {}), ...(held.settlement ? { settlement: held.settlement } : {}),
});
/** What an answer has to be about: this request, the case it must have there, the name its permission must have, the rules that cell has said it decides under, and the executing SEA-Forge's pinned ledger key. */
export interface Wanted { readonly request: string; readonly accept: string; readonly caseId: string; readonly worlds: readonly string[]; readonly asker?: string; readonly ledgerTrust?: LedgerTrust }
const isObj = (v: unknown): v is Input => typeof v === "object" && v !== null && !Array.isArray(v);
const reqExt = (reqEnv: Input): Input | undefined => (isObj(reqEnv.extensions) && isObj(reqEnv.extensions["godspeed.authority_request"]) ? (reqEnv.extensions["godspeed.authority_request"] as Input) : undefined);
const decExt = (decEnv: Input): Input | undefined => (isObj(decEnv.extensions) && isObj(decEnv.extensions["godspeed.authority_decision"]) ? (decEnv.extensions["godspeed.authority_decision"] as Input) : undefined);
/**
 * What is wrong with the references of an answer that says it is done, when something is. Checks both structural binding and
 * SEA-Forge's cryptographic MMR inclusion proofs under the executing cell's pinned ledger trust key, so nonexistent, altered or
 * substituted records are refused even inside a validly cell-signed answer.
 */
export function wrongReferences(a: Input, wanted: Wanted): string | undefined {
  const r = (a.references ?? {}) as Record<string, Input | undefined>, { decision: d, evidence: e, settlement: s } = r, op = String(d?.operationId ?? "");
  if (!d || !e || !s) return "it does not say how SEA-Forge there allowed and settled it";
  /** Asked again after a while, or after a person allowed it, a question keeps its name and gets an ending. */
  const named = (id: string, name: string) => id.startsWith(name) && /^(-[1-9]\d{0,14})?(-approved)?$/.test(id.slice(name.length));
  const decided = (x: Input) => x.decisionId === `env-authority_decision-${String(x.operationId)}` && ULID.test(String(x.ledgerEntry));
  if ((r.request as unknown) !== wanted.request || a.childId !== wanted.caseId || !named(op, wanted.accept)) return "what it cites was allowed for something else";
  const entries = [d.ledgerEntry, e.ledgerEntry, s.ledgerEntry].map(String);
  if (!entries.every((x) => ULID.test(x)) || new Set(entries).size !== 3 || typeof e.evidenceId !== "string" || !e.evidenceId) return "what it cites is not whole";
  const from = (x: Input, kind: string) => { const start = `env-${kind}-${op}-`; return typeof x.envelopeId === "string" && x.envelopeId.startsWith(start) && /^[0-9a-f]+$/.test(x.envelopeId.slice(start.length)); };
  if (!decided(d) || !from(e, "evidence_packet") || !from(s, "settlement_packet")) return "what it cites belongs to something else";
  if (s.status !== "settled") return "SEA-Forge there did not settle it";
  // Every step it says was taken was allowed there too, for this same case and under the same rules it told us of.
  const steps = r.steps as unknown, taken = a.evidence, step = operationId("cell.work.step", [wanted.caseId]);
  if (!Array.isArray(steps) || !steps.length || !Array.isArray(taken) || !taken.length) return "it does not say how its steps were allowed";
  if (!steps.every((x: Input) => x && String(x.operationId).startsWith(`${step}-`) && named(String(x.operationId).slice(step.length + 13), "") && decided(x))) return "it does not say how its steps were allowed";
  if (!taken.every((t: Input) => steps.some((x: Input) => x.step === t?.step))) return "it took a step that it does not say was allowed";
  if (![d, ...(steps as Input[])].every((x) => wanted.worlds.includes(String(x.worldRef)))) return "it was allowed under other rules than that cell goes by";
  // Cryptographic verification against the executing SEA-Forge's pinned ledger key.
  const trust = wanted.ledgerTrust;
  if (!trust) return "the executing cell's SEA-Forge ledger key is not pinned";
  const verifyDecisionRecord = (x: Input, expectedOpName: string, checkClaims: (claims: Input) => boolean): string | undefined => {
    if (!isObj(x.envelope) || !isObj(x.requestEnvelope) || !isObj(x.proof)) return "it does not carry a verifiable SEA-Forge decision proof";
    const rExt = reqExt(x.requestEnvelope), dExt = decExt(x.envelope), auth = Array.isArray(x.requestEnvelope.authority) ? x.requestEnvelope.authority[0] : undefined;
    const principal = isObj(auth) && typeof auth.subject_actor_ref === "string" ? auth.subject_actor_ref : "";
    if (!rExt || !dExt || !principal) return "the decision proof is malformed";
    if (wanted.asker && !principal.startsWith(`actor:${wanted.asker}/`)) return "what it cites was allowed for another cell";
    const check = verifyAuthorityDecision({ ok: true, envelope: x.envelope, proof: x.proof }, { envelope: x.requestEnvelope, operationId: String(x.operationId) }, trust, principal);
    if (!check.ok) return `the executing SEA-Forge decision proof did not verify (${check.reason})`;
    if (dExt.ledger_entry !== x.ledgerEntry || dExt.decision !== "allow") return "the decision proof does not match the cited ledger entry";
    if (isObj(x.envelope.scope) && x.envelope.scope.world_ref !== x.worldRef) return "the decision proof is for another world";
    if (rExt.operation_name !== expectedOpName || !isObj(rExt.claims) || !checkClaims(rExt.claims as Input)) return "the decision proof belongs to another request";
    return undefined;
  };
  const badAccept = verifyDecisionRecord(d, "cell.work.accept", (c) => c.request === wanted.request && c.case === wanted.caseId);
  if (badAccept) return badAccept;
  for (const x of steps as Input[]) {
    const badStep = verifyDecisionRecord(x, "cell.work.step", (c) => c.request === wanted.request && c.case === wanted.caseId && (c.step === x.step || (typeof c.steps === "string" && c.steps.split(",").includes(String(x.step)))));
    if (badStep) return badStep;
  }
  if (!isObj(s.receipt) || !isObj(s.proof) || !isObj(s.packet)) return "it does not carry a verifiable SEA-Forge settlement proof";
  const receiptCheck = verifyReceiptProof({ ok: true, receipt: s.receipt, proof: s.proof }, trust);
  if (!receiptCheck.ok) return `the executing SEA-Forge settlement proof did not verify (${receiptCheck.reason})`;
  const rc = s.receipt, pk = s.packet;
  if (rc.operation_id !== op || rc.authority_decision_ref !== d.decisionId || rc.world_ref !== d.worldRef || rc.status !== "settled" || rc.final !== true || rc.ledger_entry !== s.ledgerEntry || rc.envelope_id !== s.envelopeId) {
    return "the settlement proof does not match this request";
  }
  try {
    if (sha256Domain("sea-forge/payload/v1", jcsNfc(pk)) !== rc.payload_hash) return "the settlement packet was altered";
  } catch { return "the settlement packet cannot be verified"; }
  const pkExt = isObj(pk.extensions) && isObj(pk.extensions["godspeed.settlement_packet"]) ? (pk.extensions["godspeed.settlement_packet"] as Input) : undefined;
  if (!pkExt || pk.envelope_id !== s.envelopeId || pkExt.operation_id !== op || pkExt.authority_decision_ref !== d.decisionId || pkExt.overall_status !== "settled" || pkExt.final !== true) {
    return "the settlement packet does not match this request";
  }
  const lineage = Array.isArray(pk.lineage_refs) ? pk.lineage_refs : [];
  const evEntries = Array.isArray(pkExt.evidence_ledger_entries) ? pkExt.evidence_ledger_entries : [];
  const evItems = Array.isArray(pk.evidence) ? pk.evidence : [];
  if (!lineage.includes(e.envelopeId) || !evEntries.includes(e.ledgerEntry) || !evItems.some((item) => isObj(item) && item.evidence_id === e.evidenceId)) {
    return "the cited evidence record is not bound to the verified settlement";
  }
  return undefined;
}

/** Reads a verified answer. Its words are the other cell's: they are kept as such and decide nothing here but this step. */
function readAnswer(a: Input, receipt: Signed, name: string, wanted: Wanted): Said {
  if (a.ok !== true) { const why = String(a.refused ?? "no reason given").slice(0, 300); return a.later === true ? { waiting: `${name} is not taking it now: ${why}` } : { refused: why, receipt }; }
  const status = a.status, workers = a.workers;
  if (a.childId !== wanted.caseId || !["running", "waiting", "stopped", "done", "closed"].includes(String(status))) return { waiting: `${name} gave an answer that cannot be read` };
  if (Array.isArray(workers) && workers.length > MAX_WORKERS) return { refused: `more than ${MAX_WORKERS} took part, so nobody here can tell whether the work was checked by someone else`, receipt };
  // Who did it decides who may check it here, so an answer that leaves it out is not taken.
  if (status === "done" && (!Array.isArray(workers) || !workers.length || !workers.every((w) => typeof w === "string" && w.trim()))) return { refused: `the answer from ${name} cannot be accepted: it does not say who did the work`, receipt };
  const wrong = status === "done" ? wrongReferences(a, wanted) : undefined;
  if (wrong) return { refused: `the answer from ${name} cannot be accepted: ${wrong}`, receipt };
  return {
    childId: wanted.caseId, status: status as Returned["status"], ...(status === "done" && a.holds === true ? { holds: true as const } : {}), reason: String(a.reason ?? "").slice(0, 600), output: String(a.output ?? "").slice(0, 4_000), tokens: Number.isSafeInteger(a.tokens) && (a.tokens as number) > 0 ? (a.tokens as number) : 0,
    workers: Array.isArray(workers)
      ? workers
          .filter((w): w is string => typeof w === "string")
          .map((w) => {
            if (w.startsWith("actor:")) {
              const id = w.slice("actor:".length).trim();
              // Machine-local default "operator" belongs to the remote cell; explicit actor IDs remain federated across cells (EVID-1).
              return id === "operator" ? `cell:${receipt.envelope.from}/actor:${id}` : `actor:${id}`;
            }
            return w.includes("/actor:") ? w : doer(w);
          })
      : [], ...(status === "done" || status === "closed" ? { receipt } : {}),
  };
}
/** What another cell offers, or nothing when it cannot be read. */
function readOffer(a: Input): Offer | null {
  const count = (v: unknown): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0), rows = (v: unknown): Input[] => (Array.isArray(v) ? v.slice(0, 200).filter((x): x is Input => Boolean(x) && typeof x === "object") : []), until = Date.parse(String(a.expiresAt));
  if (typeof a.institution !== "string" || !Number.isFinite(until)) return null;
  return {
    institution: a.institution.slice(0, 200), steps: rows(a.steps).map((x) => ({ id: String(x.id).slice(0, 100), kind: String(x.kind).slice(0, 40), ...(typeof x.resource === "string" ? { resource: x.resource.slice(0, 200) } : {}) })), open: count(a.open), today: count(a.today),
    free: rows(a.free).map((x) => ({ resource: String(x.resource).slice(0, 120), needs: count(x.needs), free: count(x.free) })), taking: a.taking === true, expiresAt: new Date(until).toISOString(),
  };
}

/** Its own small listener: other cells reach this and nothing else of Workbench. Off unless a port is given. */
export function serveCells(cells: Cells, port: number): { readonly port: number; stop(): Promise<void> } {
  const server = Bun.serve({ port, hostname: "127.0.0.1", maxRequestBodySize: MAX_BODY, fetch: (request) => cells.handle(request) });
  return { port: server.port!, stop: async () => { await server.stop(true); } };
}
