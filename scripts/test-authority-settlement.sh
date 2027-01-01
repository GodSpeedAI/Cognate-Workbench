#!/usr/bin/env bash
# Run the live authority and settlement suites (incl. the #221 criterion journeys: probe, S1, B2
# AC2/AC3 and the Lane C browser legs, which write .tmp/cge221-manifests/* run-evidence manifests)
# as a REQUIRED run: COGNATE_REQUIRE_SEA_STACK=1 turns any would-be skip into a failure
# (test/support/bwrapGate.ts), and this script additionally asserts ZERO skips, at least the expected number of passing tests per file,
# and that each suite's journey test is named in the output as passing. One `bun test` process per file (they share a PostgreSQL store
# and a real network namespace). Needs the binaries (scripts/setup-sea-stack.sh), COGNATE_BWRAP_TEST_ATTESTATION and COGNATE_POSTGRES_URL.
# J-CGE-293 also needs REALITYTRACE_DIGEST_BIN (setup-sea-stack.sh with SEA_STACK_NEED_DIGEST_RT=1).
set -uo pipefail
# file : minimum passing tests : the journey that must be reported as passing
suites=(
  "test/J-SEA-FORGE-AUTHORITY.test.ts:1:J-SEA-FORGE-AUTHORITY"
  "test/J-SW01-SETTLEMENT.test.ts:1:J-SW01-SETTLEMENT"
  "test/J-CELL-AUTHORITY.test.ts:2:J-CELL-AUTHORITY"
  "test/context-release.test.ts:4:context release"
  "test/J-EVIDENCE.test.ts:2:J-EVIDENCE"
  "test/J-CELL-CRASH.test.ts:1:J-CELL-CRASH"
  "test/J-SW02-PROOF-CONTRACT.test.ts:1:J-SW02-PROOF-CONTRACT"
  "test/J-CGE-verifier-settlement.test.ts:25:J-CGE-verifier-settlement (live)"
  "test/J-T6-trace-correlation.test.ts:8:#142 S7 (live)"
  "test/J-CGE-116-live-profile.test.ts:6:J-CGE-116-live-profile"
  "test/J-CGE-221-live-journey.test.ts:4:#221 S1 (live)"
  "test/J-CGE-221-missing-showing-scope.test.ts:2:#221 AC2 (live)"
  "test/E2E-cge221-journeys.test.ts:2:#221 Lane C (live, browser)"
  "test/J-CGE-293-settle-registers.test.ts:1:J-CGE-293 (live)"
)
export COGNATE_BWRAP_TESTS=1 COGNATE_REQUIRE_BWRAP=1 COGNATE_REQUIRE_SEA_STACK=1
mkdir -p .tmp/authority-settlement
status=0; total_pass=0; total_skip=0
for entry in "${suites[@]}"; do
  IFS=: read -r f min journey <<<"$entry"
  log=".tmp/authority-settlement/$(basename "$f").log"
  bun test --timeout 300000 "$f" 2>&1 | tee "$log"
  [ "${PIPESTATUS[0]}" -eq 0 ] || { echo "authority-settlement: $f FAILED" >&2; status=1; }
  skips="$(grep -c '^(skip)' "$log" || true)"
  passes="$(grep -E '^ *[0-9]+ pass' "$log" | head -1 | grep -oE '[0-9]+' | head -1)"
  echo "authority-settlement: $f -> pass=${passes:-0} skip=$skips"
  [ "$skips" -eq 0 ] || { echo "authority-settlement: $f skipped $skips test(s); a required run never skips" >&2; status=1; }
  [ "${passes:-0}" -ge "$min" ] || { echo "authority-settlement: $f passed ${passes:-0} test(s), expected at least $min" >&2; status=1; }
  grep -q "^(pass) $journey" "$log" || { echo "authority-settlement: $f did not report the $journey journey as passing" >&2; status=1; }
  total_pass=$((total_pass + ${passes:-0})); total_skip=$((total_skip + skips))
done
echo "authority-settlement: total pass=$total_pass skip=$total_skip status=$status"
exit "$status"
