#!/usr/bin/env bash
# Tests for wait-for-url.sh. No hardware, no root: spins up a throwaway
# python http.server on loopback. Run: bash kiosk/scripts/display-client/test-wait-for-url.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SUT="$HERE/wait-for-url.sh"
TMP="$(mktemp -d)"
PORT=$(( 20000 + RANDOM % 20000 ))
URL="http://127.0.0.1:$PORT"
SERVER_PID=
fail=0

cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
  jobs -p | xargs -r kill 2>/dev/null
  rm -rf "$TMP"
}
trap cleanup EXIT

pass() { echo "PASS $1"; }
flunk() { echo "FAIL $1"; fail=1; }

start_server() {
  mkdir -p "$TMP/www" && echo ok > "$TMP/www/index.html"
  python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$TMP/www" >/dev/null 2>&1 &
  SERVER_PID=$!
}

# 1. usage error without the "--" separator
if KIOSK_WAIT_INTERVAL=1 timeout 3 "$SUT" "$URL/" echo hi >/dev/null 2>&1; then
  flunk "rejects missing -- separator"
else
  pass "rejects missing -- separator"
fi

# 2. waits (no launch) while nothing listens, then launches once the server is up
KIOSK_WAIT_INTERVAL=1 "$SUT" "$URL/" -- sh -c "echo LAUNCHED > '$TMP/launched'" >"$TMP/log1" 2>&1 &
sleep 2.5
if [ -e "$TMP/launched" ]; then flunk "does not launch while down"; else pass "does not launch while down"; fi
grep -q "waiting for $URL/" "$TMP/log1" && pass "logs waiting" || flunk "logs waiting"
start_server
for _ in $(seq 1 20); do [ -e "$TMP/launched" ] && break; sleep 0.25; done
if [ -e "$TMP/launched" ]; then pass "launches once up"; else flunk "launches once up"; fi
grep -q "$URL/ is up" "$TMP/log1" && pass "logs up" || flunk "logs up"

# 3. a 404 is not ready: never launches
KIOSK_WAIT_INTERVAL=1 "$SUT" "$URL/missing" -- sh -c "echo X > '$TMP/launched404'" >/dev/null 2>&1 &
sleep 3
if [ -e "$TMP/launched404" ]; then flunk "404 is not ready"; else pass "404 is not ready"; fi

# 4. exec passes the command's arguments through untouched
out="$(KIOSK_WAIT_INTERVAL=1 "$SUT" "$URL/" -- printf '%s|' a 'b c' 2>/dev/null)"
[ "$out" = "a|b c|" ] && pass "passes args through" || flunk "passes args through (got '$out')"

# 5. without a command (ExecStartPre form): exits 0 once up
KIOSK_WAIT_INTERVAL=1 timeout 5 "$SUT" "$URL/" >/dev/null 2>&1
rc=$?
[ "$rc" -eq 0 ] && pass "no command: exits 0 once up" || flunk "no command: exits 0 once up (rc=$rc)"

# 6. a non-numeric interval falls back to 2 s instead of crash-looping
#    (against a closed port, so the sleep actually runs; 124 = still waiting at timeout)
KIOSK_WAIT_INTERVAL=abc timeout 3 "$SUT" "http://127.0.0.1:1/" -- true >/dev/null 2>&1
rc=$?
[ "$rc" -eq 124 ] && pass "bad interval falls back" || flunk "bad interval falls back (rc=$rc, want 124)"

exit $fail
