// A trajectory as something that can leave: one CEP envelope for an audit, or a DomainForge learning dataset.
//
// Neither says more than the records do. An agent's word about its own work is a claim and never evidence, a missing
// record is an omission, and a link nobody observed or declared does not teach anyone anything.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { crc32, deflateRawSync } from "node:zlib";
import { Graph } from "@godspeedai/domainforge";
import { outcomes, shownLinks, type Link, type Thing, type Trajectory } from "@godspeedai/cognate-ui-astryx/trajectory";
import { canonicalJson } from "../canonicalJson.ts";
import { maskedForOthers, maskedThrough } from "../workbench/secrets.ts";

export const EXPORT_FORMATS = ["cep", "chain", "learning"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export interface ExportTerms { readonly by: string; readonly at: string; /** Also what was sent and what came back, word for word as far as it was kept. */ readonly texts: boolean }

const sha = (text: string | Uint8Array): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const iso = (n: number | undefined): string | undefined => (n === undefined ? undefined : new Date(n).toISOString());
const some = <T>(items: readonly T[]): readonly T[] | undefined => (items.length ? items : undefined);
/** Drops what is undefined, so nothing is exported as an empty answer. */
const lean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Where this person keeps their files is nobody else's business. Secrets are taken out of every field here, whoever put them in. */
function outside(t: Trajectory, texts: boolean): Trajectory {
  const home = homedir(), clean = <T>(v: T): T => maskedThrough(v, (x) => maskedForOthers(home.length > 1 ? x.replaceAll(home, "~") : x));
  const things = texts ? t.things : t.things.map(({ sent: _s, got: _g, ...x }) => x as Thing);
  return clean({ ...t, things });
}

const WITHHELD = "What was sent and what came back is left out. The record names are kept, so it can be asked for.";

/** The trajectory as one CEP envelope (CEP-0008, kind `execution_trace`), with a hash over everything else in it. */
export function auditEnvelope(raw: Trajectory, terms: ExportTerms): Record<string, unknown> {
  const t = outside(raw, terms.texts), live = shownLinks(t), things = new Map(t.things.map((x) => [x.id, x]));
  const who = (x: Thing | undefined): string | undefined => { for (let at = x, n = 0; at && n < 12; at = at.inside ? things.get(at.inside) : undefined, n++) if (at.actor) return at.actor; return undefined; };
  const asks = t.things.filter((x) => x.kind === "requirement" || x.kind === "finding"), asked = new Set(asks.map((x) => x.id));
  const about = live.filter((l) => asked.has(l.to) && (l.kind === "supports" || l.kind === "contradicts" || l.kind === "checked"));
  const seen = about.filter((l) => l.basis !== "proposed"), said = about.filter((l) => l.basis === "proposed");
  const PURPOSE = "question:purpose", source = `trajectory:${t.id}`, provenance = "provenance:records";
  const settled = live.filter((l) => l.kind === "settled" && things.get(l.from)?.kind === "settlement");
  const doing = t.things.filter((x) => ["assignment", "task", "run", "request", "tool"].includes(x.kind));
  const touched = new Map<string, string[]>();
  for (const l of live) if (l.kind === "changed") touched.set(l.from, [...(touched.get(l.from) ?? []), l.to]);
  const unfinished = t.state === "running" || t.state === "waiting", rejected = t.links.length - live.length;
  const omissions = [
    ...t.gaps.map((g) => lean({ omission_id: g.id, omission_type: "missing_record", description: g.words, known_or_suspected: "known", affected_entities: g.about ? [g.about] : undefined })),
    ...(t.folded ? [{ omission_id: "folded-steps", omission_type: "bounded_export", description: `${t.folded} earlier steps are not in this export.`, known_or_suspected: "known" }] : []),
    ...(terms.texts ? [] : [{ omission_id: "withheld-texts", omission_type: "withheld", description: WITHHELD, known_or_suspected: "known" }]),
  ];
  const envelope = lean({
    envelope_id: `env-${createHash("sha256").update(canonicalJson([t.id, t.through, terms])).digest("hex").slice(0, 32)}`,
    cep_version: "1.0.0", envelope_version: "1.0", envelope_kind: "execution_trace", created_at: terms.at, created_by: terms.by,
    scope: lean({ evaluation_context: "cognate-workbench trajectory", trajectory_id: t.id, workspace_ref: t.terms.workspace, objective: t.terms.objective, read_through: t.through }),
    boundary_record: {
      scope: "One piece of work, as its durable records hold it",
      included_sections: ["transformations", "observations", "questions", "claims", "evidence", "settlements", "authority", "relations", "omissions"],
      excluded_sections: ["capabilities", "affordances", "benchmarks"],
      known_omissions: omissions.map((o) => o.description),
      unknowns: outcomes(t).filter((o) => o.verdict === "unseen").map((o) => `Nobody recorded a look at: ${o.expected}`),
      redactions: ["Values that look like secrets were replaced in every field.", "The home folder is written as ~.", ...(terms.texts ? [] : [WITHHELD])],
      compression_notes: terms.texts ? ["Long texts are shortened, and each says by how much."] : [], out_of_scope_entities: [],
      limitations: ["A trace is not a settlement. Only what is under settlements was settled.", "The records name no world and no decision envelope for the work as a whole, so this does not claim the GodSpeed execution_trace profile.", ...(rejected ? [`${rejected} links a person called wrong are only in the extension.`] : [])],
    },
    completeness_status: unfinished || t.gaps.length || t.folded ? "partial" : "complete_for_context",
    omission_status: omissions.length ? "marked" : "none_known",
    // Nobody has judged its conformance yet, and it does not judge itself.
    conformance_status: "unknown",
    provenance_refs: [provenance], lineage_refs: [], source_system_refs: ["cognate-workbench"],
    provenance: [lean({ provenance_id: provenance, source_representation_refs: [source], source_system_refs: ["cognate-workbench"], producer_refs: some(t.actors.map((a) => a.id)), production_method: "Read from the durable event log. Nothing was run again.", created_at: terms.at, derived_from: source, model_refs: some(t.terms.models), human_refs: some(t.actors.filter((a) => a.kind === "person").map((a) => a.id)) })],
    questions: [
      { question_id: PURPOSE, question_form: `Was this done: ${t.terms.objective || t.title}`, question_type: "purpose" },
      ...asks.map((x) => ({ question_id: x.id, question_form: x.title, question_type: x.kind === "finding" ? "finding" : "acceptance" })),
    ],
    claims: some([
      ...outcomes(t).map((o) => lean({ claim_id: `claim:${o.id}`, claim_type: "acceptance", claim_text_or_form: o.expected, status: { met: "supported", contradicted: "contradicted", unseen: "not_looked_at", changed: "out_of_date" }[o.verdict], evidence_refs: some(seen.filter((l) => l.to === o.id).map((l) => l.id)), question_refs: [o.id] })),
      ...said.map((l) => lean({ claim_id: l.id, claim_type: "self_report", claim_text_or_form: things.get(l.from)?.note ?? things.get(l.from)?.title, subject_ref: l.from, source: who(things.get(l.from)), status: "not_evidence", question_refs: [l.to] })),
    ]),
    evidence: some(seen.map((l) => { const x = things.get(l.from); return lean({ evidence_id: l.id, evidence_type: x?.kind ?? "record", question_ref: l.to, target_claim_ref: `claim:${l.to}`, source: who(x), provenance_refs: [provenance], reliability: l.basis, direction: l.kind === "supports" ? "supports" : l.kind === "contradicts" ? "contradicts" : "unknown", timestamp: iso(l.at ?? x?.end ?? x?.start), limitations: l.why ? [l.why] : undefined }); })),
    observations: some(t.things.filter((x) => x.kind === "check" || x.kind === "evidence").map((x) => lean({ observation_id: x.id, observed_entity_ref: x.inside, observer_ref: who(x), method: x.title || x.kind, timestamp: iso(x.end ?? x.start) }))),
    transformations: some(doing.map((x) => lean({ transformation_id: x.id, transformation_type: x.kind, scope: x.inside, status: x.state ?? "unknown", time_context: x.start === undefined ? undefined : `${iso(x.start)}/${iso(x.end) ?? ".."}`, affected_entities: some(touched.get(x.id) ?? []), provenance_refs: [provenance] }))),
    settlements: some(settled.map((l) => {
      const s = things.get(l.from)!, q = asked.has(l.to) ? l.to : PURPOSE;
      return lean({ settlement_id: l.id, settlement_status: s.state === "done" ? "settled" : s.state === "failed" ? "not_settled" : "unknown", transformation_ref: asked.has(l.to) ? things.get(l.to)?.inside ?? l.to : l.to, question_ref: q, evidence_refs: some(seen.filter((e) => e.to === q).map((e) => e.id)), threshold_basis: s.note || `Judged by ${who(s) ?? "someone not recorded"}: ${s.title}`, time_context: iso(s.end ?? s.start), provenance_refs: [provenance] });
    })),
    // Only refusals and questions to a person are recorded one by one. What was simply allowed is not listed as a decision.
    authority: some(t.things.filter((x) => x.kind === "decision" && x.record && (x.state === "failed" || x.state === "waiting")).map((x) => lean({ authority_id: x.id, authority_type: "recorded_decision", subject_actor_ref: who(x), scope: x.inside, source: x.note ?? x.title, decision: x.state === "failed" ? "deny" : "escalate", decision_time: iso(x.start) }))),
    relations: some(live.map((l) => lean({ relation_id: l.id, relation_type: l.kind, source_entity_ref: l.from, target_entity_ref: l.to, confidence: l.corrected ? "confirmed_by_person" : l.basis, temporal_context: iso(l.at) }))),
    omissions: some(omissions),
    extensions: { "cognate.trajectory": t },
  });
  return { ...envelope, content_hash: sha(canonicalJson(envelope)) };
}

/** Whether an envelope still says what it said when it was made. */
export function envelopeHolds(envelope: Record<string, unknown>): boolean {
  const { content_hash, ...rest } = envelope;
  return content_hash === sha(canonicalJson(rest));
}

const quoted = (s: string): string => JSON.stringify(s);
const TAUGHT = new Set<Link["basis"]>(["observed", "declared"]);

/** The recorded handovers as a DomainForge model: who, what, and from whom to whom. Nothing guessed is in it. */
export function trajectoryModel(t: Trajectory): { readonly source: string; readonly flows: number; readonly leftOut: number } {
  const things = new Map(t.things.map((x) => [x.id, x])), actors = new Map(t.actors.map((a) => [a.id, a.name]));
  const taken = new Set<string>(), names = new Map<string, string>();
  // DomainForge identifies by name, so two different things may never share one.
  const name = (key: string, words: string): string => {
    const had = names.get(key); if (had) return had;
    const base = words.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 120) || "Unnamed";
    let one = base; for (let n = 2; taken.has(one); n++) one = `${base} (${n})`;
    taken.add(one); names.set(key, one); return one;
  };
  const place = () => name("place", "Workspace");
  const who = (id: string): string | undefined => {
    if (actors.has(id)) return name(id, actors.get(id)!);
    for (let at = things.get(id), n = 0; at && n < 12; at = at.inside ? things.get(at.inside) : undefined, n++) if (at.actor) return name(at.actor, actors.get(at.actor) ?? at.actor);
    return undefined;
  };
  const flows = new Map<string, { what: string; from: string; to: string; n: number }>(), entities = new Set<string>(), resources = new Set<string>();
  const flow = (what: string, from: string | undefined, to: string | undefined): void => {
    if (!from || !to || from === to) return;
    entities.add(from); entities.add(to); resources.add(what);
    const key = canonicalJson([what, from, to]), had = flows.get(key);
    if (had) had.n++; else flows.set(key, { what, from, to, n: 1 });
  };
  let leftOut = t.links.length - shownLinks(t).length;
  for (const l of shownLinks(t)) {
    if (!TAUGHT.has(l.basis) && l.corrected?.verdict !== "confirmed") { leftOut++; continue; }
    const from = things.get(l.from), to = things.get(l.to);
    if (!from || !to) continue;
    if (l.kind === "changed") flow(name(to.id, to.title), who(l.from), place());
    else if (l.kind === "read") flow(name(to.id, to.title), place(), who(l.from));
    else if (l.kind === "delegated") flow(name(to.id, to.title), who(l.from), who(l.to));
    else if (l.kind === "verifies") flow(name(`check:${from.id}`, `Check: ${to.title}`), who(l.from), who(l.to));
    else if (l.kind === "told") flow(name(from.id, `Message: ${from.title}`), who(l.from), who(l.to));
  }
  const source = [
    '@namespace "trajectory"', '@version "1.0.0"', "",
    ...[...entities].sort().map((x) => `Entity ${quoted(x)}`), ...[...resources].sort().map((x) => `Resource ${quoted(x)} units`), "",
    ...[...flows.values()].map((f) => `Flow ${quoted(f.what)} from ${quoted(f.from)} to ${quoted(f.to)} quantity ${f.n}`), "",
  ].join("\n");
  return { source, flows: flows.size, leftOut };
}

/** The files of a learning dataset, compiled by DomainForge from the model above. */
export function learningDataset(raw: Trajectory, terms: ExportTerms): Readonly<Record<string, string>> {
  const t = outside(raw, terms.texts), model = trajectoryModel(t);
  if (!model.flows) throw new Error("Nothing was handed over in this work, so there is nothing to learn from it. The audit export still holds everything.");
  // Labels about what is allowed need the policies themselves. Without them DomainForge refuses, and so do we.
  const recipe = { name: "trajectory", projections: { llm_dataset: { families: ["entity_lookup"] }, graph_ml_dataset: { tasks: ["node_classification", "link_prediction"] }, cep_eval_dataset: { enabled: false } } };
  const made = JSON.parse(Graph.parse(model.source).exportAiLearning(JSON.stringify(recipe), null, `trajectory:${t.id}`, 1, terms.at)) as Record<string, string>;
  const verdicts = outcomes(t), steps = t.things.filter((x) => x.kind === "request" || x.kind === "tool");
  const about = {
    trajectory: t.id, objective: t.terms.objective, state: t.state, exported_at: terms.at, exported_by: terms.by, model_hash: sha(model.source),
    acceptance: verdicts.map((o) => ({ asked: o.expected, verdict: o.verdict })),
    checked: verdicts.length > 0 && verdicts.every((o) => o.verdict === "met"),
    left_out: { links_not_observed_or_called_wrong: model.leftOut, records_missing: t.gaps.map((g) => g.words), earlier_steps: t.folded ?? 0, texts: !terms.texts },
    not_included: ["Labels about what is allowed. They need the policies as a DomainForge authority environment, which these records do not hold."],
  };
  return {
    "about.json": `${JSON.stringify(about, null, 2)}\n`, "recipe.json": `${JSON.stringify(recipe, null, 2)}\n`, "trajectory.sea": model.source, ...made,
    ...(terms.texts ? { "steps/steps.jsonl": steps.map((x) => `${JSON.stringify(lean({ id: x.id, kind: x.kind, actor: x.actor, title: x.title, sent: x.sent, got: x.got, state: x.state ?? "unknown", record: x.record }))}\n`).join("") } : {}),
  };
}

/** A plain ZIP. Entries carry a fixed date, so the same export is the same bytes. */
export function zip(files: Readonly<Record<string, string>>): Uint8Array {
  const parts: Buffer[] = [], index: Buffer[] = []; let at = 0;
  for (const [path, text] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const name = Buffer.from(path), body = Buffer.from(text), packed = deflateRawSync(body), common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); common.writeUInt16LE(0x0800, 2); common.writeUInt16LE(8, 4); common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(body), 10); common.writeUInt32LE(packed.length, 14); common.writeUInt32LE(body.length, 18); common.writeUInt16LE(name.length, 22);
    const entry = Buffer.alloc(16); entry.writeUInt32LE(at, 12);
    parts.push(Buffer.from("PK\x03\x04"), common, name, packed);
    index.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), common, entry.subarray(2), name);
    at += 4 + common.length + name.length + packed.length;
  }
  const list = Buffer.concat(index), end = Buffer.alloc(22), n = Object.keys(files).length;
  end.write("PK\x05\x06", "latin1"); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10); end.writeUInt32LE(list.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, list, end]);
}

export interface Exported { readonly name: string; readonly mediaType: string; readonly bytes: Uint8Array; readonly hash: string }
const stemOf = (t: Trajectory): string => `trajectory-${t.id.replace(/[^\w-]+/g, "-").slice(0, 60)}`;
/** A finished envelope as a file. */
export const chainFile = (t: Trajectory, e: Record<string, unknown>): Exported => ({ name: `${stemOf(t)}.chain.cep.json`, mediaType: "application/json", bytes: Buffer.from(`${JSON.stringify(e, null, 2)}\n`), hash: String(e.content_hash) });
export function exportTrajectory(t: Trajectory, format: Exclude<ExportFormat, "chain">, terms: ExportTerms): Exported {
  const stem = stemOf(t);
  if (format === "cep") { const e = auditEnvelope(t, terms); return { name: `${stem}.cep.json`, mediaType: "application/json", bytes: Buffer.from(`${JSON.stringify(e, null, 2)}\n`), hash: String(e.content_hash) }; }
  const bytes = zip(learningDataset(t, terms));
  return { name: `${stem}.learning.zip`, mediaType: "application/zip", bytes, hash: sha(bytes) };
}
