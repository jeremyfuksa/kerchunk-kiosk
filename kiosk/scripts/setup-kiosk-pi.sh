#!/usr/bin/env bash
#
# Provision THIS Raspberry Pi (Debian 13 / RPi OS, Pi 4) as a Kerchunk backend.
#
# Headless by default (#375): the Pi runs the radios, the API, the web pages and
# the scanner's audio (3.5 mm jack). It draws no wall: open /dashboard from any
# browser on the LAN, or run the display-only client on the TV
# (setup-display-client.sh). No compositor or browser is installed.
#
#   ./scripts/setup-kiosk-pi.sh                 # headless backend (default)
#   ./scripts/setup-kiosk-pi.sh --with-display  # also drive a local HDMI wall
#                                               # (cage + chromium, the old setup)
#
# Notes:
#   - installs a SYSTEM Node at /usr/bin/node (NodeSource, >=24) so the systemd
#     service does not depend on a per-user mise/nvm install;
#   - installs shairport-sync for AirPlay but disables its own service: the
#     backend runs it as a child that shares the scanner's sound card. AirPlay
#     stays off until config.airplay.enabled is turned on.
#
# Run as a user with sudo, from the repo. Idempotent where practical.
#
set -euo pipefail

WITH_DISPLAY=0
for arg in "$@"; do
  case "$arg" in
    --with-display) WITH_DISPLAY=1 ;;
    --headless) WITH_DISPLAY=0 ;;
    -h|--help) sed -n '2,22p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "[setup] unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # the kiosk/ dir
INSTALL_DIR=/opt/kerchunk-kiosk
STATE_DIR=/var/lib/kerchunk-kiosk
# Audio sink: the `kerchunk` ALSA device defined in systemd/asound.conf.pi
# (installed to /etc/asound.conf). On this Pi it routes to the 3.5mm headphone
# jack — the connected HDMI display reported no audio sink (empty EDID/ELD) and
# its speakers sounded bad. Volume and mute: the admin drives the card's only
# control, PCM, found by mixerControl "auto" (#376). mixerCard is seeded by name
# because card indices can swap with the HDMI cards across boots.
AUDIO_SINK="kerchunk"

echo "[setup] Installing packages ($([ "$WITH_DISPLAY" -eq 1 ] && echo "with local display" || echo headless))..."
sudo apt-get update
# multimon-ng: the weather helper's SAME decoder (#374).
# shairport-sync: the AirPlay receiver, spawned by the backend (src/backend/airplay.ts).
# curl: also shairport-sync's play/stop hooks back into the backend.
# rsync: the install step below, and deploy.sh.
# iw: turns Wi-Fi power save off on the live link (the network watchdog, below).
sudo apt-get install -y rtl-sdr multimon-ng alsa-utils curl ca-certificates shairport-sync rsync iw \
  cmake pkg-config libfftw3-dev nlohmann-json3-dev libasound2-dev librtlsdr-dev
if [ "$WITH_DISPLAY" -eq 1 ]; then
  # wlrctl: warps cage's compositor cursor into the corner (the display unit's
  # ExecStartPost) — cage 0.2.0 has no flag to hide the pointer.
  sudo apt-get install -y cage chromium wlrctl
fi

echo "[setup] Disabling shairport-sync's own service (the backend runs it on the shared card)..."
# The package enables a system receiver. It would hold the exclusive sound card
# against the scanner and announce a second "AirPlay" receiver beside ours.
sudo systemctl disable --now shairport-sync.service 2>/dev/null || true

echo "[setup] Ensuring a SYSTEM Node >=24 at /usr/bin/node (NodeSource)..."
# The systemd unit runs ExecStart=/usr/bin/node, which must exist independent of
# any per-user node manager (mise/nvm). Node >=24: the history store imports
# node:sqlite (built in, but only Node >=22.5, unflagged on 24). Install only if
# /usr/bin/node is missing or too old — check /usr/bin/node, not `command -v node`.
need_node=1
if [ -x /usr/bin/node ] && [ "$(/usr/bin/node -p 'process.versions.node.split(".")[0]')" -ge 24 ]; then
  need_node=0
fi
if [ "$need_node" -eq 1 ]; then
  # Avoid piping a remote script straight into a root shell. Fetch it, verify a
  # pinned SHA-256, then run it without -E (don't leak this shell's env into root).
  # Update NODESOURCE_SHA256 when bumping the Node major; get it from the file you
  # intend to trust: `curl -fsSL https://deb.nodesource.com/setup_24.x | sha256sum`.
  NODESOURCE_SHA256="${NODESOURCE_SHA256:-}"
  tmp_ns="$(mktemp)"
  curl -fsSL https://deb.nodesource.com/setup_24.x -o "$tmp_ns"
  if [ -n "$NODESOURCE_SHA256" ]; then
    echo "${NODESOURCE_SHA256}  ${tmp_ns}" | sha256sum -c - || { echo "[setup] NodeSource setup script failed checksum verification" >&2; exit 1; }
  else
    echo "[setup] WARNING: NODESOURCE_SHA256 not pinned; running the NodeSource setup script unverified." >&2
    echo "[setup] Set NODESOURCE_SHA256=<sha> to enforce, or install Debian's own nodejs (>=24) instead." >&2
  fi
  sudo bash "$tmp_ns"
  rm -f "$tmp_ns"
  sudo apt-get install -y nodejs
fi
echo "[setup] system node: $(/usr/bin/node --version)"

echo "[setup] Blacklisting the DVB kernel module (frees the dongle for rtl_fm)..."
echo 'blacklist dvb_usb_rtl28xxu' | sudo tee /etc/modprobe.d/blacklist-rtl.conf >/dev/null

echo "[setup] Installing RTL-SDR udev rule (plugdev access, no root needed)..."
sudo tee /etc/udev/rules.d/20-rtlsdr.rules >/dev/null <<'RULE'
SUBSYSTEM=="usb", ATTRS{idVendor}=="0bda", ATTRS{idProduct}=="2838", GROUP="plugdev", MODE="0660"
SUBSYSTEM=="usb", ATTRS{idVendor}=="0bda", ATTRS{idProduct}=="2832", GROUP="plugdev", MODE="0660"
RULE
sudo udevadm control --reload-rules

echo "[setup] Creating the kerchunk service user..."
if ! id kerchunk >/dev/null 2>&1; then
  sudo useradd --system --create-home --shell /usr/sbin/nologin kerchunk
fi
# No `input` group: it grants read of ALL /dev/input/* (keyboards/mice) — a
# keyboard-sniffing risk for a service user. cage gets input via seatd/logind,
# and the dashboard is output-only, so the kiosk does not need it.
# video: vcgencmd get_throttled (/dev/vcio_gencmd) for System health's throttle
# and under-voltage flags (#377), and the local display. render is only for the
# local display (cage + chromium run as kerchunk).
sudo usermod -aG audio,plugdev,video kerchunk
if [ "$WITH_DISPLAY" -eq 1 ]; then
  sudo usermod -aG render kerchunk
fi

echo "[setup] Building the app (using whatever node is on PATH for the build)..."
# Now also compiles kerchunk-dsp (cmake, native/) — the packages above are its
# build deps (same apt names as Ubuntu; this is Debian-based).
( cd "$REPO_DIR" && npm ci && npm run build )

echo "[setup] Installing to $INSTALL_DIR..."
sudo mkdir -p "$INSTALL_DIR"
# rsync, as deploy.sh does, not cp: rsync writes each file to a temp name and
# renames it into place. cp overwrites in place, which fails with "Text file
# busy" on kerchunk-dsp when setup is re-run while the backend is running.
# --delete drops files a previous build left behind.
sudo rsync -a --delete "$REPO_DIR/dist/" "$INSTALL_DIR/dist/"
sudo rsync -a --delete "$REPO_DIR/node_modules/" "$INSTALL_DIR/node_modules/"
sudo cp "$REPO_DIR/package.json" "$INSTALL_DIR/package.json"
sudo chown -R kerchunk:kerchunk "$INSTALL_DIR"

echo "[setup] Preparing state dir $STATE_DIR..."
sudo mkdir -p "$STATE_DIR"
# Seed config only if absent, so reboots/re-runs keep the operator's channels.
if [ ! -f "$STATE_DIR/config.json" ]; then
  echo "[setup] Seeding default config (audio sink $AUDIO_SINK, NOAA test channel)..."
  sudo tee "$STATE_DIR/config.json" >/dev/null <<JSON
{
  "version": 1,
  "scan": { "sampleRate": 12000, "squelchLevel": 1800, "gain": "auto", "dwellMs": 1500 },
  "thermal": { "tripC": 75, "recoverC": 68 },
  "audio": { "sink": "$AUDIO_SINK", "volume": 70, "muted": false, "mixerCard": "Headphones" },
  "channels": [
    { "id": "noaa", "freq": 162550000, "alphaTag": "NOAA WX", "mode": "nfm", "enabled": true }
  ]
}
JSON
fi
sudo chown -R kerchunk:kerchunk "$STATE_DIR"

echo "[setup] Installing ALSA config (defines the '$AUDIO_SINK' sink)..."
sudo cp "$REPO_DIR/systemd/asound.conf.pi" /etc/asound.conf

echo "[setup] Tuning VM for zram swap on this low-RAM Pi..."
sudo cp "$REPO_DIR/systemd/99-kerchunk-zram.conf" /etc/sysctl.d/99-kerchunk-zram.conf
sudo sysctl --system >/dev/null 2>&1 || true

echo "[setup] Keeping the journal across reboots (capped at 500M)..."
sudo install -d /etc/systemd/journald.conf.d /var/log/journal
sudo cp "$REPO_DIR/systemd/journald-kerchunk.conf" /etc/systemd/journald.conf.d/kerchunk.conf
sudo systemctl restart systemd-journald
sudo journalctl --flush   # move the /run journal to /var/log/journal now, not at next boot

echo "[setup] Wi-Fi power save off + network watchdog..."
# The onboard Wi-Fi (brcmfmac) once stopped passing traffic for 14 h while
# NetworkManager still showed it connected. Power save is a known trigger. The
# watchdog pings the gateway every minute: 3 misses reconnect wlan0, 6 reload the
# driver, 15 reboot. Harmless on Ethernet: the gateway answers and it does nothing.
sudo install -d /etc/NetworkManager/conf.d
sudo cp "$REPO_DIR/systemd/nm-wifi-powersave-off.conf" /etc/NetworkManager/conf.d/20-wifi-powersave-off.conf
sudo install -m 0755 "$REPO_DIR/scripts/net-watchdog.sh" /usr/local/sbin/kerchunk-net-watchdog
sudo cp "$REPO_DIR/systemd/kerchunk-net-watchdog.service" "$REPO_DIR/systemd/kerchunk-net-watchdog.timer" /etc/systemd/system/
# Applies now without dropping the link; the NetworkManager setting covers reboots.
sudo /usr/sbin/iw dev wlan0 set power_save off 2>/dev/null || true

echo "[setup] Disabling appliance-useless services (kiosk needs no Bluetooth / removable-media mgmt)..."
sudo systemctl disable --now bluetooth.service 2>/dev/null || true
sudo systemctl disable --now udisks2.service 2>/dev/null || true

echo "[setup] Allowing kerchunk to reboot and power off (the admin's power buttons)..."
# Exactly `systemctl reboot` and `systemctl poweroff`, nothing else (#378).
# Validate before installing: a broken file in sudoers.d can lock sudo out.
tmp_sudoers="$(mktemp)"
cp "$REPO_DIR/systemd/sudoers-kerchunk-power" "$tmp_sudoers"
sudo visudo -cf "$tmp_sudoers" >/dev/null
sudo install -m 0440 -o root -g root "$tmp_sudoers" /etc/sudoers.d/kerchunk-power
rm -f "$tmp_sudoers"

echo "[setup] Installing the backend unit..."
sudo cp "$REPO_DIR/systemd/kerchunk-kiosk.service" /etc/systemd/system/kerchunk-kiosk.service

if [ "$WITH_DISPLAY" -eq 1 ]; then
  echo "[setup] Installing the blank cursor theme (best-effort) + corner-park script..."
  # The display unit sets XCURSOR_THEME=blank / XCURSOR_PATH=/usr/share/icons as a
  # best-effort hide. On cage 0.2.0 this did not actually hide the pointer, so the
  # active mitigation is park-cursor.sh (ExecStartPost) shoving the cursor into the
  # corner via wlrctl. -a preserves the theme's cursor-name symlinks.
  sudo rm -rf /usr/share/icons/blank
  sudo cp -a "$REPO_DIR/kiosk-assets/blank-cursor" /usr/share/icons/blank
  # park-cursor.sh lives under the /opt install at the path the cursor-park unit's
  # ExecStart expects (deploy.sh only syncs dist/node_modules, so install the
  # script here explicitly).
  sudo mkdir -p "$INSTALL_DIR/scripts"
  sudo cp "$REPO_DIR/scripts/park-cursor.sh" "$INSTALL_DIR/scripts/park-cursor.sh"
  sudo chmod +x "$INSTALL_DIR/scripts/park-cursor.sh"

  echo "[setup] Installing the display units (Pi-hardened: seatd, memory caps, no cursor)..."
  sudo cp "$REPO_DIR/systemd/kerchunk-display-pi.service" /etc/systemd/system/kerchunk-display.service
  sudo cp "$REPO_DIR/systemd/kerchunk-cursor-park.service" /etc/systemd/system/kerchunk-cursor-park.service
fi

sudo systemctl daemon-reload
# restart, not enable --now: on a re-run the backend is already up, and
# enable --now would leave it running the old build.
sudo systemctl enable kerchunk-kiosk.service
sudo systemctl restart kerchunk-kiosk.service
sudo systemctl enable --now kerchunk-net-watchdog.timer
if [ "$WITH_DISPLAY" -eq 1 ]; then
  # Enable the local display only if a screen is attached; safe to enable anyway.
  sudo systemctl enable --now kerchunk-display.service || true
  # Park the cursor off-screen after the display is up (oneshot; non-fatal).
  sudo systemctl enable --now kerchunk-cursor-park.service || true
else
  # A Pi set up --with-display before: switch its wall off rather than leave
  # chromium running beside a headless backend. The unit files stay; re-run
  # with --with-display to bring it back.
  sudo systemctl disable --now kerchunk-display.service kerchunk-cursor-park.service 2>/dev/null || true
fi

ip="$(hostname -I | awk '{print $1}')"
echo "[setup] Done. Admin: http://$ip:8080/admin   Wall: http://$ip:8080/dashboard"
echo "[setup] If the dongle was plugged in before blacklisting, reboot once."
