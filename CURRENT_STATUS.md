# Current status

**Status revision:** 116

**Stage:** SEA-Forge#142 S5+S7: trace correlation from the Workbench hand-off to the sxr observation (lane cwb-142, not pushed)

**Summary:** S5+S7 landed in lane cwb-142 (branch ticket/142-wb-trace, local commits over f9b12b0, not pushed/merged). Pins: Cognate 0.22.0 -> 0.23.0 (each of the 35 @godspeedai/cognate-* names verified individually on npm), RealityTrace 0.6.0 -> 0.6.1 (x86_64 b0e9f0b6..., aarch64 3f432b4a... from the release SHA256SUMS), DomainForge 0.23.0 per-architecture (x86_64 d3cfa34b..., aarch64 bd156dc1...), SEA main 7e9f9e6a -> 360f465c (#243/S6 trace correlation), with the #221 run-manifest pins synced. S5: the criterion observation candidate is built from the run's frozen run.started case anchor (real caseId/planItemId/episodeRef/assignmentId when the run carried a CaseContext; a standalone run keeps a labelled case-synthetic-<runId> fallback, the closed schema's case_id being the only place a label can ride), assignment_id rides context+correlation, trace_id rides correlation only, and the six required observation references are unchanged (R6). The orchestrator reads the frozen facts from run.started (immutable, so crash-replay rebuild stays byte-identical) and records the judged candidate's case facts on evidence and settlement records. S7 production seam: the Connect request's validated traceparent is established per request (src/workbench/requestTrace.ts) and threaded into expert.converse/team.converse (frozen on the Assignment, passed by the completion bridge) and the hand-off/admit establishment runs; Cognate freezes traceId on run.started beside caseContext and the admission binding. New test/J-T6-trace-correlation.test.ts: a recording Connect transport against a booted Workbench proves one traceparent across converse/admit/start, the run.started freeze plus admission-binding echo, the S5 candidate from exactly those frozen facts (validated against the 0.23.0 vendored sxr interaction-event schema), and a tampered digest-form worldRef refusal that writes nothing; its live leg runs the real stack. The owner-gateway journey is test/J-T6-owner-gateway.test.ts: NOT_RUN, with a gate that fails (never skips) once the SEA stack or the gateway is a required run.

**Verified:**

- Local final: tsc clean; 10-file matrix 92 pass / 3 skip / 0 fail (492 expects): cognate version gate + pins gate, boundary-sfwp, native-select, #221 run manifest, J-T6 + owner gateway, J-HANDOFF-case-context, J-CASE-ASSIGNMENT-admit, J-CGE-verifier-settlement.
- Local live (real sea-forge-server at 360f465c, RealityTrace 0.6.1, DomainForge 0.23.0, attested bubblewrap 0.12.0 from the lane's .tmp/sea-stack): J-T6 8/8 (fake + live) with SEA's accepted criterion decision, the settlement record carrying caseId=case-synthetic-<runId> and traceId equal to the start traceparent's trace-id, and SXR accepted+qualified; J-CGE-verifier-settlement live 1/1 accepted; J-CGE-116 live 6/6 (stack-bump regression).
- Owner-gateway required-run semantics proven: with COGNATE_REQUIRE_SEA_STACK=1 and no COGNATE_OWNER_GATEWAY_BIN the leg FAILS with 'a required run ... would have skipped: COGNATE_OWNER_GATEWAY_BIN is not set'; an unprovisioned non-required run skips (NOT_RUN).
- Remote rb.sh job 20261212-172313-e53bc7 at commit 1244c843: exit 0, tsc clean, 92 pass / 3 skip / 0 fail, 492 expects; status --check-current exit 0 (fresh).
- Baseline attribution: test/J-CASE-ASSIGNMENT-handoff.ts is 2 pass / 1 fail at base f9b12b0 in a clean worktree with Cognate 0.22.0; the same 2/1 in this lane is pre-existing, not attributable to S5/S7.

**Limits:**

- Owner-gateway leg NOT_RUN: no installed Horizon gateway on this host; the case-anchored delegated-assignment live journey (a real SEA assignment supplies the case/item the admitted criterion requires) is the remaining live proof.
- The lane-local live settlement leg is a session-bound TRACED run without CaseContext; a case-anchored live start must agree with the admitted criterion's case/plan item, which the synthetic task-derived case cannot.
- scripts/setup-sea-stack.sh's SWE_SEED build was refused by mise on this host (untrusted .mise.toml in the fresh swe_seed checkout), so J-SW02 and a full scripts/test-authority-settlement run were not executed; SEA server, RealityTrace 0.6.1 and DomainForge 0.23.0 were built/downloaded and version-verified. J-T6 is added to that script's suites for CI.
- S5 stayed inside sxrIngest's input/candidate construction and the orchestrator's frozen-fact reads: no outbox/projection changes, so #117 can layer on the same seam.
- Horizon S1 (traceparent mint/forward at the desk, WB runId+trace_id on the desk row) is not in this lane; hor-142 has no S1 commits yet.

**Next:**

- Coordinator: review and merge the lane; the CI authority-settlement lane now includes the traced live journey (SWE_SEED must build on the runner for SW02).
- Horizon S1: mint and persist the traceparent at desk draft, send it on converse/admit/start, and record WB runId+trace_id in delegatedEvidence.
- Owner: install the restaged gateway, then run J-T6-owner-gateway with COGNATE_REQUIRE_OWNER_GATEWAY=1 for the cased delegated journey.
- #117: layer the attempts/receipts outbox on the surgical S5 seam.
