# Current status

**Status revision:** 118

**Stage:** SEA-Forge#145: governed case.escalate -> gauntlet run under a per-case token ceiling (lane cwb-145, not pushed)

**Summary:** #145 WB-only slice landed in lane cwb-145 (branch ticket/145-wb-gauntlet, local commits over 42b89fe, not pushed/merged). Rulings R1-R8 implemented: no new escrow (WB billing CAS ledger is the reservation); counter home is the WB billing ledger (tokens+USD) plus Cognate assignment spend, no SEA counter; a Gauntlet-native frozen reference (answer-key + sha256 lock verified locally with gauntlet's normalization rules, dry-run preflight) is required in the case workspace, WB criterionHash recorded as binding evidence only; case.escalate is WB local-operator-only with the reservation record as the allow stating the ceiling, agent principals refused even in parent runs; accept+spawn+return is async with completion via a reconcile sweep reading the gauntlet checkpoint (dry-run preflight is the sync read-only exception); ceiling derives from the parent Expert Assignment budget when bound else explicit ceilingTokens is required, clamped to remaining with requested/ceiling/remaining/clamp all recorded, refusing only at remaining<=0 or unverifiable; clamp lands in a generated per-run gauntlet config override; writeback is both billing settle at actual tokens and assignment.spend of costUsd-or-unknown (poison, fail-closed).

**Verified:**

- Local typecheck clean (bun run typecheck).
- New test/J-CASE-ESCALATE-gauntlet.test.ts: 11 pass locally — accept+reserve+spawn settling from checkpoint readback (321 tokens) with evidence-only recording and idempotent retry (spawn count stays 1); crash -> reconciled-unknown at full clamp, never released, ceiling then exhausted; unreadable checkpoint -> reconciled-unknown; refuse-at-zero after a settled run consumes the explicit ceiling; pre-spawn gates (missing ceilingTokens, missing lock, mutated answer key, unfrozen criterion) refuse with zero reservations/spawns; parent-bound derivation from a real Expert Assignment (prior 150 tokens/$0.00036, totalTokens 100000, maxCostUsd $0.01 at $4/M -> requested 200000 clamps to 2410, generated config max_tokens 2410); golden digest check against gauntlet's own reference.lock (ccc7c99b...) passes on this host; operator-only refusal for agent and in-run callers before any service touch; shared-counter fold in rlmGoverned (live $0.40 gauntlet booking leaves $0.10 remaining of $0.50; unpriced gauntlet booking refuses unverifiable).
- test/J-STANDALONE-case.test.ts flipped: ordinary case work unaffected, case.escalate {} refuses on caseId and without workspacePath, no escalations dir created.
- Affected local suites green: J-CONTEXT-BUDGET-billing + rlmEgressBilling + rlmRootBudget + assignment-operator-controls + J-WP23-assignment-binding + cognitive-bindings + boundary-sfwp + native-select-guard (34 pass); J-RLM-child-run + slp-authority (61 pass); J-COG-AFFORDANCE-field + J-WB-experiment-task + workbench-contract (28 pass, 2 skip).
- Live gauntlet binary present on this host (gauntlet 0.1.4, /home/sprime01/.local/bin/gauntlet); `gauntlet run --dry-run` preflight passes in the gauntlet checkout (exit 0, dry-run complete).
- Final remote rb job + check-current at this revision is recorded in the lane report (job id + result); a stale result (exit 7) would be resubmitted, never trusted.

**Limits:**

- NOT_RUN live gauntlet leg: `gauntlet doctor` in the gauntlet checkout reports runners unavailable (no runners configured, UNK-003; resolution via $GAUNTLET_AGENT_RUNNER unset); no Postgres listener (5432/5433) and no GAUNTLET_POSTGRES/DATABASE_URL env in the lane environment, while GAUNTLET.md declares state.backend postgres; the contained-port spawn of a real gauntlet binary additionally needs the binary pinned in the contained port executables plus a SEA profile authority decision, neither configured in the lane. The fake runner seam proves governance, reservation, clamp, checkpoint settle and crash-unknown paths; it does not prove a real gauntlet terminal run.
- NOT_RUN pg0: the lane has no .tmp/pg0 binary; suites ran on the default SQLite store. Postgres-backed legs of the affected suites were not claimed.
- Production contained runner is fail-closed by construction: absent a pinned gauntlet binary in the contained port config (ServerOptions.gauntletBinaryPath + rlmContainedPort executables) case.escalate refuses spawn-port-unavailable before reserving; a sandbox plan refusal releases the reservation as provable no-dispatch. Gauntlet's read-only workspace mount and no-network namespace also mean a real contained gauntlet run needs host config work beyond this slice.
- Ticket AC amendment note (R2/R8): #145 AC1/AC2 wording ('SEA-Forge's cumulative payment', 'no BillingReservation') is superseded by coordinator rulings R1/R2 recorded in the lane notes (cge-145-gauntlet.md): the WB billing CAS ledger is the single cumulative counter and its reservation is the mechanism, not a second escrow. Ticket comment to be posted at close; AC text not edited from this lane.
- Unpriced gauntlet activity poisons assignment spend to unknown by design (R8): a subsequent rlm.invoke on that parent refuses rlm-budget-unverifiable until the operator reconciles; this is intended fail-closed behaviour, not a defect.

**Next:**

- Coordinator: review and merge the lane; post the R1/R2 AC-amendment comment on SEA-Forge#145 at close.
- Live leg (separate explicit class if wanted): pin gauntlet 0.1.4 in the contained port config, provide Postgres state + a named runner in the case workspace, then prove a real run settles from checkpoint readback.
- Follow-ups out of scope: gauntlet --max-tokens CLI flag (replaces config override), SEA apr- allow (phase-2), Horizon desk affordance after #141 lane B.

**Evidence:**

- src/capabilities/caseEscalate.ts
- src/experts/billing.ts (case-gauntlet kind, gauntletBookedForAssignment, caseGauntletTokensForCase)
- src/capabilities/rlmGoverned.ts (step-6 gauntlet fold)
- test/J-CASE-ESCALATE-gauntlet.test.ts
- test/J-STANDALONE-case.test.ts
- /home/sprime01/projects/_cge-lanes/notes/cge-145-gauntlet.md (map + coordinator rulings R1-R8)

**Spec:** SEA-Forge#145 (parent #135/#158), lane notes cge-145-gauntlet.md §§0-9 + coordinator rulings R1-R8

**Plan:** .agents/plans/20261015_remaining-debt-tranches.plan.yaml (unchanged; this lane is ticket-scoped)
