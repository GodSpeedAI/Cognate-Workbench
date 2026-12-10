# Current status

**Status revision:** 91

**Stage:** Convergent governed execution 13 (#215): run the approved verifier contained and reconcile the criterion decision (Workbench slice)

**Summary:** settleRun now selects the verifier by the run's frozen admission binding: a binding that resolves to the approved criterion recorded for its Task before the run started launches the pinned instrument (executable argv[0] + controlledInputs tail, new view fields carried from the approval and validated at approve and at launch) through the qualified registry provider with readOnlyWorkspace, bound invocation (numeric attempt derived from the string attempt id, mapping recorded), and captured showing (ExecResult, plus a host onShowing sink threaded through both bubblewrap constructions). The measurement is recorded to SXR via observed ingest with the required six references plus showing, signed per WP-33/Q53 (whole-emitter-removed canonical event signature + same-key references binding, node:crypto Ed25519, 0600 key file by env COGNATE_SXR_SIGNING_KEY_PATH/ID; unset or unusable = unsigned, honestly unqualified). The CriterionEvidenceChain is presented once per attempt on the first open operation (all receipts linked, SEA digests verbatim); criterionDecision/criterionDecisionRefused attach to SETTLEMENT_RECORDED with criterionBasis sea-decision/sea-refused/sea-none vs local-refusal. Missing/ineligible showing presents without a showing, timeout maps to check failed, unqualified readings present marked unqualified. Retries reuse the recorded measurement, presented-attempt records, the done-set and the receipt-mode pin (dedicated receipt mode refuses locally — it cannot carry criterion evidence). Legacy workspace-proof path is unchanged and its records carry no criterion fields. SettlementCard renders the criterion block from the settlement.status payload. Cognate pins stay 0.19.0 (no dependency change; integration/baseline.json reviewedRefs remain the stale 2026-12-07 refs — not bumped, no pin moved).

**Verified:**

- bun run typecheck: exit 0 (local + remote rb job 20261210-171538-825755)
- test/J-CGE-verifier-settlement.test.ts (new, TDD): 13 pass / 1 skip locally and remotely — TS signer matches the sxr WP-33 golden vectors byte-exactly; argv semantics + view carry; fixture rig (fake SEA socket, stub SXR CLI capturing the candidate, fake contained provider): selection ignores a decoy workspace proof, contained read-only launch, signed candidate, one presentation linking both receipts, settled records carry SEA's accepted decision, duplicate settleRun = no re-execution/no second decision; missing showing, timeout (check failed) and unsigned (unqualified) readings preserved with reasons; legacy path shape unchanged; SettlementCard criterion block
- Adjacent local: criterion-approval + workbench-criterion-approval + receipt-orchestrator + ui-settlement + ui-contract + ui-review: 51 pass; slp-criterion-binding-vertical + J-COG-settlement-provenance: 12 pass
- Remote rb jobs 20261210-171538-825755 and 20261210-171608-39c4c4 (pipefail-verified exit 0), incl. J-HANDOFF-case-context
- Bonus real-stack ingest (temp sxr worktree at origin/main a23b641, remote rb job 20261210-172333-19ab01): TS-signed candidate accepted by real sxr-cli as qualified:true / verified / limitations:[] with the qualification note recorded — anchor seeded via the ledger API as sxr's own tests seed it (see .agents/DEBT.md)
- Live-gated journey: NOT_RUN (no SEA_FORGE_SERVER_BIN/REALITYTRACE_BIN/bwrap attestation here; gated skip, fails under COGNATE_REQUIRE_SEA_STACK=1 by design)

**Limits:**

- Live SEA-Forge + RealityTrace end-to-end NOT_RUN here (binaries/attestation absent). With RealityTrace configured on SEA and no SXR evidence anchor (DEBT.md), the real stack is expected to refuse the decision (sea-refused) until the anchor seam exists upstream; the TS-signed ingest itself is verified qualified against real sxr-cli.
- Per-operation in-run bindings remain the settlement lane's deferred seam; wp23 verified_assignment still omitted.
- Dedicated receipt-relay mode cannot carry criterion_evidence: criterion runs there record a local refusal instead of presenting.
- measured_material digest is over the pinned {identity,revision} record (the #214 convention), not material file bytes. Verifier timeout is the host containment timeoutMs (provider cap 300s).
- J-CASE-ASSIGNMENT-handoff / E2E-case-assignment-handoff not re-run (only their approve fixture argv shape changed; baseline timeout pattern at rev 90). Full bun test not run.

**Next:** Land the SXR evidence-anchor seam upstream (DEBT.md), then run the live-gated journey with SEA_FORGE_SERVER_BIN/REALITYTRACE_BIN + attestation and assert sea-decision accepted end to end. Coordinator review of commits 6613f22, d219b67, de46b99 on ticket/215-verifier-settlement (local only, not pushed).
