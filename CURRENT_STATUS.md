# Current status

**Status revision:** 144

**Stage:** Federation closure #323 (MAND-1..MAND-9): standing responsibilities enforcement, history retention, proposal justification, and discovery answers

**Summary:** Required explicit payment, intervention, end, and evidence rules on every mandate and enforced mandate evidence rules at settlement; bound fresh approvals to exact hold/revision/expiry/termination state and paged full mandate history outside the 900 KiB record; rejected mixed nonexistent/mismatched/unrelated proposal citations (including `found=true`); computed and persisted all five discovery answers before recording proposals with delegated `case.open` reflected in `needsAuthority`; added service-free deterministic and integration tests.

**Verified:**

- `just typecheck`
- `bun test test/mandate-deterministic.test.ts` (5 pass, 86 assertions, service-free)
- `bun test test/J-MANDATE.test.ts` (9 pass, including MAND-3 measured dormancy with model-capable team)
- `bun test test/J-SENSING.test.ts`, `test/J-CHANGES.test.ts` (14 pass), `test/J-STOPS.test.ts` (11 pass), `test/J-HELD-ROLLBACK.test.ts` (1 pass), `test/J-CONFLICTS.test.ts` (5 pass), `test/J-REVIEW-128.test.ts` (12 pass)
- `bun test test/E2E-standing.test.ts` (16 pass)
- `bun test test/J-TEAMS-TOGETHER.test.ts test/J-CELLS.test.ts test/J-CELL-GATE.test.ts`

**Limits:**

- MAND-3 also requires a live-model run (#313) on the published release.
- Independent re-check under `GodSpeedAI/SEA-Forge:.agents/reports/2026-12-27-federation-closure/verify/README.md` runs after merge and release.

**Next:** Wait for CI green and zero open review comments, merge PR #138, and proceed through the remaining federation closure tickets in HANDOFF order.

**Evidence:**

- test/mandate-deterministic.test.ts
- test/J-MANDATE.test.ts
- test/J-SENSING.test.ts
- test/J-CHANGES.test.ts
- test/E2E-standing.test.ts

**Spec:** https://github.com/GodSpeedAI/SEA-Forge/issues/323
