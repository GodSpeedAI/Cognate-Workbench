# Current status

**Status revision:** 123

**Stage:** SEA-Forge#147 slice 2: WB outer safe-mode shell + audit journal + replay + file crash counter (lane cwb-147s2, not pushed)

**Summary:** Slice 2 of #147 landed in lane cwb-147s2 (branch ticket/147-wb-outer-shell, local commits 8f04da2 test + 8c42b4b feat over 0268c14 slice 1, not pushed/merged). Rulings R1/R3/R4/R5: cli.ts start now catches store-open/createRuntime/bundled-db failures (occupied-port refusal unchanged) and, instead of exiting 1, holds the home lock and serves a loopback-only outer diagnostics shell (new `src/workbench/outerSafeMode.ts`) on the configured port (ephemeral loopback fallback if occupied, actual url logged). The page renders the doctor checks (cli `doctor()` refactored to `collectDoctorChecks()` shared with the shell), outer safe-mode status from the file counter, and journal summaries (kind/id/time/outcome/operator only — never payloads). Queue-only (R3): the shell executes nothing and writes no store; it appends repair intents for the exact allowlist (experts.restore, capability.bundle.suspend, capability.bundle.deactivate, secret.put, provider.delete/list/activate/test, config.file.apply) to `<home>/safe-mode-audit.jsonl` (0600, synced appends). SECRET RULE: `secret.put` and any credential-keyed payload journal only a redacted declaration `{redacted:true, fields:[names]}` — secret values never reach the file or the page. Unknown kinds are refused at submit (400, not journaled). Guards: the server's `loopbackRefusal` (moved verbatim to `src/loopbackGuard.ts`, re-exported from server.ts) plus, for POST /intents, an exact same-shell Origin requirement (a foreign loopback-origin page cannot queue an operator replay). Replay (R4): after boot_ready in startServer (service already published, Experts seeded), unreplayed non-secret intents drain through `governedService.invoke` as the operator with `idempotencyKey` = journal entry id; secret declarations append needs-operator outcomes unexecuted; replay-outcome lines append separately (intents immutable); failures record refused outcomes and never block boot. Counter (R5): `<home>/safe-mode-counter.json` `{count,last_attempt_at,last_failure{at,message}}` (0600, temp+rename atomic replace) incremented per failed boot; schema documented in outerSafeMode.ts for the identical sea-rs godspeed counterpart shape in the SEA cell root (slice 4). Store fold stays inner truth; the counter is outer/diagnostic only. Malformed/torn journal lines surface with line numbers and are skipped everywhere.

**Verified:**

- Baseline attributed before changes at 0268c14: test/J-CASE-ASSIGNMENT-handoff.test.ts 2 pass / 1 fail; identical 2 pass / 1 fail after this lane — pre-existing, not attributable to #147.
- TDD: test/J-CAP-outer-safemode.test.ts written first (red: module missing), then green: 8 pass / 0 fail (74 expects) — journal 0600 + full non-secret payload; secret.put and apiKey-keyed payloads journal redactions only (secret value absent from file and page); unknown kinds refused unjournaled; torn + wrong-shape lines surfaced/skipped; counter increments, 0600, malformed-counter reset; fake-invoker replay (idempotencyKey = entry id, secret skipped, refusal recorded, second drain no-op, outcomes immutable-append); shell page/POST/form/guards (foreign Host 421, foreign + foreign-loopback Origin 403); cli start() with a directory-as-sqlite store serves the shell and counts boots 1 then 2; real bootApp replay of experts.restore exactly once across two boots with a torn line present.
- Local: tsc clean; affected batch J-CAP-safe-boot + J-CAP-safemode + J-CAP-safe-control + J-EXPERTS-restore + restore-blocked + restore-safe-mode + J-AUTH-REBIND + boot-app-cleanup + boundary-sfwp + native-select-guard + containedProfileCli 33 pass / 0 fail (2978 expects); smoke 73 pass / 0 fail; check-cognate-pins ok (35); check-pe-subsystem exit 0; `cognate-workbench doctor` healthy (exit 0, output shape unchanged).
- Final remote-build job + check-current at this status revision is recorded in the lane report (not embedded here, so the revision stays the verified tree).

**Limits:**

- NOT_RUN: slice 3 offline gate (allowlist/queue enforcement regardless of governance mode in the online path), slice 4 sea-rs godspeed safe-mode entrypoint/counter check, pg0/Postgres store path (SQLite default exercised; journal/counter are backend-independent files).
- Shell POST authentication is the loopback + Host/Origin posture above (no Origin or exact same-shell Origin); a same-OS-user process can still queue intents — that is the documented single-operator boundary (home 0700/journal 0600), unchanged from the main server's local posture. Intents only execute later through the normal governed operator invoke path on a successful boot.
- Credential detection is key-name based (recursive); a secret value smuggled under an innocuous key name in a non-secret.put payload would journal — secret.put itself is always redacted by kind. Documented in outerSafeMode.ts.
- Cross-process counter increments (slice 4 godspeed vs WB) can lose an increment under a true race (whole-file rename); the counter is outer/diagnostic truth only (R5), never a gate.

**Next:**

- Coordinator: review and merge the lane when remote verification is fresh; slice 4 (sea-rs godspeed safe-mode check + counter shape) can proceed in parallel against the documented counter schema.
- Slice 3 (offline gate) remains the last #147 slice; nothing in this lane executes repairs offline unsupervised (R3).

**Evidence:**

- src/workbench/outerSafeMode.ts (journal/counter schemas + secret rule, replay drain, loopback diagnostics shell, allowlist)
- src/cli.ts (start() outer fallback on store-open/createRuntime failure; collectDoctorChecks shared with doctor)
- src/server.ts (replay after boot_ready/service publish; loopbackRefusal re-export)
- src/loopbackGuard.ts (guard moved verbatim, shared by server + shell)
- test/J-CAP-outer-safemode.test.ts (8 tests)
- local commits 8f04da2 (test) + 8c42b4b (feat) over 0268c14
