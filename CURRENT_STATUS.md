# Current status

**Status revision:** 79

**Stage:** T1b (#137) + T1a (#136): vendored 0.11.0 Cognate SDK + #108 joined authority-settlement proof

**Summary:** Vendored 35 converged `0.11.0` `@godspeedai/cognate-*` tarballs (PR #94/#96/#97, #113, H1-H8, `buildSettleReceiptRelayRequest`) in `.cognate/vendor/` via `package.json` overrides, updated `src/settlement/receiptRelay.ts` to call `buildSettleReceiptRelayRequest`, aligned `DOMAINFORGE_LOCKSTEP` to `0.23.0`, wired Cognate `0.11.0` RLM `getStore`/`getStartChild`/`getAdmitAndStart`/`attempt` bindings in `src/server.ts` and `src/capabilities/rlmGoverned.ts`, updated `test/J-COG-settlement-provenance.test.ts` and `test/J-RLM-contained-port-server.test.ts` for `0.11.0` contracts, and passed all 8 target suites plus the 3 live `#108` authority-settlement suites.

**Verified:**

- `bun run typecheck`: 0 errors
- `bun run test:smoke`: 73 pass, 0 fail across 3 files (274 assertions)
- 8-file T1b/T1a targeted run (`COGNATE_BWRAP_TESTS=1`, `COGNATE_POSTGRES_URL=pg0:5439`): 67 pass, 0 fail, 0 skip across 8 files (323 assertions): `boundary-sfwp` (2), `containedProfileAuthority` (38), `J-RLM-contained-port-server` (10), `J-COG-settlement-provenance` (4), `receipt-relay` (4), `receipt-orchestrator` (2), `domainforge-lockstep` (3), `cognate-version-gate` (4)
- `scripts/test-authority-settlement.sh` (`COGNATE_BWRAP_TESTS=1 COGNATE_REQUIRE_BWRAP=1 COGNATE_REQUIRE_SEA_STACK=1`, `sea-int` `sea-forge-server` `9bce7acd`, `realitytrace` `0.5.0`, `swe-seed` `737f0b34`, `domainforge` `0.23.0`, `bwrap` `0.12.0` attestation, `pg0:5439`): total pass=3 skip=0 status=0 (`J-SEA-FORGE-AUTHORITY` 1/1, 16 assertions; `J-SW01-SETTLEMENT` 1/1, 30 assertions; `J-SW02-PROOF-CONTRACT` 1/1, 33 assertions)

**Limits:**

- Vendored `.cognate/vendor/*.tgz` overrides in `package.json` must be dropped once converged `0.11.0`/`0.12.0` Cognate packages are published to npm
- `justfile` (`setup-domainforge`) and `.github/workflows/verify.yml` still reference `0.22.0` outside `test/support/domainforge.ts`
- `scripts/test-receipt-peer.sh` was not run (requires distinct `nobody` UID `sudo` CI runner)

**Next:**

- Publish converged `@godspeedai/cognate-*` packages to npm and drop `.cognate/vendor` overrides
- Align `justfile` and `.github/workflows/verify.yml` DomainForge `0.23.0` pins when ready for CI
- Run `scripts/test-receipt-peer.sh` on Linux CI runner with pinned `SEA_FORGE_RECEIPT_BIN`

**Evidence:**

- `package.json`
- `bun.lock`
- `.gitignore`
- `src/settlement/receiptRelay.ts`
- `src/server.ts`
- `src/capabilities/rlmGoverned.ts`
- `test/support/domainforge.ts`
- `test/domainforge-lockstep.test.ts`
- `test/J-COG-settlement-provenance.test.ts`
- `test/J-RLM-contained-port-server.test.ts`
