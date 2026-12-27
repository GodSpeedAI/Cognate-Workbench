// SEA-Forge decides about work between cells: before it is sent, before it is accepted, and before every further step of it.
// Workbench says what is about to happen and does what it is told. No rule about who may do what is written here: the limits a
// person set in Workbench can only narrow what SEA-Forge allows, and no answer from it is never a permission.
//
// Every question has a name made from what it is about, so asking again after a stop is the same question and gets the same
// answer. When the work has ended, RealityTrace compares what was found with what was expected when it was allowed, and
// SEA-Forge settles on that. What was expected is fixed in SEA-Forge's own record by the question that was allowed.
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExecutionWorldProvider } from "@godspeedai/cognate-execution";
import type { Json } from "@godspeedai/cognate-events";
import { evidencePacketEnvelope, type SxrEvidenceRow } from "@godspeedai/cognate-realitytrace";
import { buildAuthorityRequest, type ApprovalState, type AuthorityRequestEnvelope, type GovernedOperation } from "@godspeedai/cognate-runtime-bun";
import type { ContainmentConfig } from "../capabilities/containedWorkspace.ts";
import type { ExternalAuthority } from "../capabilities/governance.ts";
import { containedVerifierLauncher } from "../settlement/launcher.ts";
import { containedProvenance } from "../settlement/producingWorld.ts";
import { RealityTraceCli, type RealityTraceSettings } from "../settlement/realitytrace.ts";
import { runGit } from "../workbench/gitOps.ts";
import { sha256 } from "./manifest.ts";

export type WorkOperation = "cell.work.send" | "cell.work.accept" | "cell.work.step";
/** One thing that is about to happen. `asker` is the cell the work is for. */
export interface Question { readonly id: string; readonly operation: WorkOperation; readonly resource: string; readonly asker: string; readonly claims: Readonly<Record<string, string | number>> }
/** SEA-Forge's record of a permission. */
export interface Permit { readonly operationId: string; readonly decisionId: string; readonly ledgerEntry: string; readonly worldRef: string; readonly at: string; readonly approvalId?: string }
export type Ruling = { readonly allowed: Permit } | { readonly refused: string } | { readonly approval: string; readonly until: string | null } | { readonly silent: string };
/** What RealityTrace recorded, exactly as it recorded it. */
export interface Seen { readonly evidenceId: string; readonly observationId: string; readonly targetDigest: string; readonly exitCode: number | null; readonly row: Json; readonly question: Json; readonly world: Json }
export interface Settled { readonly status: "settled" | "rejected"; readonly operationId: string; readonly evidence: { readonly evidenceId: string; readonly envelopeId: string; readonly ledgerEntry: string }; readonly settlement: { readonly envelopeId: string; readonly ledgerEntry: string } }
/** A question that was allowed, kept with the case, and how it was settled in the end. */
export interface Held extends Permit { readonly question: Question; readonly expected?: string; found?: string; seen?: Seen; settled?: Settled }

export interface WorkAuthority {
  /** With `approval`, the escalation of this same question that a person has approved since. */
  rule(q: Question, approval?: string): Promise<Ruling>;
  /** Whether it would be allowed now. It records nothing and permits nothing: only a "no" is ever acted on. */
  still(q: Question): Promise<"yes" | "no" | "unknown">;
  standing(approval: string): Promise<ApprovalState>;
  resolve(approval: string, answer: "approved" | "rejected"): Promise<void>;
  observe(held: Held): Promise<Seen>;
  settle(held: Held, seen: Seen): Promise<Settled>;
}

/** The name of a question. Both cells can work it out, so an answer given for another request cannot pass for this one. */
export const operationId = (operation: WorkOperation, about: readonly unknown[]): string => `op-${operation.replaceAll(".", "-")}-${sha256([operation, ...about]).slice(7, 47)}`;
export const question = (operation: WorkOperation, resource: string, asker: string, about: readonly unknown[], claims: Question["claims"]): Question => ({ id: operationId(operation, about), operation, resource, asker, claims });

/** Set by whoever starts it, and compared line by line: every line that was expected has to be among those that were found. */
const CHECK = 'set -eu; echo "$1  expected" | sha256sum -c --status; echo "$2  found" | sha256sum -c --status; while IFS= read -r line; do grep -qxF -- "$line" found; done < expected';
export const digestOfText = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** SEA-Forge and RealityTrace themselves, through the clients the rest of Workbench uses. */
export function seaForgeWork(options: { readonly authority: ExternalAuthority; readonly realitytrace: RealityTraceSettings; readonly containment: () => ContainmentConfig | undefined; readonly world: ExecutionWorldProvider; readonly home: string }): WorkAuthority {
  const { authority: { client, governance, operator } } = options, worldRef = governance.worldRef!, rt = new RealityTraceCli(options.realitytrace), folder = join(options.home, "cells", "evidence");
  let one: Promise<unknown> = Promise.resolve();
  /**
   * The envelope the shared client builds, under the question's own name. The cell and the question are its subject, because
   * SEA-Forge holds an approval to its subject: one given for this question is no good for any other.
   */
  const envelope = (q: Question, id: string, approval?: string): AuthorityRequestEnvelope => {
    const operation = { kind: "capability", claims: q.claims, request: { operation: "invoke", actor: { id: q.id, kind: "service" }, tenant: q.asker, scopeId: q.asker, capability: { id: q.resource, version: "1.0.0" }, providerId: "institutions:native", correlationId: q.id } } as unknown as GovernedOperation;
    const built = buildAuthorityRequest(operation, worldRef, new Date(), approval ? { approvalId: approval } : undefined), e = JSON.parse(JSON.stringify(built.envelope).replaceAll(built.operationId, id)) as AuthorityRequestEnvelope;
    return { ...e, extensions: { ...e.extensions, "godspeed.authority_request": { ...e.extensions["godspeed.authority_request"], operation_name: q.operation } } };
  };
  const rule: WorkAuthority["rule"] = async (q, approval) => {
    const d = await client.requestDecision(envelope(q, approval ? `${q.id}-approved` : q.id, approval));
    if (d.disposition === "escalate" && d.escalation) return { approval: d.escalation.approvalId, until: d.escalation.expiresAt ? new Date(d.escalation.expiresAt).toISOString() : null };
    if (d.disposition === "deny") return { refused: "SEA-Forge does not allow it" };
    if (d.disposition === "unknown") return { silent: d.reason.slice(0, 300) };
    if (d.disposition !== "allow" || !d.authority || !d.ledgerEntry) return { refused: "SEA-Forge allows it only under conditions that Workbench cannot keep" };
    return { allowed: { operationId: d.authority.operationId, decisionId: d.authority.decisionEnvelopeId, ledgerEntry: d.ledgerEntry, worldRef, at: new Date().toISOString(), ...(approval ? { approvalId: approval } : {}) } };
  };
  return {
    rule,
    async still(q) {
      const { outcome } = await client.previewAuthority(envelope(q, `${q.id}-look`));
      return outcome === "would_deny" ? "no" : outcome === "indeterminate" ? "unknown" : "yes";
    },
    standing: (approval) => client.approvalState(approval),
    async resolve(approval, answer) {
      const got = await client.resolveApproval({ approvalId: approval, resolution: answer, onBehalfOf: operator });
      if (!got.ok) throw new Error(got.errorClass === "unreachable" ? "SEA-Forge cannot be reached. Nothing was decided" : `SEA-Forge did not take that answer: ${got.error}`);
    },
    observe(held) {
      const next = one.then(async (): Promise<Seen> => {
        const containment = options.containment();
        if (!containment || !held.expected || !held.found) throw new Error("There is nothing to compare, or nowhere safe to compare it");
        await mkdir(folder, { recursive: true });
        if (!existsSync(join(folder, ".git"))) { const made = await runGit(options.world, folder, ["init", "--quiet"]); if (!made.ok) throw new Error(`The folder for evidence could not be made: ${made.stderr}`); }
        await writeFile(join(folder, "expected"), held.expected); await writeFile(join(folder, "found"), held.found);
        const launcher = await containedVerifierLauncher(containment, folder);
        const got = await rt.verify({ root: folder, snapshot: `cell:${held.operationId}`, launcher, proof: { argv: ["/usr/bin/sh", "-c", CHECK, "check", digestOfText(held.expected), digestOfText(held.found)], cwd: ".", timeoutS: 60 } });
        return { evidenceId: got.evidenceId, observationId: got.observationId, targetDigest: got.targetDigest, exitCode: got.exitCode, row: got.row as unknown as Json, question: got.question as Json, world: containedProvenance(containment, launcher, new Date().toISOString()) as unknown as Json };
      });
      one = next.catch(() => undefined);
      return next;
    },
    async settle(held, seen) {
      // Asked again as it was allowed, with what is expected now. SEA-Forge answers only when that is still the same.
      const q = held.question, again = await rule({ ...q, claims: { ...q.claims, expects: digestOfText(held.expected ?? "") } }, held.approvalId);
      if (!("allowed" in again) || again.allowed.ledgerEntry !== held.ledgerEntry) throw new Error(`What was expected is not what SEA-Forge allowed, so it is not settled${"silent" in again ? ` (${again.silent})` : ""}`);
      const packet = evidencePacketEnvelope({ worldRef: held.worldRef, authority: { operationId: held.operationId, decisionEnvelopeId: held.decisionId }, question: seen.question as Record<string, unknown>, rows: [seen.row as unknown as SxrEvidenceRow] });
      const evidence = await client.submitEvidence(packet);
      if (!evidence.ok) throw new Error(`${evidence.errorClass}: ${evidence.error}`);
      const got = await client.settle(held.operationId, held.worldRef);
      if (!got.ok) throw new Error(`${got.errorClass}: ${got.error}`);
      if (!got.final || got.status === "unsettled") throw new Error("SEA-Forge has not settled it");
      return { status: got.status, operationId: held.operationId, evidence: { evidenceId: seen.evidenceId, envelopeId: evidence.envelopeId, ledgerEntry: evidence.ledgerEntry }, settlement: { envelopeId: String(got.envelope.envelope_id), ledgerEntry: got.ledgerEntry } };
    },
  };
}
