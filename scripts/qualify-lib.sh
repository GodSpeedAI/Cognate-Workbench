# Shared helpers for the installed-archive qualification scripts. Source this file; do not run it.
#
#   install_archive <archive.tar.gz> <work-dir>   fresh install + disposable HOME and XDG data home
#   start_server <label> <port>                   launch, wait for /health, record PID in $WORK/<label>.pid
#   stop_server <label>                           SIGTERM, wait for exit (fails if it does not exit)
#   kill_server <label>                           SIGKILL (abnormal termination), wait for exit
#   boot_token <port>                             the boot's `wbs1.` browser session bearer
#   rpc <port> <token> <method> <json>            Connect JSON call; prints body then HTTP status
#   setting <port> <token>                        the current sendBehavior value (empty if unset)
#   await_setting <port> <token> <expected>       poll until the projection shows the expected value
#   sha256_of <file>                              portable SHA-256 hex digest
#   db_name                                       the bundled pg0 instance this data home recorded (empty if none)
#   pg0_pid [name]                                PID of a running bundled instance (empty if none)
#   stop_pg0 [name]                               stop the bundled instance this home recorded (no-op if none)
#   expect_refusal <label> <port> <grep-pattern>  run the server; it must refuse with the pattern in its log
set -euo pipefail
# A failing command must name itself: a bare non-zero exit gives no clue on the runner that failed.
set -E
trap 'echo "FAIL: ${BASH_SOURCE[0]##*/} line $LINENO exited $?" >&2' ERR

install_archive() {
  local archive="$1" work="$2"
  rm -rf "$work"
  mkdir -p "$work/home/.local/share" "$work/install"
  tar -xzf "$archive" -C "$work/install"
  WORK="$work"
  APP="$(ls -d "$work"/install/cognate-workbench-*)"
  BIN="$APP/bin/cognate-workbench"
  PG0="$APP/share/cognate-workbench/bin/pg0"
  export HOME="$work/home"
  export XDG_DATA_HOME="$work/home/.local/share"
  unset COGNATE_WORKBENCH_HOME COGNATE_HARNESS_HOME
  # The data home where the app's own resolver puts it (src/resources.ts): Application Support on macOS, XDG elsewhere.
  if [ "$(uname -s)" = Darwin ]; then
    DATA_HOME="$HOME/Library/Application Support/CognateWorkbench"
  else
    DATA_HOME="$XDG_DATA_HOME/cognate-workbench"
  fi
}

pid_of() { cat "$WORK/$1.pid"; }

# Portable SHA-256 of a file (GNU sha256sum on Linux, shasum on macOS).
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

start_server() {
  local label="$1" port="$2"
  PORT="$port" "$BIN" start > "$WORK/server-$label.log" 2>&1 < /dev/null &
  echo $! > "$WORK/$label.pid"
  for _ in $(seq 1 240); do
    if curl -fsS "http://127.0.0.1:$port/health" >/dev/null 2>&1; then return 0; fi
    if ! kill -0 "$(pid_of "$label")" 2>/dev/null; then break; fi
    sleep 1
  done
  echo "FAIL: server $label did not become healthy"; tail -40 "$WORK/server-$label.log"
  tail -20 "$DATA_HOME/logs/pg0.log" 2>/dev/null || true
  return 1
}

wait_exit() {
  local pid="$1"
  for _ in $(seq 1 60); do
    if ! kill -0 "$pid" 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}

stop_server() {
  local pid; pid="$(pid_of "$1")"
  kill -TERM "$pid" 2>/dev/null || true
  wait_exit "$pid" || { echo "FAIL: server $1 did not exit on SIGTERM"; kill -KILL "$pid" 2>/dev/null || true; return 1; }
}

kill_server() {
  local pid; pid="$(pid_of "$1")"
  kill -KILL "$pid"
  wait_exit "$pid" || { echo "FAIL: server $1 survived SIGKILL"; return 1; }
}

# Runs the server with the given environment and expects it to refuse for the reason in the pattern: either it exits
# non-zero, or it opens no database and serves only its diagnostics page (the outer safe mode), which is then stopped.
expect_refusal() {
  local label="$1" port="$2" pattern="$3" code=0 log="$WORK/server-$1.log" how=""
  PORT="$port" "$BIN" start > "$log" 2>&1 < /dev/null &
  echo $! > "$WORK/$label.pid"
  for _ in $(seq 1 240); do
    if ! kill -0 "$(pid_of "$label")" 2>/dev/null; then how="exit"; break; fi
    if grep -q "outer safe mode: diagnostics" "$log"; then how="diagnostics page only"; break; fi
    if grep -q "\] listening on " "$log"; then echo "FAIL: $label started; it must be refused"; stop_server "$label"; return 1; fi
    sleep 1
  done
  case "$how" in
    exit)
      wait "$(pid_of "$label")" || code=$?
      if [ "$code" -eq 0 ]; then echo "FAIL: $label ended without an error; it must be refused"; tail -20 "$log"; return 1; fi ;;
    diagnostics*) pattern="start failed (.*$pattern"; stop_server "$label" ;;
    *) echo "FAIL: $label neither started nor refused"; tail -20 "$log"; stop_server "$label"; return 1 ;;
  esac
  if ! grep -q -- "$pattern" "$log"; then echo "FAIL: $label refused, but not with '$pattern'"; tail -20 "$log"; return 1; fi
  echo "refused: $label ($how): $(grep -m1 -- "$pattern" "$log" | cut -c1-200)"
}

boot_token() {
  curl -fsS "http://127.0.0.1:$1/app.js" | grep -oE '"wbs1\.[^"]+"' | head -1 | tr -d '"'
}

rpc() {
  local port="$1" token="$2" method="$3" body="$4"
  curl -s -w '\n%{http_code}' -X POST -H 'content-type: application/json' \
    -H "authorization: Bearer $token" "http://127.0.0.1:$port/cognate.v1.RuntimeService/$method" -d "$body"
}

setting() {
  rpc "$1" "$2" ReadProjection '{"name":"settings"}' | sed '$d' | grep -oE '"sendBehavior" *: *"[a-z]+"' | head -1 | sed -E 's/.*: *"([a-z]+)"/\1/' || true
}

# The projection folds a write in shortly after the write is accepted, so read with a bounded poll.
await_setting() {
  local port="$1" token="$2" expected="$3" value=""
  for _ in $(seq 1 30); do
    value="$(setting "$port" "$token")"
    if [ "$value" = "$expected" ]; then echo "$value"; return 0; fi
    sleep 1
  done
  echo "$value"; return 1
}

# The bundled PostgreSQL, when a journey opted in to it (COGNATE_PG0_OPT_IN=1); the default is SQLite and has no record.
db_name() {
  [ -f "$DATA_HOME/database/bundled.json" ] || return 0
  sed -n 's/.*"name": *"\([^"]*\)".*/\1/p' "$DATA_HOME/database/bundled.json" 2>/dev/null | head -1
}

pg0_pid() {
  local name="${1:-$(db_name)}"
  [ -n "$name" ] || return 0
  "$PG0" info --name "$name" 2>/dev/null | awk '/PID:/ {print $2; exit}' || true
}

stop_pg0() {
  local name="${1:-$(db_name)}"
  [ -n "$name" ] || return 0
  "$PG0" stop --name "$name" >/dev/null 2>&1 || true
}
