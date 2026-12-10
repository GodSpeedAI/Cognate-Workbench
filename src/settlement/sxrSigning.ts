// Host-side Ed25519 signing for SXR observed-ingest candidates (#215, WP-33/Q53).
//
// RealityTrace (sxr-observed) authenticates an observation only when BOTH signatures verify
// under a trusted key:
//   - the event signature: Ed25519 (`alg:"ed25519"`, standard-base64 64-byte sig) over the
//     canonical bytes of the interaction event with the whole top-level `emitter` removed;
//   - the references binding: a sibling `sxr.observation_references_binding {key_id,alg,sig}`
//     by the SAME key over canonical
//     `{"event":<ext-emitter>,"references":<raw refs>,"scope":"sxr.observation_references_binding.v1"}`.
// Canonical bytes are sxr's `canonical_json` profile (keys byte-sorted, compact, serde_json
// string/number writing — RFC 8785 over the I-JSON domain, no NFC normalization), reproduced
// here by `canonicalize` from the shared canonical module. The fixture test pins this signer
// byte-for-byte against the Rust golden vectors in sxr-observed/tests/wp33.rs.
//
// Key custody: the signing key is read from a host-only file (0600) named by env
// (`COGNATE_SXR_SIGNING_KEY_PATH`, key id `COGNATE_SXR_SIGNING_KEY_ID`). It never enters the
// contained verifier environment, the renderer, or an event payload. Unconfigured (or an
// unusable configured file) means unsigned ingest: the observation records as unqualified,
// honestly, never dressed up as verified.
import { createPrivateKey, createPublicKey, sign as cryptoSign, type KeyObject } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { canonicalize } from "../cognitive/canonical.ts";

export const SXR_SIGNING_ALG = "ed25519" as const;
export const REFERENCES_BINDING_KEY = "sxr.observation_references_binding" as const;
export const REFERENCES_BINDING_SCOPE = "sxr.observation_references_binding.v1" as const;
export const SIGNING_KEY_PATH_ENV = "COGNATE_SXR_SIGNING_KEY_PATH" as const;
export const SIGNING_KEY_ID_ENV = "COGNATE_SXR_SIGNING_KEY_ID" as const;
export const DEFAULT_SIGNING_KEY_ID = "wl:cognate-workbench-host/1" as const;

/** Canonical bytes for the SXR signing domain (integer/string/object values only). */
export function canonicalSxrJson(value: unknown): string {
  return canonicalize(value);
}

/** The event with the whole top-level `emitter` removed — the exact signed form (Q53). */
export function stripEmitter<T extends Record<string, unknown>>(event: T): Record<string, unknown> {
  const { emitter: _removed, ...rest } = event;
  return rest;
}

/** The binding payload the references signature covers. */
export function referencesBindingPayload(eventWithoutEmitter: unknown, references: unknown): Record<string, unknown> {
  return { event: eventWithoutEmitter, references, scope: REFERENCES_BINDING_SCOPE };
}

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function seedBytes(seed: Uint8Array): Buffer {
  if (seed.length !== 32) throw new Error("Ed25519 seed must be 32 bytes");
  return Buffer.from(seed);
}

function privateKeyFromSeed(seed: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seedBytes(seed)]), format: "der", type: "pkcs8" });
}

/** Raw Ed25519 signature over `data` from a 32-byte seed (RFC 8032 deterministic). */
export function signEd25519Seed(seed: Uint8Array, data: string | Uint8Array): Uint8Array {
  return new Uint8Array(cryptoSign(null, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data), privateKeyFromSeed(seed)));
}

/** The 32-byte raw public key for a seed. */
export function ed25519PublicKey(seed: Uint8Array): Uint8Array {
  const spki = createPublicKey(privateKeyFromSeed(seed)).export({ format: "der", type: "spki" }) as Buffer;
  return new Uint8Array(spki.subarray(spki.length - 32));
}

export function ed25519PublicKeyBase64(seed: Uint8Array): string {
  return Buffer.from(ed25519PublicKey(seed)).toString("base64");
}

/** A configured host signer. `sign` returns the raw 64-byte signature. */
export interface ObservationSigner {
  readonly keyId: string;
  sign(data: string | Uint8Array): Uint8Array;
  publicKeyBase64(): string;
}

export function signerFromSeed(seed: Uint8Array, keyId: string): ObservationSigner {
  const key = privateKeyFromSeed(seed);
  return {
    keyId,
    sign: (data) => new Uint8Array(cryptoSign(null, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data), key)),
    publicKeyBase64: () => {
      const spki = createPublicKey(key).export({ format: "der", type: "spki" }) as Buffer;
      return spki.subarray(spki.length - 32).toString("base64");
    },
  };
}

export function signerFromPrivateKey(key: KeyObject, keyId: string): ObservationSigner {
  return {
    keyId,
    sign: (data) => new Uint8Array(cryptoSign(null, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data), key)),
    publicKeyBase64: () => {
      const spki = createPublicKey(key).export({ format: "der", type: "spki" }) as Buffer;
      return spki.subarray(spki.length - 32).toString("base64");
    },
  };
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/**
 * Sign an interaction event and its references: returns the event with `emitter.signature`
 * attached and the sibling references binding, both by the signer's key. With no signer the
 * event is returned unsigned (no emitter, no binding) — the ingest boundary records it
 * unqualified.
 */
export function signObservationCandidate(
  eventWithoutEmitter: Record<string, unknown>,
  references: Record<string, unknown>,
  signer: ObservationSigner | undefined,
): { readonly event: Record<string, unknown>; readonly binding?: { key_id: string; alg: string; sig: string } } {
  if (!signer) return { event: eventWithoutEmitter };
  const eventSig = b64(signer.sign(canonicalSxrJson(eventWithoutEmitter)));
  const event = {
    ...eventWithoutEmitter,
    emitter: { signature: { key_id: signer.keyId, alg: SXR_SIGNING_ALG, sig: eventSig } },
  };
  const bindingSig = b64(signer.sign(canonicalSxrJson(referencesBindingPayload(eventWithoutEmitter, references))));
  return { event, binding: { key_id: signer.keyId, alg: SXR_SIGNING_ALG, sig: bindingSig } };
}

/**
 * Load a host signer from a key file. Accepted forms: a PEM PKCS8 Ed25519 private key, a
 * 32-byte raw seed file, or text holding a 64-hex / base64 32-byte seed. The file must be
 * host-only (mode & 0o077 === 0): a group/world-readable signing key is refused rather than
 * used. Throws with a reason; callers record it and ingest unsigned.
 */
export async function loadSignerFromKeyFile(path: string, keyId: string): Promise<ObservationSigner> {
  const info = await stat(path).catch(() => { throw new Error(`signing key file ${path} is unreadable`); });
  if ((info.mode & 0o077) !== 0) throw new Error(`signing key file ${path} must be host-only (0600); mode ${("0o" + (info.mode & 0o777).toString(8))} refused`);
  const bytes = await readFile(path);
  const text = bytes.toString("utf8").trim();
  if (text.startsWith("-----BEGIN")) {
    let key: KeyObject;
    try { key = createPrivateKey(bytes); }
    catch { throw new Error(`signing key file ${path} is not a readable Ed25519 PEM private key`); }
    if (key.asymmetricKeyType !== "ed25519") throw new Error(`signing key file ${path} is not an Ed25519 key`);
    return signerFromPrivateKey(key, keyId);
  }
  if (bytes.length === 32) return signerFromSeed(new Uint8Array(bytes), keyId);
  if (/^[0-9a-fA-F]{64}$/.test(text)) return signerFromSeed(new Uint8Array(Buffer.from(text, "hex")), keyId);
  const decoded = Buffer.from(text, "base64");
  if (decoded.length === 32 && decoded.toString("base64") === text) return signerFromSeed(new Uint8Array(decoded), keyId);
  throw new Error(`signing key file ${path} holds no 32-byte Ed25519 seed (raw, hex, base64 or PEM expected)`);
}

/** The host signer from the environment, or the reason it is unavailable (never throws). */
export async function hostSignerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly signer?: ObservationSigner; readonly error?: string }> {
  const path = env[SIGNING_KEY_PATH_ENV]?.trim();
  if (!path) return {};
  const keyId = env[SIGNING_KEY_ID_ENV]?.trim() || DEFAULT_SIGNING_KEY_ID;
  try {
    return { signer: await loadSignerFromKeyFile(path, keyId) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
