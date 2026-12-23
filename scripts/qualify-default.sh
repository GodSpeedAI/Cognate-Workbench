#!/usr/bin/env bash
# The installation people get: no database option set, so the state is in SQLite in the data home.
#
#   scripts/qualify-default.sh <archive.tar.gz> <work-dir> [port]
#
# A write survives a clean restart, a killed server, a second installation and the removal of the first. While a
# server runs, a second one is refused on the same data home. PostgreSQL is never started.
ARCHIVE="${1:?usage: qualify-default.sh <archive.tar.gz> <work-dir> [port]}"
WORK_DIR="${2:?usage: qualify-default.sh <archive.tar.gz> <work-dir> [port]}"
PORT="${3:-3300}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=qualify-lib.sh
source "$HERE/qualify-lib.sh"
unset COGNATE_PG0_OPT_IN COGNATE_POSTGRES_URL
install_archive "$ARCHIVE" "$WORK_DIR"
DB="$DATA_HOME/workbench.sqlite"
RUNNING=""
trap '[ -z "$RUNNING" ] || kill -KILL "$(pid_of "$RUNNING")" 2>/dev/null || true' EXIT

launch() { RUNNING="$1"; start_server "$1" "$PORT"; TOKEN="$(boot_token "$PORT")"; }
write() {
  local code
  code="$(rpc "$PORT" "$TOKEN" Invoke "{\"capability\":\"settings.changeSendBehavior\",\"input\":{\"sendBehavior\":\"$1\"}}" | tail -n 1)"
  [ "$code" = 200 ] || { echo "FAIL: write answered $code"; exit 1; }
  holds "$1" "after the write"
}
holds() { [ "$(await_setting "$PORT" "$TOKEN" "$1")" = "$1" ] || { echo "FAIL: '$1' is not there $2"; exit 1; }; }

launch first
[ -f "$DB" ] || { echo "FAIL: no $DB"; exit 1; }
write steer
expect_refusal second-server "$((PORT + 1))" "is using data home"
holds steer "after a second server was refused"
stop_server first

launch restarted
holds steer "after a clean restart"
write queue
kill_server restarted
launch recovered
grep -q "recovering from an interrupted owner" "$WORK/server-recovered.log" || { echo "FAIL: the killed server was not noticed"; exit 1; }
holds queue "after the server was killed"
stop_server recovered
echo "one installation: the state survived a clean restart and a killed server"

FIRST="$APP"
mkdir -p "$WORK/install-b"
tar -xzf "$ARCHIVE" -C "$WORK/install-b"
APP="$(ls -d "$WORK"/install-b/cognate-workbench-*)"
BIN="$APP/bin/cognate-workbench"
launch other-installation
holds queue "in a second installation"
stop_server other-installation
rm -rf "$FIRST"
[ -f "$DB" ] || { echo "FAIL: removing an installation removed the data"; exit 1; }
launch after-removal
holds queue "after the first installation was removed"
stop_server after-removal
RUNNING=""
[ ! -e "$DATA_HOME/database/bundled.json" ] || { echo "FAIL: PostgreSQL was set up without being asked for"; exit 1; }
echo "PASS: the default installation keeps its state (J-PKG-default)"
