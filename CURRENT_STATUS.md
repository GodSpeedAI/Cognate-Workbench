# Current status

**Status revision:** 82

**Stage:** T17 (#154): the real-bubblewrap containment lane runs green and its cross-process proof is repaired

**Summary:** Building the pinned patched bubblewrap launcher and its attestation and then running the required lane (just test-containment, COGNATE_REQUIRE_BWRAP=1) executed every containment proof with zero skips for the first time and exposed one real failure: the cross-process aggregate-ceiling proof relied on two short-lived in-flight executions outliving process B's boot, so B was admitted and the refusal was never exercised. The proof now reserves both slots through A's own store connection, asserts B is refused from the durable ledger, then releases and asserts B's work really runs. The lane is green: 39 passed, 0 skipped, 0 failed.

**Verified:**

- just setup-bubblewrap: built containers/bubblewrap v0.12.0 (source commit checked) and wrote .tmp/bubblewrap/attestation.json, exit 0
- just test-containment with the attestation and a reachable PostgreSQL: 39 pass, 0 skip, 0 fail, exit 0 (J-RLM-contained-port, -seccomp, -egress-bwrap, -server, J-RW-contained-workspace, J-RW-AGGREGATE-CONTAINMENT, E2E-contained-workspace, bwrapGate)
- bun test test/J-RW-AGGREGATE-CONTAINMENT.test.ts: 3 pass, 0 fail

**Limits:**

- The lane needs meson, ninja, libcap and unprivileged user namespaces; on a host without them it fails loudly (a skip is never success), which is the intended behaviour but makes the run host-specific.
- The change is in the proof; the aggregate containment ledger itself was not modified.

**Next:** T14 (#150) consumes the lane's verdict in the convergence final gate; T5/T10/T12 remain on Horizon.

**Evidence:** `test/J-RW-AGGREGATE-CONTAINMENT.test.ts`, `scripts/test-containment.sh`, `scripts/setup-bubblewrap.sh`
