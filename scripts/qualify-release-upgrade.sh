#!/usr/bin/env bash
# A real upgrade from one release to a later one, with a team, standing duty, settled case, and
# nondefault setting preserved across upgrade and restart (J-PKG-release-upgrade, REL-2).
#
#   scripts/qualify-release-upgrade.sh <old.tar.gz> <new.tar.gz> <work-dir> [propose.json] [port]
#
# The old release persists a nondefault setting (`sendBehavior=steer`), a workspace, an active team,
# an active standing duty, and an identifiable settled case A. The new release, on the same data home,
# has to preserve all four by exact ID/value, settle a new case B for the same team, offer the new
# capabilities, and preserve everything again across a restart. <propose.json> is an
# `institution.propose` Invoke body for a team in which programs do and settle the work, with the
# facts `shelf` and `stock`, policy `Keep the shelves full`, and role `Manager`.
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
json_field() { python3 -c 'import json,sys; d=json.load(sys.stdin); d=d.get("output", d); v=d.get(sys.argv[1]); assert v not in (None, ""), f"missing field {sys.argv[1]} in {d}"; print(v)' "$1"; }
ask() { local out; out="$(rpc "$PORT" "$TOKEN" Invoke "$1")"; [ "$(tail -n 1 <<<"$out")" = 200 ] || { echo "FAIL: $2: $(head -c 400 <<<"$out")" >&2; return 1; }; sed '$d' <<<"$out"; }
open_case() { ask "{\"capability\":\"institution.open_case\",\"input\":{\"institutionId\":\"$TEAM\",\"facts\":{\"shelf\":\"$1\",\"stock\":1},\"text\":\"Look at shelf $1\"}}" "open case $1"; }
check_team_and_cases() {
  local label="$1" expected_count="$2"; shift 2
  ask "{\"capability\":\"institution.read\",\"input\":{\"institutionId\":\"$TEAM\"}}" "read team ($label)" | python3 -c '
import json, sys
label, team_id, expected_count, *case_ids = sys.argv[1:]
d = json.load(sys.stdin)
d = d.get("output", d)
inst = d.get("institution") or d
status = inst.get("status")
assert inst.get("institutionId", team_id) == team_id, f"{label}: institutionId mismatch: {inst}"
assert status == "active", f"{label}: expected team {team_id} active, got {status!r}"
cases = {c.get("caseId"): c.get("status") for c in d.get("cases", [])}
done = [cid for cid, st in cases.items() if st == "done"]
for cid in case_ids:
    assert cases.get(cid) == "done", f"{label}: expected case {cid} done, got {cases.get(cid)!r} (all: {cases})"
assert len(done) == int(expected_count), f"{label}: expected {expected_count} done cases, got {len(done)} ({cases})"
' "$label" "$TEAM" "$expected_count" "$@"
}
check_duty() {
  local label="$1"
  ask '{"capability":"mandate.list","input":{}}' "list mandates ($label)" | python3 -c '
import json, sys
label, duty_id, team_id, title = sys.argv[1:]
d = json.load(sys.stdin)
d = d.get("output", d)
matches = [m for m in d.get("mandates", []) if m.get("mandateId") == duty_id]
assert len(matches) == 1, f"{label}: expected standing duty {duty_id}, found {len(matches)}"
m = matches[0]
m_status = m.get("status")
m_inst = m.get("institutionId")
assert m_status == "active", f"{label}: expected duty {duty_id} active, got {m_status!r}"
assert m_inst == team_id, f"{label}: duty institutionId mismatch: {m_inst!r} != {team_id!r}"
actual_title = (m.get("terms") or {}).get("title")
assert actual_title == title, f"{label}: duty title mismatch: {actual_title!r} != {title!r}"
' "$label" "$DUTY" "$TEAM" "$DUTY_TITLE"
}
await_workspace() {
  local ws_id="$1"
  for _ in $(seq 1 30); do
    if rpc "$PORT" "$TOKEN" ReadProjection '{"name":"workspaces"}' | sed '$d' | grep -q "\"$ws_id\""; then return 0; fi
    sleep 1
  done
  echo "FAIL: workspace $ws_id did not appear in projection" >&2
  return 1
}

DUTY_TITLE="Upgrade shelf watch"
EXPIRES_AT="$(python3 -c 'from datetime import datetime, timedelta, timezone; print((datetime.now(timezone.utc) + timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%SZ"))')"

begin old
# 1. Nondefault setting.
ask '{"capability":"settings.changeSendBehavior","input":{"sendBehavior":"steer"}}' "set nondefault sendBehavior" >/dev/null
[ "$(await_setting "$PORT" "$TOKEN" steer)" = steer ] || { echo "FAIL: old release did not persist sendBehavior=steer"; exit 1; }

# 2. Workspace and active team.
mkdir -p "$WORK/folder"
WORKSPACE_ID="$(ask "{\"capability\":\"workspace.select\",\"input\":{\"path\":\"$WORK/folder\"}}" "choose a folder" | json_field workspaceId)"
await_workspace "$WORKSPACE_ID"
MADE="$(ask "$(cat "$PROPOSE")" propose)"
TEAM="$(json_field institutionId <<<"$MADE")"
DIGEST="$(json_field digest <<<"$MADE")"
ask "{\"capability\":\"institution.activate\",\"input\":{\"institutionId\":\"$TEAM\",\"expectedDigest\":\"$DIGEST\"}}" activate >/dev/null

# 3. Standing duty (passes intervene/endWhen/evidence; older releases that predate evidence ignore unknown fields).
DUTY_PROPOSE="$(python3 -c '
import json, sys
team_id, title, ws_id, expires_at = sys.argv[1:]
print(json.dumps({
    "capability": "mandate.propose",
    "input": {
        "institutionId": team_id,
        "title": title,
        "direction": "Watch shelves during release upgrade",
        "serves": {"kind": "policy", "name": "Keep the shelves full"},
        "owner": "Manager",
        "watches": [{"kind": "event", "source": "upgrade-test", "type": "ping", "when": None}],
        "doneWhen": ["Shelf checked"],
        "facts": {"stock": 1},
        "workspaceId": ws_id,
        "limits": {"open": 1, "perDay": 10, "tokens": 100000, "payment": 0},
        "intervene": "risk = high",
        "endWhen": "settled >= 100",
        "evidence": "evidence_recorded = true",
        "expiresAt": expires_at,
    },
}))
' "$TEAM" "$DUTY_TITLE" "$WORKSPACE_ID" "$EXPIRES_AT")"
DUTY_MADE="$(ask "$DUTY_PROPOSE" "propose standing duty")"
DUTY="$(json_field mandateId <<<"$DUTY_MADE")"
DUTY_DIGEST="$(json_field digest <<<"$DUTY_MADE")"
ask "{\"capability\":\"mandate.activate\",\"input\":{\"mandateId\":\"$DUTY\",\"expectedDigest\":\"$DUTY_DIGEST\"}}" "activate standing duty" >/dev/null
check_duty old

# 4. Identifiable settled case A.
CASE_A="$(open_case A | json_field caseId)"
check_team_and_cases old 1 "$CASE_A"
stop_server old
echo "old release: persisted sendBehavior=steer, team=$TEAM, duty=$DUTY, settled case=$CASE_A"

# Upgrade binary on the same data home.
mkdir -p "$WORK/new"; tar -xzf "$NEW" -C "$WORK/new"; APP="$(ls -d "$WORK"/new/cognate-workbench-*)"; BIN="$APP/bin/cognate-workbench"; PG0="$APP/share/cognate-workbench/bin/pg0"
begin new
[ "$(await_setting "$PORT" "$TOKEN" steer)" = steer ] || { echo "FAIL: new release lost sendBehavior=steer"; exit 1; }
check_duty new
check_team_and_cases new 1 "$CASE_A"
CASE_B="$(open_case B | json_field caseId)"
check_team_and_cases new 2 "$CASE_A" "$CASE_B"
for what in mandate.list change.list institution.attention cell.list; do ask "{\"capability\":\"$what\",\"input\":{}}" "$what" >/dev/null; done
stop_server new

# Restart on the upgraded release and confirm all IDs and values persist.
begin again
[ "$(await_setting "$PORT" "$TOKEN" steer)" = steer ] || { echo "FAIL: sendBehavior=steer lost on restart"; exit 1; }
check_duty again
check_team_and_cases again 2 "$CASE_A" "$CASE_B"
stop_server again
echo "PASS: upgrade preserved setting=steer, team=$TEAM, duty=$DUTY, cases=$CASE_A,$CASE_B across upgrade and restart (J-PKG-release-upgrade, REL-2)"
