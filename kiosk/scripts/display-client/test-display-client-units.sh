#!/usr/bin/env bash
# Static checks for the display-only client's units, defaults file and setup
# script. No root needed. Run: bash kiosk/scripts/display-client/test-display-client-units.sh
set -uo pipefail

KIOSK="$(cd "$(dirname "$0")/../.." && pwd)"
DISPLAY_UNIT="$KIOSK/systemd/kerchunk-display-client.service"
PARK_UNIT="$KIOSK/systemd/kerchunk-cursor-park-client.service"
DEFAULTS="$KIOSK/scripts/display-client/kerchunk-display.default"
SETUP="$KIOSK/scripts/setup-display-client.sh"
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
body() { grep -v '^\s*#' "$1" 2>/dev/null; }

for f in "$DISPLAY_UNIT" "$PARK_UNIT" "$DEFAULTS" "$SETUP"; do
  check "exists: ${f#"$KIOSK"/}" "[ -f '$f' ]"
done

check "units never reference the repo checkout" \
  "! body '$DISPLAY_UNIT' | grep -q /home/kiosk/kerchunk-kiosk && ! body '$PARK_UNIT' | grep -q /home/kiosk/kerchunk-kiosk && [ -s '$DISPLAY_UNIT' ]"
check "display unit no longer depends on the local backend" \
  "[ -s '$DISPLAY_UNIT' ] && ! body '$DISPLAY_UNIT' | grep -q 'kerchunk-kiosk.service'"
check "built-in default URL is kiosk.local" \
  "body '$DISPLAY_UNIT' | grep -qx 'Environment=KIOSK_URL=http://kiosk.local:8080/dashboard'"
check "knob file is optional (EnvironmentFile=-)" \
  "body '$DISPLAY_UNIT' | grep -qx 'EnvironmentFile=-/etc/default/kerchunk-display'"
ef_line="$(body "$DISPLAY_UNIT" | grep -n '^EnvironmentFile=' | cut -d: -f1)"
env_line="$(body "$DISPLAY_UNIT" | grep -n '^Environment=KIOSK_URL' | cut -d: -f1)"
check "EnvironmentFile comes after the built-in default (so it overrides)" \
  "[ -n '$ef_line' ] && [ -n '$env_line' ] && [ '${ef_line:-0}' -gt '${env_line:-0}' ]"
check "readiness gate runs as ExecStartPre, outside cage (stop must not hang)" \
  "body '$DISPLAY_UNIT' | grep -qx 'ExecStartPre=/usr/local/lib/kerchunk-display/wait-for-url.sh \${KIOSK_URL}'"
check "no start timeout while waiting for the backend" \
  "body '$DISPLAY_UNIT' | grep -qx 'TimeoutStartSec=infinity'"
check "cage launches chromium directly" \
  "body '$DISPLAY_UNIT' | grep -q '^ExecStart=/usr/bin/cage -- /snap/bin/chromium '"
check "chromium opens \${KIOSK_URL}" \
  "body '$DISPLAY_UNIT' | grep '^ExecStart=' | grep -q -- '--app=\${KIOSK_URL}'"
check "cursor park uses the installed script" \
  "body '$PARK_UNIT' | grep -qx 'ExecStart=/usr/local/lib/kerchunk-display/park-cursor.sh'"
check "cursor park is PartOf kerchunk-display.service" \
  "body '$PARK_UNIT' | grep -qx 'PartOf=kerchunk-display.service'"
check "defaults file sets KIOSK_WAIT_INTERVAL=2" \
  "body '$DEFAULTS' | grep -qx 'KIOSK_WAIT_INTERVAL=2'"
check "setup script parses" "bash -n '$SETUP' 2>/dev/null"
check "setup never clobbers an existing knob file" \
  "grep -q '\[ -e /etc/default/kerchunk-display \]' '$SETUP'"
check "setup never restarts services" \
  "[ -s '$SETUP' ] && ! body '$SETUP' | grep -v '^\\s*echo ' | grep -Eq 'systemctl (re)?start|enable --now'"

if command -v systemd-analyze >/dev/null && [ -f "$DISPLAY_UNIT" ]; then
  out="$(systemd-analyze verify "$DISPLAY_UNIT" "$PARK_UNIT" 2>&1 \
    | grep -v -e 'is not executable: No such file' -e 'Command .* is not executable' -e 'not found' )"
  check "systemd-analyze verify (ignoring not-yet-installed paths)" "[ -z \"\$out\" ]"
  [ -n "$out" ] && echo "$out"
fi

exit $fail
