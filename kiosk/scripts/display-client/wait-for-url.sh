#!/usr/bin/env bash
# wait-for-url.sh <url> -- <cmd...>
#
# Readiness gate for the display-only client (kerchunk-display-client.service):
# polls <url> until it answers 2xx/3xx, then execs <cmd...> (Chromium). Keeps
# the wall from freezing on a "can't reach this page" screen when the backend
# (kiosk.local) is down, still booting, or not yet resolvable over mDNS.
#
# No timeout: waiting forever is the right behaviour for a passive display.
# Knob: KIOSK_WAIT_INTERVAL — seconds between probes (default 2), set in
# /etc/default/kerchunk-display.
set -euo pipefail

if [ $# -lt 3 ] || [ "$2" != "--" ]; then
  echo "usage: $0 <url> -- <cmd...>" >&2
  exit 2
fi

url="$1"
shift 2
interval="${KIOSK_WAIT_INTERVAL:-2}"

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
exec "$@"
