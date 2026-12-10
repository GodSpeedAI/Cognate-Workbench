# Current status

**Status revision:** 92

**Stage:** #215 anchor wiring: mint the SXR evidence anchor before verifier ingest (Workbench slice); #64 DEBT closed

**Summary:** `recordMeasurement` now runs `sxr evidence anchor` (RealityTrace #29, main cd39957a) for the candidate's exact `source.record_id` (`criterion-verifier:<attempt_id>` — no second identity) before observed ingest: type `host_measurement`, deterministic payload `{purpose:"host-measured verifier anchor", evidence_id:<record_id>}` with no timestamps or outcomes, so crash replays are idempotent. Anchor conflict (exit 3), failure, timeout or an unparseable reply fails closed through the same deadline-bounded `run` path: ingest never runs and the measurement records unqualified with the reason preserved — the same outcome class as the ingest-failure path. Unsigned mode still anchors (anchor ≠ qualification). The anchor outcome rides the `sxr` evidence block. All other #215 behaviour (contained launch, WP-33 signing, one presentation, retry reuse, legacy path shape) is unchanged; no dependency changes, pins stay 0.19.0.

**Verified:**

- TDD red first: new anchor tests failed 15 pass / 1 skip / 5 fail for exactly the missing seam (no anchor call, `recordMeasurement` undefined, ingest ran despite conflict); green after implementation.
- Local: J-CGE-verifier-settlement 20 pass / 1 skip / 0 fail (159 expects); adjacent criterion-approval + workbench-criterion-approval + receipt-orchestrator + ui-settlement + ui-contract + ui-review 51 pass; slp-criterion-binding-vertical + J-COG-settlement-provenance + criterion-authority 15 pass (`--timeout 120000`); typecheck exit 0.
- Remote rb job 20261210-183148-8676fb: exit 0 — 86 pass / 1 skip / 0 fail, 432 expects, 10 files; `--check-current` exit 0.
- Real-sxr bonus: realitytrace 0.5.0 built from sxr origin/main cd39957a in a temp worktree (removed after); Workbench `recordMeasurement` → accepted, qualified:true, signature_status:verified, limitations:[], observation `interaction:ad6298375ab2ffa556b0908c`, anchor append_ordinal 2 before ingest row 3; anchor replay `already_committed:true`; conflicting CLI re-anchor refused exit 3.
- Live-gated journey NOT_RUN (skip; binaries/attestation absent). Header updated: anchor is minted live too, but the cell provisions no signer/trusted-emitters, so preservation assertions stand and acceptance is not assumed.
- DEBT.md #215 anchor entry resolved/closed.

**Limits:**

- Live SEA-Forge + RealityTrace end-to-end NOT_RUN here: asserting `sea-decision` end to end still needs the provisioned stack plus a signer/trusted-emitters cell config; without them the observation may stay unqualified and SEA refuses (`sea-refused`), preserved honestly.
- Per-operation in-run bindings remain the deferred settlement seam; `wp23 verified_assignment` still omitted. Dedicated receipt-relay mode still cannot carry criterion evidence (local refusal). `measured_material` digest and verifier-timeout conventions unchanged. Full `bun test` not run — scoped suites above are this slice's gate.

**Next:** Coordinator review of 747c0d4 plus the docs commit on `ticket/215-anchor-wiring` (local only, not pushed). Then run the live-gated journey with SEA_FORGE_SERVER_BIN/REALITYTRACE_BIN + attestation and a signer/trusted-emitters cell; assert `sea-decision` accepted end to end.
