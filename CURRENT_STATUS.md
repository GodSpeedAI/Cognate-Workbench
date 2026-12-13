# Current status

**Status revision:** 122

**Stage:** SEA-Forge#147 slice 1: WB inner safe-mode production boot wiring (lane cwb-147, not pushed)

**Summary:** Slice 1 of #147 landed in lane cwb-147 (branch ticket/147-wb-safemode-boot, local commits c135874 test + e62fa81 feat over 33c131a, not pushed/merged). Production wiring was dead: src/server.ts constructed SafeModeController with [] extensionIds and never called boot()/bootReady() (tests only), so the two-failed-boots quarantine could never fire live. Now extensionIds derive from actually-registered bundles at boot (coordinator ruling R6): the workbench projection's `bundle/` rows (the reducer's registration registry) minus uninstalled bundles (capabilityRuntime's bundleFor rule). SafeModeController.boot(store, tenant, ids) at the former construction site reads the exclusion first, then records the attempt; bootReady() is awaited immediately after Bun.serve listens (warn-only if the evidence write fails — the attempt stays folded, so the failure direction is quarantine, never silently-ready). safeMode.ts is untouched: fold threshold, operator-only clear, and banner/status surfaces keep their exact semantics. No outer-shell, journal, offline-gate, or godspeed work (slices 2-4).

**Verified:**

- Baseline attributed before changes at 33c131a: test/J-CASE-ASSIGNMENT-handoff.test.ts 2 pass / 1 fail; identical 2 pass / 1 fail after this lane (same H1..H7 reconciliation-timeout leg) — pre-existing, not attributable to #147.
- TDD: the new production-boot test in test/J-CAP-safe-boot.test.ts failed at base for the expected reason (workbench.safemode.status safe:false after two crashed production boots), then passed after wiring. Two crashed startServer boots (occupied listen port, so the attempt records but readiness never does) fold to safe:true reason:failed-boots; attempted events carry extensionSetHash([capability.bundle.safe-mode-crash]) with zero boot_ready for that hash; bundle activation is refused /safe.mode/ with 0 mounts; operator clear restores status and activation mounts once.
- Local: tsc clean; test/J-CAP-safe-boot.test.ts 2 pass / 0 fail (19 expects); affected batch J-CAP-safemode + J-CAP-safe-control + boot-app-cleanup + boundary-sfwp + native-select-guard + J-EXPERTS-restore-safe-mode + ui-bundle-detail 20 pass / 0 fail (2807 expects); smoke (workbench-contract/workbench-glob/skill-bundle) 73 pass / 0 fail.
- Final remote rb job + check-current at this status revision is recorded in the lane report (not embedded here, so the revision stays the verified tree).

**Limits:**

- NOT_RUN: outer safe-mode shell, audit journal and offline gate (#147 slices 2-3) and the sea-rs godspeed safe-mode check (slice 4) — later slices, untouched here. NOT_RUN: pg0/Postgres store path; the derivation reads the same workbench projection on either backend, but only the SQLite-default path was exercised.
- A boot_ready evidence-write failure is warn-only by design (server stays listening, attempt remains folded toward quarantine); covered by code path inspection, not a fault-injection leg.

**Next:**

- Coordinator: review and merge the lane; slice 2 (WB outer shell + journal) is the next #147 slice.
- Slice 2 keeps the store-fold inner truth separate from the file crash-counter outer truth (R5); slice 1's boot_attempted/boot_ready events are the inner truth it builds beside, not on.

**Evidence:**

- src/server.ts (bootExtensionIds derivation from workbench projection bundle/ rows minus uninstalled; SafeModeController.boot at the former direct-construction site; bootReady awaited after Bun.serve)
- test/J-CAP-safe-boot.test.ts (production two-crash quarantine test via startServer/bootApp)
- local commits c135874 (test) + e62fa81 (feat) over 33c131a
