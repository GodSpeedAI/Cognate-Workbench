# Current status

**Status revision:** 110

**Stage:** SEA-Forge#222: workspace settlement-writer cutover implemented in lane cwb-222 (local commit a910565 + this status commit; not pushed)

**Summary:** A workspace now moves from the legacy workspace-proof writer to the converged SEA-Forge criterion writer at a durable, monotonic epoch boundary — without losing or promoting anything. `workspace.settlement.cutover`/`.paused` events (via `agent.config` kinds, operator-only `workspace.settlement.{current,preflight,cutover,pause}` capabilities) fold additively into `workspaces` v1.3.0 (`settlementWriter`+`writerEpoch`, absent = legacy epoch 0, pre-cutover rows byte-identical). Preflight enumerates pending spendable authority (waiting/running runs, continuations, bridge cache+minted, steer/schedules/workflows/tasks, in-flight presentations, pending SXR, non-final settlements): soft blockers refuse by default and yield only to explicit `invalidate:true` (the epoch bump itself); hard blockers refuse regardless — non-bubblewrap worlds (R3) and dedicated receipt mode naming `COGNATE_RECEIPT_MODE` (R4). The orchestrator resolves writer mode as of `run.started` (R5), stamps post-cutover records, refuses converged-no-criterion as a final local refusal (never the legacy fallback), re-checks pause per operation issuing/recording nothing (R2), and claims each workspace+epoch through the durable CAS `sea-settlement-writer:<sha256(ws:epoch)>` (R9; holder = endpoint-derived server writer identity, stable across restarts; single-server-per-home assumption documented). The admission bridge cache/minted set is epoch-tagged and evicted on bump, and refuses bound starts while paused (R7/R10 — SEA scope checks still run; no SEA change). `world.settle` local verdicts are refused in converged/paused workspaces (R1; legacy unchanged; `task.review.decide` untouched). GovernancePane shows mode/epoch/preflight and the Cut over/Pause/Resume operator actions; boundary events are governance events, never Conversation rows (R8). No downgrade: rollback = paused, resume = cutover at epoch+1 (R6).

**Verified:**

- Remote rb.sh bundle 1 (job `20261211-211224-cff80c`, pre-status tree): exit 0 — typecheck clean + 95 pass / 0 fail (cutover fake suite incl. boot journeys, bridge, receipt suites, provenance, slp-authority, boundary/native-select guards).
- Remote rb.sh bundle 2 (job `20261211-211316-f8e3ab`): exit 0 — 167 pass / 1 skip (gated live leg) / 0 fail (verifier fixture, outcome-ladder, conversation, review-gate, WS2, COG suites, criterion approval).
- Local live leg alone under `COGNATE_REQUIRE_BWRAP=1` + `COGNATE_REQUIRE_SEA_STACK=1` (lane `.tmp/sea-stack` pinned SEA `7e9f9e6` + RT 0.6.0 + DF 0.23.0, attested bwrap 0.12.0): `test/J-CGE-222-live-cutover.test.ts` 1 pass / 26 expects — legacy run settles unstamped, cutover epoch 1, bound run SEA-accepted stamped epoch 1, restart preserves boundary/outcome/why, pause refuses a new bound start issuing nothing while the prior decision stays readable, resume epoch 3.
- Final-tree combined remote bundle + `check-current`: job id in the session report (this status predates that submit by construction).

**Limits:**

- NOT_RUN: SW02 offline class (lane `setup-sea-stack.sh` SWE_SEED build failed on mise trust in its clone; SEA/RT/DF built fine and suffice for this leg's gate), pg0 and multi-process live (CAS at unit/fake level only), dedicated-mode cutover refusal at pure-preflight level only.
- Preflight reads one server's projections + in-process snapshots; another process's bridge cache is invisible (R7 limit documented in `src/settlement/writer.ts`). Pre-cutover-started runs keep the legacy writer after the switch by design (R5). Cases opened without a workspace binding are unattributable for R1 (unchanged legacy behaviour, documented).
- Commits local until coordinator push; not merged. #231 remains blocked on #222 landing.

**Next:**

- Coordinator reviews lane `cwb-222` (`a910565` + this status commit) and pushes/PRs when accepted.
- On merge: add `J-CGE-222-live-cutover` to `scripts/test-authority-settlement.sh` so CI runs the required live leg.
- Deferred follow-ups if wanted: SEA-side epoch/revocation for pre-epoch `apr-` standings (R10), a Cognate runtime drain API (R7), legacy-writer deletion trigger (R6).
