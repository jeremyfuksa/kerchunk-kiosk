# HTTP/WS API

The backend (`kiosk/src/backend/server.ts`) serves everything on one port
(`PORT`, default 8080): the static frontends, a JSON API under `/api/`, and a
WebSocket event stream at `/ws`. This file is the reference for that surface.

## ⚠️ External consumer — read before changing responses

**jeremyfuksa.com polls this appliance over the Tailscale tailnet**
(`http://kiosk:8080`) for three endpoints: **`/api/status`**, **`/api/logs`**,
and **`/api/weather`**. It polls them **sequentially, never in parallel**,
because the appliance has been observed to deadlock when handling 2+
concurrent requests. Two consequences:

- **Changing the response shape of those three endpoints breaks a live
  external site.** Treat their fields as a compatibility contract — add
  fields freely, but don't rename, remove, or re-type existing ones without
  coordinating the jeremyfuksa.com side.
- **Don't "fix" the consumer into parallel polling.** The sequential polling
  on the website side is deliberate, working around the observed
  concurrent-request deadlock. (Server-side, non-GET `/api/` requests are
  serialized through a mutation chain in `server.ts`; GETs run concurrently —
  but the deadlock was observed in practice regardless, so the consumer
  stays sequential.)

## The three externally-consumed endpoints

### `GET /api/status`

What the scanner is doing right now.

```jsonc
{
  "state": "running",        // EngineState: "stopped" | "starting" | "running" | "error"
  "mode": "scan",            // "scan" | "home" | "weather" | "monitor" | "cb" | "hf"
  "monitor": null,           // Channel object when mode is "monitor", else null
  "scanCount": 42,           // channels the current mode actually scans (0 = standby)
  "muted": false,            // speaker mute (doesn't restart the engine, so it's polled)
  "warmed": true,            // false until the engine's first warm sweep completes
  "breakIn": false,          // true only while a SAME break-in holds the scanner on NWR
  "sameDown": false,         // true while the weather radio's helper keeps failing: no SAME alerts in any mode
  "startedAt": 1753480000000 // epoch ms this backend *process* started
}
```

`startedAt` is the identity of the running backend process: it changes on every
backend restart and every reboot, and is constant otherwise. The admin's
system-action watcher (`src/frontend/lib/systemActionWatcher.ts`) records it
before a restart/reboot and polls until a different value comes back — that is
how the "Restarting backend…" status clears itself once the appliance is back.

### `GET /api/logs`

Recent channel activity — an array of the last ≤500 hits, **newest first**
(`ActivityLog`, `kiosk/src/backend/activityLog.ts`):

```jsonc
[
  { "freq": 462550000,       // Hz
    "alphaTag": "MURC 1",    // channel name at hit time
    "ts": 1752854400000 }    // epoch ms
]
```

### `GET /api/weather`

Current conditions from the NWS API (`kiosk/src/backend/weather.ts`), cached
~10 min. Returns `404 { "error": "no weather configured" }` when
`config.display` has no lat/lon, and `200 null` when the feed is failing and
the cache has gone stale (>2 h):

```jsonc
{
  "tempF": 91,
  "condition": "Partly Cloudy",
  "wind": "S 10 mph",
  "isDaytime": true
}
```

## Full endpoint list

Verified against the route registrations in `server.ts`. Errors are JSON
(`{ "error": "..." }`); unknown `/api/` paths 404. Non-GET requests run one
at a time (mutation chain); GETs
— run concurrently.

### Config & channels

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/config` | Full zod-validated config object. |
| PUT | `/api/config` | Replace config. Engine restarts only if scan-relevant fields changed; lockout/discovery-only edits push `knownHz` live instead. |
| GET | `/api/channels` | Channel list. |
| POST | `/api/channels` | Add a channel (`201` + channel; `409` on frequency collision). |
| PUT | `/api/channels/:id` | Update a channel — field-wise merge (`409` on collision, `404` unknown id). `ctcssHz` (CTCSS tone squelch, one of the 50 standard tones) and `dcsCode` (DCS squelch, `"023N"`/`"023I"`, one of the 104 standard codes) are cleared by sending `null`; a channel may carry only one of the two (`400` if the merged channel would have both). |
| DELETE | `/api/channels/:id` | Remove a channel (`204`; `404` unknown id). |
| GET | `/api/channels/duplicates` | Duplicate-frequency sets, richest entry first. |
| POST | `/api/channels/duplicates/resolve` | Delete every duplicate except each set's richest. |
| GET | `/api/weather-channel` | `{ weatherChannel: Channel \| null }`. |
| PUT | `/api/weather-channel` | Set the NWR channel; re-points the engine so SAME decode starts now. |

Config fields added by silent chatter (the response is the full config, so
these appear under `GET /api/config`):

- `audio.audibleFamilies` — families that may reach the speaker and earn scan
  time (default `air`, `rail`, `marine`, `ham`, `gmrs`; weather is always
  audible). Other families are silent: lane, history and map only. Changing
  the list via `PUT /api/config` restarts the engine, like any per-channel
  audible edit.
- `display.glass.scatter` — `{ enabled: true, marginPx: 80 }`. Silent,
  unlocated hits glow at a stable invented spot per frequency (glass only).
- `display.glass.liveSparkStepMs` — `750` by default; `0` = off, otherwise
  250–6000. Embers redraw only while a transmission is on the air.
- Close Call hits carry `ccAudibleHz` on the tune: inclusive Hz ranges of
  audible families. If the field is absent, every Close Call hit is audible.

### Scan control & audio

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/scan/start` / `/api/scan/stop` | Start/stop the engine → `{ state }`. |
| POST | `/api/scan/skip` | Hop off the current channel (optional `{ holdoffSeconds }`). |
| POST | `/api/mode` | `{ mode: "scan" \| "home" \| "weather" \| "cb" \| "hf" }` (weather requires a configured weather channel). `home` (#385) samples the scan's channels with short, even looks and never holds or speaks: every channel silent, every group the same `config.scan.homeDwellMs` (1000 ms, 650 minimum), no bank weighting, auto-dwell or priority revisits, Close Call silent. Switching between scan and home is a retune. Hits still reach the activity log, `/api/logs` and history; an alert channel shows its banner but isn't pulled into the speaker; a SAME break-in plays and returns to home. `cb` = CB-only listening: the scanner tunes just the CB channels in `config.cb.channels` (default: as many as one window holds — `scan.lanesPerGroup` — with channels 6, 9 and 19 and every LSB channel of `config.cb.modes` — 38 by default — always in; AM except those LSB channels, always audible, no Close Call); hits land in history tagged `cb` with no location. `hf` sweeps shortwave through SpyServer until the mode changes (400 without `config.spyserver`); `/api/status` then adds `hf: { band, centerHz, loHz, hiHz, listenHz, candidate, others }` (candidate = likely station, from schedules), and `POST /api/scan/skip` moves on. With `config.spyserver` set, CB listens through the Airspy HF+ on SpyServer. A SAME break-in preempts CB (or home) and returns to it. The chosen mode, including a direct tune, survives a restart (`mode.json` beside the config); a break-in is never saved. |
| POST | `/api/monitor` | Park on one frequency: `{ freq, mode?, alphaTag? }` (`mode`: `fm`, `nfm`, `am`, `lsb`, `usb`) → monitor mode. |
| POST | `/api/monitor/stop` | Back to scanning. |
| POST | `/api/audio/volume` | `{ percent: 0–100 }` → amixer + persisted config. |
| POST | `/api/audio/mute` | `{ muted: boolean }`. The scanner's mute: saved always, but while AirPlay plays the card stays unmuted and the saved value applies when the phone stops. |
| GET | `/api/airplay` | AirPlay receiver state: `{ enabled, name, running, playing, blocked, track }` (`blocked` = weather mode has the speaker; `track` = `{ title, artist, album, art }` from the phone while it plays, else null; `art` numbers the cover, null = none). The WS event `{ type: "airplay" }` says it changed. 404 when the engine can't share the card (fake or rtl_fm engine). Settings: `config.airplay` via `PUT /api/config`. |
| GET | `/api/airplay/art` | The current cover art (JPEG or PNG) while a phone plays; 404 otherwise. `?n=` (= `track.art`) only busts caches. |
| POST | `/api/airplay/play` / `/api/airplay/stop` | shairport-sync's play hooks, **loopback only** (403 otherwise). `play` answers once the scanner helper has closed the sound card (409 in weather mode); `stop` hands the card back. |

### Close Call audio samples

A short clip of each Close Call hit, so a discovery can be triaged by ear
instead of by retuning the live radio at a frequency that is usually quiet.
Recording is gated on `config.scan.recordCloseCalls` (default off), which makes
the helper build its fd-3 PCM tee, so flipping it restarts the engine.

Clips are stored on disk keyed by **frequency** (`<stateDir>/cc-samples/<freqHz>.wav`),
because a frequency's first hit is recorded before it has earned a discovery
row — filing takes two hits. These routes map discovery id → frequency, so the
frequency keying stays an implementation detail.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/discoveries/samples` | Clips available for playback, keyed by discovery id: `{ "cc_1a2b3c4d": { "bytes": 320044, "seconds": 20, "ts": 1785813886827 } }`. `{}` when recording is off or nothing is captured. One directory listing, cheap enough for the admin's 15 s poll. |
| GET | `/api/discoveries/:id/sample.wav` | The clip: 8 kHz mono s16 WAV, `Cache-Control: no-store` (the frequency's next hit overwrites it in place). `404` when the id is unknown or has no clip. |
| DELETE | `/api/discoveries/:id/sample` | Delete the clip → `{ ok: true }`; `404` when there was none. |

Clips are **also deleted automatically** when a discovery leaves the list — the
`PUT /api/config` handler diffs the incoming `discoveries` against the previous
set and drops clips for frequencies that vanished, so adding, dismissing,
locking out, and bulk actions are all covered by one rule. A background sweep
additionally removes orphans (recorded on a hit that never filed) and enforces
`config.scan.closeCallSampleMaxMb`, oldest first.

### Telemetry, history & lookups

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/system` | System stats snapshot + `safetyMode` + health verdict (`healthy`/`stressed`/`trouble`) + `limits` (`{ tripC, warnC }` from `config.thermal`) + `coreCount` + `scanCoverage` (below). On a Pi each sample also carries `underVoltage` and `underVoltageSinceBoot` (from `vcgencmd get_throttled`), and `throttled` comes from the same flags. |
| GET | `/api/status` | See above (external consumer). |
| GET | `/api/signals` | The latch (#386): every signal shown as on, `{ ts, signals }`, oldest first. Each signal: `id`, `freq`, `radio` (`city`, `cb`, `shortwave`), `state` (`live`, `dimming` after one missed look, `fading` when nothing has looked for `config.latch.fadeAfterMs` / `swFadeAfterMs`), `firstSeen`, `lastConfirmed` (ms; the true ends fall between looks), `looksConfirmed`, `looksMissed`, `db` (open level; dB over the floor for shortwave; `null` if never sent), `rarity` (0 = heard at this local hour every recorded day of the last 30, 1 = never; `null` without history), and `alphaTag`, `tags`, `lat`, `lon` when known. Shortwave ids are `sw_<hz>`, from the HF survey. Load this once, then follow `latch` / `latchEnd` on the WS. Knobs: `config.latch` (`fullLookMs` 650, `missesToClose` 2, `fadeAfterMs` 5 min, `swFadeAfterMs` 45 min, `forgetAfterMs` 1 h, `closeCallMs` 60 s). |
| GET | `/api/hf/log` | HF reception log: `{ nights, night, rows }`, `?night=YYYY-MM-DD` (default latest). A row's `playedTs` is when it last played, `null` if never. |
| GET | `/api/logs` | See above (external consumer). |
| GET | `/api/weather` | See above (external consumer). |
| GET | `/api/space-weather` | `{ solarFlux, kp, r, s, g }` from NOAA SWPC, cached `display.hf.spaceWeatherMs` (30 min). Each is a number, or `null` when NOAA hasn't supplied it in the last 6 hours. `r`, `s`, `g` are storm scale levels, 0 = none. |
| GET | `/api/history` | Hit history; query params `since`, `until`, `freq`, `tag`, `kind`, `limit`. Labels resolved to current channel names. |
| GET | `/api/history/sites` | Transmitter sites (lat/lon/hits) with current channel names. |
| DELETE | `/api/history/alerts` | Clear all alert rows → `{ removed }` (hits/stats survive). |
| DELETE | `/api/history/alerts/:id` | Delete one alert row (`204`; `404` unknown). |
| GET | `/api/stats` | Aggregated stats since `?since` (default 24 h). |
| GET | `/api/recommendations/archive` | Channels heard once upon a time but silent for 30 days — archive candidates. |
| POST | `/api/power/estimate` | Run the CPU-budget estimator. |
| GET | `/api/radar` | Latest NEXRAD crop for the Weather Glass layer: `{ scanTime, fetchedAt, bounds:{n,s,e,w}, width, height, stale }` (`404` when `display.radar.enabled` is false, `503` before the first scan). Source: `display.radar.source` — `mrms` (default; IEM's MRMS SeamlessHSR `lcref`, NOAA-QC'd so clear-air insect/bird return is removed) or `n0q` (raw NEXRAD base reflectivity) — cropped to `display.radar.spanDeg` around the QTH. |
| GET | `/api/radar/frame` | The crop's raw reflectivity indices (`width·height` bytes, row-major, north row first; index 0 = no echo, else dBZ = −32 + 0.5·index, for either source), gzip'd, `ETag: "<scanTime>-<w>x<h>-<west>,<north>"` (`304` on `If-None-Match`). |
| GET | `/api/lightning?since=<epoch ms>` | GOES-19 GLM flashes inside `display.lightning.spanDeg` around the QTH, buffered for `display.lightning.bufferMs` (5 min): `{ flashes: [{ t, lat, lon, energyFj, areaKm2 }], stale, latestEnd }`. `t` = epoch ms of the flash's first event; `latestEnd` = scan end of the newest processed 20-s file (null before the first); `stale` = no file for `display.lightning.staleMs`. `since` omitted or invalid → the whole buffer. `404` when `display.lightning.enabled` is false. Source: NOAA `noaa-goes19` S3, `GLM-L2-LCFA`. |

`/api/system` `scanCoverage`:

- `scanCoverage` — `{ audible, silent, quiet, sweep, windowMs }` or `null`.
  Fractions (0–1) of the scanner's wall time over the last `windowMs`
  (10 min): holding for an audible open, holding for a silent one, plain
  quiet dwell, sweep stops. Wideband engine only. `silent` is always 0 since
  visual hold was retired (silent opens no longer hold); the field is kept for
  shape stability.

### Appliance plumbing

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/kiosk/reload` | Broadcast `{ type: "reload" }` over WS — the wall page reloads itself (fresh bundle, no systemd). |
| POST | `/api/kiosk/diag` | Wall-page render diagnostic, once per load: `{ renderingType, fps, p95Ms, maxMs, glass? }` → one `[kiosk]` journal line (`400` on a malformed body). `glass` is the Weather Glass layer status (`on`, `off:<reason>`). Also accepts a pacing report every 5 min from the kiosk, `{ kind: "pacing", glassRedrawsPerMin, smokeRendersPerMin? }` → `[kiosk] glass redraws=<n>/min smoke renders=<m>/min` (smoke renders should track smoke ticks, ≈ 60 000 / `display.glass.smokeStepMs`, not the redraw rate — the tell if the smoke cache stops working). |
| POST | `/api/kiosk/heartbeat` | Wall-watchdog beat, sent by the ambient pages every 15 s from inside a rAF → `204`. Only loopback beats count; when they stop for `config.wallWatchdog.staleMs` the backend restarts `kerchunk-display`. |
| POST | `/api/backend/restart` | `202`, then the backend exits for systemd to respawn (`503` when unavailable, e.g. tests). |
| POST | `/api/system/power` | `{ "action": "reboot" \| "poweroff" }` → `202`, then the helpers stop and `sudo -n /usr/bin/systemctl <action>` runs (`400` unknown action, `503` when unavailable, e.g. tests). On the Pi, `/etc/sudoers.d/kerchunk-power` allows the `kerchunk` user exactly these two commands. A refused command is logged and the backend exits 1, so systemd restarts it and the radio comes back. |
| POST | `/api/test/alert` | Fire a canned SAME alert banner for design/verification (`{ alphaTag }`; `{ "clear": true }` dismisses). |
| POST | `/api/test/tx` | Wall preview: play a synthetic transmission (`active` → `audible` → `signal`… → `release` → `audible(null)`) on a located channel over the WS only — no engine/audio/history. `{ channelId?, holdMs?, lat?, lon? }` (random located channel; hold 6000 ms, clamped 1000–60000; `lat`/`lon` override the broadcast location). A `cb_<n>` channelId (1–40) previews a CB transmission (no location; drives the CB wall). → `{ ok, channelId, holdMs }`; `404` if none. |
| POST | `/api/test/radar` | Wall preview: serve a staged reflectivity grid in place of the live radar scan, same crop. `{ indices, holdSeconds? }`: `indices` = base64 of `width × height` bytes (row-major, north row first; index = (dBZ + 32) × 2, 0 = no echo), held `holdSeconds` (600, clamped 5–3600), then the live scan returns by itself. `{ "clear": true }` restores it now. Broadcasts `radar` either way. `400` wrong size, `404` radar disabled, `503` before the first scan. `kiosk/scripts/preview-radar.mjs front\|supercell\|clear` builds and sends staged weather. |

### WebSocket `/ws`

One JSON message per event, `EngineEvent` union
(`kiosk/src/backend/engine/ScannerEngine.ts`): `active`, `audible`,
`release`, `idle`, `closecall`, `rf`, `tone`, `same`, `signal`, `tuned`,
`alert`, `aircraft`, `radar`, `lightning`, `status`, `statusChanged` (the mode or HF station changed: poll `/api/status`), `warmup`, `reload`, `error`, `latch` (`{ signal }`: one latched signal, as in `GET /api/signals`, is new or changed) and `latchEnd` (`{ id, reason }`: it stopped being shown; `reason` is `ended`, `missed`, `timer` for Close Call, or `forgotten`). `release` carries `reason: "hop"` when the radio left while the channel was still open, and none when the radio heard it end. `active` carries `db`, the helper's open level, when it sent one. `active`, `audible` and `idle` may carry `unproven: true`: they come from a helper restarted after a failure that hasn't yet outlasted a stall, so they don't clear an error (`status` `running` does). `tone`
(`{ channelId, ctcssHz?, dcs? }`) is the CTCSS tone and/or DCS code heard on
an open FM channel, once per transmission; `dcs` is in its on-air normal form
(`"047N"` for a `023I` transmitter — the two are identical on air). The server
keeps the latest as `channel.heardCtcssHz` / `channel.heardDcs`. Late joiners get
the last now-playing event and last non-empty aircraft snapshot replayed;
stuck clients (>512 KB buffered) get events dropped, not queued.
`radar` (`{ scanTime }`) fires once per new NEXRAD scan; pages then fetch
`/api/radar/frame`.
`lightning` (`{ flashes, clear? }`) carries each batch of fresh GLM flashes
(one per poll that found in-box flashes; a catch-up poll can merge several 20-s files). Pages schedule them locally
(`display.glass.lightning`); `clear: true` comes only from
`POST /api/test/lightning`.

### Static routes

`/`, `/map`, `/wall`, and `/art` all serve `index.html` (the frontend routes
on `location.pathname`); hashed assets are immutable, HTML always
revalidates.
