# Current status

**Status revision:** 112

**Stage:** SEA-Forge#229: schedule an experiment Task's rounds (declaration-driven rounds, contained attempts, SEA comparison settlement)

**Summary:** Lane cwb-229 branch ticket/229-wb-rounds at 6a3a24b (base 6a14c00 #222), committed locally, NOT pushed/PR'd/merged. Cognate pinned 0.21.0->0.22.0 (37da02c; all 35 @godspeedai/cognate-* names npm-verified at 0.22.0, pins gate green, bun.lock updated). experiment.round is now declaration-driven (R2 attempt-driven sequential advance; WB time schedules not reused): frozen SEA ExperimentDeclaration (repeats/budget/allocation freeze-validated per R5, digest pinned, substitution at same revision refused), deterministic roundIds {comparison.identity}#{index} (R4), each round executed as contained governed attempts through an executor seam (production: agent.coding run under the approved criterion settled by the #221/#222 orchestrator path in verified bwrap; never uncontained local exec — the legacy fork/exec round path is deleted). Retries stay in-round preserving attempts[]; every round recorded (completed/refused/incomplete/budget-exhausted with typed exclusion reason). On repeats/budget completion the scheduler presents ComparisonRequest (declaration+digest, criterion digest from the approved view, inputs derived mechanically per rule, lineage = committed criterion decisions, exclusions) via settle(op, world, undefined, comparisonEvidence) on the last settled round's operation and records the inline SEA response as experiment.comparison.recorded (R1: no SEA readback verb consulted). judgeRound demoted to a local-label-only assertion travelling on each round; legacy rounds replay as legacy-local-label; world.settle carries verdictAuthority:local-label-only in legacy workspaces and still refuses in converged ones (#222 R1 kept). experiment.status + case.derive + CognitiveFrame surface per-round qualification/attempts and comparison status/counts from recorded SEA responses; uncertainty reported as null/not-reported because neither the SEA wire projection nor the Cognate 0.22 report type carries report metrics (R3; Q37 campaign counts remain #230). Restart derives the next round purely from the event fold (no stored cursor).

**Verified:**

- Remote rb.sh job 20261211-234030-771110 (pre-status-docs tree): bun install + typecheck + cognate-pins + J-WB-experiment-task/J-COG-search/cognitive-semantics/cognitive-bindings/workbench-contract = 56 pass / 1 skip (live leg gated on ARM worker) / 0 fail; check-current ok at submit tree. Resubmitted after status docs (see final report for fresh job).
- Local live leg with full stack env (lane .tmp/sea-stack SEA 7e9f9e6a + RT 0.6.0 + DF 0.23.0, attested bwrap, COGNATE_REQUIRE_BWRAP=1 + COGNATE_REQUIRE_SEA_STACK=1): test/J-WB-experiment-task.test.ts 8 pass / 0 fail — live leg: contained aimock config-migrate attempt accepted by SEA criterion decision, real comparison settlement recorded (settlement_id comparison-settlement:comparison:cge229-live, outcome supported, lineage = the round's criterion decision).
- Fake-seam legs (same file): advance-to-budget, repeats-complete + derived regression inputs, retry-in-round with preserved attempts, refused/incomplete/budget-exhausted recording, demoted-label assertions, restart-resume without duplicate rounds, comparison-refusal recorded-once, declaration freeze validation/substitution refusal.
- Migrated suites green locally: J-COG-search (declaration API, labels vs qualification, restart), E2E-cognitive-console 3 pass (real browser), cognitive-semantics/cognitive-bindings/cognitive-focus/cge-contract-vectors, contract smoke (workbench-contract/workbench-glob/skill-bundle 73 pass). Typecheck clean.

**Limits:**

- NOT_RUN: SW02 offline class, pg0, multi-process. Live leg is single-process/single-round (repeats=1) on the #221 rig; multi-round live advance is proven at fake-seam level only.
- Uncertainty/report metrics are not on the SEA settlement wire projection (cep_authority response + Cognate 0.22 ComparisonSettlementReport both omit report/basis): surfaced as uncertainty:null with counts derived from the recorded response (lineage/exclusions/unresolved) per R3. Full report metrics need a SEA/SDK field addition (follow-up, not #229).
- Crash window between SEA comparison commit and the WB comparison event: restart re-presents (SEA settlement idempotent per comparison identity, commit_typed_once) — proven by construction + fake restart leg, not by a kill-mid-settle live test.
- Governed executor resolves parked continuations for its own run as the caller (bounded); production scheduler invocation by a non-operator caller will fail closed to incomplete attempts rather than resolving approvals.

**Next:**

- Coordinator review; push/PR when authorised (lane commits local only).
- Follow-up candidate: SEA comparison readback + report metrics on the wire (R1 deferral) once a named consumer beyond the recorded event exists; Q37 campaign counts stay #230.
