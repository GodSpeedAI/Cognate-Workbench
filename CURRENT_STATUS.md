# Current status

**Status revision:** 119

**Stage:** SEA-Forge#145: PR#78 CodeRabbit review fixes — atomic claim, shared admission fence, durable dispatch/checkpoint (lane cwb-145, branch ticket/145-wb-gauntlet)

**Summary:** All 20 unresolved CodeRabbit Major threads on PR #78 addressed against dd4628e, preserving rulings R1-R8 and the fail-closed posture. Reservation is now an atomic gauntlet claim (reserveGauntletCall): the clamp is recomputed from the ledger snapshot of every CAS attempt, a repeat returns claimed:false and never enters model crash recovery, and only the claim owner may spawn. Child admission (rlmGoverned) and gauntlet reservation share one admission fence (new admissionFence.ts, keyed mutex acquired in sorted order): the child holds the parent key from its remaining computation through runtime admission, the gauntlet holds parent+case+reservation keys from its child-reservation fold through its CAS commit. Dispatch state is durable: accepted record (with checkpoint locator) lands before spawn — recorder failure releases as proven no-dispatch and stays retryable, never reporting acceptance; a launched record follows spawn. Billing settlement, assignment spend and outcome publication retry independently with stable identities; the boot/restart sweep repairs exactly the missing step on terminal rows. The contained runner passes the sandbox-relative config path under workspace:ro and mirrors output/exit to durable files beside the checkpoint locator, so readback survives restart. Settled gauntlet rows store the checkpoint's actual USD and all folds book it; unknown stays unknown. Reservation keys are length-prefixed tuples (exact case matching, hash-keyed on-disk dirs); parent bookings are attempt-scoped; supplied runIds must belong to the named Assignment; prior RLM child reservations subtract in the gauntlet direction; the generated config carries the verified remaining USD. Assignment spend writeback: native assignment.spend when a native Assignment exists, else the Expert Assignment's own gauntlet spend ledger (new idempotent recordGauntletSpend) — bridge-started Expert runs have no native Assignment, so the expert ledger is their supported destination (ruling-preserving variant of thread 5).

**Verified:**

- Local typecheck clean; test/J-CASE-ESCALATE-gauntlet.test.ts 28 pass / 0 fail including new regression legs: billing-level codec/exact-case/attempt/actual-USD/CAS-claim tests (5), cross-case key collisions end-to-end, concurrent distinct requests (one winner, loser refuses, spawn=1), concurrent identical requests (spawn=1, one row), deadline-on-pending-read with late result ignored, boot sweep reconciling a seeded interrupted reservation from checkpoint after restart (777 tokens, $0.01 actual), contained-runner spec + durable restart readback (42 tokens), component-harness legs (runId mismatch refusal, $0.40 child subtraction clamping to 24999, recorder-failure release+retry, outcome retry after settle with single spawn/spend entry, transient spend retry), and the gated-child fence test (escalation blocked behind in-flight child admission, then USD-clamped by the admitted $0.40 child with remaining-USD config).
- Parent-bound server test now asserts the thread-5/7/15 legs: generated config max_cost_usd 0.00964 (remaining, not ceiling), settled row actualCostUsd null booked unknown, and the Expert Assignment gauntletSpend entry written (tokens 100, costUsd null poison) with recorded assignmentSpend matching /recorded/.
- Affected local suites green: standalone-flip + billing/egress/root-budget/assignment-controls/WP23/cognitive-bindings/boundary-sfwp/native-select/slp-authority (81 pass), J-RLM-child-run + contained-port-server + rlmAdmissionGuard (34 pass, 1 skip), smoke (73 pass).
- Final remote rb job + check-current fresh at this revision is recorded in the lane report (job id + result); stale results are never trusted.

**Limits:**

- NOT_RUN live gauntlet leg, unchanged from rev118: no named runner configured (doctor UNK-003), no Postgres listener/env in the lane, gauntlet binary not pinned in contained-port config with no SEA profile authority; the contained sandbox mounts the workspace read-only with no network. Fake-seam + durable-mirror legs prove governance, claim, fence, checkpoint and writeback logic, not a real gauntlet terminal run.
- NOT_RUN pg0 (no .tmp/pg0 in lane; SQLite default store used).
- Cross-process child-vs-gauntlet admission race: the shared fence is in-process (the host's single-process admission posture); gauntlet-vs-gauntlet cross-process claims are CAS-safe via snapshot recompute, but a child admitted by another process between the gauntlet fold read and its CAS commit can still race — documented in admissionFence.ts, not silently claimed fixed.
- Pre-merge reservation id spelling (case-escalate:<case>:<request>) no longer parses; it could only exist in ledgers written by unmerged builds, never in production.

**Next:**

- Coordinator: review PR #78 fix rounds; threads resolved on GitHub with per-thread evidence replies.
- Live leg remains a separate explicit class (pin binary + Postgres + named runner) if wanted.

**Evidence:**

- src/capabilities/caseEscalate.ts
- src/capabilities/admissionFence.ts
- src/experts/billing.ts (reserveGauntletCall, settleGauntletCall, codec, actualCostUsd)
- src/capabilities/rlmGoverned.ts (fenced admission + attempt-scoped gauntlet fold)
- src/experts/service.ts + types.ts (recordGauntletSpend expert-ledger destination)
- src/server.ts (boot sweep after service publish + Experts seed)
- test/J-CASE-ESCALATE-gauntlet.test.ts (28 tests)

**Spec:** SEA-Forge#145 (parent #135/#158), lane notes cge-145-gauntlet.md §§0-9 + coordinator rulings R1-R8; PR#78 review threads 1-20

**Plan:** .agents/plans/20261015_remaining-debt-tranches.plan.yaml (unchanged; ticket-scoped lane)
