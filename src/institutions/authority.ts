// SEA-Forge decides about work between cells: before it is sent, before it is accepted, and before every further step of it.
// Workbench says what is about to happen and does what it is told. No rule about who may do what is written here: the limits a
// person set in Workbench can only narrow what SEA-Forge allows, and no answer from it is never a permission.
//
// Every question has a name made from what it is about, so asking again after a stop is the same question and gets the same
// answer. When the work has ended, RealityTrace compares what was found with what was expected when it was allowed, and
// SEA-Forge settles on that. What was expected is fixed in SEA-Forge's own record by the question that was allowed.
import { canonicalJson } from "../canonicalJson.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import type { Json } from "@godspeedai/cognate-events";
import { evidencePacketEnvelope, type SxrEvidenceRow } from "@godspeedai/cognate-realitytrace";
import { buildAuthorityRequest, exchange, verifyAuthorityDecision, type ApprovalState, type AuthorityRequestEnvelope, type GovernedOperation, type LedgerTrust } from "@godspeedai/cognate-runtime-bun";
import type { ContainmentConfig } from "../capabilities/containedWorkspace.ts";
import type { ExternalAuthority } from "../capabilities/governance.ts";
import { containedVerifierLauncher } from "../settlement/launcher.ts";
import { containedProvenance } from "../settlement/producingWorld.ts";
import { ObservationMissingError, RealityTraceCli, type RealityTraceSettings } from "../settlement/realitytrace.ts";
import { runGit } from "../workbench/gitOps.ts";
import { sha256 } from "./manifest.ts";
import { caseSettlementState, currentPermitsOf, type CaseSettlementState } from "../domain/workStates.ts";
import type { InstitutionCase } from "./types.ts";

export type WorkOperation = "cell.work.send" | "cell.work.accept" | "cell.work.step";
/**
 * One thing that is about to happen. `asker` is the cell the work is for. `since` is a time from the records it follows from: SEA-Forge
 * takes a question for the same one only when every word of it is the same, so it may not carry the moment it happens to be asked.
 */
export interface Question { readonly id: string; readonly since: string; readonly operation: WorkOperation; readonly resource: string; readonly asker: string; readonly claims: Readonly<Record<string, string | number>> }
/** SEA-Forge's record of a permission. `at` is when SEA-Forge decided, also when it only repeats itself. */
export interface Permit {
  readonly operationId: string;
  readonly decisionId: string;
  readonly ledgerEntry: string;
  readonly worldRef: string;
  readonly at: string;
  readonly approvalId?: string;
  readonly envelope?: Record<string, unknown>;
  readonly requestEnvelope?: Record<string, unknown>;
  readonly proof?: Record<string, unknown>;
}
export type Ruling = { readonly allowed: Permit } | { readonly refused: string } | { readonly approval: string; readonly until: string | null } | { readonly silent: string };
/** What RealityTrace recorded, exactly as it recorded it. */
export interface Seen { readonly evidenceId: string; readonly observationId: string; readonly targetDigest: string; readonly exitCode: number | null; readonly at: string; readonly row?: Json; readonly question?: Json; readonly world?: Json; /** Where RealityTrace's own ledger has this observation, and the digest of those records. Kept after `row` is let go, so that a settled case can be checked again. */ readonly recorded?: Recorded }
export interface Recorded { readonly at: readonly { readonly ledger_id: string; readonly append_ordinal: number }[]; readonly digest: string }
export interface Evidence { readonly evidenceId: string; readonly envelopeId: string; readonly ledgerEntry: string }
export interface Settlement {
  readonly status: "settled" | "rejected";
  readonly envelopeId: string;
  readonly ledgerEntry: string;
  readonly receipt?: Record<string, unknown>;
  readonly proof?: Record<string, unknown>;
  readonly packet?: Record<string, unknown>;
}
/** Case-specific evaluation criterion in CEP form, committed before work begins and preserved through observation and settlement. */
export interface CepEvaluationCriterion {
  readonly cep_version: "1.0.0";
  readonly profile_id: "godspeed.evaluation_criterion";
  readonly profile_version: "1.0.0";
  readonly criterion_id: string;
  readonly revision: number;
  readonly case_id: string;
  readonly operation: WorkOperation;
  readonly expected_digest: string;
  readonly required_lines: readonly string[];
  readonly committed_at: string;
}
/** A question that was allowed, kept with the case, and every stage of settling it, each written down before the next. `trouble`: why that has not worked. */
export interface Held extends Permit { readonly question: Question; readonly expected?: string; readonly criterion?: CepEvaluationCriterion; found?: string; seen?: Seen; evidence?: Evidence; settlement?: Settlement; trouble?: string }
/** The place for one permission on a case. `try`: how often a person had it tried again. `turn`: how often it had to be asked about anew because the last yes was old. */
export interface Slot { try?: number; turn?: number; held?: Held; refused?: string }

export interface WorkAuthority {
  readonly worldRef: string;
  /** The gateway's published Ed25519 ledger signing key, when `ledger_signing` is enabled in SEA-Forge. */
  readonly ledgerTrust?: LedgerTrust;
  /** With `approval`, the escalation of this same question that a person has approved since. */
  rule(q: Question, approval?: string): Promise<Ruling>;
  standing(approval: string): Promise<ApprovalState>;
  resolve(approval: string, answer: "approved" | "rejected"): Promise<void>;
  observe(held: Held): Promise<Seen>;
  /** Both may be done twice: SEA-Forge answers the second time as it did the first. */
  submit(held: Held, seen: Seen): Promise<Evidence>;
  settle(held: Held): Promise<Settlement>;
  /** For each settled permission: what RealityTrace's ledger no longer says as it did at settlement. Throws when the ledger cannot be read. */
  recheck(settled: readonly Held[]): Promise<(string | undefined)[]>;
}

/** The name of a question, from what both cells know, so that an answer given for another request or case cannot pass for this one. */
export const operationId = (operation: WorkOperation, about: readonly unknown[]): string => `op-${operation.replaceAll(".", "-")}-${sha256([operation, ...about]).slice(7, 47)}`;
/** The other cell has to know the name of the one about taking a request on. Any other is also named after all it says, so that different words make a different question. */
export const question = (operation: WorkOperation, resource: string, asker: string, about: readonly unknown[], since: string, claims: Question["claims"]): Question => ({ id: `${operationId(operation, about)}${operation === "cell.work.accept" ? "" : `-${sha256({ resource, asker, since, claims }).slice(7, 19)}`}`, since, operation, resource, asker, claims });
const DIGITS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** When a ledger entry was written. Its name begins with the time. */
export const writtenAt = (entry: string): string => new Date([...entry.slice(0, 10)].reduce((n, c) => n * 32 + DIGITS.indexOf(c), 0)).toISOString();

/** Set by whoever starts it, and compared line by line: every line that was expected has to be among those that were found, and the CEP criterion file must match its pre-work digest. */
const CHECK = 'set -eu; echo "$1  expected" | sha256sum -c --status; echo "$2  found" | sha256sum -c --status; if [ -n "${3:-}" ]; then echo "$3  criterion.json" | sha256sum -c --status; fi; while IFS= read -r line; do grep -qxF -- "$line" found; done < expected';
export const digestOfText = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** Why a settled case may not be shown as settled: its record no longer matches (`rejected`), or it cannot be checked now (`pending`). */
export interface Doubt { readonly state: "rejected" | "pending"; readonly reason: string }

/** What a settled record no longer says as it was settled, as far as the record itself and SEA-Forge's signed copy of the question show. */
export function settledRecordAltered(held: Held, trust?: LedgerTrust): string | undefined {
  const integrity = verifyCriterionIntegrity(held);
  if (!integrity.ok) return `criterion: ${integrity.code}`;
  const found = new Set((held.found ?? "").split("\n"));
  if ((held.expected ?? "").split("\n").some((line) => line && !found.has(line))) return "observation: what was found no longer holds what was expected";
  if (!trust) return undefined;
  // The criterion and the claims beside it could both be rewritten. SEA-Forge's signed record of the question cannot.
  const request = held.requestEnvelope, signed = asObj(asObj(request?.extensions)?.["godspeed.authority_request"]);
  const principal = Array.isArray(request?.authority) ? asObj(request.authority[0])?.subject_actor_ref : undefined;
  if (!held.envelope || !request || !held.proof || !signed || typeof principal !== "string") return "criterion: SEA-Forge's signed record of the question is gone";
  const check = verifyAuthorityDecision({ ok: true, envelope: held.envelope, proof: held.proof }, { envelope: request as unknown as AuthorityRequestEnvelope, operationId: held.operationId }, trust, principal);
  if (!check.ok || canonicalJson(signed.claims) !== canonicalJson(held.question.claims)) return "criterion: it is not what SEA-Forge signed for when it allowed the work";
  return undefined;
}

/** The records as text, written out once for a ledger however many cases are looked up in it. */
const SAID = new WeakMap<readonly unknown[], readonly string[]>();
const saidIn = (rows: readonly { readonly payload: unknown }[]): readonly string[] => { let said = SAID.get(rows); if (!said) SAID.set(rows, said = rows.map((r) => JSON.stringify(r.payload))); return said; };
/**
 * A case settled before 0.7.1 kept the names of its observation and evidence, not where the ledger has them. The ledger is asked for
 * those names, and its records must carry the very lines that were compared, so leaving the position out does not get a changed record by.
 */
export function settledBeforeRecorded(held: Held, rows: readonly { readonly payload: unknown }[]): string | undefined {
  const seen = held.seen, missing = "RealityTrace has no record that matches it";
  if (!seen?.observationId || !seen.evidenceId || !seen.targetDigest || !held.expected || !held.found) return missing;
  const about = saidIn(rows).filter((t) => t.includes(`"${seen.observationId}"`) || t.includes(`"${seen.evidenceId}"`));
  // The observation says what was expected and what was found, in that order. Either one by itself could stand for the other.
  const compared = `${JSON.stringify(digestOfText(held.expected))},${JSON.stringify(digestOfText(held.found))}`;
  const whole = [seen.observationId, seen.evidenceId, seen.targetDigest].every((x) => about.some((t) => t.includes(`"${x}"`))) && about.some((t) => t.includes(`"${seen.observationId}"`) && t.includes(compared))
    && about.some((t) => t.includes(`"${seen.evidenceId}"`) && t.includes(`observation:${seen.observationId}"`)); // and the evidence is of that observation
  return whole ? undefined : missing;
}

/** How a case was settled by what its own record shows. No ledger is read: that is `settledDoubts`, for where a case is shown. */
export function recordedSettlement(manifest: Parameters<typeof caseSettlementState>[0], c: Parameters<typeof caseSettlementState>[1] & Pick<InstitutionCase, "permits" | "runs">, trust?: LedgerTrust): { readonly state: CaseSettlementState; readonly altered?: string } {
  const altered = currentPermitsOf(c).flatMap(({ held }) => (held?.settlement?.status === "settled" ? settledRecordAltered(held, trust) ?? [] : []))[0];
  return altered ? { state: "rejected", altered } : { state: caseSettlementState(manifest, c) };
}

/** What is told of a case: a doubt comes first, but that nobody can look now does not take back a refusal. */
export const settlementTold = (doubt: Doubt | undefined, kept: CaseSettlementState): CaseSettlementState => (!doubt || (doubt.state === "pending" && kept === "rejected") ? kept : doubt.state);

/** How a case is shown. `doubt` is what `settledDoubts` found for it: there is no way to ask without having it at hand. */
export const settlementShown = (doubt: Doubt | undefined, manifest: Parameters<typeof caseSettlementState>[0], c: Parameters<typeof caseSettlementState>[1]): CaseSettlementState => settlementTold(doubt, caseSettlementState(manifest, c));

/** The one check of every settled record, run wherever a case is told to somebody as settled. Cases that hold nothing settled cost nothing. */
export async function settledDoubts(cases: readonly Pick<InstitutionCase, "caseId" | "permits" | "runs">[], port: WorkAuthority | undefined): Promise<Map<string, Doubt>> {
  const doubts = new Map<string, Doubt>(), unseen: { readonly caseId: string; readonly held: Held }[] = [];
  const altered = (caseId: string, what: string) => doubts.set(caseId, { state: "rejected", reason: `The settled record no longer matches what was settled (${what})` });
  for (const c of cases) for (const { held } of currentPermitsOf(c)) {
    if (held?.settlement?.status !== "settled") continue;
    const what = settledRecordAltered(held, port?.ledgerTrust);
    if (what) altered(c.caseId, what);
    else unseen.push({ caseId: c.caseId, held });
  }
  if (!unseen.length) return doubts;
  try {
    if (!port) throw new Error("RealityTrace is switched off here");
    const found = await port.recheck(unseen.map((x) => x.held));
    unseen.forEach((x, n) => { if (found[n]) altered(x.caseId, `observation: ${found[n]}`); });
  } catch (error) {
    const reason = `The settled record could not be checked (${(error instanceof Error ? error.message : String(error)).slice(0, 200)})`;
    for (const x of unseen) if (!doubts.has(x.caseId)) doubts.set(x.caseId, { state: "pending", reason });
  }
  return doubts;
}

/** Canonical SHA-256 digest of a CEP evaluation criterion. */
export const criterionDigest = (criterion: CepEvaluationCriterion): string => digestOfText(canonicalJson(criterion));

/** Build a deterministic, case-specific CEP evaluation criterion before work starts. */
export function buildEvaluationCriterion(input: {
  readonly caseId: string;
  readonly operation: WorkOperation;
  readonly revision: number;
  readonly expected: string;
  readonly committedAt: string;
}): CepEvaluationCriterion {
  const required_lines = input.expected.split("\n").filter((line) => line.length > 0);
  const expected_digest = digestOfText(input.expected);
  return {
    cep_version: "1.0.0",
    profile_id: "godspeed.evaluation_criterion",
    profile_version: "1.0.0",
    criterion_id: `crit-${input.operation.replaceAll(".", "-")}-${sha256([input.caseId, input.operation, input.revision, expected_digest]).slice(7, 31)}`,
    revision: input.revision,
    case_id: input.caseId,
    operation: input.operation,
    expected_digest,
    required_lines,
    committed_at: input.committedAt,
  };
}

export type CriterionIntegrityResult =
  | { readonly ok: true; readonly criterionDigest: string; readonly expectedDigest: string }
  | { readonly ok: false; readonly code: "criterion_missing" | "criterion_expected_mismatch" | "criterion_digest_mismatch" | "criterion_claim_mismatch"; readonly reason: string };

/** Verify that a case's CEP evaluation criterion and expected text still match what was committed before work began. */
export function verifyCriterionIntegrity(held: Pick<Held, "question" | "expected" | "criterion">): CriterionIntegrityResult {
  const expected = held.expected ?? "";
  const expectedDigest = digestOfText(expected);
  if (held.question.claims.expects !== expectedDigest) {
    return { ok: false, code: "criterion_expected_mismatch", reason: "Expected text digest no longer matches the pre-work authority claim" };
  }
  const c = held.criterion;
  if (!c) {
    if (held.question.claims.criterion_digest !== undefined) {
      return { ok: false, code: "criterion_missing", reason: "CEP evaluation criterion was removed after admission" };
    }
    return { ok: true, criterionDigest: "", expectedDigest };
  }
  if (c.cep_version !== "1.0.0" || c.profile_id !== "godspeed.evaluation_criterion") {
    return { ok: false, code: "criterion_claim_mismatch", reason: "CEP evaluation criterion profile is invalid" };
  }
  if (!Array.isArray(c.required_lines) || !c.required_lines.every((l) => typeof l === "string")) {
    return { ok: false, code: "criterion_claim_mismatch", reason: "CEP evaluation criterion required_lines must be an array of strings" };
  }
  if (c.expected_digest !== expectedDigest || c.required_lines.join("\n") !== expected.split("\n").filter((l) => l.length > 0).join("\n")) {
    return { ok: false, code: "criterion_expected_mismatch", reason: "CEP evaluation criterion lines or expected_digest disagree with expected text" };
  }
  const actualDigest = criterionDigest(c);
  if (held.question.claims.criterion_digest !== actualDigest) {
    return { ok: false, code: "criterion_digest_mismatch", reason: "CEP evaluation criterion was modified after pre-work commitment" };
  }
  if (held.question.claims.criterion_id !== c.criterion_id || held.question.claims.criterion_revision !== c.revision) {
    return { ok: false, code: "criterion_claim_mismatch", reason: "CEP evaluation criterion id or revision disagrees with pre-work authority claim" };
  }
  return { ok: true, criterionDigest: actualDigest, expectedDigest };
}

export type ObservationIntegrityResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "observation_missing" | "observation_tampered" | "observation_target_mismatch"; readonly reason: string };

/** Verify that a cached or submitted observation matches RealityTrace's own authoritative record and target digest. */
export function verifyObservationIntegrity(
  recorded: { readonly row: unknown; readonly question: unknown } | null | undefined,
  claimed: { readonly row: unknown; readonly question: unknown },
  expectedTargetDigest?: string,
): ObservationIntegrityResult {
  if (!recorded || !recorded.row) {
    return { ok: false, code: "observation_missing", reason: "RealityTrace has no matching recorded observation" };
  }
  if (canonicalJson(recorded) !== canonicalJson(claimed)) {
    return { ok: false, code: "observation_tampered", reason: "Observation or evidence record differs from RealityTrace's authoritative ledger" };
  }
  if (expectedTargetDigest !== undefined) {
    const recRow = recorded.row as { readonly evidence?: { readonly target_digest?: unknown; readonly provenance?: { readonly target_digest?: unknown } } };
    const foundTarget = recRow.evidence?.target_digest ?? recRow.evidence?.provenance?.target_digest;
    if (typeof foundTarget === "string" && foundTarget !== expectedTargetDigest) {
      return { ok: false, code: "observation_target_mismatch", reason: "Recorded observation target digest no longer matches the verified target" };
    }
  }
  return { ok: true };
}
const HEX64 = /^[0-9a-f]{64}$/;
function readLedgerTrust(socketPath: string): LedgerTrust | undefined {
  const path = `${socketPath}.ledger-trust.json`;
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (typeof raw.key_id === "string" && raw.key_id && raw.algorithm === "ed25519" && typeof raw.public_key === "string" && HEX64.test(raw.public_key)) {
      return { key_id: raw.key_id, algorithm: "ed25519", public_key: raw.public_key };
    }
  } catch { /* ignore unreadable trust file */ }
  return undefined;
}
const asObj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** SEA-Forge and RealityTrace themselves, through the clients the rest of Workbench uses. */
export function seaForgeWork(options: { readonly authority: ExternalAuthority; readonly realitytrace: RealityTraceSettings; readonly containment: () => ContainmentConfig | undefined; readonly world: ExecutionWorldProvider; readonly home: string }): WorkAuthority {
  const { authority: { client, governance, operator, service, socketPath, timeoutMs = 30_000 } } = options, worldRef = governance.worldRef!, rt = new RealityTraceCli(options.realitytrace), folder = join(options.home, "cells", "evidence");
  const ledgerTrust = readLedgerTrust(socketPath);
  let one: Promise<unknown> = Promise.resolve();
  /**
   * The envelope the shared client builds, under the question's own name. The cell and the question are its subject, because
   * SEA-Forge holds an approval to its subject: one given for this question is no good for any other.
   */
  const envelope = (q: Question, id: string, approval?: string): AuthorityRequestEnvelope => {
    const operation = { kind: "capability", claims: q.claims, request: { operation: "invoke", actor: { id: q.id, kind: "service" }, tenant: q.asker, scopeId: q.asker, capability: { id: q.resource, version: "1.0.0" }, providerId: "institutions:native", correlationId: q.id } } as unknown as GovernedOperation;
    const built = buildAuthorityRequest(operation, worldRef, new Date(q.since), approval ? { approvalId: approval } : undefined), e = JSON.parse(JSON.stringify(built.envelope).replaceAll(built.operationId, id)) as AuthorityRequestEnvelope;
    return { ...e, extensions: { ...e.extensions, "godspeed.authority_request": { ...e.extensions["godspeed.authority_request"], operation_name: q.operation } } };
  };
  const rule: WorkAuthority["rule"] = async (q, approval) => {
    const id = approval ? `${q.id}-approved` : q.id, reqEnv = envelope(q, id, approval);
    const d = await client.requestDecision(reqEnv);
    if (d.disposition === "escalate" && d.escalation) return { approval: d.escalation.approvalId, until: d.escalation.expiresAt ? new Date(d.escalation.expiresAt).toISOString() : null };
    if (d.disposition === "deny") return { refused: "SEA-Forge does not allow it" };
    if (d.disposition === "unknown") return { silent: d.reason.slice(0, 300) };
    if (d.disposition !== "allow" || !d.authority || !d.ledgerEntry) return { refused: "SEA-Forge allows it only under conditions that Workbench cannot keep" };
    let decEnv: Record<string, unknown> | undefined, proof: Record<string, unknown> | undefined;
    if (ledgerTrust) {
      try {
        const status = asObj(await exchange(socketPath, { verb: "request_get_status", actor: service, request_id: id }, timeoutMs, 2 * 1024 * 1024, "fail"));
        const outcome = asObj(status?.outcome);
        decEnv = asObj(outcome?.envelope);
        proof = asObj(outcome?.proof);
      } catch (err) {
        return { silent: `decision_proof_unavailable: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) };
      }
      if (!decEnv || !proof) return { silent: "decision_proof_unavailable: missing decision envelope or proof" };
    }
    return { allowed: { operationId: d.authority.operationId, decisionId: d.authority.decisionEnvelopeId, ledgerEntry: d.ledgerEntry, worldRef, at: writtenAt(d.ledgerEntry), ...(approval ? { approvalId: approval } : {}), ...(decEnv && proof ? { envelope: decEnv, requestEnvelope: reqEnv as unknown as Record<string, unknown>, proof } : {}) } };
  };
  return {
    worldRef, ...(ledgerTrust ? { ledgerTrust } : {}), rule,
    standing: (approval) => client.approvalState(approval),
    async resolve(approval, answer) {
      const got = await client.resolveApproval({ approvalId: approval, resolution: answer, onBehalfOf: operator });
      if (!got.ok) throw new Error(got.errorClass === "unreachable" ? "SEA-Forge cannot be reached. Nothing was decided" : `SEA-Forge did not take that answer: ${got.error}`);
    },
    observe(held) {
      const next = one.then(async (): Promise<Seen> => {
        const containment = options.containment();
        if (!containment || !held.expected || !held.found) throw new Error("There is nothing to compare, or nowhere safe to compare it");
        const critCheck = verifyCriterionIntegrity(held);
        if (!critCheck.ok) throw new Error(`Criterion mismatch (${critCheck.code}): ${critCheck.reason}`);
        await mkdir(folder, { recursive: true });
        if (!existsSync(join(folder, ".git"))) { const made = await runGit(options.world, folder, ["init", "--quiet"]); if (!made.ok) throw new Error(`The folder for evidence could not be made: ${made.stderr}`); }
        await writeFile(join(folder, "expected"), held.expected); await writeFile(join(folder, "found"), held.found);
        const critJson = held.criterion ? canonicalJson(held.criterion) : undefined;
        if (critJson) await writeFile(join(folder, "criterion.json"), critJson);
        const launcher = await containedVerifierLauncher(containment, folder);
        const argv = ["/usr/bin/sh", "-c", CHECK, "check", digestOfText(held.expected), digestOfText(held.found), ...(critJson ? [digestOfText(critJson)] : [])];
        const got = await rt.verify({ root: folder, snapshot: `cell:${held.operationId}`, launcher, proof: { argv, cwd: ".", timeoutS: 60 } });
        const about = (await rt.ledger(got.repoId)).filter((r) => { const said = JSON.stringify(r.payload); return said.includes(`"${got.observationId}"`) || said.includes(`"${got.evidenceId}"`); });
        const recorded: Recorded = { at: about.map((r) => ({ ledger_id: r.ledger_id, append_ordinal: r.append_ordinal })), digest: digestOfText(canonicalJson(about)) };
        return { recorded, evidenceId: got.evidenceId, observationId: got.observationId, targetDigest: got.targetDigest, exitCode: got.exitCode, at: new Date().toISOString(), row: got.row as unknown as Json, question: got.question as Json, world: containedProvenance(containment, launcher, new Date().toISOString()) as unknown as Json };
      });
      one = next.catch(() => undefined);
      return next;
    },
    async recheck(settled) {
      const rows = await rt.ledger(await rt.ensureRepo(folder));
      return settled.map((held) => {
        const kept = held.seen?.recorded;
        if (!kept?.at.length) return settledBeforeRecorded(held, rows);
        const now = kept.at.map((p) => rows.find((r) => r.ledger_id === p.ledger_id && r.append_ordinal === p.append_ordinal));
        if (now.some((r) => !r)) return "RealityTrace no longer has the record";
        if (digestOfText(canonicalJson(now)) !== kept.digest) return "RealityTrace's record has changed";
        return settledBeforeRecorded(held, now.flatMap((r) => r ?? [])); // and it is the record of what is kept here
      });
    },
    async submit(held, seen) {
      // Verify CEP evaluation criterion and expected text still match what was committed before work began.
      const critCheck = verifyCriterionIntegrity(held);
      if (!critCheck.ok) throw new Error(`Criterion mismatch (${critCheck.code}): ${critCheck.reason}`);
      // Asked again as it was allowed, with what is expected now. SEA-Forge answers only when that is still the same.
      const q = held.question, again = await rule({ ...q, claims: { ...q.claims, expects: digestOfText(held.expected ?? ""), ...(held.criterion ? { criterion_id: held.criterion.criterion_id, criterion_revision: held.criterion.revision, criterion_digest: criterionDigest(held.criterion) } : {}) } }, held.approvalId);
      if (!("allowed" in again) || again.allowed.ledgerEntry !== held.ledgerEntry) throw new Error(`What was expected is not what SEA-Forge allowed, so it is not settled${"silent" in again ? ` (${again.silent})` : ""}`);
      // What is kept with the case could have been changed since. Only what RealityTrace itself has goes to SEA-Forge.
      const row = seen.row as unknown as SxrEvidenceRow;
      let own: { readonly row: unknown; readonly question: unknown } | null;
      try {
        own = await rt.recorded(await rt.ensureRepo(folder), seen.evidenceId, row.position);
      } catch (error) {
        if (error instanceof ObservationMissingError) own = null;
        else throw error;
      }
      const obsCheck = verifyObservationIntegrity(own, { row: seen.row, question: seen.question }, seen.targetDigest);
      if (!obsCheck.ok) throw new Error(`The evidence kept with this case is not what RealityTrace recorded, so it is not settled (${obsCheck.code})`);
      const basePacket = evidencePacketEnvelope({ worldRef: held.worldRef, authority: { operationId: held.operationId, decisionEnvelopeId: held.decisionId }, question: seen.question as Record<string, unknown>, rows: [seen.row as unknown as SxrEvidenceRow], createdAt: new Date(seen.at) });
      const packet = held.criterion
        ? { ...basePacket, extensions: { ...(basePacket.extensions as Record<string, unknown>), "godspeed.evaluation_criterion": held.criterion } }
        : basePacket;
      const evidence = await client.submitEvidence(packet);
      if (!evidence.ok) throw new Error(`${evidence.errorClass}: ${evidence.error}`);
      return { evidenceId: seen.evidenceId, envelopeId: evidence.envelopeId, ledgerEntry: evidence.ledgerEntry };
    },
    async settle(held) {
      const got = await client.settle(held.operationId, held.worldRef);
      if (!got.ok) throw new Error(`${got.errorClass}: ${got.error}`);
      if (!got.final || got.status === "unsettled") throw new Error("SEA-Forge has not settled it");
      let receipt: Record<string, unknown> | undefined, proof: Record<string, unknown> | undefined;
      if (ledgerTrust) {
        const body = asObj(await exchange(socketPath, { verb: "settlement_proof_get", actor: service, operation_id: held.operationId }, timeoutMs, 2 * 1024 * 1024, "fail"));
        if (body?.ok !== true) throw new Error("settlement_proof_unavailable: server did not return settlement proof");
        receipt = asObj(body.receipt);
        proof = asObj(body.proof);
        if (!receipt || !proof) throw new Error("settlement_proof_unavailable: missing receipt or proof");
      }
      return { status: got.status, envelopeId: String(got.envelope.envelope_id), ledgerEntry: got.ledgerEntry, packet: got.envelope, ...(receipt && proof ? { receipt, proof } : {}) };
    },
  };
}
