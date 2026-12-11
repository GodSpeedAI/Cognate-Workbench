# Current status

**Status revision:** 111

**Stage:** SEA-Forge#222 PR #73: all 18 CodeRabbit Major threads addressed coherently (CI was clean; threads were the only blocker)

**Summary:** The 18 Major threads were verified against the code (all genuinely open) and fixed as interacting clusters, preserving R1–R10 and the fail-closed posture. Writer claim (T13/T15/T16): endpoint-derived shared holder replaced by an exclusive per-process holder with a schema-2 heartbeat LEASE — fresh foreign holder wins, stale heartbeat (dead process) is taken over on restart regardless of SEA socket path, transient storage failures retry with bounded backoff and ambiguous writes verify by re-read; pre-lease schema-1 claims read as stale (migration takeover). Establishment (T1/T12): `agent.config` records settlement boundaries only from system recording runs (runtime-sealed starter identity; direct operator/agent starts refuse), and `writerStateAsOf` + the server commit listener only honour establishing standings (decision/enforcement/legacy — exactly the projection wrapper's rule; claim never establishes). Bridge (T3–T6): a configured-but-failing epoch source throws and refuses bound starts closed (failure is never a usable epoch); bound starts and capability presentations recheck mode+expected-epoch AFTER the mint/standing wait; standing approvals match (workspace, epoch). Drain (T7–T10, T18): required inventory failures become hard `inventory_unavailable` blockers (never empty lists); cutover hard-requires an active replacement writer (`settlement_writer_inactive`, naming COGNATE_GOVERNANCE/RealityTrace); recorded non-final and queued (pre-first-record) settlement work are hard blockers — never reported invalidated by a cache eviction; cutover/pause hold a per-workspace admission fence from final inventory to boundary commit, and the bridge refuses bound/plain coding starts while it is held. Callback race (T11): `onEpochRecorded` skips only strictly-older epochs (equal-epoch callbacks still invalidate — caught by the live leg). Resume (T14): a committed cutover boundary requeues the workspace's ended runs through the orchestrator's serialized queue (final-record checks keep it idempotent). Case binding (T2): `world.settle` uses the recorded case workspace, rejects conflicting/empty supplied ids. UI (T17): invalidate consent resets after each successful boundary action and on workspace change. Test-only CI fix from rev110's follow-up (`7e9c7e7`) stands.

**Verified:**

- Cutover fake suite (40 tests: projection/CAS-lease/fence/establishment, preflight incl. new hard kinds, bridge epoch/fence/recheck/workspace-match, orchestrator gate incl. resume-requeue, AC1 folds, boot journeys incl. T1 direct-start refusal, T2 binding conflict, T8 inactive-writer hard blocker, T10 hard non-final) — green in local spot runs per cluster; full-file + regression suites green remotely (job id in session report; final-tree re-submit + check-current there).
- Local live leg re-run alone after bridge/orchestrator semantic changes (`COGNATE_REQUIRE_BWRAP=1` + `COGNATE_REQUIRE_SEA_STACK=1`, lane `.tmp/sea-stack` pinned SEA/RT/DF, attested bwrap): `test/J-CGE-222-live-cutover.test.ts` 1 pass / 26 expects — first attempt caught the T11 equal-epoch invalidation bug above; fixed and re-passed.
- Typecheck clean; guards (boundary-sfwp, native-select, slp-authority) in the remote bundle.

**Limits:**

- NOT_RUN: SW02 offline class, pg0/multi-process live (lease CAS proven at unit/fake level), dedicated-receipt refusal at pure-preflight level, GovernancePane browser leg. Fence is in-process per server (single-server assumption as documented in rev110).
- `writerActiveForTest` is a fixture seam for hosts booting without an orchestrator (fake-seam tests); production readiness follows orchestrator construction.
- Commits local until push in this session; threads replied + resolved via GraphQL after push; not merged.

**Next:**

- Coordinator: re-review PR #73 thread fixes; merge when CI + threads clear.
- On merge: add `J-CGE-222-live-cutover` to `scripts/test-authority-settlement.sh` (unchanged from rev110).
