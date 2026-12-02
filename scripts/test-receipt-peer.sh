#!/usr/bin/env bash
# Required distinct-UID transport gate. Run only on a disposable Linux CI runner.
# Supply SEA_FORGE_SERVER_BIN and SEA_FORGE_RECEIPT_BIN from the SAME reviewed
# integration commit, built with --locked. No system users or config are created.
set -euo pipefail
: "${SEA_FORGE_SERVER_BIN:?set the pinned SEA server binary}"
: "${SEA_FORGE_RECEIPT_BIN:?set the pinned SEA CLI binary containing receipt-relay}"
[[ "$SEA_FORGE_SERVER_BIN" = /* && -x "$SEA_FORGE_SERVER_BIN" && "$SEA_FORGE_RECEIPT_BIN" = /* && -x "$SEA_FORGE_RECEIPT_BIN" ]] || { echo 'receipt-peer: both binaries must be absolute and executable' >&2; exit 1; }
relay_help="$("$SEA_FORGE_RECEIPT_BIN" --help)"
[[ "$relay_help" == *receipt-relay* ]] || { echo 'receipt-peer: pinned CLI has no receipt-relay' >&2; exit 1; }
[[ "$(uname -s)" = Linux ]] || { echo 'receipt-peer: Linux required' >&2; exit 1; }
runner_uid="$(id -u)"; runner_gid="$(id -g)"; service_uid="$(id -u nobody)"
[[ "$runner_uid" != "$service_uid" && "$runner_gid" != 0 ]] || { echo 'receipt-peer: distinct UIDs and non-root runner group required' >&2; exit 1; }
sudo -n -u nobody -g "#$runner_gid" -- test -x "$SEA_FORGE_SERVER_BIN" || { echo 'receipt-peer: service cannot execute pinned server' >&2; exit 1; }
root="$(mktemp -d "${TMPDIR:-/tmp}/wb-receipt-peer.XXXXXXXX")"
server_job=''; server_pid=''
cleanup() {
  # The server may have started before the main loop observed its pid. Give
  # the wrapper a bounded chance to publish it, including on early signals.
  if [[ -n "$server_job" && ! "$server_pid" =~ ^[0-9]+$ ]]; then
    for _ in {1..20}; do
      if [[ -s "$root/server.log" ]]; then server_pid="$(sed -n '1p' "$root/server.log")"; fi
      [[ "$server_pid" =~ ^[0-9]+$ ]] && break
      kill -0 "$server_job" 2>/dev/null || break
      sleep .05
    done
  fi
  if [[ "$server_pid" =~ ^[0-9]+$ ]] && [[ "$(stat -c %u "/proc/$server_pid" 2>/dev/null || true)" = "$service_uid" ]]; then
    sudo -n -u nobody -- kill "$server_pid" 2>/dev/null || true
    for _ in {1..20}; do
      kill -0 "$server_pid" 2>/dev/null || break
      sleep .05
    done
    if [[ "$(stat -c %u "/proc/$server_pid" 2>/dev/null || true)" = "$service_uid" ]]; then
      sudo -n -u nobody -- kill -KILL "$server_pid" 2>/dev/null || true
    fi
  fi
  if [[ -n "$server_job" ]]; then
    kill "$server_job" 2>/dev/null || true
    for _ in {1..20}; do
      kill -0 "$server_job" 2>/dev/null || break
      sleep .05
    done
    kill -KILL "$server_job" 2>/dev/null || true
    wait "$server_job" 2>/dev/null || true
  fi
  sudo -n chown -R "$runner_uid:$runner_gid" "$root/cell" 2>/dev/null || true
  rm -rf -- "$root"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
chmod 0711 "$root"
mkdir "$root/cell"
# All fixture data is synthetic. Only this disposable child is handed to nobody.
ROOT="$root/cell" RUNNER_UID="$runner_uid" RUNNER_GID="$runner_gid" python3 - <<'PY'
import json, os
root = os.environ['ROOT']
with open(root + '/server.yaml', 'w') as f:
    json.dump({'root': root, 'socket_gid': int(os.environ['RUNNER_GID']), 'identity': {'bindings': [{'uid': int(os.environ['RUNNER_UID']), 'actor_id': 'cognate-service', 'roles': ['service']}]}}, f)
PY
sudo -n chown -R "$service_uid:$runner_gid" "$root/cell"
# The runner opens this synthetic log so it can read the child PID during cleanup.
# shellcheck disable=SC2024
sudo -n -u nobody -g "#$runner_gid" -- env -i PATH=/usr/bin:/bin SEA_FORGE_ROOT="$root/cell" SEA_FORGE_SOCKET="$root/cell/server.sock" sh -c 'echo $$; exec "$1"' sh "$SEA_FORGE_SERVER_BIN" >"$root/server.log" 2>&1 &
server_job=$!
for _ in {1..200}; do
  if [[ -s "$root/server.log" ]]; then server_pid="$(sed -n '1p' "$root/server.log")"; fi
  [[ -S "$root/cell/server.sock" ]] && break
  kill -0 "$server_job" 2>/dev/null || { echo 'receipt-peer: server exited before publishing socket' >&2; cat "$root/server.log" >&2; exit 1; }
  sleep .05
done
[[ -S "$root/cell/server.sock" && "$server_pid" =~ ^[0-9]+$ ]] || { echo 'receipt-peer: server socket did not appear' >&2; exit 1; }
export COGNATE_REQUIRE_RECEIPT_PEER=1 RECEIPT_TEST_SOCKET="$root/cell/server.sock" RECEIPT_TEST_SERVICE_UID="$service_uid"
bun test test/J-SEA-RECEIPT-PEER.test.ts
