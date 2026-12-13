# Current status

**Status revision:** 121

**Stage:** SEA-Forge#145: PR#78 CodeRabbit round-2 fixes (branch ticket/145-wb-gauntlet @47ed9f5 + fixes, not merged)

**Summary:** All 20 round-2 CodeRabbit threads on PR #78 addressed in one coherent pass, preserving R1-R8, fail-closed posture and the round-1 fixes. Recorder identity: record() now uses monotonic per-logical-event attempt keys — a terminally failed recorder run confirmed to have emitted nothing advances to a new attempt, an ambiguous (still-running) result reuses the same attempt — so accepted/outcome records recover from committed recorder failures instead of replaying a dead run forever. Spend repair publishes a distinct writeback:spend-repaired recovery event under its own recorder identity (never a changed payload under the original key), recognized by later sweeps; stale spawn-refused outcomes never satisfy terminal reconciliation. Fence scopes: the parent fence now covers only the fresh parent re-read + budget facts + claim CAS (thread 27 stale-snapshot fixed by re-resolving inside the fence; thread 28 releases the parent fence at claim commit while case+reservation fences serialize dispatch). USD semantics unified in integer nanodollars: token-only parents are not blocked by unknown prior USD; a configured USD ceiling is enforced even without token pricing (unverifiable balances refuse; zero/unusable output price books the full remaining USD limit); one per-run USD limit is both booked on the reservation (reservedCostUsd) and granted in the generated config, so concurrent grants cannot exceed the ceiling; rlmGoverned exact-fit admissions pass in nanos. Expert model admission folds gauntlet bookings and in-flight model reservations into the same per-attempt prior (settled rows not double-counted) inside the shared parent fence, released before provider dispatch. Claim writes use a unique writer identity per contender (store idempotency can no longer hand the winner's receipt to the loser; already_exists re-reads the winning row). recordGauntletSpend fingerprints exclude the retry timestamp. Reconciliation retries without restart via a bounded single-flight periodic sweep (60s default, stop drains via whenIdle). Contained runner compacts terminal results and drops live entries; config rendering scans budget blocks across blank lines.

**Verified:**

- Local typecheck clean; test/J-CASE-ESCALATE-gauntlet.test.ts 40 pass / 0 fail including round-2 legs: blank-line budget scan (single clamped keys), invalid-USD normalization settling valid tokens, stale spawn-refused not satisfying reconciliation after retry settle, spend-repair distinct recovery event recognized by later sweeps, stale parent snapshot re-read (child admitted between snapshots clamps to 25000), token-only parent with unknown USD granting remaining 90, USD-ceiling-without-pricing refuse/record-full-limit and booked==granted USD limit ($0.10), concurrent claimants exactly one spawn right under an idempotency-modeling store fake, expert-model admission refusing over a $0.49964 gauntlet booking (provider never called) and passing without it, recordGauntletSpend receipt stability across timestamps (changed charge still rejects), component-level fence race gated at the admission commit (escalation unsettled in either outcome while gated, then exact 25000 clamp), exact-fit child admission in nanos, and the periodic-sweep-without-restart repair.
- Round-1 harness tests updated to the attempt model (4 committed recorder failures exhaust one record() call; fake startRun now honors runtime idempotency incl. rejected-start vs committed-failure distinction) and remain green.

**Limits:**

- NOT_RUN live gauntlet leg and pg0, unchanged from rev120 (no named runner, no Postgres in lane env, binary unpinned for contained port).
- Cross-process child-vs-gauntlet race remains bounded by the in-process fence (single-process admission posture); gauntlet-vs-gauntlet cross-process claims are CAS-safe. Recorder attempt counter is per-process: after a restart it replays earlier attempt keys (fast-failing) and advances within the per-call budget.
- Final remote rb job + check-current fresh at this revision is recorded in the lane report; coordinator pushes may not trigger CI workflows on the new head (report if absent).

**Next:**

- Coordinator: re-dispatch CI on the new head if absent, review PR #78 round-2 fixes; threads resolved on GitHub with per-thread evidence replies.
- Live leg remains a separate explicit class if wanted.

**Evidence:**

- src/capabilities/caseEscalate.ts (recorder attempts, fence scopes, sweep validity/recovery, single-flight sweep, contained compaction, blank-line scan)
- src/experts/billing.ts (nanodollar USD semantics, reservedCostUsd, unique claim writer)
- src/capabilities/expertModel.ts (per-attempt fold + fence)
- src/capabilities/rlmGoverned.ts (nanodollar exact-fit)
- src/experts/service.ts (spend receipt fingerprint excludes timestamp)
- src/server.ts (periodic sweep + drain on stop)
- test/J-CASE-ESCALATE-gauntlet.test.ts (40 tests)

**Spec:** SEA-Forge#145 (parent #135/#158), lane notes cge-145-gauntlet.md + rulings R1-R8; PR#78 review rounds 1-2

**Plan:** .agents/plans/20261015_remaining-debt-tranches.plan.yaml (unchanged; ticket-scoped lane)
