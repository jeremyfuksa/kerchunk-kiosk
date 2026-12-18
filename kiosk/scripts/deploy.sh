#!/usr/bin/env bash
#
# Deploy the current origin/main to a Kerchunk Pi backend (#372). The MacBook
# appliance deploys on-machine instead: see docs/DEPLOY.md and CLAUDE.md.
#
# Run from the dev Mac (same LAN as the Pi) or on the Pi itself. SSHes in,
# resets the Pi's repo clone to origin/main, builds, installs to
# /opt/kerchunk-kiosk, and restarts the systemd units. Idempotent: it
# hard-resets the Pi clone every run.
#
# Target: KERCHUNK_PI_HOST. Default admin@kiosk.local (mDNS, so a DHCP address
# change doesn't break it), or admin@localhost when run on the Pi (hostname
# `kiosk`). The Pi's own key may log in only from localhost, so on the Pi
# kiosk.local would be refused. Override, e.g.
#   KERCHUNK_PI_HOST=admin@192.168.1.128 ./kiosk/scripts/deploy.sh
#
set -euo pipefail

if [ "$(hostname -s)" = kiosk ]; then default_host=admin@localhost; else default_host=admin@kiosk.local; fi
PI_HOST="${KERCHUNK_PI_HOST:-$default_host}"
PI_REPO="${KERCHUNK_PI_REPO:-/home/admin/kerchunk-kiosk}"
INSTALL_DIR=/opt/kerchunk-kiosk

echo "[deploy] target: $PI_HOST  repo: $PI_REPO"

# Preflight: fail fast (and clearly) if the Pi is unreachable, rather than
# hanging on the real SSH session below. -n: don't read stdin. Without it, a
# script fed to bash on stdin (`... | bash`) lost the rest of itself to this
# ssh, and the deploy stopped silently after the first line.
if ! ssh -n -o BatchMode=yes -o ConnectTimeout=5 "$PI_HOST" true 2>/dev/null; then
  echo "[deploy] ERROR: cannot reach $PI_HOST over SSH. Is the Pi on and on the LAN?" >&2
  exit 1
fi

# All remote work in one session. The heredoc is quoted ('REMOTE') so it is sent
# verbatim; PI_REPO and INSTALL_DIR are passed as positional args ($1, $2) to the
# remote bash, so no value is interpolated into a command string (no injection).
ssh "$PI_HOST" bash -s -- "$PI_REPO" "$INSTALL_DIR" <<'REMOTE'
set -euo pipefail
PI_REPO="$1"
INSTALL_DIR="$2"

cd "$PI_REPO"

echo "[deploy] fetching origin and resetting to origin/main..."
git fetch --quiet origin
git reset --hard origin/main

cd "$PI_REPO/kiosk"
echo "[deploy] building (npm ci && npm run build)..."
npm ci
npm run build

echo "[deploy] installing to $INSTALL_DIR..."
sudo rsync -a --delete dist/ "$INSTALL_DIR/dist/"
sudo rsync -a --delete node_modules/ "$INSTALL_DIR/node_modules/"
sudo cp package.json "$INSTALL_DIR/package.json"
sudo chown -R kerchunk:kerchunk "$INSTALL_DIR"

# A headless Pi (the default from setup-kiosk-pi.sh) has no kerchunk-display
# unit, or has it disabled. Restart and check the wall only where it is enabled:
# restarting a missing unit fails, and set -e would report the deploy as broken.
units=(kerchunk-kiosk.service)
if systemctl is-enabled --quiet kerchunk-display.service 2>/dev/null; then
  units+=(kerchunk-display.service)
fi

echo "[deploy] restarting ${units[*]}..."
sudo systemctl restart "${units[@]}"

deployed="$(git -C "$PI_REPO" rev-parse --short HEAD)"
echo "[deploy] deployed commit: $deployed"

# Fail loudly if a service did not come back up, so a broken deploy is not
# reported as success (the remote non-zero exit propagates through ssh).
ok=0
for u in "${units[@]}"; do
  echo "[deploy] ${u%.service}: $(systemctl is-active "$u")"
  systemctl is-active --quiet "$u" || { echo "[deploy] ERROR: $u is not active" >&2; ok=1; }
done
exit "$ok"
REMOTE

echo "[deploy] done."
