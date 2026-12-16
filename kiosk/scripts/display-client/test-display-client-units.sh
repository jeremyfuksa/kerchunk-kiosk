#!/usr/bin/env bash
# Static checks for the display-only client's units, defaults file and setup
# script. No root needed. Run: bash kiosk/scripts/display-client/test-display-client-units.sh
set -uo pipefail

KIOSK="$(cd "$(dirname "$0")/../.." && pwd)"
DISPLAY_UNIT="$KIOSK/systemd/kerchunk-display-client.service"
SHELL_UNIT="$KIOSK/systemd/kerchunk-display-shell.service"
PARK_UNIT="$KIOSK/systemd/kerchunk-cursor-park-client.service"
DEFAULTS="$KIOSK/scripts/display-client/kerchunk-display.default"
SETUP="$KIOSK/scripts/setup-display-client.sh"
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
body() { grep -v '^\s*#' "$1" 2>/dev/null; }

for f in "$DISPLAY_UNIT" "$SHELL_UNIT" "$PARK_UNIT" "$DEFAULTS" "$SETUP" \
         "$KIOSK/scripts/display-client/shell_server.py" "$KIOSK/scripts/display-client/shell/index.html"; do
  check "exists: ${f#"$KIOSK"/}" "[ -f '$f' ]"
done

check "units never reference /home" \
  "! body '$DISPLAY_UNIT' | grep -v '^Environment=HOME=' | grep -q /home/ && ! body '$SHELL_UNIT' | grep -q /home/ && ! body '$PARK_UNIT' | grep -q /home/ && [ -s '$DISPLAY_UNIT' ]"
check "display unit no longer depends on the local backend" \
  "[ -s '$DISPLAY_UNIT' ] && ! body '$DISPLAY_UNIT' | grep -q 'kerchunk-kiosk.service'"

# The shell sidecar: probes KIOSK_URL, serves the page on loopback.
check "shell runs as kiosk" "body '$SHELL_UNIT' | grep -qx 'User=kiosk'"
check "shell restarts always" "body '$SHELL_UNIT' | grep -qx 'Restart=always'"
check "shell signals ready once bound (Type=notify)" "body '$SHELL_UNIT' | grep -qx 'Type=notify'"
check "shell runs the installed server" \
  "body '$SHELL_UNIT' | grep -qx 'ExecStart=/usr/bin/python3 /usr/local/lib/kerchunk-display/shell_server.py'"
for kv in KIOSK_URL=http://kiosk.local:8080/dashboard KIOSK_PROBE_INTERVAL=5 KIOSK_DOWN_AFTER=15 KIOSK_SHELL_PORT=8090 \
          KIOSK_SETTLE_AFTER=600 KIOSK_SETTLED_LIGHT=72 KIOSK_SETTLED_MOVE=60; do
  check "shell default $kv" "body '$SHELL_UNIT' | grep -qx 'Environment=$kv'"
done
for u in "$SHELL_UNIT" "$DISPLAY_UNIT"; do
  n="${u##*/}"
  check "$n: knob file is optional (EnvironmentFile=-)" \
    "body '$u' | grep -qx 'EnvironmentFile=-/etc/default/kerchunk-display'"
  ef_line="$(body "$u" | grep -n '^EnvironmentFile=' | cut -d: -f1)"
  env_line="$(body "$u" | grep -n '^Environment=KIOSK_' | tail -1 | cut -d: -f1)"
  check "$n: EnvironmentFile comes after the built-in defaults (so it overrides)" \
    "[ -n '$ef_line' ] && [ -n '$env_line' ] && [ '${ef_line:-0}' -gt '${env_line:-0}' ]"
done

# The display: Chromium opens the shell, which frames the dashboard.
check "display requires the shell" "body '$DISPLAY_UNIT' | grep -qx 'Requires=kerchunk-display-shell.service'"
check "display starts after the shell" "body '$DISPLAY_UNIT' | grep -q '^After=.*kerchunk-display-shell.service'"
check "display default port matches" "body '$DISPLAY_UNIT' | grep -qx 'Environment=KIOSK_SHELL_PORT=8090'"
check "the old readiness gate is gone" \
  "! body '$DISPLAY_UNIT' | grep -Eq 'ExecStartPre|wait-for-url|TimeoutStartSec=infinity' && [ ! -e '$KIOSK/scripts/display-client/wait-for-url.sh' ]"
check "cage launches chromium directly" \
  "body '$DISPLAY_UNIT' | grep -q '^ExecStart=/usr/bin/cage -- /snap/bin/chromium '"
check "chromium opens the loopback shell" \
  "body '$DISPLAY_UNIT' | grep '^ExecStart=' | grep -q -- '--app=http://127.0.0.1:\${KIOSK_SHELL_PORT}/'"
check "cursor park uses the installed script" \
  "body '$PARK_UNIT' | grep -qx 'ExecStart=/usr/local/lib/kerchunk-display/park-cursor.sh'"
check "cursor park is PartOf kerchunk-display.service" \
  "body '$PARK_UNIT' | grep -qx 'PartOf=kerchunk-display.service'"

check "defaults file no longer sets KIOSK_WAIT_INTERVAL" "! grep -q KIOSK_WAIT_INTERVAL '$DEFAULTS'"
for kv in KIOSK_PROBE_INTERVAL=5 KIOSK_DOWN_AFTER=15 KIOSK_SHELL_PORT=8090 \
          KIOSK_SETTLE_AFTER=600 KIOSK_SETTLED_LIGHT=72 KIOSK_SETTLED_MOVE=60; do
  check "defaults file documents #$kv" "grep -qx '#$kv' '$DEFAULTS'"
done

check "setup script parses" "bash -n '$SETUP' 2>/dev/null"
check "setup never clobbers an existing knob file" \
  "grep -q '\[ -e /etc/default/kerchunk-display \]' '$SETUP'"
check "setup removes the installed gate script" \
  "body '$SETUP' | grep -q 'rm -f \"\$LIB/wait-for-url.sh\"'"
check "setup deletes only the obsolete KIOSK_WAIT_INTERVAL= line" \
  "body '$SETUP' | grep -qF \"sed -i '/^KIOSK_WAIT_INTERVAL=/d' /etc/default/kerchunk-display\""
check "setup installs the shell server and page" \
  "body '$SETUP' | grep -q 'shell_server.py' && body '$SETUP' | grep -q '\$LIB/shell'"
check "setup enables the shell" "body '$SETUP' | grep '^sudo systemctl enable' | grep -q kerchunk-display-shell.service"
check "setup never restarts services" \
  "[ -s '$SETUP' ] && ! body '$SETUP' | grep -v '^\\s*echo ' | grep -Eq 'systemctl (re)?start|enable --now'"

if command -v systemd-analyze >/dev/null && [ -f "$DISPLAY_UNIT" ]; then
  out="$(systemd-analyze verify "$DISPLAY_UNIT" "$SHELL_UNIT" "$PARK_UNIT" 2>&1 \
    | grep -v -e 'is not executable: No such file' -e 'Command .* is not executable' -e 'not found' \
    | grep -e 'kerchunk-' )"  # only our units: CI runners warn about their own (xfs_scrub, walinuxagent)
  check "systemd-analyze verify (ignoring not-yet-installed paths)" "[ -z \"\$out\" ]"
  [ -n "$out" ] && echo "$out"
fi

exit $fail
