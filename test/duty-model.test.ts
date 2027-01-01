// A model test of standing duties. Single examples kept missing combinations: an old record, a fact that came late, a second
// team, one approval hiding another question. Here many short histories are made up from a seed, by people who may and who may
// not, and after every act the rules themselves are checked. A failure prints its seed and what was done, and repeats exactly.
import { expect, test } from "bun:test";
import type { Mandate } from "../src/institutions/mandates.ts";
import { decisionDigest } from "../src/institutions/service.ts";
import { caseThread, mandateThread } from "../src/institutions/store.ts";
import type { InstitutionCase } from "../src/institutions/types.ts";
import { BASE_TIME, DAY, makeInMemoryInstitutions } from "./in-memory-institutions.ts";
import { holds, manifest, step } from "./institution-fixtures.ts";

type Any = Record<string, any>;
const HISTORIES = Number(process.env.DUTY_HISTORIES ?? 1500), ACTS = 22, OWNER = "operator", OTHER = "actor:hal";
/** mulberry32: small, and the same everywhere. */
const dice = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

const team = (name: string, steps: ReturnType<typeof step>[]) => ({ ...manifest(steps, { policies: [{ name: "Keep full", modality: "Obligation" }] }), namespace: name, world_ref: `world:${name}@sha256:1` });
/** A step that applies always waits only because a person was asked, and so does one a person said to do. One with a condition may be waiting for the fact instead. */
const begun = (c: InstitutionCase, id: string, conditional: ReadonlySet<string>) => { const s = c.steps[id]!; return ["working", "done", "failed"].includes(s.status) || (s.status === "waiting" && (s.asked === true || s.forced === true || !conditional.has(id))); };
const payment = (c: InstitutionCase) => Number(c.facts.payment ?? 0);

async function history(seed: number): Promise<string[]> {
  const roll = dice(seed), pick = <T>(xs: readonly T[]): T => xs[Math.floor(roll() * xs.length)]!, did: string[] = [], wrong: string[] = [];
  const h = makeInMemoryInstitutions();
  const make = async (title: string, m: Any, bindings: Any[]) => { const p = await h.cmd("institution.propose", { title, manifest: m, bindings }); await h.cmd("institution.activate", { institutionId: p.institutionId, expectedDigest: p.digest }); return p.institutionId as string; };
  const account = roll() < 0.5 ? OWNER : undefined, helper = roll() < 0.5;
  const other = helper ? await make("Helpers", team("help", [step("fetch", "Clerk", { when: "grade = good" }), step("sign", "Manager", { kind: "settlement", after: ["fetch"], requires_person: true })]), [holds("Clerk", "program", "facts.present", "shelf"), holds("Manager", "person", "Theo")]) : "";
  const shop = team("shop", [
    step("look", "Manager", { requires_person: true, ...(roll() < 0.5 ? { when: "grade = good" } : {}) }),
    step("pack", "Clerk", { after: ["look"], ...(roll() < 0.5 ? { when: "risk != none" } : {}) }),
    step("settle", "Gate", { kind: "settlement", after: ["pack"] }),
  ]), conditional = new Set([...shop.interactions.filter((i) => i.when !== null).map((i) => i.id), "fetch"]);
  const inst = await make("Shop", shop, [holds("Manager", "person", "Mara", "", account), helper ? holds("Clerk", "institution", other) : holds("Clerk", "program", "facts.present", "shelf"), holds("Gate", "program", "facts.compare", "stock >= 0")]);
  const p = await h.cmd("mandate.propose", { institutionId: inst, title: "Shelves", direction: "Keep full", serves: { kind: "policy", name: "Keep full" }, owner: "Manager", watches: [{ kind: "event", source: "shop", type: "empty", when: null }], doneWhen: ["Looked at"], facts: { shelf: "A", stock: 1 }, workspaceId: "ws-1", intervene: "risk = high", endWhen: "settled >= 1000", evidence: "shelf = A", expiresAt: new Date(BASE_TIME + 3 * DAY).toISOString(), limits: { open: 3, perDay: 9, tokens: 1000, payment: 10 } });
  await h.cmd("mandate.activate", { mandateId: p.mandateId, expectedDigest: p.digest });
  const duty = async () => (await h.institutions.read<Mandate>("local", mandateThread(p.mandateId))).record!;
  const read = async (id: string) => (await h.institutions.read<InstitutionCase>("local", caseThread(id))).record;
  const all = async (): Promise<InstitutionCase[]> => { const out: InstitutionCase[] = []; for (const i of helper ? [inst, other] : [inst]) for (const id of (await h.institutions.institution("local", i)).record.caseIds) { const c = await read(id); if (c) out.push(c); } return out; };
  const rootOf = async (c: InstitutionCase): Promise<InstitutionCase> => { let at = c; while (at.origin?.kind === "institution") at = (await read(at.origin.id))!; return at; };
  /** Cases the owner let go on, and when. A later end or expiry needs a new yes. */
  const allowed = new Map<string, string>();
  const standing = (m: Mandate) => `${m.status === "ended" ? "ended" : m.expiresAt <= new Date(h.now).toISOString() ? "expired" : "on"}`;

  for (let n = 0; n < ACTS && !wrong.length; n++) {
    const before = await duty(), cases = await all(), who = roll() < 0.5 ? OWNER : OTHER, c = cases.length ? pick(cases) : undefined;
    let act = "";
    const run = async (name: string, go: () => Promise<unknown>) => { act = `${n}. ${who} ${name}`; try { await go(); did.push(act); } catch (e) { did.push(`${act} -> refused: ${(e as Error).message.slice(0, 90)}`); } };
    const kind = pick(["event", "event", "turn", "advance", "advance", "decide", "decide", "answer", "answer", "answer", "pause", "resume", "late", "old", "end", "revise"]);
    if (kind === "event") await run("event", () => h.cmd("mandate.observe", { source: "shop", type: "empty", eventId: `e${n}`, facts: { risk: pick(["low", "high"]), ...(roll() < 0.4 ? { payment: pick([3, 6]) } : {}), ...(roll() < 0.4 ? { grade: pick(["good", "bad"]) } : {}) } }, who));
    else if (kind === "turn") await run("turn", () => h.turn());
    else if (kind === "advance" && c) await run(`advance ${c.caseId.slice(5, 9)}`, () => h.cmd("institution.advance", { institutionId: c.institutionId, caseId: c.caseId, facts: { ...(roll() < 0.5 ? { payment: pick([2, 7]) } : {}), ...(roll() < 0.6 ? { grade: "good" } : {}) } }, who));
    else if (kind === "decide" && c) { const id = Object.keys(c.steps).find((k) => c.steps[k]!.status === "waiting"); if (id) await run(`decide ${id}`, () => h.cmd("institution.decide", { institutionId: c.institutionId, caseId: c.caseId, interaction: id, decision: pick(["done", "done", "refused", "do"]), note: "x", expectedDigest: decisionDigest(c, id) }, who)); }
    else if (kind === "answer") {
      const items = (await h.cmd<{ items: Any[] }>("institution.attention", {})).items.filter((i) => i.kind !== "step");
      if (items.length) { const i = pick(items), choice = pick(i.choices as Any[]).id as string; await run(`${i.kind}: ${choice}`, async () => { await h.cmd("institution.answer", { item: i.id, choice, expectedDigest: i.digest, note: "x" }, who); if (choice === "finish" && i.caseId) allowed.set((await rootOf((await read(i.caseId))!)).caseId, standing(before)); }); }
    } else if (kind === "pause" || kind === "resume") await run(kind, () => h.cmd("mandate.manage", { mandateId: p.mandateId, action: kind }, who));
    else if (kind === "end" && roll() < 0.3) await run("end", () => h.cmd("mandate.manage", { mandateId: p.mandateId, action: "end" }, who));
    else if (kind === "revise") await run("revise", () => h.cmd("mandate.manage", { mandateId: p.mandateId, action: "revise", terms: { limits: { open: 3, perDay: 9, tokens: 2000 + n, payment: 10 } }, why: "x" }, who));
    else if (kind === "late") { h.now += pick([1, 2]) * DAY; did.push(`${n}. time passes`); }
    else if (kind === "old" && c) {
      // As 0.7.0 would have left it: no word of who was asked, nor of an amount.
      const at = await h.institutions.read<InstitutionCase>("local", caseThread(c.caseId)), { pays: _p, ...held } = (c.held ?? {}) as Any;
      await h.institutions.write("local", caseThread(c.caseId), { ...c, steps: Object.fromEntries(Object.entries(c.steps).map(([k, { asked: _a, ...s }]) => [k, s])), ...(c.held ? { held: { ...held, words: String(held.words).split(". It is also to pay")[0] } } : {}) } as never, at.version);
      did.push(`${n}. ${c.caseId.slice(5, 9)} as an older version kept it`);
      continue;
    }

    const after = await duty(), now = await all(), say = (what: string) => wrong.push(what);
    if (who !== OWNER) {
      if (after.allowed > before.allowed) say("somebody else allowed more tokens");
      if (after.expiresAt > before.expiresAt) say("somebody else gave it more time");
      if ((after.morePay ?? 0) > (before.morePay ?? 0)) say("somebody else allowed it to pay more");
      if (before.status !== "active" && after.status === "active") say("somebody else set it to work");
    }
    if (before.status === "ended" && after.status !== "ended") say("an ended duty came back");
    for (const x of now) {
      const old = cases.find((y) => y.caseId === x.caseId), started = Object.keys(x.steps).filter((k) => begun(x, k, conditional) && !(old && (begun(old, k, conditional) || (old.steps[k]!.status === "waiting" && act.includes(`decide ${k}`) && old.steps[k]!.asked))));
      if (!started.length || x.origin === undefined) continue;
      const root = await rootOf(x), state = standing(after);
      if (root.origin?.kind !== "mandate") continue;
      if (state !== "on" && allowed.get(root.caseId) !== state) say(`${started.join(", ")} began though the duty had ${state}, and its owner had not allowed it`);
      const e = after.episodes.find((y) => y.caseId === root.caseId), parent = x.origin.kind === "institution" ? await read(x.origin.id) : undefined;
      const handed = parent && Object.values(parent.runs).some((r) => Number(r.facts?.payment ?? 0) === payment(x));
      if (e && payment(x) > 0 && !handed && !(x.caseId === root.caseId ? (e.paid ?? 0) >= payment(x) : e.late?.includes(x.caseId))) say(`${started.join(", ")} began with a payment of ${payment(x)} that nobody allowed`);
    }
    if ((after.paid ?? 0) > (before.paid ?? 0) && who !== OWNER && after.episodes.length === before.episodes.length) say("somebody else let a payment through");
    // Nothing is counted twice: what a case was handed by the one that asked for it was counted there.
    for (const e of after.episodes) {
      let most = 0;
      for (const x of now) {
        const root = await rootOf(x); if (root.caseId !== e.caseId) continue;
        const from = x.origin?.kind === "institution" ? now.find((y) => y.caseId === x.origin!.id) : undefined;
        if (!from || !Object.values(from.runs).some((run) => Number(run.facts?.payment ?? 0) === payment(x))) most += payment(x);
      }
      if ((e.paid ?? 0) > most) say(`${e.paid} was counted where ${most} was to be paid`);
    }
  }
  return wrong.length ? [`seed ${seed}: ${wrong.join("; ")}`, ...did] : [];
}

test("whatever is done in whatever order, a duty goes on and pays only as its owner allowed", async () => {
  const bad: string[][] = [];
  for (let seed = 1; seed <= HISTORIES && bad.length < 3; seed++) { const out = await history(seed); if (out.length) bad.push(out); }
  expect(bad.map((x) => x.join("\n  ")).join("\n\n")).toBe("");
}, 300_000);
