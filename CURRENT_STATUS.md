# Current status

**Status revision:** 98

**Stage:** WP-23 (#120): Cognate 0.20.0 pins, assignmentId-keyed criterion resolver, env SEA admission wiring

**Summary:** WP-23 (#120) Workbench half landed locally on ticket/120-wp23-workbench (not pushed): Cognate pins raised 0.19.0 -> 0.20.0 for all 24 dependencies and 35 overrides (each of the 35 unique names verified with npm view at 0.20.0; none held, bun.lock regenerated, version gate now asserts the 0.20.0 line explicitly for dependencies and overrides). The criterionBinding resolver now answers assignmentId-keyed managed starts from admitted session-assignment-bindings/experts rows, returning approved parts WITHOUT verified_assignment (the 0.20.0 runtime synthesizes and merges it from its own SEA re-verification and refuses disagreement; the 3s fold-lag poll is preserved for managed starts, standalone stays plain-undefined). Production wiring: resolveSeaAssignmentAdmission builds seaAssignmentAdmissionFromEnv only when COGNATE_SEA_FORGE_SOCKET + COGNATE_SEMANTIC_REF are set (null = explicit disable, instance passthrough) and wires the one provider into both createRuntime (runtime re-verification + verified_assignment synthesis) and the Connect handler (StartAssignedRun lookup/verify) in src/server.ts; absent env leaves ordinary starts unchanged and assigned starts fail-closed. HandoffSource ruled deferral recorded at the seam: SEA serves point reads only with no candidate-listing verb, so no listing source is fabricated and an absent source stays fail-closed unavailable.

**Verified:**

- TDD red first: the 3 new assignmentId resolver cases failed pre-implementation (undefined binding) and test/J-WP23-sea-assignment-admission failed pre-implementation (resolveSeaAssignmentAdmission not exported). Post-implementation local bundle (--timeout 120000): 50 pass / 0 fail / 315 expects across 9 files — cognate-version-gate + check-cognate-pins, slp-criterion-binding-vertical (3 new assignmentId cases: session-assignment row, experts direct id + frozen-caseContext scan, managed poll / standalone no-poll; no verified_assignment claimed in any), J-WP23-sea-assignment-admission (5: A1 assigned start freezes assignment sans brief + exact link + runtime-synthesized verified_assignment merged into approved parts, replay same run retains all; A2 resolver-nothing refused admission_binding_missing with no run; A3 wrong-link denied; A4 Connect-protocol assigned start via assignmentRef retains binding and replays; A5 env opt-in / null-disable / instance passthrough), J-WP23-assignment-binding, J-HANDOFF-case-context, assignment-operator-controls, criterion-approval, workbench-criterion-approval. bun run typecheck exit 0; bun scripts/check-cognate-pins.ts ok (35 lockfile entries).
- Baseline attribution: J-CASE-ASSIGNMENT-handoff on the clean pre-change tree (80adc13, 0.19.0 pins) was 2 pass / 1 fail / 29 expects (reconciliation-wait timeout at :163); post-change identical 2/1/29 at the same line. E2E-case-assignment-handoff verified identical on an unmodified-base worktree and on this tree (fail :192 waiting for the Record reconciliation button, 13 expects). Both pre-existing, untouched by #120; E2E-regenerated screenshots restored.
- Remote rb.sh job 20261211-113325-ccd5cb (commit e30aa4d, snapshot 5ec20e04...): succeeded, exit_code 0 — bun install + typecheck + check-cognate-pins + the same 9-file bundle (remote envelope does not parse bun counts; exit-code evidence, counts from the local run).
- npm pin evidence: all 35 unique @godspeedai/cognate-* manifest/override names report latest 0.20.0 (npm view, 2026-12-11); no package held at 0.19.0, matching the gate's single-version rule.

**Limits:**

- Full bun test not run: the scoped 9-file relevant bundle is the gate. Live SEA journey NOT_RUN (no SEA binary/cell in the lane environment; fake SFWP send seam and Connect protocol seam used instead, gated live tests unchanged). pg0 suites NOT_RUN.
- Pre-existing reconciliation-wait failures in J-CASE-ASSIGNMENT-handoff and E2E-case-assignment-handoff remain open (baseline-verified above); not caused or fixed by #120.
- No production HandoffSource exists (ruled deferral recorded in src/assignments/handoffSource.ts and src/server.ts ServerOptions): SEA has no candidate-listing verb, so Hand off stays fail-closed unavailable with no source. Production SEA admission is likewise unwired unless the host sets COGNATE_SEA_FORGE_SOCKET + COGNATE_SEMANTIC_REF (or supplies an instance); the tenant mapping is the Workbench single tenant (local).
- Commits are local only on ticket/120-wp23-workbench; not pushed, no PR, not merged (per brief).

**Next:**

- Coordinator review of 385fa14, 779c7e6, e30aa4d plus this status commit; push/PR only on coordinator instruction.
- Live joined SEA + Cognate + Workbench journey at the pinned refs once a SEA binary/cell is available; wire a keeper-backed HandoffSource only if SEA gains a candidate-listing verb.
