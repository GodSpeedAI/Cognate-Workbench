// SEA-Forge as the port sees it, kept in memory, for tests that are about Workbench. It keeps the rules of the real one that matter
// here: a question has one answer for good, the same name with other contents is refused, an approval is for one question and one
// use, settling needs a comparison of what was expected with what was found, and every decision and settlement carries a real
// Ed25519-signed MMR ledger proof under this book's ledger trust key. `J-CELL-AUTHORITY` runs against the real one.
import { createHash, createPrivateKey, generateKeyPairSync, sign as edSign } from "node:crypto";
import { buildAuthorityRequest, canonicalJson, hashCanonical, type GovernedOperation, type LedgerTrust } from "@godspeedai/cognate-runtime-bun";
import { digestOfText, type Question, type Ruling, type WorkAuthority } from "../../src/institutions/authority.ts";
import { sha256 } from "../../src/institutions/manifest.ts";

const DIGITS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulid = (n: number): string => `01K${[...Array(23)].map((_, i) => DIGITS[Math.floor(n / 32 ** (22 - i)) % 32]).join("")}`;
const dom = (d: string, c: string) => `sha256:${createHash("sha256").update(Buffer.concat([Buffer.from(d, "utf8"), Buffer.from([0]), Buffer.from(c, "utf8")])).digest("hex")}`;
const mmrNode = (l: string, r: string) => `sha256:${createHash("sha256").update(Buffer.concat([Buffer.from("sea-forge/mmr-node/v1\0", "utf8"), Buffer.from(l, "utf8"), Buffer.from(r, "utf8")])).digest("hex")}`;
type Answer = "allow" | "deny" | "ask";

export function seaForgeBook(name: string) {
  const world = `world:${name}@sha256:${"a".repeat(64)}`;
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privPem = createPrivateKey(privateKey.export({ format: "pem", type: "pkcs8" }));
  const publicKeyHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  const keyId = `book-${name}-1`;
  const ledgerTrust: LedgerTrust = { key_id: keyId, algorithm: "ed25519", public_key: publicKeyHex };
  const decisions = new Map<string, { digest: string; ruling: Ruling }>(), approvals = new Map<string, { q: string; state: "pending" | "approved" | "rejected" | "expired" | "used" }>(), settled = new Map<string, { status: "settled" | "rejected"; ledgerEntry: string; envelopeId: string; receipt: Record<string, unknown>; proof: Record<string, unknown>; packet: Record<string, unknown> }>(), evidence = new Map<string, { ok: boolean; ledgerEntry: string; envelopeId: string; evidenceId: string }>();
  let entries = 0;

  const proveEntry = (recordKind: string, idempotencyKey: string, subjectRefs: string[], payload: Record<string, unknown>, entryUlid: string): Record<string, unknown> => {
    const entry: Record<string, unknown> = {
      version: "0.2", ledger_id: "cognate-authority", entry_ulid: entryUlid, record_ulid: entryUlid, append_ordinal: ++entries,
      record_kind: recordKind, idempotency_key: idempotencyKey, subject_refs: subjectRefs, canonicalization: "jcs-nfc-v1",
      hash_algorithm: "sha256-v1", payload_hash: dom("sea-forge/payload/v1", canonicalJson(payload)), payload,
      previous_entry_hash: null, mmr_leaf_index: 1, committed_at: new Date(book.now()).toISOString(), writer_identity_ref: "book", authority_refs: [],
    };
    entry.entry_hash = dom("sea-forge/ledger-entry/v1", canonicalJson(entry));
    const sibling = dom("sea-forge/ledger-entry/v1", `sib-${entryUlid}`);
    const mmr = { peaks: [mmrNode(sibling, String(entry.entry_hash))], leaf_count: 2 };
    const cp: Record<string, unknown> = {
      version: "0.2", checkpoint_ulid: ulid(++entries), ledger_id: "cognate-authority", first_ordinal: 1, last_ordinal: 2, entry_count: 2,
      mmr_root: dom("sea-forge/mmr-root/v1", canonicalJson(mmr)), previous_checkpoint_hash: null, signing_algorithm: "ed25519",
      signing_key_id: keyId, created_at: new Date(book.now()).toISOString(),
    };
    const bytes = canonicalJson(cp);
    cp.checkpoint_hash = dom("sea-forge/checkpoint/v1", bytes);
    cp.signature = `ed25519:${edSign(null, Buffer.from(bytes, "utf8"), privPem).toString("base64")}`;
    return { entry, checkpoint: cp, inclusion: { leaf_index: 1, proof_hashes: [sibling] }, mmr };
  };

  const requestEnvelopeOf = (q: Question, id: string, approval?: string): Record<string, unknown> => {
    const operation = { kind: "capability", claims: q.claims, request: { operation: "invoke", actor: { id: q.id, kind: "service" }, tenant: q.asker, scopeId: q.asker, capability: { id: q.resource, version: "1.0.0" }, providerId: "institutions:native", correlationId: q.id } } as unknown as GovernedOperation;
    const built = buildAuthorityRequest(operation, world, new Date(q.since), approval ? { approvalId: approval } : undefined);
    const e = JSON.parse(JSON.stringify(built.envelope).replaceAll(built.operationId, id)) as Record<string, unknown>;
    const exts = e.extensions as Record<string, Record<string, unknown>>;
    exts["godspeed.authority_request"] = { ...exts["godspeed.authority_request"], operation_name: q.operation };
    return e;
  };

  const book = {
    /** What its policy says now. A test changes it as a person would change the policy file. */
    policy: (_q: Question): Answer => "allow" as Answer, up: true, tried: [] as string[], log: [] as { op: string; id: string; resource: string; claims: Question["claims"]; said: "allow" | "deny" | "ask" }[], settlements: [] as { operationId: string; status: string }[], observed: 0, submitted: evidence, now: () => Date.now(), ledgerTrust,
    /** Lets time pass for everything it has decided so far. */
    age: (ms: number) => { for (const { ruling } of decisions.values()) if ("allowed" in ruling) (ruling.allowed as { at: string }).at = new Date(Date.parse(ruling.allowed.at) - ms).toISOString(); },
    allowed: (operation: string) => book.log.filter((l) => l.op === operation && l.said === "allow"), denied: (operation: string) => book.log.filter((l) => l.op === operation && l.said === "deny"),
    expire: () => { for (const a of approvals.values()) if (a.state === "pending") a.state = "expired"; }, approvals,
    port: undefined as unknown as WorkAuthority,
  };
  const rule: WorkAuthority["rule"] = async (q, approval) => {
    book.tried.push(q.operation);
    if (!book.up) return { silent: "unreachable: no socket" };
    const id = approval ? `${q.id}-approved` : q.id, digest = sha256(q), known = decisions.get(id);
    if (known) return known.digest === digest ? known.ruling : { silent: "ledger_integrity_error: the operation was recorded with other contents" };
    const permit = () => {
      const ledgerEntry = ulid(++entries), reqEnv = requestEnvelopeOf(q, id, approval), decisionId = `env-authority_decision-${id}`;
      const principal = `actor:${q.asker}/${q.id}`;
      const decEnv: Record<string, unknown> = {
        envelope_id: decisionId, cep_version: "1.0.0", envelope_version: "1.0", envelope_kind: "authority_decision",
        created_at: new Date(book.now()).toISOString(), created_by: "sea-forge-authority",
        scope: { evaluation_context: "godspeed-authority_decision", world_ref: world },
        authority: [{ authority_id: `auth-${id}`, subject_actor_ref: principal }],
        extensions: {
          "cep.profile": { profile_id: "godspeed.authority_decision", profile_version: "1.0" },
          "godspeed.authority_decision": { operation_id: id, decision: "allow", ledger_entry: ledgerEntry, action_request_hash: hashCanonical(reqEnv) },
        },
      };
      const proof = proveEntry("authority_decision_envelope", `env:${id}`, [id], decEnv, ulid(++entries));
      return { allowed: { operationId: id, decisionId, ledgerEntry, worldRef: world, at: new Date(book.now()).toISOString(), ...(approval ? { approvalId: approval } : {}), envelope: decEnv, requestEnvelope: reqEnv, proof } };
    };
    let ruling: Ruling, said = book.policy(q);
    if (approval) {
      const a = approvals.get(approval);
      if (a?.state !== "approved" || a.q !== q.id) return { silent: "approval_invalid: it is not an approval of this" };
      a.state = "used"; said = "allow"; ruling = permit();
    } else if (said === "allow") ruling = permit();
    else if (said === "deny") ruling = { refused: "SEA-Forge does not allow it" };
    else { approvals.set(`apr-${id}`, { q: q.id, state: "pending" }); ruling = { approval: `apr-${id}`, until: new Date(Date.now() + 3_600_000).toISOString() }; }
    book.log.push({ op: q.operation, id, resource: q.resource, claims: q.claims, said });
    decisions.set(id, { digest, ruling });
    return ruling;
  };
  book.port = {
    worldRef: world, ledgerTrust, rule,
    standing: async (approval) => { if (!book.up) throw new Error("unreachable: no socket"); return approvals.get(approval)?.state ?? "unknown"; },
    resolve: async (approval, answer) => { const a = approvals.get(approval); if (!book.up) throw new Error("SEA-Forge cannot be reached. Nothing was decided"); if (a?.state !== "pending") throw new Error("It is not waiting for an answer"); a.state = answer; },
    observe: async (held) => {
      const found = (held.found ?? "").split("\n"), ok = Boolean(held.expected) && held.expected!.split("\n").every((l) => found.includes(l));
      book.observed++;
      return { evidenceId: `sxr-${held.operationId}`, observationId: `obs-${held.operationId}`, targetDigest: digestOfText(`${held.expected}${held.found}`), exitCode: ok ? 0 : 1, at: new Date(book.now()).toISOString(), row: { ok }, question: { text: "Did it end as expected?" }, world: {} };
    },
    submit: async (held, seen) => {
      if (!book.up) throw new Error("unreachable: no socket");
      const again = await rule({ ...held.question, claims: { ...held.question.claims, expects: digestOfText(held.expected ?? "") } }, held.approvalId);
      if (!("allowed" in again) || again.allowed.ledgerEntry !== held.ledgerEntry) throw new Error("What was expected is not what SEA-Forge allowed, so it is not settled");
      if (!seen.row) throw new Error("evidence_error: there is nothing in it");
      if (!evidence.has(held.operationId)) evidence.set(held.operationId, { ok: seen.exitCode === 0, ledgerEntry: ulid(++entries), envelopeId: `env-evidence_packet-${held.operationId}-1`, evidenceId: seen.evidenceId });
      const ev = evidence.get(held.operationId)!;
      return { evidenceId: ev.evidenceId, envelopeId: ev.envelopeId, ledgerEntry: ev.ledgerEntry };
    },
    recheck: async (settled) => settled.map(() => undefined),
    settle: async (held) => {
      if (!book.up) throw new Error("unreachable: no socket");
      const given = evidence.get(held.operationId);
      if (!given) throw new Error("evidence_error: no evidence was given for it");
      // Settling is final: a second time gives back the first.
      if (!settled.has(held.operationId)) {
        const status = given.ok ? "settled" as const : "rejected" as const;
        const ledgerEntry = ulid(++entries), envelopeId = `env-settlement_packet-${held.operationId}-1`;
        const packet: Record<string, unknown> = {
          envelope_id: envelopeId, cep_version: "1.0.0", envelope_version: "1.0", envelope_kind: "settlement_packet",
          created_at: new Date(book.now()).toISOString(), created_by: "sea-forge-authority",
          scope: { evaluation_context: "godspeed-settlement_packet", world_ref: world },
          lineage_refs: [given.envelopeId],
          evidence: [{ evidence_id: given.evidenceId, direction: given.ok ? "supports" : "contradicts" }],
          extensions: {
            "cep.profile": { profile_id: "godspeed.settlement_packet", profile_version: "1.0" },
            "godspeed.settlement_packet": { operation_id: held.operationId, authority_decision_ref: held.decisionId, overall_status: status, final: true, declared_by: "cognate-service", evidence_ledger_entries: [given.ledgerEntry] },
          },
        };
        const receipt: Record<string, unknown> = {
          representation: "verified_projection", operation_id: held.operationId, subject_refs: ["cognate", held.operationId],
          world_ref: world, authority_decision_ref: held.decisionId, issuer: "sea-forge-authority", status, final: true,
          ledger_id: "cognate-authority", ledger_entry: ledgerEntry, payload_hash: dom("sea-forge/payload/v1", canonicalJson(packet)), envelope_id: envelopeId,
        };
        const proof = proveEntry("settlement_receipt", `settle:receipt:${held.operationId}`, [held.operationId, ledgerEntry], receipt, ulid(++entries));
        settled.set(held.operationId, { status, ledgerEntry, envelopeId, receipt, proof, packet });
        book.settlements.push({ operationId: held.operationId, status });
      }
      return settled.get(held.operationId)!;
    },
  };
  return book;
}
export type Book = ReturnType<typeof seaForgeBook>;
