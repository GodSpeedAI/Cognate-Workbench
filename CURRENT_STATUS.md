# Current status

**Status revision:** 78

**Stage:** T1a (#136): consolidated egress, root budget, receipt relay, H1/M1-M9, DomainForge 0.23.0

**Summary:** Consolidated PR #46 (`72b3c79`), egress revocation (`7d1fc0e`), root budget (`7a45cf7` + M3/M4/M5), and receipt relay (`f0641bc..38562b2`) onto `feat/t1a-workbench-egress-receipt` off `integration/cognitiveos-108` (`b59e547`). Implemented TDD fixes for H1 (`decision.ledgerEntry`), M2 (host-proven no-dispatch release), M6 (`sessionId` + `sessionUsd`), M7 (coalesced line framing + synchronous terminal revoke), M8 (encoded reply frame byte limit), M9 (`egressProtocol: "host-fd-v1"`), and `DOMAINFORGE_VERSION=0.23.0` in `scripts/setup-sea-stack.sh`.

**Verified:**

- `bun run typecheck`: 0 errors
- `bun run test:smoke`: 73 pass, 0 fail across 3 files
- 16-file T1a/egress/billing/receipt/authority/lockstep/bwrap verification (`COGNATE_BWRAP_TESTS=1`): 161 pass, 4 fail, 0 skip (3167 assertions); all 13 non-PR#96/non-SFWP suites passed including `J-RLM-egress-bwrap`, `J-RLM-egress`, `J-CONTEXT-BUDGET-billing`, `J-COG-settlement-provenance`, `receipt-orchestrator`, `receipt-relay`, `containedEgress` (15/15), `rlmEgressBilling` (16/16), and `rlmRootBudget` (2/2)
- 4-shard `bun test --timeout 15000 test` prior to final unpriced-message restore: shard 1 585p/2f (`J-COG-realitytrace` missing SXR, `E2E-remote-workspaces` WSL timeout), shard 2 510p/4f (`J-PLG-toggle` missing SXR, `J-DESKTOP-launch`, 2 H1 PR#96), shard 3 355p/2f (`J-RT-realitytrace` missing SXR, `boundary-sfwp`), shard 4 640p/4f (`J-CAP-t3-review-r4` timeout, 2 `J-CONTEXT-BUDGET` fixed after, 1 H1 PR#96)

**Limits:**

- 3 `SeaForgeAuthority`-backed tests (`containedProfileAuthority` #1 & M8, `J-RLM-contained-port-server` F7) fail until `@godspeedai/cognate-runtime-bun` publishes PR #96 (`GovernanceDecision.ledgerEntry`); `0.11.0` only populates `decisionRef`
- `test/boundary-sfwp.test.ts` fails on `src/settlement/receiptRelay.ts:48` (`verb: "authority_settle_receipt"`) because `0.11.0` `SeaForgeAuthority` has no receipt-relay method
- `scripts/setup-sea-stack.sh` pins `DOMAINFORGE_VERSION=0.23.0` while `SEA_FORGE_VERSION=0.5.0`, `test/support/domainforge.ts`, `justfile`, and `.github/workflows/verify.yml` remain at `0.22.0`
- `just test-authority-settlement` and `scripts/test-receipt-peer.sh` were not run: missing `.tmp/sea-stack` binaries, `COGNATE_BWRAP_TEST_ATTESTATION`, and pinned `SEA_FORGE_RECEIPT_BIN`

**Next:**

- Publish/bump `@godspeedai/cognate-runtime-bun` with PR #96 (`GovernanceDecision.ledgerEntry`) and receipt-relay SDK support
- Align DomainForge lockstep (`0.23.0`) with a published SEA-Forge release built on `domainforge-core 0.23.0`
- Run `just test-authority-settlement` and `scripts/test-receipt-peer.sh` on Linux CI with pinned binaries and attestation

**Evidence:**

- `src/capabilities/containedProfileAuthority.ts`
- `src/capabilities/containedEgress.ts`
- `src/capabilities/rlmGoverned.ts`
- `src/capabilities/rlmAdmissionGuard.ts`
- `src/experts/billing.ts`
- `src/settlement/receiptRelay.ts`
- `scripts/setup-sea-stack.sh`
- `test/containedEgress.test.ts`
- `test/rlmEgressBilling.test.ts`
- `test/rlmRootBudget.test.ts`
- `test/containedProfileAuthority.test.ts`
- `test/receipt-orchestrator.test.ts`
