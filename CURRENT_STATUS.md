# Current status

**Status revision:** 103

**Stage:** SEA-Forge#221 Lane B2: AC2 missing-showing + AC3 scope/idempotency live journeys GREEN

**Summary:** #221 Lane B2 (ticket/221-live-journeys @ 6c58976, local only, not pushed): test/J-CGE-221-missing-showing-scope.test.ts proves AC2+AC3 live on the supported backend at service level, no product-code changes needed (fold/Conversation/why surfacing was already showing-specific; verified green first run, no red-first fix required). AC2 producer (R1): the grep-class fast-exit instrument `grep -q Hello marker.txt` — ~1ms exit deterministically loses the provider kernel-showing observation (all facts unsupported, showing present but evidence-ineligible; 3/3 in S0 probe + this journey). SEA-Forge records a real criterion decision: outcome inconclusive, reasons [missing_containment_showing], decision_id bound to attempt + operation_receipts, criterionBasis sea-decision (NOT criterion_decision_refused — verify-before-evaluate passes because the SXR observation is qualified+verified with complete references incl. the ineligible showing id, then evaluation orders missing-showing before verifier/check). AC3a scope: S1-recipe qualified settlement (rev-2-edited) -> host byte change to rev-3 bytes (fold still settled bound rev-2-edited: declared-revision semantics per R2, asserted honestly) -> operator re-approval at rev-3-changed un-settles the current criterion in fold+Conversation (changed material does not inherit settlement) while why? by old attempt ids still returns outcome accepted + material rev-2-edited + receiptRef. AC3b idempotency: settleRun replay (evidence count unchanged, exactly one decision_id), why-retry same lookupId (duplicate:true, byte-identical result), and server restart on same home (boot sweep adds nothing; old decision still resolves, current revision still unsettled) — S1's own replay asserts retained, only missing legs added. AC6 labels asserted on live surfaces (settlementScope governed + criterionBasis sea-decision); structural stand-in refusal remains Lane D.

**Verified:**

- Local live (this machine; SEA@7e9f9e6a 23bdefd6..., RT 0.6.0 a7a35dd2..., DF 0.23.0, bwrap 0.12.0 44f8437b...; COGNATE_BWRAP_TESTS=1 COGNATE_REQUIRE_BWRAP=1 COGNATE_REQUIRE_SEA_STACK=1): B2 suite 2 pass / 0 fail / 67 expects [43.05s] — AC2: op sea-decision/inconclusive/[missing_containment_showing], no accepted decision, attempt/observation/showing kept (sxr qualified+verified, showingEligible false), fold settled=false + exit Inconclusive reason missing_containment_showing, Conversation callout names the reason + settled=false keyValue, why settled=false outcome inconclusive unsettledReason contains missing_containment_showing. AC3: accepted rev-2-edited settlement scoped, byte-change-alone still settled rev-2-edited (R2 declared binding), re-approval rev-3-changed -> fold unsettled + Conversation not settled, why(old) accepted/material rev-2-edited/receiptRef, replay+why-retry dedupe, restart preserves one decision + current unsettled.

- Local live regression: probe+S1 (J-CGE-verifier-settlement + J-CGE-221-live-journey) 29 pass / 0 fail / 283 expects [22.17s] (matches coordinator independent 29/29 re-verification).

- Remote rb.sh job 20261211-175107-c9cd4f (commit 6c58976): succeeded exit_code 0, status --check-current fresh=true — bun install + typecheck + pins + 12-file bundle (B2 live legs skip remotely, bridge unit, S1, verifier fixture, slp binding, why, conversation, outcome-ladder, review-gate, contract-vectors, criterion approvals): 211 pass / 4 skip / 0 fail / 3912 expects [40.15s].

**Limits:**

- NOT_RUN: browser leg (Lane C), run-manifest + CI wiring (Lane D), J-SW02 (no swe-seed binary). Live legs local only (worker has no bwrap); non-live evidence remote.

- AC3 rerun-after-reapproval leg not built: re-approval un-settles current criterion (asserted); a rerun under rev-3 material would need a v3-capable instrument/scenario (current python instrument asserts schemaVersion==2 by fixture design) — left as follow-up, not required by the unsettled-until-rerun wording's first half (unsettled asserted).

- Byte-change-alone keeps declared-revision settlement by design (R2 ruling): material binding is the approved {identity,revision} record, not file bytes; reopening requires the operator re-approval leg asserted here.

- Commits local only on ticket/221-live-journeys; not pushed, no PR, not merged.

**Next:**

- Coordinator review of 6c58976 plus this status commit (Lane A+B2 stack: 532f1c1, a9ad6bb, ccfdcec, 923b7af, 8c218b9, 6c58976).

- Lane C real-browser journey; Lane D manifest + CI required-run wiring (structural AC6 stand-in refusal, chromium+stack placement, recipe lists).
