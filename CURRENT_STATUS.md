# Current status

**Status revision:** 126

**Stage:** SEA-Forge#147 slice 3 review fix: unreadable crash counter surfaces unavailable in status (PR #82 minor)

**Summary:** CodeRabbit minor on PR #82 fixed: readOuterSafeModeStatus now distinguishes an absent counter (valid null) from a present-but-unreadable/malformed one, which routes to the unavailable status response instead of silently reporting no counter. Writer-path tolerant semantics unchanged (malformed resets to 1 on record). New test leg: absent counter -> no unavailable flag; directory at counter path -> unavailable:true.

**Verified:**

- Local: J-CAP-outer-safemode 14 pass incl. unreadable-counter leg; typecheck clean.

**Limits:**

- NOT_RUN: pg0/Postgres path; live SEA-Forge governance boot leg (governanceMode sea-forge proven via shell option + reader wiring; production mapping is externalAuthority presence, off leg proven end-to-end online). Live degraded-store leg exercised only through the suite's fake seams + cli directory-as-sqlite shell leg.
- The gate binds only the two offline contexts slice 2 creates (intent acceptance, boot replay). A same-OS-user process still owns the journal file itself by the documented single-operator boundary; hand-edits are refused at replay, not prevented at the filesystem.
- First remote handoff attempt 20261213-013205-5cf414 failed module-not-found (job ran without bun install) and is superseded by 20261213-013303-5fbbdf (with install; its wrapper PIPESTATUS quoting failed the job state while the log counts above are the evidence; check-current exit 0).

**Next:**

- Coordinator: merge PR #82 when CI clear (authority-settlement rerun pending).

**Evidence:**

- src/workbench/outerSafeMode.ts (typed refusal + admission gate, replay allowlist-before-redaction, readOuterSafeModeStatus, shell /status + page governance/refusal rendering, typed POST refusal)
- src/server.ts (gate wrapped solely around the boot-replay invoke; outerSafeModeStatus provider on capabilityBundlesComponent from home + externalAuthority)
- src/capabilities/capabilityBundles.ts (workbench.safemode.status additive governance/outer fields when provider wired; exact legacy shape otherwise)
- src/cli.ts (shell governanceMode from COGNATE_GOVERNANCE=sea-forge, else off)
- test/J-CAP-outer-safemode.test.ts (5 new slice-3 tests; 13 total)
- local commits f5ea656 (test) + fc1126d (feat) over 51d8c04
