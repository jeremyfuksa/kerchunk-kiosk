#!/bin/bash
# Recover from a silently wedged network link. Run once a minute by
# kerchunk-net-watchdog.timer; installed to /usr/local/sbin by setup-kiosk-pi.sh.
# Why: on 2026-12-17 the Pi's onboard Wi-Fi (brcmfmac) stopped passing traffic
# while NetworkManager still showed it connected, and nothing recovered it for 14 h.
# Escalates on consecutive failures: 3 -> reconnect wlan0, 6 -> reload brcmfmac, 15 -> reboot.
set -u
STATE=/run/kerchunk-net-watchdog.fails
log() { echo "$*"; }

gw=$(ip -4 route show default | awk '{print $3; exit}')
if [ -n "$gw" ] && ping -c3 -W2 -q "$gw" >/dev/null 2>&1; then
  [ -s "$STATE" ] && [ "$(cat "$STATE")" != 0 ] && log "gateway $gw reachable again"
  echo 0 > "$STATE"; exit 0
fi

fails=$(( $(cat "$STATE" 2>/dev/null || echo 0) + 1 ))
echo "$fails" > "$STATE"
log "gateway ${gw:-<none>} unreachable (consecutive failures: $fails)"

case "$fails" in
  3)  log "reconnecting wlan0"; nmcli device disconnect wlan0; sleep 2; nmcli device connect wlan0 ;;
  6)  log "reloading brcmfmac"; modprobe -r brcmfmac_cyw brcmfmac 2>/dev/null; sleep 3; modprobe brcmfmac
      sleep 15; /usr/sbin/iw dev wlan0 set power_save off 2>/dev/null ;;
  15) log "network still down after 15 min, rebooting"; systemctl reboot ;;
esac
exit 0
