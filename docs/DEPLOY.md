# Deploying Kerchunk Kiosk

## CI

`.github/workflows/ci.yml` runs typecheck + tests + build on every pull
request and every push to `main`, on GitHub-hosted Linux. It never touches the
appliance.

## The Pi backend (the live flow, #372)

The backend runs on a Raspberry Pi 4 that draws no wall. It runs the radios,
`kerchunk-dsp`, the Node backend, the web pages and the scanner's audio (3.5 mm
jack). The wall is a browser on the TV's machine (see "Display-only client"
below), and `/admin` opens from anywhere on the LAN.

> The MacBook that used to run everything (`kiosk-old`) now only draws the
> wall on the TV, as a display-only client. Its backend was removed when the
> Pi took over (#380).

**Provision** from a clone of the repo on the Pi:

```sh
cd kiosk && ./scripts/setup-kiosk-pi.sh                  # headless (default)
cd kiosk && ./scripts/setup-kiosk-pi.sh --with-display   # also a local HDMI wall
```

Headless installs the radio and DSP build deps, `multimon-ng` (SAME) and
`shairport-sync` (AirPlay, its own service disabled: the backend runs it), a
system Node at `/usr/bin/node`, and only `kerchunk-kiosk.service`. No cage,
chromium, cursor theme or display units. Re-running it headless on a Pi that
had the wall disables `kerchunk-display`. It also:

- creates the `kerchunk` service user (groups `audio`, `plugdev`, `video`);
- installs the app to `/opt/kerchunk-kiosk` and keeps state in
  `/var/lib/kerchunk-kiosk` (config seeded only if absent, with
  `audio.sink: "kerchunk"`, `mixerCard: "Headphones"` and thermal 75/68);
- installs `/etc/asound.conf` so the `kerchunk` sink is the headphone jack;
- installs `/etc/sudoers.d/kerchunk-power`, which lets `kerchunk` run exactly
  `systemctl reboot` and `systemctl poweroff` for the admin's power buttons
  (#378).
- keeps the journal across reboots (`/etc/systemd/journald.conf.d/kerchunk.conf`,
  capped at 500M), so `journalctl -b -1` can explain a hang or power-cycle;
- turns Wi-Fi power save off (`/etc/NetworkManager/conf.d/20-wifi-powersave-off.conf`)
  and enables `kerchunk-net-watchdog.timer`. Once a minute it pings the default
  gateway: 3 misses in a row reconnect `wlan0`, 6 reload the `brcmfmac` driver,
  15 reboot. On 2026-12-17 the onboard Wi-Fi stopped passing traffic while
  NetworkManager still showed it connected, and the Pi was off the network for
  14 h. Its log: `journalctl -u kerchunk-net-watchdog`. Ethernet avoids the
  problem entirely.

**Deploy** with `kiosk/scripts/deploy.sh`, from the dev machine or on the Pi
itself. It SSHes to `KERCHUNK_PI_HOST` (default `admin@kiosk.local`, or
`admin@localhost` when run on the Pi, whose own key may log in only from
localhost), resets the Pi's clone
(`KERCHUNK_PI_REPO`, default `/home/admin/kerchunk-kiosk`) to `origin/main`,
builds, installs to `/opt/kerchunk-kiosk` and restarts the backend. It
restarts `kerchunk-display` only where that unit is enabled, and fails if a
restarted unit doesn't come back. Its `sudo` calls run without a terminal, so
the SSH user needs sudo without a password prompt for them. The
`.githooks/post-merge` auto-deploy hook calls it.

A deploy always restarts the backend, which interrupts audio for a moment. On
a warm start the helper loads saved FFT plans and is ready in under a second
(see "Engine" below). To reload the wall without a deploy:
`curl -X POST http://<pi>:8080/api/kiosk/reload`. It reaches every open
dashboard, the remote wall included.

**Admin access stays on the LAN.** The admin has no login, so port 8080 is
never forwarded. jeremyfuksa.com reaches the Pi over Tailscale as `kiosk`
(#380 covers the rename).

**Audio:** see "Audio mixer" below. **Thermal:** a Pi seeds
`config.thermal` 75/68, and System health shows `vcgencmd get_throttled`
flags (#377). The bench ran at 51–57 °C in open air
(`kiosk/bench/RESULTS-2026-12-15-pi4.md`).

`scripts/setup-pi.sh` at the repo root is the old Pi-era bench bootstrap, not
this setup.

## The old all-in-one appliance (retired)

Until 2026-12-16 a MacBook ran the backend straight from a repo checkout and
drew the wall itself (`setup-kiosk-ubuntu.sh`, units `*-ubuntu*`). Its deploy
was `git pull && (cd kiosk && npm run build) && sudo systemctl restart
kerchunk-kiosk`. That machine is now `kiosk-old`, the wall client on the TV,
and has no backend. Its last state is archived on the Pi
(`~/kiosk-old-archive/`) and was copied into `/var/lib/kerchunk-kiosk` (#380).
The sections below that say "MacBook" describe that setup.

## Engine (kerchunk-dsp)

The scanner and weather radios both run `WidebandEngine`, which spawns
`kerchunk-dsp` — a standalone C++ DSP helper (`kiosk/native/`) built with
cmake. It owns its SDR for the process lifetime and hops by `tune` commands,
never by re-opening the device. Selected by `KERCHUNK_ENGINE=wideband` (the
default); `native` is accepted as an alias, which is what the MacBook's
systemd drop-in (`systemctl edit kerchunk-kiosk`) sets.

**Build deps** (apt, installed by `setup-kiosk-pi.sh` and
`setup-kiosk-ubuntu.sh`): `cmake pkg-config
libfftw3-dev nlohmann-json3-dev libasound2-dev librtlsdr-dev`, plus
`multimon-ng` at runtime for SAME decoding.

`npm run build` builds `kerchunk-dsp` (cmake, `--parallel 2`) and installs it
to `dist/backend/engine/` via a temp file + `mv`, so rebuilding under a
running helper is safe. It's a real C++ compile, not just `tsc`/`vite`: a
thermal cost like any other build. `npm run test:native` builds and runs the
C++ unit tests.

**Saved FFT plans** (`fftw-wisdom`, next to `config.json`). The helper plans
its FFTs with FFTW_MEASURE, which times candidate algorithms. On x86 that
takes a moment; on a Pi 4 it took about 50 s per start, past the 10 s ready
watchdog. So the backend passes `--fftw-wisdom <dir>/fftw-wisdom` to both
helpers. A size the file covers gets its measured plan at once. A size it
doesn't starts on a quick plan, and the helper launches a copy of itself at
nice 19 (`--fftw-learn`) that measures those sizes and saves the file for the
next start: the log says `fftw: measuring … in the background`, then
`fftw: wisdom saved`. On the Pi that takes about a minute, after which
starts and respawns reach `ready` in about 0.5 s. A missing, damaged or
foreign file (one copied from another machine) is ignored and rebuilt the
same way; deleting it is always safe. Code: `kiosk/native/src/fft_plan.cpp`.

**Verify:**

```sh
ls -l kiosk/dist/backend/engine/kerchunk-dsp     # rebuilt? (mtime; /opt/kerchunk-kiosk/dist/… on the Pi)
journalctl -u kerchunk-kiosk -b | grep 'engine:' # wideband (or native alias)
# scanner + weather helpers, both kerchunk-dsp; weather shows the 250 kHz
# rate + SAME flags:
pgrep -a kerchunk-dsp
# scanner helper at normal priority, weather helper niced down (19):
ps -o pid,ni,cmd -C kerchunk-dsp
# watch a minute or two for watchdog/backoff noise — none of these should
# appear during ordinary operation:
journalctl -u kerchunk-kiosk -f   # grep -E 'respawn|no "ready" within|helper silent for|NO_DEVICE'
```

A channel edit or bank toggle through the admin UI should re-point the live
helper (`retune`), not respawn it — confirm the scanner `kerchunk-dsp` PID
from `pgrep -a kerchunk-dsp` is unchanged after making one.

Notes:

- The weather radio runs its narrow front-end at 250 kHz with 2 lane slots
  (`WEATHER_RATE_HZ` / `WEATHER_LANES` in `kiosk/src/backend/index.ts`) —
  kerchunk-dsp lanes must land on a multiple of 50 kHz.
- **Scanner group shape** — three `config.scan` knobs decide how many groups
  the scan cycle hops through (fewer groups = a shorter cycle = fewer missed
  transmissions). Omitted = today's defaults:

  | `config.scan` | helper flag | default | range |
  | --- | --- | --- | --- |
  | `lanesPerGroup` | `--lanes` | 32 | 1…64 (kerchunk-dsp `MAX_LANES`) |
  | `sampleRateHz` | `--rate` | 2 500 000 | 950 000…3 200 000, multiple of 50 000 (above ~2 560 000 RTL dongles tend to drop samples) |
  | `windowBandwidthHz` | (grouping only) | 2 400 000 (RTL edge roll-off: floor −1.4 dB at ±1.0 MHz, −4.8 dB at ±1.2 MHz; 2 200 000 keeps edges within ~3.5 dB) | ≤ `sampleRateHz` − 50 000 |
  | `flatBandwidthHz` | (grouping only) | 2 000 000 | the RTL's flat passband: grouping keeps channels inside ±flat/2 of the tune center and ≥ 25 kHz off the DC spike wherever it costs no extra group |

  `lanesPerGroup` caps channels per group; `windowBandwidthHz` caps a group's
  span. The schema rejects a window wider than the rate minus one 50 kHz lane
  (edge channels can't be placed), using the defaults for omitted fields — so
  raising the window past 2.35 MHz needs a higher rate too. Changing
  `lanesPerGroup` or `sampleRateHz` via `PUT /api/config` respawns only the
  scanner helper (both are spawn args); the weather helper pins its own.
- **Scan scheduling** — Node-side hop timing (`WidebandEngine`'s dwell timer,
  math in `kiosk/src/backend/engine/scanSchedule.ts`). A `PUT /api/config`
  applies these live: no helper respawn, no tune.

  | `config.scan` | default | range | effect |
  | --- | --- | --- | --- |
  | `autoDwell.enabled` | `true` | bool | scale each group's quiet dwell by its recent traffic; `false` = plain `groupDwellMs` × bank `dwellWeight` |
  | `autoDwell.halfLifeMin` | 30 | 1…1440 | half-life (minutes) of the per-group decayed open count |
  | `autoDwell.minFactor` | 0.5 | 0.2…1 | floor for an idle group (never below 1 s absolute) |
  | `autoDwell.maxFactor` | 2.0 | 1…5 | ceiling for a busy group |
  | `priorityRevisit.enabled` | `true` | bool | peek at groups holding a `priority: true` channel between normal dwells |
  | `priorityRevisit.everyMs` | 8000 | 1000…60000 | quiet non-priority dwell between two peeks |
  | `priorityRevisit.lookMs` | 700 | 300…5000 | length of one peek — must cover the ~0.64 s post-hop warm-up (settle + 500 ms + one 100 ms open poll) |

  factor = clamp((a + 1) / (mean + 1), minFactor, maxFactor), where `a` is the
  group's decayed open count and `mean` the average over all groups — a cold
  start (or a restart; counts live in memory) is 1.0 everywhere. Hold-through
  and `maxHoldMs` are unchanged: dwell only governs quiet windows.

  Priority revisit: after `everyMs` of quiet dwell on non-priority groups the
  radio hops to the next priority group (round-robin across groups) for
  `lookMs`, then returns to the interrupted group with its remaining dwell. An
  open during the look holds like any open (then `lookMs` more after it
  closes). Never while holding an open, on a sweep stop, in monitor mode
  (weather break-in / direct tune), or while the current group is itself a
  priority group. Peeks don't feed `autoDwell`. Cost at defaults: ~15 % of
  scan time on peeks (0.7 / 4.7 s), and each return re-warms the interrupted
  group (~0.6 s deaf) — roughly a quarter of non-priority listening time.
- **Admin:** every knob above (group shape, scheduling, quieting, AM gain, FM
  filters, speaker AGC/limiter, watchdogs) is editable under Tune → **Sound**,
  **Scanning** and **Advanced**. Each band says what a save costs; blank = default.
- The quieting knob is `scan.nativeQuietDb` (the helper's own dB scale,
  default −7; lower = stricter), exposed in the admin as "Quieting" under
  Tune → Scanning. Legacy configs may still hold the retired GNU-Radio-scale
  `noiseQuietDb` / `detectVia`; the schema strips them on load.
- `scan.nativeAmGainDb` (dB, −30…+20, default 0) balances airband/AM loudness
  against FM by ear; passed to the helper as `--am-gain-db`. Changing either
  knob via `PUT /api/config` restarts only the (cheap) helper.
- `scan.fmAudioLpfHz` (Hz, 1000…24000, default 2700 — GNU Radio `nbfm_rx`
  parity) is the FM speaker low-pass: the weak-signal hiss knob. Lower = less
  hiss, duller voice; passed as `--audio-lpf-hz`. Same helper-only restart.
- `scan.fmAudioHpfHz` (Hz, 0 = off or 50…1000, default 300) is the FM speaker
  high-pass: a 6th-order Butterworth that strips the sub-audible CTCSS tone
  (67–254 Hz hum) from the speaker. Passed as `--audio-hpf-hz`.
- **Sub-audible squelch** is per channel, set in Library → channel detail →
  More details → Tone select: a CTCSS tone (`ctcssHz`) or a DCS code
  (`dcsCode`, e.g. `023N`/`023I`), never both. The helper decodes both on
  every open FM lane and reports what it hears (the "Heard:" suggestions); a squelched channel
  opens only on its tone/code and mutes once it has been gone
  `CTCSS_LOSS_MS` / `DCS_LOSS_MS` (300 / 400 ms). Detector knobs (`CTCSS_*`,
  `DCS_*`, `SUBAUDIO_*`) live in `kiosk/native/src/constants.hpp`. An
  inverted DCS code is identical on air to another normal code (023I = 047N),
  so a heard code always reads in its N form.
- **Speaker loudness** is a feed-forward AGC/compressor on the demodulated
  audio (every transmission starts at 0 dB and is steered to a target; pauses
  below a hold level freeze it so gaps never pump the gain up) followed by a
  peak limiter ahead of the 0.8 hard rail. It replaced the per-channel
  `levelTrimDb` learner — configs still carrying that field parse fine (the
  schema strips it). Knobs, all optional under `config.audio` (omitted = the
  helper default in `kiosk/native/src/constants.hpp`):

  | `config.audio` | helper flag | default | range |
  | --- | --- | --- | --- |
  | `agcTargetDb` | `--agc-target-db` | −18 dBFS (mean square) | −40…−3 |
  | `agcMaxGainDb` | `--agc-max-gain-db` | 15 dB | 0…30 |
  | `agcMinGainDb` | `--agc-min-gain-db` | −20 dB | −40…0 |
  | `agcAttackMs` | `--agc-attack-ms` | 10 ms | 1…200 |
  | `agcReleaseMs` | `--agc-release-ms` | 400 ms | 20…5000 |
  | `agcHoldBelowDb` | `--agc-hold-below-db` | −50 dBFS | −90…−20 |
  | `limiterCeiling` | `--limiter-ceiling` | 0.7 (linear FS) | >0…0.8 |
  | `limiterReleaseMs` | `--limiter-release-ms` | 50 ms | 5…1000 |

  They reach the scanner helper only (the weather helper has no speaker).
  Changing any of them via `PUT /api/config` respawns only the scanner helper,
  like `scan.recordCloseCalls`; volume/mute stay live with no respawn.
  Setting `agcMaxGainDb` and `agcMinGainDb` both to 0 pins the AGC at unity
  (effectively off). `scan.nativeAmGainDb` remains the AM pre-gain into it.
- The two liveness watchdogs (no `"ready"` within `readyTimeoutMs`, and no
  helper event other than a log line within `silenceTimeoutMs`) live as
  `DEFAULT_READY_TIMEOUT_MS`/`DEFAULT_SILENCE_TIMEOUT_MS` in
  `kiosk/src/backend/engine/WidebandEngine.ts` (10 s / 5 s). Operator knobs:
  `scan.helperReadyTimeoutMs` / `scan.helperSilenceTimeoutMs` (ms, 1000…120000),
  applied to both helpers at engine construction — a backend restart, not a
  config PUT, picks them up.
- **Squelch-calibration log** — `txstats.jsonl`, next to `config.json`
  (`/var/lib/kerchunk-kiosk/txstats.jsonl` on the appliance; scanner helper
  only). One JSON line per carrier episode: a lane's power crossed the open
  threshold, and the line records whether the quieting check let it open, how
  long it lasted (`polls`, 10 ms each), its quieting p10/p50/p90 and power
  above floor. Rejected carriers shorter than 100 ms aren't logged. It's the
  data for setting `scan.nativeQuietDb` from real traffic; analyse it with
  `/usr/bin/python3 kiosk/bench/squelch_calibrate.py
  /var/lib/kerchunk-kiosk/txstats.jsonl`. Rotates to `txstats.jsonl.1` past
  20 MB (`TXSTATS_MAX_BYTES`, `kiosk/src/backend/engine/txStats.ts`).
  Instrumentation only — it changes no squelch or audio behavior.

## Recorded days for the home view (#384)

`history.db` keeps 30 days (`HistoryStore` `retentionDays`) and prunes daily;
`reception.db` is never pruned. To keep days for prototyping (#388), copy both
with SQLite's backup call, which is safe while the backend runs. Never use a
plain file copy of a live database:

```sh
D=~/home-view-data/$(date +%F); mkdir -p "$D"
for db in history reception; do
  sudo sqlite3 /var/lib/kerchunk-kiosk/$db.db ".backup '$D/$db.db'"
done
```

Then, from `kiosk/`, `node scripts/export-day.mjs --history "$D/history.db"
--reception "$D/reception.db" --list` shows one line per day: events,
channels, alerts, first sightings and the busiest channel. `--day YYYY-MM-DD
--out FILE` writes that day as one JSON file (`kerchunk-day/1`) of
time-ordered events, plus the HF receptions and windows that touch it. Days
run midnight to midnight in `--tz` (default `America/Chicago`), so they're 23
or 25 h at the clock changes. Each file carries the data's caveats. **Recorded
data never goes in this repo: it is public.** Keep it on the Pi or the
operator's own storage.

## Audio mixer

Volume and mute drive an ALSA control via `amixer` on `audio.mixerCard`.
`audio.mixerControl` omitted or `"auto"` targets the live output: `Headphone`
while the card's "Headphone Jack" reads plugged, otherwise `Master` (also the
fallback on cards without jack sense), and `PCM` on a card with no `Master`.

**On the Pi** the card is `Headphones` (by name: indices swap with the HDMI
cards across boots), and its only control is `PCM` (−102.39 to +4 dB, so the
−45 to 0 dB fader fits). AirPlay plays through the same card and control
(#376).

**On the MacBook** (CS4208) the audio leaves the headphone jack. Master is the codec's virtual master: it doesn't
switch the jack, but its gain adds to Headphone's (the HP DAC gain is
Headphone + Master). So whenever Headphone carries the volume, the backend pins
Master at 0 dB unmuted, or a leftover Master cut would stack on it. The backend polls the
jack every `JACK_POLL_MS` (5 s, `kiosk/src/backend/audio.ts`) and re-applies the
saved volume/mute when the output moves. An explicit control name disables both.

## Wall timelapse

Retired with the all-in-one appliance: it captured the wall the machine drew
itself. The headless Pi has nothing to capture, and the wall client doesn't
run it.

`kerchunk-timelapse.service` grabs the live wall with `grim` every 30 s into
`~/timelapse/YYYY-MM-DD/HHMMSS.png` (~0.8 MB, ~0.1 s CPU per frame; grim reads
cage's composited frame, so the wall never redraws for it). At 00:05
`kerchunk-timelapse-encode.timer` turns each finished day into
`~/timelapse/YYYY-MM-DD.mp4` (2 880 frames at 30 fps ≈ 96 s of video, ~5 MB),
deletes that day's frames, and prunes videos older than 30 days. The encode is
libx264 on one core (`CPUQuota=100%`, nice 19, ~90 s): unthrottled, ffmpeg
took ~7 cores and spiked the box from 62 to 86 °C. `Persistent=true` catches
up on days missed while the box was off.

Knobs go in `~/.config/kerchunk-timelapse.env` (defaults in
`kiosk/scripts/timelapse.sh`): `TIMELAPSE_INTERVAL_S` (30), `TIMELAPSE_FPS`
(30), `TIMELAPSE_KEEP_DAYS` (30; 0 = forever), `TIMELAPSE_KEEP_FRAMES` (0),
`TIMELAPSE_CRF` (24), `TIMELAPSE_THREADS` (1), `TIMELAPSE_DIR`. Restart
`kerchunk-timelapse` after changing the interval. To get today's video so far:
`kiosk/scripts/timelapse.sh encode $(date +%F)` (today's frames are kept).

## Display-only client (the wall on another machine, #379)

When the backend runs elsewhere (e.g. `kiosk.local`), an Ubuntu laptop on the
TV can be the wall. The unit assumes the appliance's shape: a `kiosk` user with
uid 1000 (setup refuses otherwise). From a clone on that laptop:

```sh
sudo bash kiosk/scripts/setup-display-client.sh
sudo reboot   # first install: the desktop login screen still holds the display
```

Re-running setup later only needs `sudo systemctl restart kerchunk-display-shell`
(the display restarts with it).

It installs two units, with the runtime files in `/usr/local/lib/kerchunk-display/`
(the clone can be deleted afterwards):

- `kerchunk-display-shell.service`: a small Python server on `127.0.0.1` only
  (`shell_server.py`). It probes `KIOSK_URL` (only 2xx/3xx counts as an
  answer, redirects are not followed) and serves the shell page plus `/status`.
- `kerchunk-display.service`: cage + snap Chromium, opening the shell at
  `http://127.0.0.1:8090/`. The shell shows the dashboard in a full-screen
  frame while the Pi answers. After `KIOSK_DOWN_AFTER` seconds without an
  answer it covers the wall with **No link to kiosk**: when it was last up,
  how long ago, and what to check. From boot it says **No link to kiosk yet**
  until the Pi has answered once. After `KIOSK_SETTLE_AFTER` (10 minutes) the screen
  settles into a dimmer clock card that says the same thing and jumps to a new
  spot each minute, so nothing burns into the TV. When the Pi answers again the dashboard
  loads fresh by itself. "Down since" lives in the shell server, so it
  survives a Chromium restart, and the page keeps it if the shell server
  alone restarts. A reboot, or `systemctl restart kerchunk-display-shell`
  (which restarts the display too), resets it to the "yet" copy.

Logs: `journalctl -u kerchunk-display-shell` shows each change between
answering and not answering. Chromium's output is under `journalctl -t cage`.
(Use `-t`, not `-u kerchunk-display`: `PAMName=login` files the display's
processes under a logind session scope.) `curl -s 127.0.0.1:8090/status` shows
what the screen is working from.

A stale Chromium profile lock from a different hostname (e.g. after renaming
the machine) makes Chromium exit at once and the unit crash-loop with status
21; `journalctl -t cage` then shows "profile appears to be in use by another
Chromium process ... on another computer". With no Chromium running, delete
`~/snap/chromium/common/chromium/Singleton{Lock,Cookie,Socket}`.

**Knobs:** `/etc/default/kerchunk-display` (defaults are in the units)
- `KIOSK_URL`: the page shown and watched (default `http://kiosk.local:8080/dashboard`)
- `KIOSK_PROBE_INTERVAL`: seconds between probes (default 5)
- `KIOSK_DOWN_AFTER`: seconds without an answer before the screen shows (default 15)
- `KIOSK_SHELL_PORT`: the loopback port for the shell page (default 8090)
- `KIOSK_SETTLE_AFTER`: seconds the full screen shows before it settles into a
  small clock card, against burn-in (default 600)
- `KIOSK_SETTLED_LIGHT`: the settled card's brightness, percent 1–100 (default 72)
- `KIOSK_SETTLED_MOVE`: seconds between the settled card's jumps to a new spot (default 60)
- `KIOSK_FRAME_STALE`: seconds without a beat from the dashboard before the page
  reloads it (default 60; the dashboard beats every 15)
- `KIOSK_FRAME_MAX_WAIT`: the longest wait between reloads while they keep
  failing, seconds (default 1800)

Edit, then `sudo systemctl restart kerchunk-display-shell`. The setup script
never overwrites an existing knob file. It removes only the obsolete
`KIOSK_WAIT_INTERVAL=` line, along with the old `wait-for-url.sh` gate that
the shell replaced.

The page's look: `kiosk/scripts/display-client/shell/` (wall tokens copied
into `shell.css`, held equal to `tokens.css` by `test/displayShell.tokens.test.ts`;
Schibsted Grotesk vendored under `fonts/`, OFL). Spec:
`docs/superpowers/specs/2026-12-15-link-down-screen-design.md`.

**Crash recovery.** The Pi's `WallWatchdog` hears only loopback beats and
restarts only a local `kerchunk-display`, so it can't help a client. The shell
page does it instead (#379). The dashboard beats every 15 s from inside a paint
and, when framed, posts each beat to the shell page. The dashboard is another
site, so Chromium runs it in its own renderer, and the shell outlives it. When
the beats stop for `KIOSK_FRAME_STALE` while the Pi answers, the shell reloads
the frame. It watches only after the first beat, so an older backend that
doesn't send them is never reloaded. A reload that doesn't help doubles the
wait, up to `KIOSK_FRAME_MAX_WAIT`, and the next beat resets it. Each reload
shows in `journalctl -u kerchunk-display-shell` as
`dashboard silent for Ns; reloaded the frame`. This is the case the watchdog
was built for: a renderer ran out of memory after about 4 h and left
"Aw, Snap!" on the wall. Killing or crashing Chromium itself is recovered by
`Restart=always`.
