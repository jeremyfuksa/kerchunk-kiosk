#!/usr/bin/env bash
#
# Day timelapse of the kiosk wall.
#
#   timelapse.sh capture   loop forever: grab the live wall with grim every
#                          TIMELAPSE_INTERVAL_S into $TIMELAPSE_DIR/YYYY-MM-DD/
#   timelapse.sh encode    turn every finished day (before today) into
#                          $TIMELAPSE_DIR/YYYY-MM-DD.mp4, then drop its frames
#                          and prune videos older than TIMELAPSE_KEEP_DAYS
#   timelapse.sh encode YYYY-MM-DD   encode one day now (today included; frames
#                          are kept when it's today, so the nightly run redoes it)
#
# grim reads the frame cage already composited, so the wall never redraws for a
# capture (~0.1 s of CPU per frame). The encode is libx264 on one core at nice
# 19 (the unit also caps it at CPUQuota=100%): a 2 880-frame day takes ~90 s.
# Unthrottled, ffmpeg took ~7 cores and spiked the box from 62 to 86 °C.
# (No h264_vaapi: this Haswell GPU has no VA driver installed.)
#
# Knobs: ~/.config/kerchunk-timelapse.env (read by both systemd units; restart
# kerchunk-timelapse.service after changing the interval). Defaults below.
#
# Run by kerchunk-timelapse.service (capture) and kerchunk-timelapse-encode
# .timer/.service (nightly encode). Needs XDG_RUNTIME_DIR + WAYLAND_DISPLAY
# pointing at cage's socket, as the user that owns it.
set -euo pipefail

TIMELAPSE_DIR="${TIMELAPSE_DIR:-$HOME/timelapse}"
TIMELAPSE_INTERVAL_S="${TIMELAPSE_INTERVAL_S:-30}"
TIMELAPSE_FPS="${TIMELAPSE_FPS:-30}"
TIMELAPSE_KEEP_DAYS="${TIMELAPSE_KEEP_DAYS:-30}"     # 0 = keep videos forever
TIMELAPSE_KEEP_FRAMES="${TIMELAPSE_KEEP_FRAMES:-0}"  # 1 = keep PNGs after encode
TIMELAPSE_CRF="${TIMELAPSE_CRF:-24}"                 # x264 quality; lower = bigger/better
TIMELAPSE_THREADS="${TIMELAPSE_THREADS:-1}"         # ffmpeg threads (heat!)

export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-0}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

log() { echo "[timelapse] $*" >&2; }

capture() {
  log "capturing every ${TIMELAPSE_INTERVAL_S}s into $TIMELAPSE_DIR"
  local failing=0
  while :; do
    local day dir
    day="$(date +%F)"
    dir="$TIMELAPSE_DIR/$day"
    mkdir -p "$dir"
    # -l 1: fast zlib level; a frame is ~0.8 MB and ~0.1 s.
    if grim -l 1 "$dir/$(date +%H%M%S).png" 2>/dev/null; then
      [ "$failing" = 1 ] && log "wall is back; capturing again"
      failing=0
    elif [ "$failing" = 0 ]; then
      # Display down or restarting: log once, keep trying quietly.
      log "grim failed (is kerchunk-display up?); retrying every ${TIMELAPSE_INTERVAL_S}s"
      failing=1
    fi
    # Sleep to the next interval boundary so frames stay evenly spaced.
    local now
    now="$(date +%s)"
    sleep "$(( TIMELAPSE_INTERVAL_S - now % TIMELAPSE_INTERVAL_S ))"
  done
}

encode_day() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { log "bad day '$1' (want YYYY-MM-DD)"; return 1; }
  local day="$1" dir="$TIMELAPSE_DIR/$1" out="$TIMELAPSE_DIR/$1.mp4"
  local n
  n="$(find "$dir" -maxdepth 1 -name '*.png' 2>/dev/null | wc -l)"
  if [ "$n" -eq 0 ]; then
    log "$day: no frames"
    rmdir "$dir" 2>/dev/null || true
    return 0
  fi
  log "$day: encoding $n frames at ${TIMELAPSE_FPS} fps"
  local tmp="$out.part.mp4"
  # Threads capped everywhere (PNG decode, filters, x264), not just the encoder.
  if ! nice -n 19 ffmpeg -hide_banner -loglevel error -y \
      -threads "$TIMELAPSE_THREADS" -filter_threads "$TIMELAPSE_THREADS" \
      -framerate "$TIMELAPSE_FPS" -pattern_type glob -i "$dir/*.png" \
      -vf 'format=yuv420p' -c:v libx264 -preset veryfast -crf "$TIMELAPSE_CRF" \
      -threads "$TIMELAPSE_THREADS" \
      -x264-params "threads=$TIMELAPSE_THREADS:lookahead-threads=1" \
      -movflags +faststart "$tmp"; then
    rm -f "$tmp"
    log "$day: encode FAILED; frames kept"
    return 1
  fi
  mv "$tmp" "$out"
  log "$day: wrote $out ($(du -h "$out" | cut -f1))"
  if [ "$TIMELAPSE_KEEP_FRAMES" != 1 ] && [ "$day" != "$(date +%F)" ]; then
    rm -rf "$dir"
  fi
}

encode() {
  mkdir -p "$TIMELAPSE_DIR"
  local rc=0
  if [ $# -gt 0 ]; then
    encode_day "$1" || rc=1
  else
    local today d
    today="$(date +%F)"
    for d in "$TIMELAPSE_DIR"/????-??-??/; do
      [ -d "$d" ] || continue
      d="$(basename "$d")"
      [[ "$d" < "$today" ]] || continue
      # Already encoded and frames kept on purpose: don't redo it every night.
      [ -f "$TIMELAPSE_DIR/$d.mp4" ] && [ "$TIMELAPSE_KEEP_FRAMES" = 1 ] && continue
      encode_day "$d" || rc=1
    done
  fi
  if [ "$TIMELAPSE_KEEP_DAYS" -gt 0 ]; then
    find "$TIMELAPSE_DIR" -maxdepth 1 -name '????-??-??.mp4' \
      -mtime +"$TIMELAPSE_KEEP_DAYS" -print -delete | sed 's/^/[timelapse] pruned /' >&2
  fi
  return "$rc"
}

case "${1:-}" in
  capture) capture ;;
  encode) shift; encode "$@" ;;
  *) echo "usage: $0 capture | encode [YYYY-MM-DD]" >&2; exit 2 ;;
esac
