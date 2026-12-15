#!/usr/bin/env bash
# The joined recursive proof (SEA-Forge#118 slice 2) as a REQUIRED run: real sea-forge-server + RealityTrace + DomainForge + real bubblewrap.
# COGNATE_REQUIRE_SEA_STACK=1 / COGNATE_REQUIRE_BWRAP=1 turn any would-be skip into a failure (test/support/bwrapGate.ts); this script also
# asserts zero skips, both tests passing by name, no local trace escape (J118_LEDGER_TRACE), and that the qualification evidence record was written.
set -uo pipefail
[ "${J118_LEDGER_TRACE:-}" != "off" ] || { echo "joined-proof: J118_LEDGER_TRACE=off is a local-only escape and is refused here" >&2; exit 1; }
[ "${JOINED_SERVICE_UID_MODE:-}" = sudo-nobody ] || { echo "joined-proof: a required run needs JOINED_SERVICE_UID_MODE=sudo-nobody (a distinct-uid server)" >&2; exit 1; }
export COGNATE_BWRAP_TESTS=1 COGNATE_REQUIRE_BWRAP=1 COGNATE_REQUIRE_SEA_STACK=1
mkdir -p .tmp/joined-proof; rm -f .tmp/joined-proof/joined-proof-*.json
f=test/J-JOINED-118-recursive-proof.test.ts; log=.tmp/joined-proof/run.log; status=0
bun test --timeout 600000 "$f" 2>&1 | tee "$log"
[ "${PIPESTATUS[0]}" -eq 0 ] || { echo "joined-proof: $f FAILED" >&2; status=1; }
skips="$(grep -c '^(skip)' "$log" || true)"
passes="$(grep -E '^ *[0-9]+ pass' "$log" | head -1 | grep -oE '[0-9]+' | head -1)"
echo "joined-proof: pass=${passes:-0} skip=$skips"
[ "$skips" -eq 0 ] || { echo "joined-proof: skipped $skips test(s); a required run never skips" >&2; status=1; }
[ "${passes:-0}" -ge 3 ] || { echo "joined-proof: expected at least 3 passing tests" >&2; status=1; }
for j in "J-JOINED-118: committed allow before spawn" "J-JOINED-118: the dedicated receipt relay refuses a server that shares its uid" "J-JOINED-118: a launch without the profile-bound allow"; do
  grep -q "^(pass) $j" "$log" || { echo "joined-proof: '$j' not reported as passing" >&2; status=1; }
done
ls .tmp/joined-proof/joined-proof-*.json >/dev/null 2>&1 || { echo "joined-proof: no qualification evidence record was written" >&2; status=1; }
exit "$status"
