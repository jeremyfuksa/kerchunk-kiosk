#!/usr/bin/env bash
# setup-display-client.sh — turn an Ubuntu laptop into a DISPLAY-ONLY client
# for a Kerchunk backend running on another machine (part of #379).
#
# Installs (idempotent; safe to re-run):
#   - /usr/local/lib/kerchunk-display/{wait-for-url.sh,park-cursor.sh}
#   - /etc/systemd/system/kerchunk-display.service       (kerchunk-display-client.service)
#   - /etc/systemd/system/kerchunk-cursor-park.service   (kerchunk-cursor-park-client.service)
#   - /etc/default/kerchunk-display — the knob file (KIOSK_URL, KIOSK_WAIT_INTERVAL),
#     written only if absent so a tuned value is never clobbered
#   - lid ignored + sleep masked, internal panel off (video=eDP-1:d), display
#     manager disabled — same appliance posture as setup-kiosk-ubuntu.sh
#
# Does NOT install the backend, and does NOT start or restart anything: the
# operator decides when the screen blinks. Afterwards:
#   sudo systemctl restart kerchunk-display   (or reboot)
#
# Usage: sudo bash kiosk/scripts/setup-display-client.sh
set -euo pipefail

KIOSK_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LIB=/usr/local/lib/kerchunk-display

echo "[display-client] Packages (cage, wlrctl, curl, snap chromium)..."
sudo apt-get install -y cage wlrctl curl >/dev/null
snap list chromium >/dev/null 2>&1 || sudo snap install chromium

echo "[display-client] Runtime scripts -> $LIB"
sudo install -d -m 0755 "$LIB"
sudo install -m 0755 "$KIOSK_DIR/scripts/display-client/wait-for-url.sh" "$LIB/wait-for-url.sh"
sudo install -m 0755 "$KIOSK_DIR/scripts/park-cursor.sh" "$LIB/park-cursor.sh"

echo "[display-client] Knob file /etc/default/kerchunk-display"
if [ -e /etc/default/kerchunk-display ]; then
  echo "[display-client]   exists, leaving it alone"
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
sudo update-grub 2>&1 | tail -1

echo "[display-client] Disabling the display manager (cage owns seat0/tty1)..."
if [ -e /etc/systemd/system/display-manager.service ]; then
  dm="$(basename "$(readlink -f /etc/systemd/system/display-manager.service)")"
  # Only when actually enabled: a masked/static DM (already done) makes
  # `systemctl disable` print a page of noise on every re-run.
  if [ "$(systemctl is-enabled "$dm" 2>/dev/null || true)" = enabled ]; then
    sudo systemctl disable "$dm"
  fi
fi

echo "[display-client] Units..."
sudo install -m 0644 "$KIOSK_DIR/systemd/kerchunk-display-client.service" /etc/systemd/system/kerchunk-display.service
sudo install -m 0644 "$KIOSK_DIR/systemd/kerchunk-cursor-park-client.service" /etc/systemd/system/kerchunk-cursor-park.service
sudo systemctl daemon-reload
sudo systemctl enable kerchunk-display.service kerchunk-cursor-park.service

echo "[display-client] Done. Apply with: sudo systemctl restart kerchunk-display (or reboot)."
echo "[display-client] Page shown: edit KIOSK_URL in /etc/default/kerchunk-display."
