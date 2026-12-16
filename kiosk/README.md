# Kerchunk Kiosk — application

The scanner application: TypeScript backend (engine control, HTTP/WS API,
config), kiosk dashboard + web admin frontends, and the C++ DSP helper
`kerchunk-dsp` (`native/`, built by `npm run build`). The default **wideband engine**
demodulates every channel in a ~2.4 MHz window simultaneously behind the
`ScannerEngine` interface. It runs on a Raspberry Pi 4 with room to spare:
the whole backend averages about 0.4 of 4 cores with 32 lanes and Close Call on
([`bench/RESULTS-2026-12-15-pi4.md`](bench/RESULTS-2026-12-15-pi4.md)), so use
it there too. The original sequential `rtl_fm` engine remains as
`KERCHUNK_ENGINE=rtlfm`, a fallback only.

On a Pi, build `kerchunk-dsp` on the Pi itself (`-march=native`, so a binary
from another machine won't run). Its first start measures the FFT plans in the
background and saves them; every start after that loads them (#396).

Specs live in [../docs/superpowers/specs/](../docs/superpowers/specs/) —
start with the wideband engine (2026-06-03) and Close Call (2026-06-05).

## Develop on a Mac/PC (no dongle)

```sh
cd kiosk
npm install
# Terminal 1 — backend with the fake engine (no hardware needed):
USE_FAKE_ENGINE=1 KERCHUNK_CONFIG=/tmp/kc.json npm run dev:backend
# Terminal 2 — frontend dev server (proxies /api and /ws to :8080):
npm run dev:frontend
```

Open the Vite URL; `/` is the dashboard, `/admin` is the admin.

## Test

```sh
cd kiosk && npm test      # vitest (fake engine/helper, no hardware)
npm run test:native       # C++ DSP unit tests
```

## Deploy

The Pi backend is set up once with `./scripts/setup-kiosk-pi.sh` (headless by
default; see the [root README](../README.md)). After that,
`./scripts/deploy.sh` from the dev machine deploys `origin/main` to it over
SSH. See [../docs/DEPLOY.md](../docs/DEPLOY.md) for the frontend-only reload
path, the restart-cost caveats, and the MacBook appliance that runs until the
cut-over (#380).

## Squelch tuning

Squelch is per-channel power over an adaptive group noise floor **and** FM
quieting detection, with fade ramps, a speaker AGC/compressor that levels
every transmission, and a peak limiter. The defaults (thresholds, hang times,
fade/AGC/limiter constants) live in `native/src/constants.hpp`; the operator
knobs are `scan.openAboveFloorDb`, `scan.nativeQuietDb` (quieting, default −7
on the helper's own dB scale; lower = stricter), `scan.nativeAmGainDb`, and
the `audio.agc*` / `audio.limiter*` loudness knobs (see
[`docs/DEPLOY.md`](../docs/DEPLOY.md)) in config.
