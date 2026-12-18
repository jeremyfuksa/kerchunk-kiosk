# CLAUDE.md

Guidance for working in this repo. The READMEs cover *what* Kerchunk is and how
to run it — read [`README.md`](README.md) and [`kiosk/README.md`](kiosk/README.md)
first. This file is the *how to change it* layer: the conventions and gotchas
that are easy to get wrong.

## What you're standing on

Kerchunk is an SDR scanner **appliance**: a headless Raspberry Pi 4 (4 GB,
Debian 13), RTL-SDR dongles, and a persistent native C++ DSP helper
(`kerchunk-dsp`, `kiosk/native/`) that demodulates every channel in a ~2.4 MHz
window at once. The Pi plays the scanner through its own headphone jack and
serves the pages; the wall is a browser on a separate machine on the TV
(`kiosk/scripts/setup-display-client.sh`). Stack: TypeScript (Node ≥24, ESM) backend +
vanilla-TS/Vite frontends, the C++ DSP helper (cmake; librtlsdr, FFTW, ALSA),
zod-validated config, systemd. **No frontend framework — vanilla TS
only.** Icons are `lucide-static` only, never hand-rolled SVG (operator
mandate).

**Two machines.** The Pi (`kiosk`, on the tailnet too) is the backend and the
live radio the operator listens to. On it the repo clone is `~/kerchunk-kiosk`,
the deployed app is `/opt/kerchunk-kiosk` and runs as the `kerchunk` user, and
state is in `/var/lib/kerchunk-kiosk`. The old appliance, a 2014 MacBook Pro on
Ubuntu (`kiosk-old.local`, user `kiosk`), now only draws the wall on the TV as
a display-only client; its backend was removed in the move (#380). Restart
whatever a change needs to prove it; a backend restart only interrupts audio
for a moment.

## The API has an external consumer

**jeremyfuksa.com polls `/api/status`, `/api/logs`, and `/api/weather` over
the Tailscale tailnet (`http://kiosk:8080`)** — changing those response
shapes breaks a live external site, not just the local frontends. It polls
**sequentially, never in parallel**, because the appliance has been observed
to deadlock on 2+ concurrent requests; don't "optimize" that on either side.
The full HTTP/WS surface is documented in [`docs/API.md`](docs/API.md) —
update it when routes change.

## Git workflow

**Every change ships through a pull request — never commit directly to `main`.**
Branch off `main` (`feat/*`, `fix/*`, `chore/*`, `docs/*`), then push the branch,
open a PR, and merge it on GitHub. `main` is never touched directly. Do not push
commits straight to `main`, and do not fast-forward local work onto `main` to
bypass review.

**Prove on hardware before the PR (the normal flow).** Work usually happens
directly on the backend machine, where you can build and deploy locally to prove a
change against real hardware. The order is: branch → build/deploy/prove on the
kiosk → push → PR → merge. The PR comes *after* the change is proven, not before.

**Off-machine is the exception.** When working from another machine (no kiosk
hardware to prove against), there's nothing to deploy locally — go straight to
branch → push → PR → merge and prove it after it lands. If a change has already
landed on local `main` by mistake, move it onto a branch and reset `main` to
`origin/main` before opening the PR.

**Clean up after every merge, without being asked.** Merge with
`gh pr merge <n> --merge --delete-branch`, then
`git checkout main && git pull --ff-only && git fetch --prune` and
`git branch -d <branch>`. A repo-local hook (`.claude/settings.json`,
PostToolUse on `gh pr merge`) also auto-deletes local branches already merged
to `main` — a branch vanishing right after a merge is the hook working, not
data loss.

## Where the code is

All application code, tests, and commands live under **`kiosk/`** — `cd kiosk`
before running anything. The repo root holds docs, bench notes, this file, and
`scripts/setup-pi.sh` — the old Pi-era bench bootstrap, not the Pi setup
(that is `kiosk/scripts/setup-kiosk-pi.sh`; see [`docs/DEPLOY.md`](docs/DEPLOY.md)).

- `kiosk/src/backend/` — server, engines (`engine/`), config (`config/`),
  lookup/identification providers, SAME/weather, aircraft feed.
- `kiosk/src/frontend/` — four surfaces: `dashboard/` (the wall view —
  the fullscreen map *is* the dashboard), `admin/` (web admin from any
  device), `wall/` and `art/` (ambient canvas skins), plus `map/` (shared map
  layers) and `lib/`.
- `kiosk/test/` — vitest suite; `test/fakes/` has the fake engine + helper.
- `kiosk/systemd/`, `kiosk/scripts/` — units and setup scripts: `*-pi*` and
  the unsuffixed units for the Pi, `*-ubuntu*` for the MacBook,
  `*-client*` and `display-client/` for the wall on the TV.

## Commands (from `kiosk/`)

```sh
npm test                 # vitest, no hardware needed (FakeEngine + fake helper)
npm run test:native      # C++ DSP unit tests — builds native/build/kerchunk-dsp-tests
npm run build            # build:frontend (vite) + build:backend (tsc) + build:native:dist (cmake → dist/backend/engine/kerchunk-dsp)
npm run typecheck        # BOTH tsconfigs; vite does NOT typecheck (see below)
npm run dev:frontend     # vite dev server, proxies /api + /ws to :8080
USE_FAKE_ENGINE=1 KERCHUNK_CONFIG=/tmp/kc.json npm run dev:backend
```

`npm run build` also compiles the DSP helper (`build:native:dist`,
`kiosk/native/`) via cmake/C++ at `--parallel 2`. On the appliance that's a
real compile, not just `tsc`/`vite`. The
binary is installed into `dist/` via temp file + `mv`, so rebuilding under a
running helper is safe.

## Deploy

**The Pi:** `kiosk/scripts/deploy.sh` from the dev machine or on the Pi itself;
it targets `admin@kiosk.local`, or `admin@localhost` on the Pi
(`KERCHUNK_PI_HOST` overrides). It resets the Pi's clone to
`origin/main`, builds, installs to `/opt/kerchunk-kiosk` and restarts
`kerchunk-kiosk`. It needs passwordless `sudo` for the SSH user, which the
Pi's `admin` user has. There is one service, `kerchunk-kiosk`; no wall runs on the Pi.

**The wall client (kiosk-old):** `setup-display-client.sh` installs the shell
into `/usr/local/lib/kerchunk-display/`; it doesn't run the backend. A
frontend-only change needs no backend restart (below); a backend restart
briefly interrupts audio and replays the warm-up overlay on the wall.

- **Frontend-only change:** `npm run build` (or at least `build:frontend` +
  `npm run typecheck` — vite/esbuild does no type checking, and a type error
  once shipped silently and killed the kiosk map. Use the npm script, not a
  bare `tsc -p tsconfig.json`: that config emits and covers only `src/backend`
  + `src/frontend/lib`, so for years it did **not** check admin, dashboard,
  wall, art or map — the exact surfaces that lesson was about. `typecheck`
  runs it plus `tsconfig.frontend.json`, which covers the rest. #224), then
  `curl -X POST localhost:8080/api/kiosk/reload` to refresh the wall page. A
  reload POST right after a backend restart can race the WS reconnect — wait
  a beat or re-send.
- **Services.** On the Pi, `kerchunk-kiosk` is the backend. On the wall client
  (kiosk-old), `kerchunk-display-shell` serves the link-down screen and
  reloads a dashboard whose heartbeat stops, and `kerchunk-display` runs
  chromium. If the wall page wedges or goes stale, restart `kerchunk-display`
  on kiosk-old. Don't bounce the
  backend for a frozen page. `POST /api/kiosk/reload` reaches every open
  dashboard, local or remote.
- **Hand-editing `config.json`:** stop `kerchunk-kiosk` first, or the running
  server will clobber your edit on its next persist.
- Config-only changes via `PUT /api/config` — non-scan fields (e.g. `alerts`)
  apply live with no engine restart.
- Thermal self-protect: `config.thermal` `{ tripC, recoverC }` (90/78 default,
  75/68 seeded on a Pi; recover must be below trip). At the trip the engine
  sheds Close Call and sweeps; System health alerts at the trip and 3 °C under.

## Conventions that bite

- **ESM, `.js` import extensions.** `package.json` is `"type": "module"` (Node
  ≥24). Relative imports must carry the `.js` extension even from `.ts` source
  (`import { createServer } from "./server.js"`). Omitting it breaks the build.
- **`tsconfig` is `strict` + `noUncheckedIndexedAccess`.** Indexed access
  (`arr[i]`, `map[key]`) is typed `T | undefined`; handle the undefined case.
- **The DSP helper is not TypeScript.** `kerchunk-dsp` is built by
  `build:native:dist` (part of `npm run build`), not `tsc` — a bare
  `build:backend` leaves `dist/` without (or with a stale) helper. Squelch
  defaults live in `kiosk/native/src/constants.hpp`; the operator-facing
  knobs are `config.scan.nativeQuietDb` (`--quiet-db`) and
  `config.scan.nativeAmGainDb` (`--am-gain-db`, the AM pre-gain into the AGC),
  `config.scan.fmAudioLpfHz` (`--audio-lpf-hz`, FM weak-signal hiss),
  `config.scan.fmAudioHpfHz` (`--audio-hpf-hz`, CTCSS hum; 0 = off),
  `config.scan.nativeSsbGainDb` (`--ssb-gain-db`, the LSB pre-gain into the AGC).
  Tuner correction: `config.radios[].ppm` (`--ppm`; boot-read, restart
  `kerchunk-kiosk`).
  Group shape: `config.scan.lanesPerGroup` (`--lanes`, 12, 1…64) and
  `config.scan.sampleRateHz` (`--rate`, 2 400 000, 900k…3.2M in 50 kHz steps)
  with `windowBandwidthHz` (2 MHz, ≤ rate − 50 kHz — schema-enforced).
  Speaker loudness is a per-transmission AGC + peak limiter in the helper
  (the per-channel `levelTrimDb` learner is gone; old configs strip it):
  `config.audio.agcTargetDb` (−18) / `agcMaxGainDb` (15) / `agcMinGainDb`
  (−20) / `agcAttackMs` (10) / `agcReleaseMs` (400) / `agcHoldBelowDb` (−50)
  / `limiterCeiling` (0.7) / `limiterReleaseMs` (50) → `--agc-*` /
  `--limiter-*`, scanner helper only. Changing one via `PUT /api/config`
  respawns only the scanner helper; volume/mute stay live.
  Scan scheduling is Node-side and live (no respawn): `config.scan.autoDwell`
  and `priorityRevisit`. Speaker gate: `config.audio.audibleFamilies`
  (default air/rail/marine/ham/gmrs; weather always) — every other family is
  SILENT: lane + history + map, never the speaker, never scan time (no hold,
  no dwell re-arm). Close Call hits
  follow it through the tune's `ccAudibleHz` ranges. Audible holds keep
  `maxHoldMs`.
- **ALSA is addressed by name** — card indices swap across boots. On the Pi
  the `kerchunk` sink (`/etc/asound.conf`, from `systemd/asound.conf.pi`) is
  `plughw:CARD=Headphones,DEV=0`, with `audio.mixerCard: "Headphones"` and its
  one control, `PCM` (#376). On the MacBook it is `plughw:CARD=PCH,DEV=0`. The sink is exclusive (no dmix): exactly one process owns
  audio.
- **SDRs are addressed by EEPROM serial** (`radios[].serial`, e.g. KIOSK01 =
  scan, KIOSK03 = weather; `port` is the fallback). Don't resurrect
  devnum/index addressing — it enumerated non-deterministically.

## Do-not-undo invariants

Hard-won fixes that look like cleanup targets. Each one broke in production;
do not "simplify" them away:

- **Boot goes through `toScanConfig`.** Boot must start the engine through the
  *same* `toScanConfig` path the API uses — a hand-built boot payload once
  dropped `knownHz` and made every reboot re-discover all filed frequencies.
- **SAME break-in is a `retune()`, never `stop()+start()`.** The weather
  break-in re-points the live helper; a restart replays the warm-up
  overlay, chops audio, and wipes the alert banner.
  One exception: from CB on SpyServer a retune can't change radios, so
  `WidebandEngine.respawnForSource` respawns the helper. It must stay silent:
  no warm-up events and no `stopped` state (about 1.0 s to NWR audio, operator
  approved 2026-11-02; `docs/bench/2026-11-hf-proofs.md`).
- **The `breakIn` guard in `server.ts` stays.** While a break-in holds the
  scanner on NWR, safetyMode logs temperature but must not bounce the engine —
  the restart cold-start spikes *caused* the overheating oscillation it tried
  to cure.
- **The weather helper runs at `niceness: 19`** — keep the scanner's audio
  thread first. At equal priority a second helper competed with it and the
  live repeater sounded choppy. Any additional radio helper gets niced down
  too.
- **WirePlumber is disabled on the scanner's audio card** (MacBook; the
  headless Pi runs no PipeWire).
  `kiosk/systemd/wireplumber-kerchunk-scanner-card.conf` (installed to
  `/etc/wireplumber/wireplumber.conf.d/`) sets `device.disabled` on the PCH
  card. Without it PipeWire claims the card at login — winning the boot race
  against the backend and its helper — and writes its default
  route volume (0.064 → −23.5 dB) over the ALSA `Master` control the backend
  owns, so the admin volume slider and the hardware disagree after every boot.
- **The engine must always drain the helper's fd-3 audio tee** (feeds Close
  Call recording) or the helper blocks.
- **Wideband hold-through is capped** (PR #194) so a stuck-open lane can't
  park the scanner on one window forever.
- **No `backdrop-filter` blur or full-screen overlays above the animating
  map** — measured +6 °C.
- **The kiosk camera stays still and the glass layer stays event-paced.**
  Camera moves made Google re-lay-out the vector map on the CPU at every hit,
  and continuous glass redraws (haze 0.35) drove the box to its 90 °C trip on
  2026-10-01. Don't add standing animation (breathing, drifting haze, smooth
  long fades) without a thermal A/B.

## Verifying changes

- **Logic:** `npm test` (and `npm run test:native` when touching `kiosk/native/`).
  Unit-test pure accumulator/loop logic headless-safe.
- **Anything audible/RF:** prove it on the live appliance by ear; the operator
  verifies within minutes.
- **Anything visual:** headless chromium verification is a dead end on this
  box (snap confinement blocks CDP; `--virtual-time-budget` stalls `fetch`).
  Instead screenshot the **live** wall on the machine that draws it: the
  wall client on the TV, `kiosk-old.local`, where cage runs as the uid-1000
  `kiosk` user, so over SSH:
  `XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-0 grim /tmp/claude-1000/kiosk.png`
  then Read the PNG (copy it back with `scp` from the client). The headless
  Pi has no screen to capture. After a new build, reload the wall
  (`POST /api/kiosk/reload`, or restart `kerchunk-display` where it runs) and
  wait ~12–15 s before capturing.
- **Previewing wall states:** the wall is a passive display — no mouse or
  keyboard. Drive states server-side (e.g. `POST /api/test/alert
  {alphaTag}`; `{clear:true}` dismisses; `POST /api/test/tx` for hits;
  `node scripts/preview-radar.mjs front|supercell|clear` for staged weather)
  and cycle variants from a script so the operator just watches. The storm card and the corner render the same
  with or without a Google Maps key (no key = a centred layout with Recently
  heard).

## Definition of done

A change is finished when all of these hold — report each honestly:

1. `npm test` passes, and `npm run test:native` passes (C++ DSP unit tests).
2. `npm run typecheck` is clean (vite won't catch it, and neither tsconfig
   covers the other — the script runs both).
3. Full `npm run build` succeeds.
4. Proven on hardware per "Verifying changes" (or explicitly flagged as
   awaiting on-hardware proof, in the off-machine flow).
5. Behavior knobs are exposed in config, not hardcoded, and their location is
   stated.
6. PR opened from a branch; after merge, the branch is deleted and pruned.

What CI actually runs (`.github/workflows/ci.yml`, every PR and push to
`main`, GitHub-hosted Linux): `npm ci`, `npm run typecheck` (both tsconfigs),
`npm run build:backend` (`tsc` emit), `npm test` (vitest), and
`npm run build:frontend`; a separate job installs the native build deps and
runs `npm run test:native`. CI never touches hardware — so 4 remains on you
even with green checks.

## Architecture notes

- **CB mode** (`POST /api/mode {mode:"cb"}`, PR #296): the scanner listens to CB only
  (`config.cb.channels`, names `config.cb.names`), never in the scan rotation or on the
  map. The kiosk swaps to the CB stage, The Horizon (spec 2026-11-03-cb-horizon: `dashboard/cbDial.ts` model,
  `cbView.ts` text, `cbHorizon.ts` sky and masts, `cbRings.ts` the only moving layer, `.cbStage`), pausing the map via `MapHandle.pause()`. Knobs:
  `display.cb.fadeStepsMin` / `stepTickMs` / `logRows`.
  `config.spyserver` (`host`, `port` 5555, `gain`, `digitalGain`, `audioBufferMs` 500, `amAudioLpfHz` for AM on this path; air band never gets it) puts CB on
  the Airspy HF+: window 600 kHz, helper rate 750 kHz, 40 lanes (`SPY_LANES`, so all 40 channels), and
  `--audio-buffer-ms` for Wi-Fi bursts, so audio plays about 500 ms behind the wall. Absent = CB on the scan radio.
  `POST /api/monitor` below 30 MHz uses it too (no SAME break-in, as with any monitor).
  LSB channels: `config.cb.modes` (default `{"38":"lsb"}`, which takes channel 32's lane in
  the default set); SSB squelch `cb.ssbOpenDb` / `cb.ssbHangMs` (1500). LSB lanes squelch on
  sideband energy against their own floor, never the shared one (spec 2026-10-15).
- **Home mode** (`POST /api/mode {mode:"home"}`, #385, spec 2026-12-15-home-view): the scan's channels
  sampled fairly while nobody listens. `toScanConfig` → `homeScanConfig` makes every channel silent,
  drops bank `dwellWeight`, turns off autoDwell and priority revisits, empties `ccAudibleHz`, uses
  `config.scan.homeDwellMs` (1000, min 650: a lane needs ~0.6 s after a hop to open) and sets
  `neverHold`, so `WidebandEngine` never holds or re-arms a dwell, not even for a Close Call lane or an
  alert pull-in. Same lanes and rate as scan, so switching is a retune. The wall shows the city map
  (pill "Home") until the home picture exists (#389). A SAME break-in returns to home.
- **The latch** (`latch.ts`, #386): what's on, kept until a look says otherwise; the home picture
  will draw from it. Pure, fed every engine event in `server.ts`, ticked every 5 s, served by
  `GET /api/signals` and WS `latch` / `latchEnd`. It depends on `release` carrying `reason: "hop"`
  from `releaseOpenOnHop` (a hop is not an end) and on `tuned.channelIds` (what a look covered).
  Close Call (`cc_<hz>`) ends on a timer; shortwave latches from the HF survey, only in HF mode.
  Rarity: `rarity.ts`, by frequency from `history.db` for the local hour, one query an hour.
  Knobs: `config.latch`.
- **HF mode** (`POST /api/mode {mode:"hf"}`, needs `config.spyserver`): `hf/sweep.ts` decides (pure),
  and its default bands stay out of US ham bands (operator, 2026-11-03; a test holds them to it).
  `hf/controller.ts` drives it. One window at a time on a fixed timer, playing one in-band carrier the
  survey found. It stays on shortwave until the operator changes mode: CB is its own manual mode, never
  an automatic hop (operator, 2026-11-03). Shortwave
  stays out of the activity log and history (`isSharedActivity`), so it doesn't reach jeremyfuksa.com.
  A station is only named if the survey shows a carrier (`hasCarrier`: steady, on the raster).
  Knobs: `config.hf` (`windowMs`, `emptyWindowMs` (absent = every window runs its full time), `minListenDb`, `cooldownMs`, `fadeMs`, `carrierSteadyDb`, `carrierRasterHz`, `bands`). Mode survives restarts in `mode.json` beside the config.
  The wall is the Atlas (spec 2026-11-03-hf-atlas), Miller centred on home (`dashboard/miller.ts`; `world.svg` is generated to match by `scripts/gen-atlas-land.mjs`, so changing one means regenerating it): `dashboard/greyline.ts` (sky), `atlas.ts` (traces, dots, band colours, hit logic),
  `hitAnim.ts` (the only moving layer), `hfView.ts` (text). Four stacked layers: sky, land and dots, traces, live. A hit must never repaint the
  still ones. Space weather (`spaceWeather.ts`, `GET /api/space-weather`, `dashboard/spaceWeatherView.ts`) sits under the clock with a band-condition light; display only, it never steers the sweep. Knobs: `display.hf` (`spaceWeatherMs`, `spaceWeatherShow`, `spaceWeatherFairKp`, `spaceWeatherPoorKp`, `spaceWeatherFairFlux`, `greylineStepMs`, `traceOpacity`, `traceFadeMs`, `hit*Ms`, `zoomMs`), read at page load. The WS event `statusChanged`
  makes the wall poll at once, because `/api/status` alone would make hits up to 5 s late.
  Pulses on the live trace animate transforms and opacity only. The zoom to and from map mode (`dashboard/zoom.ts`) also animates
  `filter: blur()`, only while it runs, and it moves one flat canvas picture of the Atlas, never the live layers: scaling those left
  the landing part-painted. The zoom never moves the Google map's camera.
  Reception log: `hf/receptionLog.ts`, its own `reception.db` (never pruned), admin Log tab, `GET /api/hf/log`. Its `window_visit` table records every stay on a window, empty ones too, for #341.
  Schedules: `hf/schedule.ts` + `scheduleStore.ts` fetch EiBi (HTTP only, its cert is expired), Aoki and HFCC
  daily into `schedules/` beside the config, keeping the last good copy. Runtime only, never in the repo:
  Aoki and HFCC state no redistribution terms. Station names are always "likely".
- **AirPlay** (`airplay.ts`, `config.airplay` `{enabled, name, niceness, volumeRangeDb, gainDb}`, live via `PUT /api/config`):
  shairport-sync (distro package, classic AirPlay, its system service disabled) runs as a niced child
  of the backend. Its play hooks call `POST /api/airplay/play|stop`, and the scanner helper closes or
  reopens the card with the `speaker` command (`--speaker-released` at spawn), never a restart.
  Weather wins: weather mode (break-in or chosen) stops the receiver (`syncAirplay` in `server.ts`).
  AirPlay plays through the same volume as the scanner, raised by `gainDb` (8) while it
  plays (`volumeBoostDb`, applied in `index.ts` releaseSpeaker and `mixerOpts`). The scanner's
  mute is the scanner's only (operator, 2026-12-03): the card is unmuted while the phone plays
  (`overridesMute`), and `config.audio.muted` goes back on before the scanner reclaims the card.
  The wall's Sleeve (`dashboard/sleeveView.ts`): a new track covers every stage with the full Sleeve
  (`.sleeveStage`, map paused): cover, title, artist, album, and one line on what the radio last heard.
  After `display.sleeve.fullMs` (5 s; 0 = never) it shrinks to a credit in the bottom-right corner
  (`.sleeveCredit`, #391) and the stage underneath runs. A page loaded mid-song starts at the credit,
  and cover art arriving late is not a new track. The one cover element slides between the two spots
  (transform only); a new picture replaces the old only once loaded. Track
  info comes from shairport-sync's metadata FIFO (`airplayMeta.ts`, `shairport-metadata.pipe` beside
  the config). The wash behind the cover is painted once per picture; nothing on it moves.
- **Engine abstraction.** Everything runs behind the `ScannerEngine` interface
  (`src/backend/engine/`), with three implementations: `WidebandEngine`
  (default; spawns the `kerchunk-dsp` C++ helper), `RtlFmEngine` (sequential
  fallback) and `FakeEngine` (tests). `WidebandEngine` passes `--quiet-db` from
  `scan.nativeQuietDb` (kerchunk-dsp's own dB scale, default −7) and runs
  liveness watchdogs (ready-timeout and silence-timeout) on the helper.
  Selected via `KERCHUNK_ENGINE=wideband|native|rtlfm|fake` — `native` is an
  alias for `wideband` (the MacBook's systemd drop-in still sets it). Because tests use `FakeEngine`,
  the whole suite runs with no SDR attached.
- **The engine never sees banks.** The server resolves per-channel scan
  overrides into a concrete `ScanChannel` before handing config to the engine.
- **Dependency injection.** `createServer(deps: ServerDeps)` takes every
  collaborator (engine, config store, lookups, history, …) as an argument;
  `index.ts` wires the real ones and tests pass fakes.
- **Config is the single source of truth.** `ConfigStore` persists a zod-
  validated shape (`src/backend/config/schema.ts`). The server owns the
  derived `knownHz`/lockout lists (channels + discoveries + lockouts) and
  Close Call suppression.
- **Lane slots are a spawn-time knob.** `kerchunk-dsp` builds `--lanes` slots
  at spawn (`scan.lanesPerGroup`, default 12, max 64 = `MAX_LANES` in
  `native/src/constants.hpp`; the background/SAME lane is always the LAST
  slot). The front-end rate is `--rate` (`scan.sampleRateHz`, default 2.4 Msps)
  and the grouping window `scan.windowBandwidthHz` (default 2 MHz, must be ≤
  rate − 50 kHz). Grouping caps groups at the lane count, so a slot's FM/AM
  demod chosen per `tune` always fits (parked slots skip their extract+IFFT):
  channel edits, AM lanes and break-ins `retune()` in place. Respawns: an
  emptied channel set (to release the SDR), or a change to the lane count or
  rate. The weather helper pins 2 lanes at 250 kHz (`index.ts`).
- **Two engine instances can run at once:** the scanner (serial KIOSK01) and a
  low-rate (250 kHz) decode-only weather monitor (KIOSK03) watching NWR for
  SAME. Both share one antenna via a splitter; only the scanner owns audio.
  Roles bind in `config.radios` (`scan`/`weather`/`adsb`). During a SAME
  break-in, EOM (`NNNN`) resumes scanning after an 8 s grace window
  (`server.ts`), ending the alert hold early when the broadcast stops.
- **Identification chain** for naming discoveries: RepeaterBook (dormant,
  token pending) → MyGMRS → RadioReference → FccProx → BusinessGuess (Google
  Places, deliberately last — it only guesses when the authoritative
  providers come up empty); later providers merge in missing location data. Every
  lookup secret — `config.lookup.apiToken`, `radioReference` credentials,
  `config.display.placesApiKey` — lives in the appliance's config file
  (`config/schema.ts`), **not** env vars and never the repo.
- **Weather Glass layer** (`src/frontend/map/glass*.ts`): one `WebGLOverlayView`
  inside Google's GL context draws radar (backend `/api/radar`, QC'd MRMS by
  default) and transmissions. It is **event-paced**: every glass frame
  re-composites the whole map, so `glassState.frame()` reports `continuous` /
  `nextChangeAt` and the layer redraws only then (`display.glass.*`). The
  kiosk camera is a **fixed stage** (`display.camera.follow` false).
  Released transmissions become **smoke** (`glassState` puffs): each drifts
  downwind with the dashboard's `/api/weather` wind (`lib/wind.ts`, no second
  poll) for `display.glass.smokeLifeMs`, changing only on one shared
  `smokeStepMs` tick — the knob that trades stare-ability against heat.
  Site markers stay quiet under the glass: `display.pins` (`dot`, 9 px
  arm's-length; `pin` = the old service teardrops).
  Colour is family + site (spec 2026-10-04): `lib/serviceColor.ts`
  `FAMILY_OKLCH` is the one palette (pin SVGs are drift-tested against it);
  `display.glass.siteColor` (`site` | `service`) and `hueDominance` (1 = old
  averaged smoke) tune the glass.
  Silent hits with no location glow at a stable invented spot per frequency
  (`map/scatter.ts`, `display.glass.scatter`) — glass only, no marker. Live
  fronts throw embers on `display.glass.liveSparkStepMs` (750; 0 = off),
  only while something is on the air.

## Product direction

- **Agreed direction, not built yet (2026-12-15).** Two tracks, in this order:
  1. **Move the backend to a Raspberry Pi 4** with no behaviour change (#372).
     The wall becomes a browser on the TV's own machine.
  2. **The home view** (#383): one silent picture of all radio activity, with
     today's modes becoming places to listen. Read
     [`docs/superpowers/specs/2026-12-15-home-view-design.md`](docs/superpowers/specs/2026-12-15-home-view-design.md)
     before touching scanning, the wall, modes or AirPlay. It records what was
     rejected and why.

  Don't mix the two in one PR. If something sounds or looks wrong, it has to be
  clear which change did it. The move is done (#380): the Pi is the live
  radio.
- **The look of home is the operator's to pick**, on the TV, from prototypes
  that replay real recorded days (#388). Never choose it for them, and never
  judge one on invented data.
- **Recorded data stays out of this repo.** It is public.
- **Backlog and design decisions live in [`docs/ROADMAP.md`](docs/ROADMAP.md)**
  — the single source of truth for what to build; specs in
  `docs/superpowers/specs/`. Consult it before proposing anything.
- The operator's style is **tighten-before-expand**: don't pitch new features
  or re-pitch explicitly tabled ideas (e.g. more SDR hardware) unprompted.
  Small PRs, merged fast, tested by ear within minutes.
- UI structure/visual work must be *designed, not rearranged* — use the design
  skills and a brainstorm → mockups → pick flow for new surfaces.

## Other

- Env vars: `PORT` (8080), `KERCHUNK_CONFIG`, `KERCHUNK_STATIC`,
  `KERCHUNK_ENGINE=wideband|native|rtlfm|fake`, `USE_FAKE_ENGINE`.
- Deploy details (the Pi, the wall client, and the retired all-in-one appliance): [`docs/DEPLOY.md`](docs/DEPLOY.md).
