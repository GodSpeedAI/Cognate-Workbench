# Current status

**Status revision:** 73

**Stage:** SEA-Forge #115 local gate passed; independent review pending

**Summary:** Egress aborts when the trusted lease ends or teardown begins, and disposal waits for pending descriptor adoption to close.

**Verified:** `bun run typecheck`; focused local egress, billing, guard, profile and seccomp tests; real bubblewrap 0.13.1 readiness and attachment-failure tests; the same two tests passed against the existing pinned 0.12.0 binary; one migrated containment repetition with the preattached FD; local proxy-bypass, redirect and interrupted-dispatch fixtures. The final normal server journey with direct transport passed with two concurrent contained descendants and one shared cap. `just test-containment` passed 39 tests with zero skips on the pinned 0.12.0 launcher; its log is `.tmp/containment-final.log`. The actual host FD cancellation test passed separately. After the final narrow descriptor-close hardening, pinned-launcher readiness, egress and proxy tests passed 13 tests / 47 assertions, and typecheck passed again.

**Limits:** Hosted pinned-launcher CI and live SEA-Forge receipt/settlement proof have not run on this draft. Four generated containment screenshots changed during the browser test and must not be staged. The full 39-test gate preceded that narrow close hardening; affected paths were rerun. The socketpair path requires loadable `libc.so.6` and fails closed on unsupported musl-only hosts. External providers must implement the documented FD protocol. The operator must attest the selected model's hard billable input/output bounds; those bounds are not independently verified against a live provider. Uncertain dispatches remain reserved pending evidence-based reconciliation.

**Carried limits from revision 67:** Runtime roots and `/usr/bin/prlimit` remain bound by path; the admission guard remains in-memory and bounded to 256 entries; there is no disk quota beyond the tmpfs cap, `subprocess:false` is refused, and RLIMIT_AS fails allocations. The plan HMAC changes across host restarts, and profile digests can vary across hosts with different runtime-root paths. The host recomputes the claimed SEA profile because SEA cannot verify it, and the typed decision still folds `ledger_entry ?? decision_id`. Escalations are refused rather than awaited; effectful child tools remain refused. The server's external authority composition has not been proved against a live SEA process. The run lease depends on AsyncLocalStorage propagation; an actor that can start runs as the parent's agent principal is inside the same trust domain. The prior assignment-handoff E2E had one unreproduced HTTP 404 in seven runs; hosted CI remains its gate.

**Next:** Obtain independent adversarial review, resolve its findings, and run any additional required checks before committing or integration.

**Evidence:** `src/capabilities/containedEgress.ts`, `src/capabilities/hostSocketPair.ts`, `src/experts/billing.ts`, `test/J-RLM-egress-bwrap.test.ts`, `test/J-RLM-contained-port-server.test.ts`, `test/containedEgress.test.ts`, `test/egressProxySetting.test.ts`, `docs/rlm-metered-egress.md`.
