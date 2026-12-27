#!/usr/bin/env bash
# A real upgrade from one release to a later one, with a team at work in the data (J-PKG-release-upgrade).
#
#   scripts/qualify-release-upgrade.sh <old.tar.gz> <new.tar.gz> <work-dir> [propose.json] [port]
#
# The old release sets up a team and settles a case. The new one, on the same data home, has to show both, settle
# another case for the same team, and offer what is new. <propose.json> is an `institution.propose` Invoke body for a
# team in which programs do and settle the work, with the facts `shelf` and `stock`.
set -euo pipefail
OLD="${1:?old archive}"; NEW="${2:?new archive}"; WORK_DIR="${3:?work dir}"; PORT="${5:-3300}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROPOSE="${4:-$HERE/qualify-release-upgrade.json}"
# shellcheck source=qualify-lib.sh
source "$HERE/qualify-lib.sh"
install_archive "$OLD" "$WORK_DIR"
# A run that fails must not leave a server behind: the next one would speak to it.
cleanup() {
  local f pid
  for f in "$WORK"/*.pid; do
    [ -f "$f" ] || continue; pid="$(cat "$f")"
    kill "$pid" 2>/dev/null || continue
    wait_exit "$pid" || kill -9 "$pid" 2>/dev/null || true
  done
  stop_pg0
}
trap cleanup EXIT
# /health may be answered by somebody else on this port.
begin() { start_server "$1" "$PORT"; sleep 1; kill -0 "$(pid_of "$1")" 2>/dev/null || { echo "FAIL: another program answers on port $PORT"; exit 1; }; TOKEN="$(boot_token "$PORT")"; }
field() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" | head -1; }
ask() { local out; out="$(rpc "$PORT" "$TOKEN" Invoke "$1")"; [ "$(tail -n 1 <<<"$out")" = 200 ] || { echo "FAIL: $2: $(head -c 400 <<<"$out")" >&2; return 1; }; sed '$d' <<<"$out"; }
open_case() { ask "{\"capability\":\"institution.open_case\",\"input\":{\"institutionId\":\"$TEAM\",\"facts\":{\"shelf\":\"$1\",\"stock\":1},\"text\":\"Look at shelf $1\"}}" "open case $1"; }
settled() { ask "{\"capability\":\"institution.read\",\"input\":{\"institutionId\":\"$TEAM\"}}" read | grep -o '"caseId":"[^"]*","revision":[0-9]*,"status":"done"' | wc -l | tr -d ' '; }

begin old
mkdir -p "$WORK/folder"; ask "{\"capability\":\"workspace.select\",\"input\":{\"path\":\"$WORK/folder\"}}" "choose a folder" >/dev/null
MADE="$(ask "$(cat "$PROPOSE")" propose)"; TEAM="$(field institutionId <<<"$MADE")"; DIGEST="$(field digest <<<"$MADE")"
ask "{\"capability\":\"institution.activate\",\"input\":{\"institutionId\":\"$TEAM\",\"expectedDigest\":\"$DIGEST\"}}" activate >/dev/null
open_case A >/dev/null; [ "$(settled)" = 1 ] || { echo "FAIL: the old release did not settle the case"; exit 1; }
stop_server old; echo "old release: a team is at work and one case is settled"

mkdir -p "$WORK/new"; tar -xzf "$NEW" -C "$WORK/new"; APP="$(ls -d "$WORK"/new/cognate-workbench-*)"; BIN="$APP/bin/cognate-workbench"; PG0="$APP/share/cognate-workbench/bin/pg0"
begin new
[ "$(settled)" = 1 ] || { echo "FAIL: the new release does not show the settled case"; exit 1; }
open_case B >/dev/null; [ "$(settled)" = 2 ] || { echo "FAIL: the team did not settle a case after the upgrade"; exit 1; }
for what in mandate.list change.list institution.attention cell.list; do ask "{\"capability\":\"$what\",\"input\":{}}" "$what" >/dev/null; done
stop_server new
begin again; [ "$(settled)" = 2 ] || { echo "FAIL: work was lost on restart"; exit 1; }; stop_server again
echo "PASS: the new release took over the team, its case and its work, and kept them over a restart (J-PKG-release-upgrade)"
