# Current status

**Status revision:** 147

**Stage:** Federation closure #326 (FED-2..FED-16): strict scope refusal, immediate revocation/expiry, ledger proof verification, lost-record notice, live withdrawal, SIGKILL crash suite, and SEA-Forge PR #339 pin

**Summary:** Rebased #326 fixes onto origin/main (`65665c3`), pinned `SEA_FORGE_REV`/`CGE221_SEA_REV` to merged SEA-Forge PR #339 SHA `5016653ef4be8b1b2045639753834915887f2dce`, and updated `authority.ts` and `test-authority-settlement.sh` for `settlement_proof_get`.

**Verified:**

- Rebased cleanly onto `65665c3`; live verification running

**Limits:**

- Independent re-check under `verify/README.md` runs after merge and release.

**Next:** Push updated PR #139 and merge once CI is green.

**Evidence:**

- test/cell-deterministic.test.ts
- test/J-CELL-AUTHORITY.test.ts
- test/J-CELL-CRASH.test.ts
- scripts/setup-sea-stack.sh
- scripts/cge221-manifest.ts

**Spec:** https://github.com/GodSpeedAI/SEA-Forge/issues/326
