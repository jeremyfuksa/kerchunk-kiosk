# Kerchunk Kiosk

A software-defined radio scanner appliance. A headless Raspberry Pi 4, RTL-SDR
dongles, and a native C++ DSP engine monitor **every channel in a ~2.4 MHz window
simultaneously** — no scan latency, no missed bursts inside a band group. The
Pi plays the scanner through its own headphone jack and serves the dashboard;
the wall is a full-screen browser on whatever machine drives the TV.

> **Moving (#372).** Until the cut-over (#380), the live appliance is still a
> lid-closed 2014 MacBook Pro on Ubuntu that runs everything, wall included.
> Its setup is under [Before the move](#before-the-move-the-macbook-appliance).

**v1.0 (MVP)** — live on hardware, operator-verified end to end.

## What it does

- **Wideband engine**: one persistent C++ DSP helper (`kerchunk-dsp`) samples a 2.4 MS/s
  I/Q window and demodulates up to 32 channels at once (configurable, 1–64); the SDR is opened once
  per boot and retuned live between band groups (group-hop) — the USB
  re-open thrash that kills `rtl_fm`-style scanners is structurally gone.
- **Real squelch**: per-channel power over an adaptive group noise floor AND
  FM quieting detection (power without a quieted carrier never opens — rejects
  spurs, AGC pumping, data bursts). ~30 ms audio gate with fade ramps, a
  speaker AGC/compressor that levels every transmission, and a peak limiter.
- **Close Call**: an FFT watches the whole tuned window for strong
  transmissions on non-configured frequencies; discoveries preempt the
  speaker, get identified against RepeaterBook / RadioReference, and are filed
  as disabled channels for review. Skip key + permanent lockouts.
- **Priority channels** (preempt within a group), **weather-only mode**
  (squelch-free NOAA hold), **SKIP** key, per-channel enable/priority.
- **Kiosk dashboard**: now-playing (true speaker ownership), live signal
  meter, recent-activity log. **Web admin** from any device, radio-first in
  four tabs: Radio (live display, skip/pause/lock out, volume),
  Tune (plain-language settings, saved as you go), Library (channels, banks,
  Close Call triage) and System (health, vitals, lockouts, power).
- **Appliance**: systemd-managed, comes back by itself after a reboot or a
  power cut, survives ALSA device-order races, audio settings persist. The
  wall client shows **No link to kiosk** when it can't reach the Pi, and
  settles into a dim clock card so nothing burns into the TV.

## Hardware

| Part | Notes |
|---|---|
| Raspberry Pi 4, 4 GB | Debian 13 / Raspberry Pi OS, SSD boot, official PSU, heatsink and fan |
| RTL-SDR dongles (RTL2832U + R820T) | Addressed by EEPROM serial: scan, weather, optionally ADS-B. ~2.4 MHz usable window, 24–1766 MHz |
| Speaker on the 3.5 mm jack | Scanner and AirPlay audio both come out of the Pi |
| Wall client | Any machine with a full browser, on the TV. An Ubuntu laptop is the tested setup |

The whole backend averages about 0.4 of the Pi's 4 cores with 32 lanes and
Close Call on, with no throttling (`kiosk/bench/RESULTS-2026-12-15-pi4.md`).

## Setup

**The Pi.** From a clone of the repo on a fresh Raspberry Pi OS install:

```sh
cd kiosk && ./scripts/setup-kiosk-pi.sh
```

Installs the SDR toolchain (rtl-sdr, multimon-ng, the C++ build deps for
`kerchunk-dsp`), a system Node, and `shairport-sync` for AirPlay; blacklists
the DVB kernel modules; creates the `kerchunk` service user, the app in
`/opt/kerchunk-kiosk` and state in `/var/lib/kerchunk-kiosk`; routes audio to
the headphone jack; seeds a config; and enables `kerchunk-kiosk.service`. No
browser or compositor. Admin at `http://<pi>:8080/admin` from anywhere on the
LAN; the dashboard at `http://<pi>:8080/dashboard`.

**The wall.** On the TV's machine:
`sudo bash kiosk/scripts/setup-display-client.sh`. See
[`docs/DEPLOY.md`](docs/DEPLOY.md#display-only-client-the-wall-on-another-machine-379).

**Deploying changes:** `kiosk/scripts/deploy.sh` from the dev machine (SSH to
the Pi, build, install, restart). Details in [`docs/DEPLOY.md`](docs/DEPLOY.md).

### Before the move: the MacBook appliance

On a fresh Ubuntu install, `sudo bash kiosk/scripts/setup-kiosk-ubuntu.sh &&
sudo reboot` sets up the old all-in-one appliance: the backend plus the wall
(cage + snap Chromium on tty1, lid ignored, sleep masked, internal panel off).
Deploy on it with `git pull && (cd kiosk && npm run build) && sudo systemctl
restart kerchunk-kiosk`. It stays installed but disabled for a week after the
cut-over, as the way back, then retires.

## Layout

- [`kiosk/`](kiosk/) — the application (TypeScript backend + frontends, C++
  DSP helper under `kiosk/native/`, systemd units, setup scripts, tests)
- [`docs/superpowers/specs/`](docs/superpowers/specs/) — design specs
  (wideband engine, Close Call, …)
- [`docs/Kerchunk Vision.md`](docs/Kerchunk%20Vision.md) — the original
  pocket-scanner vision this project pivoted from
- [`docs/Kerchunk Go Feasibility.md`](docs/Kerchunk%20Go%20Feasibility.md) —
  hardware feasibility study for the tiny in-car scanner (ESP32 vs Pi-class
  vs ESP32-P4 tracks, power/thermal budgets, sprint plans)
- [`bench/`](bench/), [`kiosk/bench/`](kiosk/bench/) — feasibility-spike
  protocols and measured results

## Development

```sh
cd kiosk
npm install
npm test                 # vitest, no hardware needed (fake engine/helper)
npm run test:native      # C++ DSP unit tests (needs cmake + the native build deps)
USE_FAKE_ENGINE=1 KERCHUNK_CONFIG=/tmp/kc.json npm run dev:backend
npm run dev:frontend     # vite dev server, proxies /api + /ws
```

Engine selection: `KERCHUNK_ENGINE=wideband|native|rtlfm|fake` (default
`wideband`; `native` is an alias for it; `rtlfm` is the sequential fallback).
`npm run build` compiles the `kerchunk-dsp` helper with cmake.

## Post-MVP backlog

Much of the original backlog has shipped: Close Call band-sweep
(`scan.sweepRanges`), AM demod, multi-SDR (a dedicated low-rate NOAA/SAME
weather receiver), opt-in transcription (later removed). The
polyphase channelizer was evaluated and declined (DSP-rewrite risk with no
driving need). Still open: RepeaterBook API token (pending approval), ADS-B
on a third SDR, further ambient/art skins, per-bank gain, trunking (P25).
The live backlog is [`docs/ROADMAP.md`](docs/ROADMAP.md).
