# Current status

**Status revision:** 81

**Stage:** T8 (#144) and T11 (#147) verified as already implemented; ADR-0014 provider-stop delivery landed

**Summary:** No new Workbench feature code was needed for T8 or T11: the governed RLM wrapper (src/capabilities/rlmGoverned.ts) already derives lineage, depth and Assignment scope from the registered assignment, refuses out-of-grant and effectful child tools, refuses unverified or uncontrolled egress, and refuses when the parent's remaining ceiling cannot cover the reservation; src/workbench/safeMode.ts already derives safe mode from durable facts with two failed boots suspending it and only the operator-only clear lifting it. Both are now witnessed by their own suites. The one code change is ADR-0014: the child-run witness no longer asserts an exact provider-cancel count, because delivery is at-least-once; it asserts the outcome (this child was stopped, no other child was touched).

**Verified:**

- bun test --timeout 60000 over the eight RLM suites (J-RLM-child-run, rlmAdmissionGuard, rlmEgressBilling, rlmRootBudget, J-RLM-contained-port, -server, -seccomp, -egress-bwrap): 57 pass, 0 fail, 12 skip, exit 0

- bun test --timeout 60000 over the seven Safe Mode and experts.restore suites (J-CAP-safe-boot, J-CAP-safe-control, J-CAP-safemode, J-EXPERTS-restore, -blocked, -safe-mode, workbench-shellsafety): 160 pass, 0 fail, exit 0

- bun test test/J-RLM-child-run.test.ts after the ADR-0014 assertion change: 15 pass, 0 fail


**Limits:**

- The 12 skips are the real-bubblewrap containment proofs (J-RLM-contained-port, J-RLM-egress, host-pathname socket, attachment failure); they need just setup-bubblewrap plus COGNATE_REQUIRE_BWRAP=1 via just test-containment, which was not run, so containment claims rest on the earlier T1a evidence

- T11's ticket text also requires godspeed doctor and an outer --safe-mode recovery shell that boots without DurableStore, server.sock or provider keys; neither exists, and this host's safe mode deliberately derives from the durable store, so it cannot boot when that store fails

- The full bun suite was not re-run in one pass this session


**Next:** T7 (#143) needs a Cognate protocol-connect envelope release and a re-vendor before Workbench can persist cursors; T9 (#145) has no escrow implementation because the earlier Gauntlet escalation was deliberately dropped; then T11's remaining godspeed doctor and outer safe-mode shell once the godspeed CLI exists.


**Evidence:**

- src/capabilities/rlmGoverned.ts

- src/workbench/safeMode.ts

- test/J-RLM-child-run.test.ts

- test/J-CAP-safemode.test.tsx

- test/J-EXPERTS-restore.test.ts
