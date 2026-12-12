# Current status

**Status revision:** 113

**Stage:** SEA-Forge#229 PR #74: CodeRabbit thread fixes (7 threads)

**Summary:** All 7 unresolved CodeRabbit threads on Cognate-Workbench PR #74 verified against code and fixed at owning seams (CI was clean; threads only). T1 (settled head): foldLineage in src/cognitive/world.ts now skips promotion for records carrying verdictAuthority:local-label-only — a world.settle label can no longer move settledHead or mark a world settled; historical unlabelled records replay with promotion preserved. E2E-cognitive-console migrated (settle click records the label; frame stays reachable-not-settled). T2 (session binding): governedAttempt validates the session-task-bindings row (session bound to the declared Task + workspace) before startRun and the handler refuses a declaration.task that does not name taskId; live leg proves an unbound session refuses with no round recorded. T3 (deadline): attempt deadline now cancels + drains the run (60s grace) before recording incomplete; undrainable runs abort the invocation so restart replays the same idempotency key instead of overlapping. Live leg (1ms deadline) proves the cancelled run is terminal before the round records. T4 (auto-approve): governedAttempt no longer resolves parked governance continuations; escalations stay for the approval UI, the #221 admission bridge keeps its own authorized approvals (live leg passes with bridge-only resolution). T5 (approval selection): latestApprovedCriterionPayload() in src/workbench/criterion.ts filters by workbench.task.criterion.approved event type so later settlement payloads cannot hide the approval. T6 (concurrent rounds): per-case in-process scheduler lock held from first fold read through last record (src/capabilities/cognitive.ts); concurrent-call fake leg proves no duplicate round 0. Minor: deferred comparison report metrics now tracked in .agents/DEBT.md with evidence + closure condition. #229 semantics/R1-R5 preserved (fold-only scheduler, deterministic roundId, demoted labels never authoritative, contained attempts).

**Verified:**

- Local: typecheck clean; test/J-WB-experiment-task.test.ts 13 pass / 0 fail both ungated AND under COGNATE_REQUIRE_BWRAP=1+COGNATE_REQUIRE_SEA_STACK=1 with lane .tmp/sea-stack (live legs: contained attempt settles + SEA comparison settlement; wrong-session refusal; 1ms-deadline cancel+drain leaves run terminal).
- Local regressions: cognitive-semantics/J-COG-search/cognitive-bindings/cognitive-focus 39 pass; E2E-cognitive-console + J-CGE-workspace-cutover 43 pass (43 incl. R1 legacy settle event still recorded with local scope).
- Remote rb.sh final job + check-current fresh on pushed tree (job id in session report).

**Limits:**

- NOT_RUN: SW02 offline, pg0, multi-process live. Per-case lock is single-process (documented host posture); cross-process stores keep existing fencing duties.
- Timeout live leg uses a 1ms deadline to exercise cancel+drain deterministically; realistic long-run deadline behaviour is the same code path with a longer budget.

**Next:**

- Coordinator: re-review PR #74 thread fixes; merge when threads resolved + CI clear. No push beyond this branch without authorisation.
