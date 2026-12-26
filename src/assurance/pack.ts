// Reading, comparing and handing over governance packs. A pack is refused in words when it cannot be carried out as written.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { resourcePath } from "../resources.ts";
import { COVERAGE, type Control, type Flow, type Pack, type Rule } from "./types.ts";

export const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
  return JSON.stringify(v ?? null);
};
export const hashOf = (v: unknown): string => `sha256:${createHash("sha256").update(typeof v === "string" ? v : canonical(v)).digest("hex")}`;
export const packKey = (p: { readonly id?: string; readonly packId?: string; readonly version: string }): string => `${p.packId ?? p.id}@${p.version}`;

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/, WORD = /^[a-z][a-z0-9_]{0,63}$/, VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const CLASSES = new Set(["runtime_observed", "system_of_record", "manual_approval", "attested"]);
const texts = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 4_000;
const list = (v: unknown): readonly any[] => (Array.isArray(v) ? v : []);
const flowOk = (f: any): f is Flow => texts(f?.resource) && texts(f?.from) && texts(f?.to) && Number.isSafeInteger(f?.quantity) && f.quantity >= 0 && [f.resource, f.from, f.to].every((n: string) => !/["\\\n]/.test(n) && n.length <= 120);
export const MAX_PACK_BYTES = 512 * 1024;

export function readPack(raw: unknown): Pack {
  const p = raw as any, bad = (words: string): never => { throw new Error(`This pack cannot be used: ${words}.`); };
  if (!p || typeof p !== "object" || p.schema !== "godspeed.governance-pack/v1") bad("it is not a governance pack");
  if (JSON.stringify(p).length > MAX_PACK_BYTES) bad("it is larger than 512 KB");
  if (!SLUG.test(p.id ?? "")) bad("its name may only have small letters, numbers and dashes");
  if (!VERSION.test(p.version ?? "")) bad("its version has to look like 1.0.0");
  for (const k of ["title", "kind", "summary", "owner", "licence"]) if (!texts(p[k])) bad(`it has no ${k}`);
  if (p.unknown !== "ask" && p.unknown !== "refuse") bad("it does not say what to do when a fact is missing");
  for (const k of ["requirements", "controls", "limits"]) if (!Array.isArray(p[k])) bad(`it has no list of ${k}`);
  // What is left out is fine. What is there and is not a list would pass here and fail later, where it is used.
  const lists = (o: any, names: readonly string[], where: string): void => { for (const k of names) if (o?.[k] !== undefined && !Array.isArray(o[k])) bad(`${where}: ${k} is not a list`); };
  lists(p, ["sources", "profiles", "example", "counter"], "the pack");
  if (p.limits.some((x: unknown) => !texts(x))) bad("one of its limits cannot be read");
  if (!list(p.sources).length || list(p.sources).some((s) => !texts(s?.id) || !texts(s?.title) || !texts(s?.version) || !texts(s?.licence))) bad("it does not say what it is based on, with version and licence");
  if (!list(p.profiles).length) bad("it does not say who it applies to");
  const ids = new Set<string>(), rules = new Set<string>(), said = new Set<string>();
  for (const c of list(p.controls)) {
    if (!SLUG.test(c?.id ?? "") || ids.has(c.id)) bad("each control needs its own short name");
    ids.add(c.id);
    lists(c, ["rules", "policies", "questions", "evidence", "tests"], `the control ${c.id}`);
    if (!texts(c.title) || !texts(c.words)) bad(`the control ${c.id} does not say what it is`);
    if (!list(c.rules).length && !list(c.policies).length && !list(c.questions).length && !list(c.evidence).length && !c.person) bad(`nothing carries out the control ${c.id}`);
    for (const r of list(c.rules)) {
      if (!texts(r?.policy_id) || rules.has(r.policy_id)) bad("each rule needs its own name");
      rules.add(r.policy_id);
      lists(r, ["requires_fact"], `the rule ${r.policy_id}`);
      if (!["Permission", "Prohibition", "Obligation"].includes(r.modality) || !Number.isSafeInteger(r.priority)) bad(`the rule ${r.policy_id} has no kind or priority`);
      for (const f of list(r.requires_fact)) if (!texts(f?.fact_path) || !list(f.allowed_source_classes).length || list(f.allowed_source_classes).some((x) => !CLASSES.has(x))) bad(`the rule ${r.policy_id} would believe whoever asks`);
      for (const path of Object.keys(r.when ?? {})) if (!list(r.requires_fact).some((f) => f.fact_path === path)) bad(`the rule ${r.policy_id} uses ${path} without saying who may report it`);
    }
    for (const s of list(c.policies)) {
      lists(s, ["engines"], "a statement");
      if (!WORD.test(s?.id ?? "") || said.has(s.id) || !texts(s.title) || !texts(s.sea)) bad("each statement needs its own name and a .sea policy");
      if (/^\s*(?:Policy|Entity|Resource|Flow|Instance|Relation|Role|Metric|Mapping|Projection|Pattern|Import|Export|Concept|Unit|Dimension|@namespace|@version|@owner)\b/m.test(s.sea)) bad(`the statement ${s.id} holds more than one policy`);
      said.add(s.id);
    }
    for (const q of list(c.questions)) if (!WORD.test(q?.id ?? "") || !texts(q.title) || !texts(q.resource) || !texts(q.reaches)) bad("a question is not complete");
    for (const e of list(c.evidence)) if (!["verification", "decision", "trajectory", "export"].includes(e?.kind) || !texts(e.words) || !Number.isSafeInteger(e.days) || e.days < 1) bad(`the control ${c.id} does not say what shows it, or for how long that counts`);
    if (c.person && (!texts(c.person.ask) || !Number.isSafeInteger(c.person.days) || c.person.days < 1)) bad(`the control ${c.id} does not say what to ask a person, or for how long the answer counts`);
  }
  const profiles = new Set(list(p.profiles).map((x) => x.id)), seen = new Set<string>();
  for (const r of list(p.requirements)) {
    if (!texts(r?.id) || seen.has(r.id) || !texts(r.title) || !texts(r.why)) bad("each requirement needs its own name, a title and a reason");
    seen.add(r.id);
    lists(r, ["profiles"], `the requirement ${r.id}`);
    if (!Array.isArray(r.controls)) bad(`the requirement ${r.id} does not list its controls`);
    if (!COVERAGE.includes(r.coverage)) bad(`the requirement ${r.id} does not say how far it is covered`);
    for (const c of list(r.controls)) if (!ids.has(c)) bad(`the requirement ${r.id} names the control ${c}, which is not in the pack`);
    // A pack may not claim more than it holds.
    if (["supported", "partial", "human"].includes(r.coverage) && !list(r.controls).length) bad(`the requirement ${r.id} is called ${r.coverage} and no control stands for it`);
    if (r.coverage === "human" && !list(r.controls).some((c) => list(p.controls).find((x) => x.id === c)?.person)) bad(`the requirement ${r.id} needs a person, and no control asks one`);
    if (["inapplicable", "unmapped"].includes(r.coverage) && list(r.controls).length) bad(`the requirement ${r.id} is called ${r.coverage} and names controls`);
    for (const x of list(r.profiles)) if (!profiles.has(x)) bad(`the requirement ${r.id} names a profile that is not in the pack`);
  }
  if (![...list(p.example), ...list(p.counter)].every(flowOk)) bad("its example cannot be read");
  return p as Pack;
}

/** The packs that come along. The shared controls are put in, so that a pack stands on its own once it leaves here. */
export async function shippedPacks(): Promise<readonly Pack[]> {
  const read = async (dir: string) => Promise.all((await readdir(resourcePath("assurance", dir))).filter((n) => n.endsWith(".json")).sort().map(async (n) => ({ name: basename(n, ".json"), value: JSON.parse(await readFile(resourcePath("assurance", dir, n), "utf8")) })));
  const [controls, packs] = await Promise.all([read("controls"), read("packs")]);
  return packs.map(({ value: { use, ...p } }) => readPack({ ...p, controls: [...(use ?? []).map((id: string) => controls.find((c) => c.name === id)!.value), ...p.controls] }));
}

/** The pack as DomainForge's AuthorityPack, without what was switched off. */
export const authorityPack = (p: Pack, off: readonly string[] = []): { readonly policies: readonly (Rule & { readonly semantics_version: string })[]; readonly [k: string]: unknown } => ({
  id: p.id, version: p.version, semantics_version: "0.4", required_specificity_profile: "default", owner: p.owner, created_at: "2026-01-01T00:00:00Z", hash: hashOf(p),
  policies: p.controls.filter((c) => !off.includes(c.id)).flatMap((c) => c.rules ?? []).map((r) => ({ ...r, semantics_version: "0.4" })) });

export const ident = (s: string): string => s.replace(/["\\\r\n]/g, " ").trim().slice(0, 120);
/** The model as `.sea`: who hands what to whom, and the statements that have to hold. */
export function seaOf(name: string, flows: readonly Flow[], statements: readonly { readonly id: string; readonly title: string; readonly sea: string }[]): string {
  const uniq = (v: readonly string[]) => [...new Set(v.map(ident))].sort();
  const all = new Set([...flows.flatMap((f) => [f.resource, f.from, f.to])]);
  // Two names that would become one would join what they stand for. Such a model is not made.
  if (new Set([...all].map(ident)).size !== all.size) throw new Error("Two names in this model cannot be told apart. Rename one of them.");
  const things = uniq(flows.map((f) => f.resource)), taken = new Set(things), who = (n: string): string => (taken.has(ident(n)) ? `${ident(n)} (who)` : ident(n));
  return [
    `@namespace "${name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(?=\d)/, "n") || "work"}"`, '@version "1.0.0"', "",
    ...uniq(flows.flatMap((f) => [who(f.from), who(f.to)])).map((n) => `Entity "${n}"`), "", ...things.map((r) => `Resource "${r}" units`), "",
    ...flows.map((f) => `Flow "${ident(f.resource)}" from "${who(f.from)}" to "${who(f.to)}" quantity ${f.quantity}`), "",
    ...statements.flatMap((s) => [`// ${s.title.replace(/\s+/g, " ")}`, `Policy ${s.id} ${s.sea.trim()}`, ""]),
  ].join("\n");
}

export interface PackChange { readonly what: string; readonly id: string; readonly change: "added" | "removed" | "changed"; readonly effect: "stricter" | "looser" | "different" | "none"; readonly before?: string; readonly after?: string }
const shows = (p: Pack) => p.controls.flatMap((c) => (c.evidence ?? []).map((e, n, all) => ({ ...e, id: `${c.id}/${e.kind}${all.slice(0, n).some((x) => x.kind === e.kind) ? `/${n}` : ""}` })));
/** What a new version means, not which characters moved. */
export function comparePacks(a: Pack, b: Pack): readonly PackChange[] {
  const out: PackChange[] = [];
  const each = <T,>(what: string, from: readonly T[], to: readonly T[], key: (x: T) => string, show: (x: T) => string, effect: (x: T | undefined, y: T | undefined) => PackChange["effect"]): void => {
    const old = new Map(from.map((x) => [key(x), x])), now = new Map(to.map((x) => [key(x), x]));
    for (const id of new Set([...old.keys(), ...now.keys()])) {
      const x = old.get(id), y = now.get(id);
      if (canonical(x) !== canonical(y)) out.push({ what, id, change: !x ? "added" : !y ? "removed" : "changed", effect: effect(x, y), ...(x ? { before: show(x) } : {}), ...(y ? { after: show(y) } : {}) });
    }
  };
  const strict = (r: Rule | undefined) => r !== undefined && r.modality !== "Permission";
  each("Rule", a.controls.flatMap((c) => c.rules ?? []), b.controls.flatMap((c) => c.rules ?? []), (r) => r.policy_id, (r) => `${r.modality} ${canonical(r.applies_to)} when ${canonical(r.when)}`, (x, y) => (x && y ? (canonical({ ...x, description: "" }) === canonical({ ...y, description: "" }) ? "none" : "different") : strict(y ?? x) === (y !== undefined) ? "stricter" : "looser"));
  each("Statement", a.controls.flatMap((c) => c.policies ?? []), b.controls.flatMap((c) => c.policies ?? []), (s) => s.id, (s) => s.sea, (x, y) => (!x ? "stricter" : !y ? "looser" : x.sea === y.sea ? "none" : "different"));
  each("Question", a.controls.flatMap((c) => c.questions ?? []), b.controls.flatMap((c) => c.questions ?? []), (s) => s.id, (s) => s.title, (x, y) => (!x ? "stricter" : !y ? "looser" : "different"));
  each("Asked of a person", a.controls.filter((c) => c.person), b.controls.filter((c) => c.person), (c) => c.id, (c) => `${c.person!.ask} Every ${c.person!.days} days.`, (x, y) => (!x ? "stricter" : !y ? "looser" : (y.person!.days < x.person!.days ? "stricter" : y.person!.days > x.person!.days ? "looser" : "none")));
  each("Shown by", shows(a), shows(b), (e) => e.id, (e) => `${e.words}, no older than ${e.days} days`, (x, y) => (!x ? "stricter" : !y ? "looser" : y.days < x.days ? "stricter" : y.days > x.days ? "looser" : "none"));
  each("Requirement", a.requirements, b.requirements, (r) => r.id, (r) => `${r.title} (${r.coverage}${r.controls.length ? `: ${r.controls.join(", ")}` : ""})`, () => "none");
  each("Source", a.sources, b.sources, (s) => s.id, (s) => `${s.title}, ${s.version}`, () => "none");
  if (a.unknown !== b.unknown) out.push({ what: "When a fact is missing", id: "unknown", change: "changed", effect: b.unknown === "refuse" ? "stricter" : "looser", before: a.unknown, after: b.unknown });
  return out;
}

export const controlsIn = (p: Pack, off: readonly string[]): readonly Control[] => p.controls.filter((c) => !off.includes(c.id));
