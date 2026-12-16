#!/usr/bin/env bash
# wait-for-url.sh <url> [-- <cmd...>]
#
# Readiness gate for the display-only client (kerchunk-display-client.service):
# polls <url> until it answers 2xx/3xx, then execs <cmd...> if given, else
# exits 0. The unit runs it as ExecStartPre (no command), OUTSIDE cage: inside
# cage a stop hung 90 s, because cage waits on its child after SIGTERM and the
# waiting script is not a Wayland client that would notice. Keeps
# the wall from freezing on a "can't reach this page" screen when the backend
# (kiosk.local) is down, still booting, or not yet resolvable over mDNS.
#
# No timeout: waiting forever is the right behaviour for a passive display.
# Knob: KIOSK_WAIT_INTERVAL — seconds between probes (default 2), set in
# /etc/default/kerchunk-display.
set -euo pipefail

if [ $# -eq 0 ] || { [ $# -gt 1 ] && { [ "$2" != "--" ] || [ $# -lt 3 ]; }; }; then
  echo "usage: $0 <url> [-- <cmd...>]" >&2
  exit 2
fi

url="$1"
shift $(( $# > 1 ? 2 : 1 ))
interval="${KIOSK_WAIT_INTERVAL:-2}"
if ! [[ "$interval" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  echo "[wait-for-url] KIOSK_WAIT_INTERVAL='$interval' is not a number; using 2" >&2
  interval=2
fi

tries=0
# -f: HTTP >= 400 counts as not ready. No -L: a redirect already means "up".
until curl -fsS -o /dev/null --max-time 5 "$url" 2>/dev/null; do
  if [ $((tries % 30)) -eq 0 ]; then
    echo "[wait-for-url] waiting for $url" >&2
  fi
  tries=$((tries + 1))
  sleep "$interval"
done

echo "[wait-for-url] $url is up" >&2
[ $# -eq 0 ] || exec "$@"
