# Current status

**Status revision:** 74

**Stage:** RLM root egress budget hardening

**Summary:** Bind separately admitted descendant operations to a host-derived Assignment root and enforce root and invocation budgets atomically.

**Verified:**

- Previous head: bun run typecheck passed after final changes
- Focused local accounting, protocol, proxy, admission, profile and seccomp suites passed; local bubblewrap 0.13.1 readiness and attachment-failure proof passed 2 tests / 12 assertions
- One migrated containment repetition with preattached FD passed; its full required gate was not run
- An earlier two-child server journey passed before the direct transport and final bounds; it must be rerun
- Pinned bubblewrap 0.12.0 readiness and attachment-failure proof passed 2 tests / 12 assertions using the existing local attested binary
- just test-containment with pinned attested bubblewrap 0.12.0: 39 pass, 0 skips, status 0; saved .tmp/containment-final.log
- Final composed normal server journey with direct transport: two concurrent contained descendants shared one reservation and exactly one request reached the localhost fake model
- Actual host FD attachment cancellation closed its socket inode before any workload launch: 1 pass / 4 assertions
- Previous head: After descriptor-close hardening: pinned 0.12.0 readiness, egress and proxy tests 13 pass / 0 fail / 47 assertions; actual attachment-cancellation test 1 pass / 4 assertions; bun run typecheck passed
- A distinct-operation concurrent root-spend regression failed before the change and passes after it; governed root and child run admissions bind to the same root.
- Focused root/billing/guard tests passed 23 tests, 63 assertions; contained egress tests passed 9 tests, 29 assertions in a scoped unrestricted runner.

**Limits:**

- No real SEA-Forge receipt or settlement proof was run
- External providers must implement the FD protocol
- Operator-attested billable input/output maxima are required and are not independently verified against a live provider
- Uncertain dispatches remain reserved pending evidence-based reconciliation
- Hosted pinned-launcher CI and independent adversarial review have not run
- The browser E2E modified four generated screenshots; they are not part of the change and must not be staged
- The full 39-test containment gate preceded the final narrow descriptor-close hardening; its affected paths were rerun with focused tests
- The preattached socketpair currently requires loadable libc.so.6; musl-only hosts without it fail closed
- Existing egress rows without a root binding block new egress until explicitly reconciled or migrated; legacy ordinary billing rows remain supported.
- Scoped typecheck remains blocked by four missing gpt-tokenizer module declarations in the reused dependency installation; full typecheck and full verification were not run on this head.
- The first committed root reservation freezes provider-policy request and byte caps in the same billing CAS; the monetary cap derives from the root Assignment snapshot.

**Next:**

- Review the root lineage and root accounting diff, restore a complete dependency installation, and run typecheck plus the full required gate before integration.


**Evidence:**

- src/capabilities/containedEgress.ts
- src/capabilities/hostSocketPair.ts
- src/experts/billing.ts
- test/J-RLM-egress-bwrap.test.ts
- test/J-RLM-contained-port-server.test.ts
- test/containedEgress.test.ts
- test/egressProxySetting.test.ts
- docs/rlm-metered-egress.md
- test/rlmRootBudget.test.ts
- test/rlmEgressBilling.test.ts
