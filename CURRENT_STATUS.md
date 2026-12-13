# Current status

**Status revision:** 125

**Stage:** SEA-Forge#147 slice 3: WB offline admission gate + inspectable governance status (lane cwb-147s3, not pushed)

**Summary:** Slice 3 of #147 landed in lane cwb-147s3 (branch ticket/147-wb-offline-gate, local commits f5ea656 test + fc1126d feat over 51d8c04 slices 1-2, not pushed/merged). Audit vs slice 2: the shell POST allowlist, appendSafeModeIntent refusal, replay pre-check and secret redaction already existed, but refusals were untyped and duplicated per surface, replay checked redaction BEFORE the allowlist (a hand-edited non-allowlisted redacted-shaped line settled needs-operator), the server.ts replay invoke was ungated, and no inspectable governance/outer status surface existed. Now a typed admission seam in src/workbench/outerSafeMode.ts: OUTER_SAFEMODE_REFUSAL_CODE=outer_safemode_kind_not_allowlisted, OuterSafeModeRefusalError {code,kind,allowlist}, assertOuterRepairKindAdmitted, and withOuterSafeModeAdmissionGate — enforced at appendSafeModeIntent (programmatic callers bypassing shell POST included) and wrapped ONLY around the boot-replay invoke in src/server.ts. The normal online invoke path never wraps the gate (governance-off default unchanged; R3 queue-only, R7 allowlist-based, no tier enum), so online behaviour is gate-identical. Replay's allowlist check now precedes redaction: hand-edited non-allowlisted lines append a refused outcome carrying the code, invoke nothing, and settle exactly once (slice-2 journal semantics: intent lines immutable, outcome appended). Inspectable A4 status: readOuterSafeModeStatus {governanceMode, outerShell, queuedIntents, outcomes{queued,replayed,refused,needsOperator}, malformedLines, crashCounter, refusal{code,message,allowlist}} served at shell GET /status and on the diagnostics page, and extended onto workbench.safemode.status online as additive {governanceMode, outerSafeMode} fields (provider absent in isolated component tests returns the exact pre-slice-3 {safe,reason,canClear} shape). Shell POST unknown-kind returns the typed code in both error and code fields. No payloads or secrets appear in any status surface.

**Verified:**

- Baseline attributed before changes at clean 51d8c04: test/J-CASE-ASSIGNMENT-handoff.test.ts 2 pass / 1 fail; identical 2 pass / 1 fail locally after this lane and in remote job 20261213-013303-5fbbdf logs (2 pass / 1 fail / 29 expects) — pre-existing, not attributable to #147.
- TDD: five new tests in test/J-CAP-outer-safemode.test.ts written first (red at f5ea656: missing slice-3 exports), then green at fc1126d — typed gate refusal programmatically + via gated invoke (underlying invoke never called, nothing journaled); hand-edited non-allowlisted redacted-shaped replay line refuses (never needs-operator/invoked) and settles once; status reader counts/mode/refusal without payload keys or the secret value; shell /status + page report sea-forge mode, counts and refusal code, unknown POST typed-refuses journaling nothing; online regression leg via bootApp — governance.status still exactly {mode:off} and workbench.safemode.status reports governanceMode off, outerShell inactive, replayed 1 / needsOperator 1 after boot replay.
- Local: tsc clean; test/J-CAP-outer-safemode.test.ts 13 pass / 0 fail (134 expects); affected batch J-CAP-safe-boot + J-CAP-safemode + J-CAP-safe-control + J-EXPERTS-restore + restore-blocked + restore-safe-mode + boundary-sfwp + native-select-guard + slp-binding-moving-guard 45 pass / 0 fail; ui-bundle-detail + governance-config + boot-app-cleanup 16 pass / 0 fail; smoke 73 pass / 0 fail.
- Remote rb.sh main job 20261213-013100-a6d16b at fc1126d: succeeded, bun install + typecheck + 13-file bundle 131 pass / 0 fail / 3371 expects; status --check-current exit 0 (fresh). Final-tree remote job after this status commit is recorded in the lane report (not embedded here, so the revision stays the verified tree).

**Limits:**

- NOT_RUN: pg0/Postgres path; live SEA-Forge governance boot leg (governanceMode sea-forge proven via shell option + reader wiring; production mapping is externalAuthority presence, off leg proven end-to-end online). Live degraded-store leg exercised only through the suite's fake seams + cli directory-as-sqlite shell leg.
- The gate binds only the two offline contexts slice 2 creates (intent acceptance, boot replay). A same-OS-user process still owns the journal file itself by the documented single-operator boundary; hand-edits are refused at replay, not prevented at the filesystem.
- First remote handoff attempt 20261213-013205-5cf414 failed module-not-found (job ran without bun install) and is superseded by 20261213-013303-5fbbdf (with install; its wrapper PIPESTATUS quoting failed the job state while the log counts above are the evidence; check-current exit 0).

**Next:**

- Coordinator: review and merge lane cwb-147s3 (f5ea656 + fc1126d + this status commit); do not push/PR from the lane without coordinator instruction.
- Slice 4 (sea-rs godspeed safe-mode) consumes the documented counter/journal contracts unchanged; no further WB gate change expected.

**Evidence:**

- src/workbench/outerSafeMode.ts (typed refusal + admission gate, replay allowlist-before-redaction, readOuterSafeModeStatus, shell /status + page governance/refusal rendering, typed POST refusal)
- src/server.ts (gate wrapped solely around the boot-replay invoke; outerSafeModeStatus provider on capabilityBundlesComponent from home + externalAuthority)
- src/capabilities/capabilityBundles.ts (workbench.safemode.status additive governance/outer fields when provider wired; exact legacy shape otherwise)
- src/cli.ts (shell governanceMode from COGNATE_GOVERNANCE=sea-forge, else off)
- test/J-CAP-outer-safemode.test.ts (5 new slice-3 tests; 13 total)
- local commits f5ea656 (test) + fc1126d (feat) over 51d8c04
