#!/usr/bin/env bash
# Fake kerchunk-dsp helper for WidebandEngine tests. Speaks the line-JSON
# protocol on stdin/stdout. Scenarios via env:
#   FAKE_WB_ARGS_FILE   - append "$@" on launch (spawn counting)
#   FAKE_WB_PID_FILE    - append $$ on launch (orphan detection, fake-sink.sh pattern)
#   FAKE_WB_TUNES_FILE  - append every received tune command (hop assertions)
#   FAKE_WB_CMDS_FILE   - append EVERY received command line (skip etc.)
#   FAKE_WB_SCRIPT      - newline-separated events to emit after the FIRST tune;
#                         lines of the form "sleep:<ms>" pause between events
#   FAKE_WB_SCRIPT_GAP_MS - pause (ms) after each emitted script event (default 0)
#   FAKE_WB_MODE        - "nodevice" -> print device error to stderr, exit 1
#                         "crash"    -> emit ready, then exit 2 after 100ms
#                         "wedge"    -> emit ready, then IGNORE quit/EOF and
#                                       linger (simulates helper teardown
#                                       hanging while holding the device)
#                         "noready"  -> never says ready (helper wedged before
#                                       device/ALSA open)
#                         "silent"   -> says ready, then emits nothing ever
#                                       again (hung DSP thread)
#   FAKE_WB_STDERR      - printed to stderr before any mode-specific behavior
#                         (e.g. pair with FAKE_WB_MODE=noready to simulate a
#                         helper that logs a real device error, then wedges
#                         before "ready" instead of exiting on it)
[ -n "${FAKE_WB_ARGS_FILE:-}" ] && echo "$@" >> "$FAKE_WB_ARGS_FILE"
[ -n "${FAKE_WB_PID_FILE:-}" ] && echo "$$" >> "$FAKE_WB_PID_FILE"
[ -n "${FAKE_WB_STDERR:-}" ] && echo "$FAKE_WB_STDERR" >&2
if [ "${FAKE_WB_MODE:-}" = "nodevice" ]; then
  echo "failed to open RTL-SDR device" >&2
  exit 1
fi
if [ "${FAKE_WB_MODE:-}" = "noready" ]; then
  # Never says ready (helper wedged before device/ALSA open).
  cat > /dev/null
  exit 0
fi
echo '{"ev":"ready"}'
if [ "${FAKE_WB_MODE:-}" = "silent" ]; then
  # Says ready, then emits nothing ever again (hung DSP thread).
  cat > /dev/null
  exit 0
fi
if [ "${FAKE_WB_MODE:-}" = "crash" ]; then sleep 0.1; exit 2; fi
if [ "${FAKE_WB_MODE:-}" = "wedge" ]; then
  # Swallow stdin (incl. quit) and refuse to die politely.
  cat > /dev/null
  sleep 30
  exit 0
fi
emitted=0
while IFS= read -r line; do
  [ -n "${FAKE_WB_CMDS_FILE:-}" ] && echo "$line" >> "$FAKE_WB_CMDS_FILE"
  case "$line" in
    *'"cmd":"quit"'*) exit 0 ;;
    # AirPlay handoff: ack like the real helper once the card has changed hands.
    *'"cmd":"speaker","on":false'*) echo '{"ev":"speaker","on":false}' ;;
    *'"cmd":"speaker","on":true'*) echo '{"ev":"speaker","on":true}' ;;
    *'"cmd":"tune"'*)
      [ -n "${FAKE_WB_TUNES_FILE:-}" ] && echo "$line" >> "$FAKE_WB_TUNES_FILE"
      # Ack every tune; the engine asserts hop ORDER via FAKE_WB_TUNES_FILE,
      # the ack payload is opaque to it.
      echo '{"ev":"tuned"}'
      if [ "$emitted" = 0 ] && [ -n "${FAKE_WB_SCRIPT:-}" ]; then
        emitted=1
        (
          while IFS= read -r ev; do
            case "$ev" in
              sleep:*) sleep "$(awk "BEGIN{print ${ev#sleep:}/1000}")" ;;
              *) echo "$ev"
                 [ "${FAKE_WB_SCRIPT_GAP_MS:-0}" != 0 ] && sleep "$(awk "BEGIN{print ${FAKE_WB_SCRIPT_GAP_MS}/1000}")" ;;
            esac
          done <<< "$FAKE_WB_SCRIPT"
        ) &
      fi
      ;;
  esac
done
exit 0
