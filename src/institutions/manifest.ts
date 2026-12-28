// Reads what a caller sent. The manifest and the bindings are data: nothing in them is run, and nothing grants a tool.
import { createHash } from "node:crypto";
import { canonicalJson } from "../canonicalJson.ts";
import { parseCondition } from "./conditions.ts";
import { program } from "./programs.ts";
import { SUBSTRATES, type Binding, type Facts, type Interaction, type Manifest, type Substrate } from "./types.ts";

export const MAX_MANIFEST_BYTES = 512 * 1024, MAX_PARTS = 24, MAX_FACT_CHARS = 200, MAX_FACTS = 50, MAX_INSTRUCTIONS = 2_000;
export const sha256 = (value: unknown): string => `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;

const KINDS = ["intake", "work", "review", "decision", "settlement"];
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
type Any = Record<string, unknown>;
const object = (v: unknown, what: string): Any => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} cannot be read`);
  return v as Any;
};
const list = (v: unknown, what: string, max: number): unknown[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) throw new Error(`${what} must be a list of at most ${max}`);
  return v;
};
export const words = (v: unknown, what: string, max = 500): string => {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new Error(`${what} must contain 1 to ${max} characters`);
  return v.trim();
};
const optional = (v: unknown, what: string, max: number): string => (v === undefined || v === null || v === "" ? "" : words(v, what, max));
const strings = (v: unknown, what: string, max = 50): string[] => list(v, what, max).map((x) => words(x, what, 2_000));

export function readManifest(raw: unknown): Manifest {
  const m = object(raw, "The manifest");
  if (Buffer.byteLength(canonicalJson(m)) > MAX_MANIFEST_BYTES) throw new Error("The manifest is larger than 512 KB");
  if (m.schema_version !== "domainforge-institution/v1") throw new Error("The manifest is not a domainforge-institution/v1 document");
  // What was checked is what is kept: each name is read once, here, and the raw one is not used again.
  const namespace = words(m.namespace, "namespace", 200), world_ref = words(m.world_ref, "world_ref", 300);
  const names = new Set<string>();
  const roles = list(m.roles, "roles", MAX_PARTS).map((raw) => {
    const r = object(raw, "A role"), name = words(r.name, "A role name", 100);
    if (names.has(name)) throw new Error(`The role ${name} appears twice`);
    names.add(name);
    return { ...r, name, independent_of: strings(r.independent_of, "independent_of"), may_be: strings(r.may_be, "may_be"), units: strings(r.units, "units") };
  });
  const role = (name: string, where: string): string => {
    if (!names.has(name)) throw new Error(`${where} names a role the manifest does not have: ${name}`);
    return name;
  };
  for (const r of roles) for (const other of r.independent_of) role(other, `The role ${r.name}`);
  const all = list(m.interactions, "interactions", MAX_PARTS);
  if (!all.length) throw new Error("The manifest has no steps");
  const ids = new Set<string>();
  const interactions = all.map((raw) => {
    const i = object(raw, "A step"), id = words(i.id, "A step id", 64);
    if (!SLUG.test(id) || id === "__proto__" || id === "constructor" || id === "prototype" || ids.has(id)) throw new Error(`Each step needs its own short id; ${id} cannot be used`);
    ids.add(id);
    const performed_by = words(i.performed_by, "performed_by", 100);
    if (!names.has(performed_by)) throw new Error(`Step ${id} is performed by a role the manifest does not name`);
    if (!KINDS.includes(String(i.kind))) throw new Error(`Step ${id} has an unknown kind`);
    const when = optional(i.when, "when", 200) || null;
    if (when !== null && !parseCondition(when)) throw new Error(`The condition of step ${id} cannot be read: ${when}`);
    return {
      ...structuredClone(i), id, performed_by, semantic_ref: words(i.semantic_ref, "semantic_ref", 300), after: strings(i.after, "after", MAX_PARTS),
      reviews: optional(i.reviews, "reviews", 64) || null, when, evidence: optional(i.evidence, "evidence", 2_000) || null,
      requires_person: i.requires_person === true,
    } as unknown as Interaction;
  });
  for (const i of interactions) for (const ref of [...i.after, ...(i.reviews ? [i.reviews] : [])]) {
    if (!ids.has(ref) || ref === i.id) throw new Error(`Step ${i.id} refers to a step that is not there: ${ref}`);
  }
  const policies = list(m.policies, "policies", 100).map((raw) => {
    const p = object(raw, "A rule"), name = words(p.name, "A rule name", 200);
    const separates = strings(p.separates, "separates");
    if (separates.length && separates.length !== 2) throw new Error(`The rule ${name} must keep exactly two roles apart`);
    for (const r of separates) role(r, `The rule ${name}`);
    optional(p.rationale, "rationale", 4_000);
    return { ...p, name, tags: strings(p.tags, "tags"), separates };
  });
  const gaps = list(m.gaps, "gaps", 200).map((raw) => { const g = object(raw, "A gap"); return { ...g, meaning: words(g.meaning, "A gap", 1_000) }; });
  return { ...structuredClone(m), namespace, world_ref, roles, interactions, policies, gaps } as unknown as Manifest;
}

export function readBinding(raw: unknown, manifest: Manifest): Binding {
  const b = object(raw, "A role binding"), role = words(b.role, "role", 100);
  const known = manifest.roles.find((r) => r.name === role);
  if (!known) throw new Error(`The manifest has no role called ${role}`);
  const substrate = String(b.substrate) as Substrate;
  if (!SUBSTRATES.includes(substrate)) throw new Error("A role is held by a person, an expert, a program, another team, or nobody yet");
  const participant = substrate === "unassigned" ? "" : words(b.participant, `Who holds ${role}`, 100);
  const actorId = substrate === "person" ? optional(b.actorId, "actorId", 100) : "";
  if (substrate !== "person" && b.actorId !== undefined && b.actorId !== "") throw new Error("Only a person role binding may specify an actorId");
  const instructions = optional(b.instructions, "instructions", MAX_INSTRUCTIONS), reason = optional(b.reason, "reason", 1_000);
  // Another team is some mix of people, Experts and programs, and which of them does the work cannot be seen from here. So it may
  // hold a role only where every one of them may.
  const allowed = !known.may_be?.length || substrate === "unassigned" || (substrate === "institution" ? ["person", "expert", "program"].every((k) => known.may_be!.includes(k)) : known.may_be.includes(substrate));
  if (!allowed) throw new Error(`${role} may not be held by ${substrate === "expert" ? "an expert" : substrate === "institution" ? "another team" : `a ${substrate}`}`);
  if (substrate === "program") {
    const p = program(participant);
    if (!p) throw new Error(`There is no program called ${participant}`);
    const wrong = p.check(instructions);
    if (wrong) throw new Error(wrong);
  }
  return { role, substrate, participant, ...(actorId ? { actorId } : {}), instructions, reason };
}

/** One name for one doer, however it was written. From here another cell is one doer, whichever of its teams was asked: who does what inside cannot be seen. */
export const doer = (name: string): string => name.toLowerCase().replace(/\s+/g, " ").replace(/^(cell:cell_[0-9a-f]+)\/.*$/, "$1");
/** Who a binding names, so that one participant cannot take two sides under two spellings or two kinds. */
export const identity = (b: Binding | undefined): string | undefined => (!b || b.substrate === "unassigned" ? undefined : doer(b.participant));

/** The bindings as a whole, one for every role, refused where they break a rule that no case could get around. */
export function readBindings(raw: unknown, manifest: Manifest): Binding[] {
  const given = list(raw, "bindings", MAX_PARTS).map((b) => readBinding(b, manifest));
  if (new Set(given.map((b) => b.role)).size !== given.length) throw new Error("A role is bound twice");
  const all = manifest.roles.map((r) => given.find((b) => b.role === r.name) ?? { role: r.name, substrate: "unassigned" as const, participant: "", instructions: "", reason: "" });
  assertSeparated(all, manifest);
  return all;
}

export function assertSeparated(bindings: readonly Binding[], manifest: Manifest): void {
  const of = (role: string) => bindings.find((b) => b.role === role);
  for (const i of manifest.interactions) {
    const b = of(i.performed_by)!;
    if (i.requires_person && b.substrate !== "person" && b.substrate !== "unassigned") throw new Error(`Step ${i.id} needs a person, so ${i.performed_by} cannot be held by ${b.substrate === "expert" ? "an expert" : b.substrate === "program" ? "a program" : "another team"}`);
    if (!i.reviews) continue;
    const made = manifest.interactions.find((x) => x.id === i.reviews)!, maker = identity(of(made.performed_by));
    if (maker !== undefined && maker === identity(b)) throw new Error(`${b.participant} cannot both do ${made.id} and review it`);
  }
  const apart: [string, string][] = [
    ...manifest.policies.flatMap((p) => (p.separates?.length === 2 ? [[p.separates[0]!, p.separates[1]!] as [string, string]] : [])),
    ...manifest.roles.flatMap((r) => (r.independent_of ?? []).map((o) => [r.name, o] as [string, string])),
  ];
  for (const [a, z] of apart) {
    const one = identity(of(a));
    if (a !== z && one !== undefined && one === identity(of(z))) throw new Error(`${of(a)!.participant} cannot hold both ${a} and ${z}: they are kept apart`);
  }
}

export function readFacts(raw: unknown): Facts {
  if (raw === undefined) return {};
  const entries = Object.entries(object(raw, "facts"));
  if (entries.length > MAX_FACTS) throw new Error(`A case has at most ${MAX_FACTS} facts`);
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][\w.-]{0,63}$/.test(key) || ["__proto__", "constructor", "prototype"].includes(key)) throw new Error("A fact needs a short name");
    if (!["string", "number", "boolean"].includes(typeof value) || (typeof value === "number" && !Number.isFinite(value)) || String(value).length > MAX_FACT_CHARS) throw new Error(`Each fact is text, a number or yes/no of at most ${MAX_FACT_CHARS} characters`);
  }
  return Object.fromEntries(entries) as Facts;
}
