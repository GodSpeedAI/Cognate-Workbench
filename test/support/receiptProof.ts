// A real signed, included ledger proof over a settlement entry, built with Cognate's own canonicalization (`canonicalJson`) and
// the MMR node formula, under a throwaway ed25519 key. Test fixture only: it is what a gateway with `ledger_signing` would send
// beside a receipt (SEA-Forge#117). Nothing here is a hand-written hash.
import { createHash, createPrivateKey, generateKeyPairSync, sign as edSign } from "node:crypto";
import { canonicalJson } from "@godspeedai/cognate-runtime-bun";

type Obj = Record<string, any>;
const dom = (d: string, c: string) => `sha256:${createHash("sha256").update(Buffer.concat([Buffer.from(d), Buffer.from([0]), Buffer.from(c)])).digest("hex")}`;
const node = (l: string, r: string) => `sha256:${createHash("sha256").update(Buffer.concat([Buffer.from("sea-forge/mmr-node/v1\0"), Buffer.from(l), Buffer.from(r)])).digest("hex")}`;

export interface ProvenReceipt {
  readonly response: Obj;
  readonly trust: { readonly key_id: string; readonly algorithm: "ed25519"; readonly public_key: string };
}

export function provenReceipt(opts: { operation: string; world: string; ledgerEntry?: string; status?: "settled" | "rejected"; keyId?: string }): ProvenReceipt {
  const { operation, world } = opts;
  const status = opts.status ?? "settled";
  const keyId = opts.keyId ?? "k1";
  const ledgerEntry = opts.ledgerEntry ?? "01LEDGER";
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  const envelopeId = `env-settlement_packet-${operation}-0123456789ab`;
  const payload = { envelope_id: envelopeId, envelope_kind: "settlement_packet", created_by: "sea-forge-authority", scope: { world_ref: world }, extensions: { "godspeed.settlement_packet": { operation_id: operation, overall_status: status, final: true } } };
  const entry: Obj = { version: "0.2", ledger_id: "cognate-authority", entry_ulid: ledgerEntry, record_ulid: ledgerEntry, append_ordinal: 2, record_kind: "settlement_packet", idempotency_key: `settle:final:${operation}`, subject_refs: ["cognate", operation], canonicalization: "jcs-nfc-v1", hash_algorithm: "sha256-v1", payload_hash: dom("sea-forge/payload/v1", canonicalJson(payload)), payload, previous_entry_hash: null, mmr_leaf_index: 1, committed_at: "2026-12-13T00:00:00Z", writer_identity_ref: "w", authority_refs: [] };
  entry.entry_hash = dom("sea-forge/ledger-entry/v1", canonicalJson(entry));
  const sibling = dom("sea-forge/ledger-entry/v1", "first-entry");
  const mmr = { peaks: [node(sibling, entry.entry_hash)], leaf_count: 2 };
  const cp: Obj = { version: "0.2", checkpoint_ulid: "C", ledger_id: "cognate-authority", first_ordinal: 1, last_ordinal: 2, entry_count: 2, mmr_root: dom("sea-forge/mmr-root/v1", canonicalJson(mmr)), previous_checkpoint_hash: null, signing_algorithm: "ed25519", signing_key_id: keyId, created_at: "t" };
  const bytes = canonicalJson(cp);
  cp.checkpoint_hash = dom("sea-forge/checkpoint/v1", bytes);
  cp.signature = `ed25519:${edSign(null, Buffer.from(bytes), createPrivateKey(privateKey.export({ format: "pem", type: "pkcs8" }))).toString("base64")}`;
  const receipt = { representation: "verified_projection", operation_id: operation, subject_refs: ["cognate", operation], world_ref: world, authority_decision_ref: `env-authority_decision-${operation}`, issuer: "sea-forge-authority", status, final: true, ledger_id: "cognate-authority", ledger_entry: entry.entry_ulid, payload_hash: entry.payload_hash, envelope_id: envelopeId };
  return { response: { ok: true, receipt, proof: { entry, checkpoint: cp, inclusion: { leaf_index: 1, proof_hashes: [sibling] }, mmr } }, trust: { key_id: keyId, algorithm: "ed25519", public_key: publicKeyHex } };
}
