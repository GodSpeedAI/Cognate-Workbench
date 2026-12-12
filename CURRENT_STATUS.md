# Current status

**Status revision:** 115

**Stage:** SEA-Forge#116: host-side live execution-profile proof against a real SEA-Forge cell (resumed after Task 0 pause)

**Summary:** Resumed from the Task 0 sequencing pause (WIP commit f854876) with no tree change needed (WB main unchanged at 54627dd; rebase no-op). New test/J-CGE-116-live-profile.test.ts proves the #116 host-side binding against a REAL throwaway sea-forge-server binary cell (pinned rev 7e9f9e6a via scripts/setup-sea-stack.sh, DF 0.23.0 CLI worldRef, attested bubblewrap 0.12.0): boundary allow carrying exactly the profile digest spawns and its ledger_entry ULID is present as a committed row in the cell ledger; broad allow without the execution_profile constraint refuses pre-spawn; changed ceiling after policy written is denied by real SEA; post-allow ceiling drift trips the pre-spawn drift check; a replayed allow for a different operation is refused on scope-match via a real-socket replay proxy; SEA unreachable prevents spawn fail-closed. Every refusal asserts zero sandbox spawns (fake-launcher marker rig). Required-run gate semantics verified: no opt-in = 6 skip; COGNATE_REQUIRE_* without opt-in = 6 fail. justfile setup-domainforge pin aligned 0.22.0 -> 0.23.0 (R4); scripts/test-authority-settlement.sh gains the suite (skips cannot pass in that lane). Test-only slice: no production rlmContainedPort registration, no server posture change, no SEA/Cognate code change.

**Verified:**

- Local live (required mode, full stack env from lane .tmp/sea-stack): test/J-CGE-116-live-profile.test.ts 6 pass / 0 fail / 57 expects, re-run by coordinator on resumed tree f854876.
- Local stand-in regression: containedProfileAuthority 38 pass; J-RLM-contained-port-server 9 pass/1 skip; containedLaunch+rlmAdmissionGuard+containedEgress 69 pass; typecheck clean.
- Remote rb.sh final job 20261212-141738-6e3629 exit 0, --check-current fresh=true at f854876: bunx tsc clean + boundary-sfwp/native-select guards + J-CGE-116 (6 gated skips on ARM worker). Contained-port suites excluded remotely: worker mkdtemp dirs are group-writable so the launcher writability check refuses every fixture (jobs 20261212-140642-4d0090 / 20261212-141138-f92cbc, same pre-existing env class on untouched files; green locally, PR CI is proof).

**Limits:**

- NOT_RUN: SW02 offline, pg0. Live legs require the locally built SEA stack + attested bubblewrap (worker has neither; gated skips there are honest, required-mode locally is the proof).
- Proof is test-only: production contained admission stays closed (no rlmContainedPort registration) per ticket AC4/R6.

**Next:**

- Coordinator: push + PR; merge when CI clear (authority-settlement lane runs the live suite as required).
