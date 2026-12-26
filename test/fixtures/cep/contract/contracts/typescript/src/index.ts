// GodSpeed CEP-0008 profile validation (TypeScript).
//
// Schemas and the conformance corpus live in the cep repository; this module reads
// the schema files directly, so there is no second copy to drift. Beyond schema
// validation it performs checks a schema cannot make. The world_ref grammar is
// defined by DomainForge: this module never parses it, it compares strings and the
// digest suffix only.
import Ajv2020 from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type {
  SemanticEnvelope,
  SemanticSnapshotEnvelope,
  ContextBundleEnvelope,
  AuthorityRequestEnvelope,
  AuthorityDecisionEnvelope,
  ExecutionTraceEnvelope,
  EvidencePacketEnvelope,
  SettlementPacketEnvelope,
  SemanticTraceEnvelope,
  WorldTransition,
} from "./generated/envelope-types.js";

export const PROFILES = [
  "semantic_snapshot",
  "context_bundle",
  "authority_request",
  "authority_decision",
  "execution_trace",
  "evidence_packet",
  "settlement_packet",
  "semantic_trace",
] as const;
export type Profile = (typeof PROFILES)[number];

/** Authority disposition. Never a boolean: only "allow" is an unrestricted allow. */
export const DECISIONS = [
  "allow",
  "deny",
  "escalate",
  "unknown",
  "constrained_allow",
  "boundary",
  "degraded",
] as const;
export type Decision = (typeof DECISIONS)[number];

const BASE_ID = "https://cep.dev/schemas/cep-semantic-envelope.schema.json";
const IDENTITY_NS = "domainforge.identity";
const CHAIN_NS = "godspeed.work_chain";
/** The order of the stages, and whose definitions each one is read by. */
export const STAGES = [
  ["goal", "domainforge"],
  ["rules", "sea-forge"],
  ["work", "realitytrace"],
  ["evidence", "cep"],
  ["kept", "cognate"],
] as const;
const schemasDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../schemas");

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const read = (...parts: string[]): JsonObject =>
  JSON.parse(readFileSync(join(schemasDir, ...parts), "utf8")) as JsonObject;

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const profileId = (profile: Profile): string => `godspeed.${profile}`;

export const profileFromKind = (kind: unknown): Profile | undefined =>
  PROFILES.find((p) => p === kind);

export const isDecision = (value: unknown): value is Decision =>
  typeof value === "string" && (DECISIONS as readonly string[]).includes(value);

export const isUnrestrictedAllow = (d: Decision): boolean => d === "allow";

export const decisionRequiresConstraints = (d: Decision): boolean =>
  d === "constrained_allow" || d === "boundary" || d === "degraded";

/** Typed disposition of an authority_decision envelope, or undefined if absent/unrecognised. */
export function decisionOf(envelope: unknown): Decision | undefined {
  if (!isObject(envelope)) return undefined;
  const ext = envelope["extensions"];
  const block = isObject(ext) ? ext["godspeed.authority_decision"] : undefined;
  const value = isObject(block) ? block["decision"] : undefined;
  return isDecision(value) ? value : undefined;
}

/** The pinned world_ref string of an envelope (scope.world_ref). */
export function worldRefOf(envelope: unknown): string | undefined {
  if (!isObject(envelope)) return undefined;
  const scope = envelope["scope"];
  const value = isObject(scope) ? scope["world_ref"] : undefined;
  return typeof value === "string" ? value : undefined;
}

/** Canonical JSON: UTF-8, recursively sorted keys, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** sha256 over canonical JSON of a DomainModelIdentity, as `sha256:<hex>`. */
export function identityDigest(identity: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(identity), "utf8").digest("hex")}`;
}

export class Contract {
  private readonly validators = new Map<Profile, ValidateFunction>();
  private readonly transition: ValidateFunction;

  constructor() {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    ajv.addSchema(read("cep-semantic-envelope.schema.json"), BASE_ID);
    for (const profile of PROFILES) {
      this.validators.set(
        profile,
        ajv.compile(read("profiles", "godspeed", `${profile}.v1.schema.json`)),
      );
    }
    this.transition = ajv.compile(read("profiles", "godspeed", "world-transition.v1.schema.json"));
  }

  /** Schema errors for one profile; an empty array means valid. */
  validate(profile: Profile, envelope: unknown): string[] {
    return collect(this.validators.get(profile)!, envelope);
  }

  /** Validate against the profile named by the envelope's own kind. */
  validateDeclared(envelope: unknown): { profile?: Profile; errors: string[] } {
    const kind = isObject(envelope) ? envelope["envelope_kind"] : undefined;
    const profile = profileFromKind(kind);
    if (!profile) return { errors: [`no GodSpeed profile for envelope_kind ${JSON.stringify(kind)}`] };
    const errors = this.validate(profile, envelope);
    return errors.length ? { errors } : { profile, errors };
  }

  /** Checks a schema cannot make; an empty array means the envelope's claims hold. */
  verifySemantics(profile: Profile, envelope: unknown): string[] {
    const problems: string[] = [];
    const ext = isObject(envelope) ? envelope["extensions"] : undefined;
    const decl = isObject(ext) ? ext["cep.profile"] : undefined;
    const declared = isObject(decl) ? decl["profile_id"] : undefined;
    if (declared !== profileId(profile)) {
      problems.push(
        `declared profile ${JSON.stringify(declared)} does not match ${JSON.stringify(profileId(profile))}`,
      );
    }
    if (profile === "semantic_snapshot") problems.push(...verifySnapshot(envelope));
    if (profile === "semantic_trace") problems.push(...verifyWorkChain(envelope));
    return problems;
  }

  validateWorldTransition(record: unknown): string[] {
    const errors = collect(this.transition, record);
    if (
      errors.length === 0 &&
      isObject(record) &&
      record["source_world_ref"] === record["target_world_ref"]
    ) {
      return ["source_world_ref and target_world_ref must differ"];
    }
    return errors;
  }
}

function collect(validate: ValidateFunction, instance: unknown): string[] {
  return validate(instance)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || "$"} ${e.message ?? "invalid"}`);
}

function verifySnapshot(envelope: unknown): string[] {
  if (!isObject(envelope)) return ["envelope is not an object"];
  const worldRef = worldRefOf(envelope);
  const df = isObject(envelope["extensions"]) ? envelope["extensions"]["domainforge"] : undefined;
  if (isObject(df) && df["model_validation_status"] === "invalid") {
    return worldRef === undefined ? [] : ["an invalid semantic world must not carry a world_ref"];
  }
  if (worldRef === undefined) return ["a valid semantic snapshot must pin a world_ref"];

  const ext = envelope["extensions"];
  const block = isObject(ext) ? ext[IDENTITY_NS] : undefined;
  if (!isObject(block)) return [`missing extensions[${JSON.stringify(IDENTITY_NS)}]`];
  const identity = block["domain_model_identity"];
  if (!isObject(identity)) return ["missing domain_model_identity"];

  const problems: string[] = [];
  const recomputed = identityDigest(identity);
  if (!worldRef.endsWith(`@${recomputed}`)) {
    problems.push(`world_ref digest does not match the recomputed identity digest ${recomputed}`);
  }
  const closure = identity["semantic_closure_hash"];
  if (block["semantic_closure_hash"] !== closure) {
    problems.push("semantic_closure_hash differs from domain_model_identity.semantic_closure_hash");
  }
  const integrity = envelope["integrity"];
  if (isObject(integrity) && integrity["semantic_hash"] !== closure) {
    problems.push("integrity.semantic_hash differs from domain_model_identity.semantic_closure_hash");
  }
  return problems;
}

/** Covers a stage and, through `previous`, every stage before it. */
export function stageDigest(previous: string, stage: Record<string, unknown>): string {
  const { digest: _digest, ...body } = stage;
  return identityDigest({ previous, stage: body });
}

/** What the first stage is chained to. */
export const workDigest = (workRef: string): string => identityDigest({ work_ref: workRef });

const objects = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isObject) : []);
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function verifyWorkChain(envelope: unknown): string[] {
  const ext = isObject(envelope) ? envelope["extensions"] : undefined;
  const chain = isObject(ext) ? ext[CHAIN_NS] : undefined;
  if (!isObject(chain)) return [`missing extensions[${JSON.stringify(CHAIN_NS)}]`];
  const stages = objects(chain["stages"]);
  if (
    stages.length !== STAGES.length ||
    stages.some((s, i) => s["stage"] !== STAGES[i]![0] || s["meaning_owner"] !== STAGES[i]![1])
  ) {
    return ["the stages must be goal, rules, work, evidence, kept, each with its owner"];
  }
  return [
    ...chainDigests(chain, stages),
    ...chainStates(chain, stages),
    ...chainAuthority(chain, stages),
    ...chainKept(stages),
  ];
}

function chainDigests(chain: JsonObject, stages: JsonObject[]): string[] {
  const problems: string[] = [];
  let above = workDigest(String(chain["work_ref"]));
  for (const stage of stages) {
    if (stage["digest"] !== stageDigest(above, stage)) {
      problems.push(`stage ${stage["stage"]}: digest does not cover what it says`);
    }
    above = String(stage["digest"]);
  }
  return problems;
}

function chainStates(chain: JsonObject, stages: JsonObject[]): string[] {
  const problems: string[] = [];
  for (const stage of stages) {
    if (stage["state"] !== "holds") continue;
    const missing = stage["missing"];
    if (Array.isArray(missing) && missing.length) {
      problems.push(`stage ${stage["stage"]}: holds while something is missing`);
    }
    if (stage["stage"] !== "kept" && !objects(stage["refs"]).length) {
      problems.push(`stage ${stage["stage"]}: holds without naming a record`);
    }
    if (objects(stage["refs"]).some((r) => "withheld" in r)) {
      problems.push(`stage ${stage["stage"]}: holds on a withheld record`);
    }
  }
  const first =
    stages.find((s) => s["state"] === "broken") ?? stages.find((s) => s["state"] === "open");
  if (chain["state"] !== (first ? first["state"] : "holds")) {
    problems.push("the overall state is not that of the stages");
  }
  if (chain["stops_at"] !== first?.["stage"]) {
    problems.push("stops_at is not the first stage that does not hold");
  }
  return problems;
}

function chainAuthority(chain: JsonObject, stages: JsonObject[]): string[] {
  const problems: string[] = [];
  const known = new Map(objects(chain["authorities"]).map((a) => [String(a["authority_ref"]), a]));
  const over = (ref: string): boolean =>
    known.get(ref)?.["state"] === "revoked" || known.get(ref)?.["state"] === "expired";
  for (const [ref, a] of known) {
    if (over(ref) && !("ended_at" in a)) problems.push(`authority ${ref}: ended without saying when`);
  }
  for (const [listed, key] of [["authorities", "authority_ref"], ["effects", "effect_ref"]] as const) {
    const names = objects(chain[listed]).map((o) => String(o[key]));
    for (const n of new Set(names.filter((x, i) => names.indexOf(x) !== i))) {
      problems.push(`${listed}: ${n} is listed twice`);
    }
  }
  for (const ref of stages.flatMap((s) => objects(s["refs"]))) {
    const under = text(ref["authority_ref"]);
    if (under === undefined) continue;
    if (!known.has(under)) problems.push(`record ${ref["ref"]}: unknown authority`);
    else if (over(under) && !("withheld" in ref)) {
      problems.push(`record ${ref["ref"]}: still visible under ended authority`);
    }
  }
  let unsettled = false;
  for (const effect of objects(chain["effects"])) {
    const name = effect["effect_ref"];
    const state = effect["state"];
    const under = String(effect["authority_ref"]);
    unsettled ||= state === "pending" || state === "unknown";
    const authority = known.get(under);
    if (!authority) {
      problems.push(`effect ${name}: unknown authority`);
      continue;
    }
    const at = text(effect["committed_at"]);
    if (state === "committed" && at === undefined) {
      problems.push(`effect ${name}: committed without saying when`);
    }
    if (!over(under)) continue;
    if (state === "pending") problems.push(`effect ${name}: still pending under ended authority`);
    const end = text(authority["ended_at"]);
    if (state === "committed" && at !== undefined && end !== undefined && at >= end) {
      problems.push(`effect ${name}: committed after its authority ended`);
    }
  }
  if (unsettled && stages[2]!["state"] === "holds") {
    problems.push("stage work: holds while an effect is not settled");
  }
  return problems;
}

function chainKept(stages: JsonObject[]): string[] {
  const evidence = stages[3]!;
  const kept = stages[4]!;
  if (kept["state"] !== "holds") return [];
  const refs = objects(kept["refs"]);
  if (!refs.length) return ["stage kept: holds with nothing kept"];
  const problems: string[] = [];
  if (refs.some((r) => r["rests_on"] !== evidence["digest"])) {
    problems.push("stage kept: rests on other evidence");
  }
  if (stages.slice(0, 4).some((s) => s["state"] !== "holds")) {
    problems.push("stage kept: holds on a chain that does not");
  }
  return problems;
}

/** A lineage must stay in one pinned world; moving worlds needs an explicit transition record. */
export function checkWorldConsistency(envelopes: unknown[]): string[] {
  const pinned: Array<[string, string]> = [];
  for (const env of envelopes) {
    const id = isObject(env) && typeof env["envelope_id"] === "string" ? env["envelope_id"] : "<no id>";
    const world = worldRefOf(env);
    if (world === undefined) return [`envelope ${JSON.stringify(id)} pins no world_ref`];
    pinned.push([id, world]);
  }
  if (new Set(pinned.map(([, w]) => w)).size > 1) {
    const detail = pinned.map(([i, w]) => `${i}=${w}`).join(", ");
    return [`lineage spans more than one world without an explicit transition: ${detail}`];
  }
  return [];
}
