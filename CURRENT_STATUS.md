# Current status

**Status revision:** 90

**Stage:** Convergent governed execution 12 (#214): bind the approved criterion into the governed run (Workbench half)

**Summary:** The Workbench host now supplies a CriterionBindingResolver to createRuntime (src/server.ts) from established projection rows only: session-task binding (strict both-checks) or expert assignment -> workbench task row approved criterion (#211 view). It returns the approved parts of cge.admission-binding.v1 (workspace/task/criterion RecordRefs owner cognate-workbench, approval_ref from the approval, criterion_digest = the recorded snapshot digest with approved_criterion_snapshot source matching the criterion ref, instrument_digest = sha256/jcs-nfc-v1 over the pinned {identity,revision} instrument record with instrument source, governing_context = session:<id> or expert:<assignmentId>, case_or_plan_item from the validated case context) and never sets principal/invocation/attempt (authority/runtime stamp those). No binding/no approval resolves undefined: standalone starts unchanged, managed caseContext starts refuse admission_binding_missing. Expert-assignment resolution was added because expert case delegations are managed starts with no session correlation; without it every Horizon case run would refuse regardless of approval. wp23 verified_assignment stays deferred behind the seam (omitted); per-operation bindings inside runs remain the settlement lane. Affected suites updated to the new precondition (bind+approve before hand-off; expert converse names an approved Task).

**Verified:**

- bun run typecheck: exit 0 (local + remote rb job 20261210-140804-3c7671)
- bun test test/slp-criterion-binding-vertical.test.ts (new, TDD): 7 pass locally and remotely — frozen binding on run.started + appends with fake-authority capture (authority asked with unstamped binding, records its stamped principal; validateAdmissionBinding null), managed-unapproved refused with no run created, standalone unchanged, forged payload principal/binding inert, same-revision retry = fresh attempt with equal canonical approved fields, new approval revision changes the binding, expert-assignment resolution at the resolver seam, full-boot smoke incl. row-8 consumption (agent bind/criterion-change refused, approval unchanged)
- Adjacent local: slp-authority + slp-session-bindings-vertical + slp-binding-moving-guard + criterion-approval + criterion-authority + workbench-criterion-approval + workbench-contract + J-WB-task-contract + J-TASK-session-scope.red + J-WP23-assignment-binding + assignment-operator-controls + expert-governance + cge-contract-vectors: 120 pass, 0 fail; expert-admission + J-TASK-expert-provenance.red + J-EXPERTS-restore + workbench-glob: 71 pass
- Remote rb job 20261210-140821-721be8 (bun install --frozen-lockfile + the 10 targeted files): 105 pass, 1 fail — the fail is aimock (llmock) port timeout on the worker in J-TASK-session-scope's J-RUN-task-attribution test, which passes locally (known worker-env pattern)
- J-HANDOFF-case-context: 5 pass locally and remotely, incl. new assertion that the expert run's started binding carries crit:ac-1 under governing_context expert:<assignmentId>
- J-CASE-ASSIGNMENT-handoff: NOT_RUN-green — locally it passes hand-off/settle/spend/interrupt/resume (29 expects) then times out waiting for the ambiguous-invocation reconciliation continuation, identically on the unmodified tree (baseline stash check: 2 pass/1 fail/29 expects both ways); on the worker it is NOT_RUN (llmock boot timeout, job 20261210-140907-326bec)
- E2E-case-assignment-handoff (browser): locally reaches the same reconciliation point and fails there identically on the unmodified tree (0 pass/13 expects both ways); remote NOT_RUN (worker has no proven Chromium/aimock path for it)

**Limits:**

- wp23 verified-assignment input deferred behind the resolver seam: bindings omit verified_assignment; hand-off runs bind via the session path once bound+approved. Per-capability-operation bindings inside runs are the settlement lane's, not implemented here.
- governing_context has no digest in admitted state (session-task-bindings carries only session/workspace/task), so it is the governing identity itself (session:<id> / expert:<assignmentId>), documented in criterionBinding.ts.
- instrument_digest is computed over the admitted instrument record {identity, revision}; the full instrument (executable, controlled inputs, material) is pinned inside the recorded criterion snapshot digest, so an executable-only change arrives only with a new approval and a new criterion digest.
- Live SEA-Forge authority agreement beyond the fake-authority capture is NOT_RUN: no SEA binary/socket in this environment. approval_ref is the #211 recorded reference; registering its standing with the authority is the #210 lane.
- PostgreSQL/pg0 and SXR-binary suites NOT_RUN (unavailable here); the default SQLite store and in-memory stores were exercised. Full bun test not run.

**Next:** Settlement lane consumes the frozen binding per operation; wp23 lane adds verified_assignment to the resolver; #210 lane aligns approval standing with the authority.
