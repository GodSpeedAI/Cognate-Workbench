# Current status

**Status revision:** 124

**Stage:** SEA-Forge#147 slice 2: crash-counter schema aligned to sea PR #245 SafeModeCounter contract (lane cwb-147s2, not pushed)

**Summary:** Contract-alignment fix on top of rev123 (commit 7a137d2 over 4043281, branch ticket/147-wb-outer-shell, not pushed/merged). Rev123's counter emitted `last_failure:{at,message}|null` and `last_attempt_at:string|null`, which does NOT match the shared contract already implemented in sea PR #245 (`crates/sea-forge-godspeed/src/config.rs` `SafeModeCounter`): `{count:u64, last_attempt_at:RFC3339 string, last_failure:string}` with `""` when none, all fields required — godspeed doctor reading a WB home via `COGNATE_WORKBENCH_HOME` would have reported the rev123 counter malformed/broken. WB now emits exactly `{count:number, last_attempt_at:string, last_failure:string}`: the nested `at` is dropped (`last_attempt_at` carries the time), sanitizeDetail'd failure text is the string. Reads stay tolerant (legacy `{at,message}` object contributes its message; null/missing becomes `""`; missing `last_attempt_at` becomes `""`) but every write is contract shape, so a legacy file self-heals on the next failed boot. The diagnostics page renders the string directly and omits the clause when `""`. The outerSafeMode.ts header now states the exact shared schema, names the sea-rs counterpart (config.rs SafeModeCounter, PR #245), and records read-tolerance/write-strictness. No journal, replay, shell, or guard behavior changes.

**Verified:**

- TDD: counter test updated first (red at 4043281: emitted object last_failure rejected by the new string assertions; 7 pass / 1 fail), then green after alignment.
- Local: tsc clean; test/J-CAP-outer-safemode.test.ts 8 pass / 0 fail (82 expects) including new contract legs — on-disk file has exactly keys [count,last_attempt_at,last_failure] with number/string/string types; a `{count:0,last_attempt_at:...,last_failure:""}` contract file reads back verbatim and the next failure writes its string; a legacy `{at,message}` file reads tolerantly (message lifted, count preserved) and rewrites in contract shape; malformed-counter reset still count 1 with string failure.
- Local affected: J-CAP-safe-boot + J-CAP-safemode + J-CAP-safe-control + J-EXPERTS-restore-safe-mode + J-AUTH-REBIND 12 pass / 0 fail (2833 expects).
- Final remote-build job + check-current at this status revision is recorded in the lane report (not embedded here, so the revision stays the verified tree).

**Limits:**

- Unchanged from rev123: NOT_RUN slice 3 offline gate, slice 4 sea-rs godspeed entrypoint (PR #245 already carries the sea side of this contract), pg0/Postgres path.
- A legacy counter whose count is not a finite number still reads as malformed (null) and resets to 1 on the next failure — same failure direction as rev123.

**Next:**

- Coordinator: publish slice 2 (rev123 + this alignment) — godspeed doctor now reads WB-home counters as contract-valid.
- Slice 4 godspeed doctor check consumes this exact shape; no further WB counter change expected.

**Evidence:**

- src/workbench/outerSafeMode.ts (SafeModeCrashCounter contract shape, tolerant asCounter read, contract write in recordSafeModeBootFailure, string page rendering, header contract comment naming config.rs SafeModeCounter / PR #245)
- test/J-CAP-outer-safemode.test.ts (contract-shape counter leg + `""` default + legacy-read tolerance)
- local commit 7a137d2 over 4043281 (rev123)
