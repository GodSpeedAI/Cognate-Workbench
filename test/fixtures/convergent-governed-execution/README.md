# Convergent governed-execution evidence-chain contracts (SPEC #201, ADR-018)

**This directory is the cross-language contract.** The SEA-Forge Rust implementation and the
TypeScript implementation in the other product repositories must compute byte-identical canonical
bytes and identical digests from these files. They are the entry gate (open gate 3 of #201): no
writer is enabled until both ends reproduce these vectors.

Hand-authored, additive under ADR-018. No product path reads this directory yet, and nothing here
changes the behaviour of existing records.

## Records owned by SEA-Forge

SEA-Forge owns two of the six identity-table records. Each has one versioned shape in
`crates/sea-forge-authority/src/evidence_chain.rs`.

| Record | Version | Required links | Optional links |
| --- | --- | --- | --- |
| Admission binding | `cge.admission-binding.v1` | version, workspace, Task, criterion, approval reference, criterion digest, instrument digest, admitted invocation, attempt, authenticated principal, governing context | verified assignment, case or plan item |
| Criterion decision | `cge.criterion-decision.v1` | version, Task, contract revision, criterion revision, instrument digest, attempt, measured material revision, decision identity, outcome, operation receipts, observation, reasons | matching showing (required only when the outcome is `accepted`), exclusions |

An **identifier** names a record or scope, a **revision** names an immutable snapshot, and a
**digest** verifies a snapshot's bytes. A digest never stands in for an identity: every
`ClaimedDigest` names the authenticated `source` it was computed from, and a claimed digest with no
source is refused.

## Canonical encoding and digest rule

One encoding, reused from `sea-forge-core::canonical` (profile `jcs-nfc-v1`):

- object keys sorted lexicographically by UTF-8 bytes, explicitly;
- string **values** NFC-normalized at every depth (keys are not, by design);
- arrays keep order; numbers use `serde_json`'s default formatter;
- compact output, no insignificant whitespace.

A digest is `sha256` over those canonical bytes, written as 64 lowercase hex characters. Measured
material is the one exception: its digest is `sha256` over the raw material bytes, because the
material is the file itself and not a JSON record.

## Fixtures

| File | What it freezes |
| --- | --- |
| `admission-binding.v1.vectors.json` | golden vectors: `input` → `canonical_utf8` → `sha256` |
| `criterion-decision.v1.vectors.json` | golden vectors: `input` → `canonical_utf8` → `sha256` |
| `measured-material.revisions.json` | two revisions of the paired fixture material, each with raw-bytes `sha256` |

Each vector names its `input` record, the exact `canonical_utf8` bytes, and the `sha256` of those
bytes. The vectors were produced by an independent encoder (a JSON sorter plus Unicode NFC, not the
Rust code); the Rust tests reproduce them byte-for-byte and the TypeScript side must too.

`measured-material.revisions.json` carries the paired acceptance fixture: `rev-1` is
`{"schemaVersion":1,"name":"sample"}\n` and `rev-2-edited` is the migrated
`{"schemaVersion":2,"name":"sample"}\n`. An earlier acceptance pins `rev-1`; the edited later
revision does not match it and cannot be presented as that acceptance.

## Rejected cases (contract tests)

`crates/sea-forge-authority/tests/convergent_evidence_chain.rs` proves, with no product path
enabled, that a record is refused for: a missing required link, a stale or unqualified link, a
mismatched link, malformed input, an unsupported version, a claimed digest without its
authenticated source, and an `accepted` decision with no matching showing.

Run: `cargo test --locked -p sea-forge-authority --test convergent_evidence_chain`.
