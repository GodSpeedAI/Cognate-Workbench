# Current status

**Status revision:** 147

**Stage:** Federation closure #327 (EVID-1, EVID-3, EVID-4): human actor separation, distinct case states, and CEP criterion integrity

**Summary:** Enforced self-settlement separation by case-preserving authenticated human actor identity (`actor:<id>` and `Binding.actorId`, including unassigned conditional steps) across single-team, cross-team, and cross-machine work; removed unconditional done-to-settled conversion in `mandates.ts`, `overview.ts`, and `service.ts` so `proposed`, `allowed`, `done`, `settled`, and `accepted` stay strictly distinct (handling superseded send attempts, pending send permits, refused permits, expired settlement retries, and pending-settlement episode retention); persisted case-specific CEP evaluation criteria (`godspeed.evaluation_criterion`) committed pre-work through RealityTrace observation and SEA-Forge settlement with typed criterion and observation tamper detection; added service-free deterministic and live integration tests wired into `scripts/test-authority-settlement.sh`.

**Verified:**

- `just typecheck`
- `bun test test/boundary-sfwp.test.ts` (2 pass)
- `bun test test/effect-doors.test.ts` (15 pass)
- `bun test test/evidence-deterministic.test.ts` (6 pass, service-free)
- `bun test test/J-EVIDENCE.test.ts` (2 pass: cross-machine EVID-1 + live SEA-Forge/RealityTrace/bwrap EVID-4)

**Limits:**

- Independent re-check under `verify/README.md` runs after merge and release.

**Next:** Merge PR #141 once CI is green, finish PR #139 (#326) after SEA-Forge PR #339 merges, and implement Group 2 (#325).

**Evidence:**

- test/evidence-deterministic.test.ts
- test/J-EVIDENCE.test.ts
- scripts/test-authority-settlement.sh

**Spec:** https://github.com/GodSpeedAI/SEA-Forge/issues/327
