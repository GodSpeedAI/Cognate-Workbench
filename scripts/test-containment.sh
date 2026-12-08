#!/usr/bin/env bash
# Run every real-bubblewrap test file as a REQUIRED run: COGNATE_REQUIRE_BWRAP=1 turns any would-be skip into a failure (test/support/bwrapGate.ts),
# and this script additionally refuses a run that printed a `(skip)` line or ran no test in a file. One `bun test` process per file, as the files
# share a PostgreSQL store and a real network namespace. Needs COGNATE_BWRAP_TEST_ATTESTATION (see scripts/setup-bubblewrap.sh) and COGNATE_POSTGRES_URL.
set -uo pipefail
files=(
  test/J-RLM-contained-port.test.ts
  test/J-RLM-contained-port-seccomp.test.ts
  test/J-RLM-egress-bwrap.test.ts
  test/J-RLM-contained-port-server.test.ts
  test/J-RW-contained-workspace.test.ts
  test/J-RW-AGGREGATE-CONTAINMENT.test.ts
  test/E2E-contained-workspace.test.ts
  test/bwrapGate.test.ts
  # SLP: the producer-authority gate must be armed where containment actually runs.
  test/SLP-containment-conformance.test.ts
)
export COGNATE_BWRAP_TESTS=1 COGNATE_REQUIRE_BWRAP=1
mkdir -p .tmp/containment
status=0; total_pass=0
for f in "${files[@]}"; do
  log=".tmp/containment/$(basename "$f").log"
  bun test --timeout 120000 "$f" 2>&1 | tee "$log"
  [ "${PIPESTATUS[0]}" -eq 0 ] || { echo "containment: $f FAILED" >&2; status=1; }
  skips="$(grep -c '^(skip)' "$log" || true)"
  passes="$(grep -E '^ *[0-9]+ pass' "$log" | head -1 | grep -oE '[0-9]+' | head -1)"
  echo "containment: $f -> pass=${passes:-0} skip=$skips"
  [ "$skips" -eq 0 ] || { echo "containment: $f skipped $skips test(s); a required run never skips" >&2; status=1; }
  [ "${passes:-0}" -ge 1 ] || { echo "containment: $f ran no passing test" >&2; status=1; }
  total_pass=$((total_pass + ${passes:-0}))
done
echo "containment: total pass=$total_pass status=$status"
exit "$status"
