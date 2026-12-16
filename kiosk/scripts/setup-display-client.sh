#!/usr/bin/env bash
# setup-display-client.sh — turn an Ubuntu laptop into a DISPLAY-ONLY client
# for a Kerchunk backend running on another machine (part of #379).
#
# Installs (idempotent; safe to re-run):
#   - /usr/local/lib/kerchunk-display/{shell_server.py,shell/,park-cursor.sh}
#   - /etc/systemd/system/kerchunk-display-shell.service (link probe + link-down page)
#   - /etc/systemd/system/kerchunk-display.service       (kerchunk-display-client.service)
#   - /etc/systemd/system/kerchunk-cursor-park.service   (kerchunk-cursor-park-client.service)
#   - /etc/default/kerchunk-display — the knob file (KIOSK_URL, KIOSK_PROBE_INTERVAL,
#     KIOSK_DOWN_AFTER, KIOSK_SHELL_PORT), written only if absent so a tuned
#     value is never clobbered
#   - removes the old readiness gate (wait-for-url.sh, KIOSK_WAIT_INTERVAL=)
#   - lid ignored + sleep masked, internal panel off (video=eDP-1:d), display
#     manager disabled — same appliance posture as setup-kiosk-ubuntu.sh
#
# Does NOT install the backend, and does NOT start or restart anything: the
# operator decides when the screen blinks. Afterwards:
#   first install: reboot; re-run: sudo systemctl restart kerchunk-display
#
# Usage: sudo bash kiosk/scripts/setup-display-client.sh
set -euo pipefail

KIOSK_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LIB=/usr/local/lib/kerchunk-display

# The units hardcode User=kiosk and XDG_RUNTIME_DIR=/run/user/1000.
if [ "$(id -u kiosk 2>/dev/null || true)" != 1000 ]; then
  echo "[display-client] needs a 'kiosk' user with uid 1000 (the units assume it); aborting" >&2
  exit 1
fi

echo "[display-client] Packages (cage, wlrctl, curl, python3, snap chromium)..."
sudo apt-get install -y cage wlrctl curl python3 >/dev/null
snap list chromium >/dev/null 2>&1 || sudo snap install chromium

echo "[display-client] Runtime scripts -> $LIB"
sudo install -d -m 0755 "$LIB"
sudo install -m 0644 "$KIOSK_DIR/scripts/display-client/shell_server.py" "$LIB/shell_server.py"
# Replace the page wholesale so a file dropped from the repo doesn't linger.
sudo rm -rf "$LIB/shell"
sudo cp -r "$KIOSK_DIR/scripts/display-client/shell" "$LIB/shell"
sudo chmod -R u=rwX,go=rX "$LIB/shell"
# The readiness gate this replaced (the shell now shows the waiting state).
sudo rm -f "$LIB/wait-for-url.sh"
sudo install -m 0755 "$KIOSK_DIR/scripts/park-cursor.sh" "$LIB/park-cursor.sh"

echo "[display-client] Knob file /etc/default/kerchunk-display"
if [ -e /etc/default/kerchunk-display ]; then
  echo "[display-client]   exists, leaving it alone (dropping only the obsolete KIOSK_WAIT_INTERVAL=)"
  sudo sed -i '/^KIOSK_WAIT_INTERVAL=/d' /etc/default/kerchunk-display
else
  sudo install -m 0644 "$KIOSK_DIR/scripts/display-client/kerchunk-display.default" /etc/default/kerchunk-display
fi

echo "[display-client] Lid + sleep policy: ignore the lid, never sleep..."
sudo mkdir -p /etc/systemd/logind.conf.d
sudo tee /etc/systemd/logind.conf.d/kerchunk-kiosk.conf >/dev/null <<'EOF'
# Kerchunk display: the laptop runs closed-lid with HDMI out, 24/7.
[Login]
HandleLidSwitch=ignore
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
IdleAction=ignore
EOF
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null

echo "[display-client] Kernel cmdline: internal panel off, no console blanking..."
sudo mkdir -p /etc/default/grub.d
sudo tee /etc/default/grub.d/kerchunk-kiosk.cfg >/dev/null <<'EOF'
GRUB_CMDLINE_LINUX_DEFAULT="$GRUB_CMDLINE_LINUX_DEFAULT video=eDP-1:d consoleblank=0"
EOF
if command -v update-grub >/dev/null; then
  sudo update-grub 2>&1 | tail -1
else
  echo "[display-client]   no update-grub here; set video=eDP-1:d consoleblank=0 on the kernel cmdline by hand"
fi

echo "[display-client] Disabling the display manager (cage owns seat0/tty1)..."
if [ -e /etc/systemd/system/display-manager.service ]; then
  dm="$(basename "$(readlink -f /etc/systemd/system/display-manager.service)")"
  # Only when actually enabled: a masked/static DM (already done) makes
  # `systemctl disable` print a page of noise on every re-run.
  if [ "$(systemctl is-enabled "$dm" 2>/dev/null || true)" = enabled ]; then
    sudo systemctl disable "$dm"
  fi
fi

echo "[display-client] Moving a locked login keyring aside (it would pop an unlock dialog over the wall)..."
# Same as setup-kiosk-ubuntu.sh: under cage the dialog takes the whole screen
# and a closed-lid laptop has no keyboard. Backed up, never deleted.
KIOSK_HOME="$(getent passwd kiosk | cut -d: -f6)"
if [ -f "$KIOSK_HOME/.local/share/keyrings/login.keyring" ]; then
  sudo -u kiosk mkdir -p "$KIOSK_HOME/keyrings-pre-kiosk-backup"
  sudo -u kiosk mv "$KIOSK_HOME/.local/share/keyrings/login.keyring" \
    "$KIOSK_HOME/keyrings-pre-kiosk-backup/login.keyring.$(date +%s)"
fi

echo "[display-client] Units..."
sudo install -m 0644 "$KIOSK_DIR/systemd/kerchunk-display-shell.service" /etc/systemd/system/kerchunk-display-shell.service
sudo install -m 0644 "$KIOSK_DIR/systemd/kerchunk-display-client.service" /etc/systemd/system/kerchunk-display.service
sudo install -m 0644 "$KIOSK_DIR/systemd/kerchunk-cursor-park-client.service" /etc/systemd/system/kerchunk-cursor-park.service
sudo systemctl daemon-reload
sudo systemctl enable kerchunk-display-shell.service kerchunk-display.service kerchunk-cursor-park.service

echo "[display-client] Done. First install: reboot. Re-run: sudo systemctl restart kerchunk-display-shell (the display follows)."
echo "[display-client] Page shown and timings: edit /etc/default/kerchunk-display."
