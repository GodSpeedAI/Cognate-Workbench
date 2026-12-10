// Versioned canonical serialization + SHA-256. Identity for worlds, criteria and methods is a hash
// of *consequential* content only; callers choose what to put in, this file only guarantees that
// equal content serializes to equal bytes (sorted keys, no undefined, no non-finite numbers).
import { createHash } from "node:crypto";

export const CANONICAL_VERSION = 1;

export function canonicalize(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonicalize: non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
  }
  throw new Error(`canonicalize: unsupported value of type ${typeof value}`);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function hashOf(value: unknown): string {
  return sha256(`cognate.canonical.v${CANONICAL_VERSION}\n${canonicalize(value)}`);
}

/** Display form only (`a83f…92c1`); never an identity. */
export function shortHash(hash: string): string {
  return hash.length <= 9 ? hash : `${hash.slice(0, 4)}…${hash.slice(-4)}`;
}

// ---- The convergent governed-execution canonical encoding (`jcs-nfc-v1`) -----------------------
//
// The evidence-chain contract (SPEC #201, ADR-018) freezes one encoding shared across languages:
// object keys sorted lexicographically by UTF-8 bytes, string *values* NFC-normalized at every
// depth (keys are not, by design), arrays keep order, numbers in serde_json's default form, and
// compact output with no insignificant whitespace. A digest is sha256 over those bytes, 64
// lowercase hex. This is deliberately separate from `hashOf` above (the `cognate.canonical.v1`
// profile, which prefixes a version line): the contract's golden vectors are reproduced with this
// profile byte-for-byte, and the two profiles are not interchangeable.

export const JCS_NFC_ENCODING = "jcs-nfc-v1";
export const CGE_DIGEST_ALGORITHM = "sha256";

/** The authenticated record a claimed digest was computed from. A digest without one proves nothing. */
export interface DigestSource {
  readonly owner: string;
  readonly kind: string;
  readonly identity: string;
  readonly revision: string;
}

/** A digest as *claimed* by a producer: the versioned computation plus the source it came from. */
export interface ClaimedDigest {
  readonly algorithm: string;
  readonly encoding: string;
  readonly sha256: string;
  readonly source?: DigestSource;
}

/** ONE immutable revision of ONE owner's record: owner namespace, kind, stable identity, revision. */
export interface RecordRef {
  readonly owner: string;
  readonly kind: string;
  readonly identity: string;
  readonly revision: string;
}

// UTF-8 byte order via TextEncoder (browser + Bun + Node): the previous Buffer.compare form
// threw in the browser bundle (no Buffer global) when reached from render-time minting (#220 PR69).
const utf8Encoder = new TextEncoder();
const utf8Compare = (a: string, b: string): number => {
  const x = utf8Encoder.encode(a);
  const y = utf8Encoder.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
};

/** Canonical bytes for `jcs-nfc-v1`. Throws on values that cannot be represented in the grammar. */
export function canonicalizeJcsNfc(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonicalizeJcsNfc: non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value.normalize("NFC"));
  if (Array.isArray(value)) return `[${value.map(canonicalizeJcsNfc).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort(utf8Compare);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJcsNfc(record[k])}`).join(",")}}`;
  }
  throw new Error(`canonicalizeJcsNfc: unsupported value of type ${typeof value}`);
}

/** Raw sha256 of arbitrary bytes, 64 lowercase hex. Used for measured material (the file itself). */
export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** sha256 (64 lowercase hex) over the `jcs-nfc-v1` canonical bytes of a record. */
export function jcsNfcSha256(value: unknown): string {
  return sha256Hex(canonicalizeJcsNfc(value));
}

/** A format-valid sha256 digest with no source: callers attach the authenticated `source` they hold. */
export function jcsNfcDigestOf(value: unknown): { algorithm: string; encoding: string; sha256: string } {
  return { algorithm: CGE_DIGEST_ALGORITHM, encoding: JCS_NFC_ENCODING, sha256: jcsNfcSha256(value) };
}
