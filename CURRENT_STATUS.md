# Current status

**Status revision:** 146

**Stage:** Federation closure #325 (NERV-1..NERV-5): production sensing, hard mandate spending ceiling, canonical inter-team state, and agent-talk separation

**Summary:** Fixed `StandingWork.folder()` to read workspace `root` (fixing production repository watches for NERV-1); added `scheduleIntervalMs` option to `startServer`; enforced hard standing-mandate token ceilings before and during work across delegated and concurrent assignments via `BillingReservation.mandate`, `mandateBookedTokens`, `mandateAllowance` admission fence in `expertModel.ts`, and `mandateIdOfCase` in `usedUp` (NERV-2); recorded durable per-mandate signal and pending-event dispositions so no accepted event is lost without a record (NERV-2); added pure `chainDecision`, `matchEventWatch`, `evaluateNonNumericSensing`, and `reconstructInterTeamState` helpers (NERV-1..4); separated addressed agent-to-agent messages from human conversation transcripts in `expert.context` and `ExpertsTeamsPanel` while exposing every message via `trajectory.read` and the inspection drawer (NERV-5); instrumented `modelCalls` in `scripts/standing-scale.ts`.

**Verified:**

- `just typecheck`
- `bun test test/nervous-deterministic.test.tsx` (7 pass, service-free)
- `bun test test/J-NERVOUS.test.tsx` (4 pass: real Git + due schedule via enabled production `ScheduleEvaluator`, pre/during spending ceiling + `MAX_CHAIN = 8` + idle measurement + dispositions, message-purged NERV-4 reconstruction, NERV-5 separation + trajectory inspection)
- `bun test test/J-MANDATE.test.ts test/J-EXPERT-inbox.test.ts test/J-TEAMS-TOGETHER.test.ts test/J-STOPS.test.ts test/effect-doors.test.ts test/boundary-sfwp.test.ts` (46 pass)
- `bun scripts/standing-scale.ts 30 10` (0 writes asleep, 0 `modelCalls`)

**Limits:**

- Independent re-check under `verify/README.md` runs after merge and release; companion Horizon PR #161 covers `Needs You` filtering and normalized trajectory links.

**Next:** Merge PR #339/#340/#141/#139/#161 and this PR, then implement #324 (ORCH-2..5).

**Evidence:**

- test/nervous-deterministic.test.tsx
- test/J-NERVOUS.test.tsx
- scripts/standing-scale.ts

**Spec:** https://github.com/GodSpeedAI/SEA-Forge/issues/325
