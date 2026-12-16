import { WebSocketServer } from "ws";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { powerAction as runPowerAction } from "./power.js";
import { fileURLToPath } from "node:url";
import { createServer, isSharedActivity } from "./server.js";
import { ModeStore } from "./modeStore.js";
import { ReceptionLog } from "./hf/receptionLog.js";
import { ScheduleStore } from "./hf/scheduleStore.js";
import { ConfigStore } from "./config/ConfigStore.js";
import { ActivityLog } from "./activityLog.js";
import { WsHub } from "./ws.js";
import { RtlFmEngine } from "./engine/RtlFmEngine.js";
import { FakeEngine } from "./engine/FakeEngine.js";
import { WidebandEngine } from "./engine/WidebandEngine.js";
import { rtlIndexForPort } from "./radios.js";
import { setVolume, setMuted, watchOutput } from "./audio.js";
import { RepeaterBook } from "./repeaterbook.js";
import { RadioReference } from "./radioreference.js";
import { MyGmrs } from "./mygmrs.js";
import { FccProx } from "./fccprox.js";
import { BusinessGuess } from "./businessGuess.js";
import { AircraftFeed } from "./aircraft.js";
import { RadarFeed } from "./radar/RadarFeed.js";
import { LightningFeed } from "./lightning/LightningFeed.js";
import { composeLookups, type LookupProvider } from "./lookup.js";
import { NwsWeather } from "./weather.js";
import { SpaceWeather } from "./spaceWeather.js";
import { HistoryStore } from "./history.js";
import { dirname } from "node:path";
import { AirplayReceiver } from "./airplay.js";
import type { EngineEvent } from "./engine/ScannerEngine.js";
import { WallWatchdog, wallWatchdogSchema } from "./wallWatchdog.js";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";

// Happy-eyeballs per-address connect window for every outbound fetch (IEM,
// NWS, lookups). Node's 250 ms default intermittently fails ETIMEDOUT here:
// the box has no IPv6 route, so the IPv4 attempt is the only one, and on the
// kiosk's Wi-Fi its handshake sometimes needs longer. Seen as "[radar] feed
// error: fetch failed"; with 2 s, repeated probes all connected.
const CONNECT_ATTEMPT_TIMEOUT_MS = 2_000;
setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);

const PORT = Number(process.env.PORT ?? 8080);
const CONFIG_PATH = process.env.KERCHUNK_CONFIG ?? "/var/lib/kerchunk-kiosk/config.json";
const STATIC_DIR = process.env.KERCHUNK_STATIC
  ?? join(fileURLToPath(new URL("../frontend", import.meta.url)));
// Engine selection: KERCHUNK_ENGINE=wideband|native|rtlfm|fake. USE_FAKE_ENGINE=1
// is honored as the legacy spelling of "fake". Default is the wideband engine
// (WidebandEngine driving the native kerchunk-dsp helper: simultaneous
// multi-channel, zero device re-opens). "native" is an alias for "wideband" —
// kept because the appliance's systemd drop-in still sets it from the A/B era.
// rtlfm remains selectable as the sequential fallback.
const engineKind = process.env.KERCHUNK_ENGINE
  ?? (process.env.USE_FAKE_ENGINE === "1" ? "fake" : "wideband");
const widebandFamily = engineKind === "wideband" || engineKind === "native";
// A typo'd KERCHUNK_ENGINE (e.g. "Native", "gr") silently falls through to
// rtlfm below — warn so it shows up in the boot log instead of just quietly
// running the wrong engine.
if (!["wideband", "native", "rtlfm", "fake"].includes(engineKind)) {
  console.warn(`[index] unknown KERCHUNK_ENGINE=${JSON.stringify(engineKind)}; falling back to rtlfm`);
}

const configStore = new ConfigStore(CONFIG_PATH);
const config = configStore.load();
const activityLog = new ActivityLog(500);
const wsHub = new WsHub();
// Map persisted scan tuning onto the engine's PCM-energy squelch: squelchLevel
// is the RMS open-threshold, dwellMs is the silence hang time before hopping.
// Multi-SDR (Idea 10): roles bind to USB PORTS (these clones ignore EEPROM
// serials). The librtlsdr index is resolved fresh at every helper spawn —
// devnums shuffle on replug, the port never does.
// Per-role device selection: prefer the dongle's SERIAL (the helper resolves it
// to the exact device regardless of enumeration order), fall back to the USB
// PORT->index map for dongles without a usable serial. {} = first device found.
const scanRadio = config.radios?.find((r) => r.role === "scan");
const weatherRadio = config.radios?.find((r) => r.role === "weather");
function deviceOpts(radio: { serial?: string; port?: string; ppm?: number } | undefined): {
  rtlSerial?: string; rtlIndex?: () => number | null; ppm?: number;
} {
  // Tuner frequency correction (config.radios[].ppm → --ppm), boot-read like the rest of radios.
  const ppm = radio?.ppm ? { ppm: radio.ppm } : {};
  if (radio?.serial) return { rtlSerial: radio.serial, ...ppm };
  if (radio?.port) { const port = radio.port; return { rtlIndex: () => rtlIndexForPort(port), ...ppm }; }
  return {};
}
// Respawn-backoff ceiling, shared by BOTH helpers. The weather lane is the one
// that ran away (KIOSK03 absent at boot = ~1.4 failed spawns/sec for 2.5 min),
// so it must carry the same cap as the scanner. Operator knob:
// config.scan.maxRestartDelayMs; omitted = the engine's 30 s.
const restartBackoffOpts = config.scan.maxRestartDelayMs !== undefined
  ? { maxRestartDelayMs: config.scan.maxRestartDelayMs }
  : {};
// Helper liveness watchdogs, shared by BOTH helpers. Operator knobs:
// config.scan.helperReadyTimeoutMs / helperSilenceTimeoutMs; omitted = the
// engine's 10 s / 5 s.
const watchdogOpts = {
  ...(config.scan.helperReadyTimeoutMs !== undefined ? { readyTimeoutMs: config.scan.helperReadyTimeoutMs } : {}),
  ...(config.scan.helperSilenceTimeoutMs !== undefined ? { silenceTimeoutMs: config.scan.helperSilenceTimeoutMs } : {}),
};
// Saved FFTW plans, shared by BOTH helpers, next to config.json. A missing or
// stale file is fine: the helper starts on quick plans and rebuilds it.
const fftwOpts = { fftwWisdomPath: join(dirname(CONFIG_PATH), "fftw-wisdom") };

// Operator knob: config.scan.maxHoldMs (omitted = the engine's 180 s).
const maxHold = config.scan.maxHoldMs !== undefined ? { maxHoldMs: config.scan.maxHoldMs } : {};
const engine =
  engineKind === "fake" ? new FakeEngine()
  : widebandFamily ? new WidebandEngine({
      ...deviceOpts(scanRadio),
      ...restartBackoffOpts,
      ...watchdogOpts,
      ...fftwOpts,
      ...maxHold,
      // Squelch-calibration data (per-episode quieting stats), next to config.json.
      txStatsPath: join(dirname(CONFIG_PATH), "txstats.jsonl"),
    })
  : new RtlFmEngine({
      openThreshold: config.scan.squelchLevel,
      hangMs: config.scan.dwellMs,
    });

// Dedicated weather radio: parked on NWR 24/7, decode-only (null audio
// sink — no speaker claim until the cross-device arbiter exists). SAME
// jumps from the visiting-slot tier to gold: every burst is heard.
//
// It watches ONE channel, so it runs a NARROW front-end (250 kHz) instead of
// the scanner's 2.4 MHz — ~10x cheaper, which keeps a second helper inside
// this box's tight thermal budget. kerchunk-dsp lanes must land on a multiple
// of 50 kHz; 250 kHz is the smallest such rate that is also a valid RTL sample
// rate. The window is parked 60 kHz off the channel so 162.55 doesn't sit on
// the RTL DC spike (the channel filter then removes the spike at +60 kHz
// baseband).
const WEATHER_RATE_HZ = 250_000;
const WEATHER_CENTER_OFFSET_HZ = 60_000;
// Lane slots for the weather helper: the one NWR channel plus the background
// SAME lane (always the last slot). Pinned here — scan.lanesPerGroup is the
// scanner's knob, not this radio's.
const WEATHER_LANES = 2;
const weatherEngine = widebandFamily && weatherRadio && config.weatherChannel
  ? new WidebandEngine({
      ...deviceOpts(weatherRadio),
      ...restartBackoffOpts,
      ...watchdogOpts,
      ...fftwOpts,
      sampleRateHz: WEATHER_RATE_HZ,
      lanes: WEATHER_LANES,
      centerOffsetHz: WEATHER_CENTER_OFFSET_HZ,
      // Decode-only and latency-tolerant: run it at the lowest priority to keep
      // the scanner's real-time audio thread first (equal priority made the
      // active repeater sound choppy).
      niceness: 19,
    })
  : undefined;

// Weather-stagger: the NWR/SAME lane is a SECOND DSP helper. Starting it at the
// same instant as the main engine stacks both cold starts (and both SDR opens).
// We defer it until the main engine's first `tuned` (helper up and acked), with a fallback timer below in
// case the main engine never tunes (empty config). Boots through the SAME
// payload shape as before — a hand-built payload once omitted knownHz and made
// every reboot re-discover all filed frequencies (review finding).
let weatherStarted = false;
function startWeatherLane(): void {
  if (!weatherEngine || !config.weatherChannel) return;
  void weatherEngine.start({
    channels: [{
      ...config.weatherChannel,
      id: "wx_same", alphaTag: "NWR (SAME decode)",
      enabled: true, audible: false, background: true,
    }],
    sampleRate: config.scan.sampleRate,
    squelchLevel: config.scan.squelchLevel,
    dwellMs: config.scan.dwellMs,
    gain: config.scan.gain,
    audioSink: "none",
    // Window matches the narrow front-end so the lone channel forms one group.
    windowBandwidthHz: WEATHER_RATE_HZ,
    closeCall: false,
    sameEnable: true,
    knownHz: [config.weatherChannel.freq],
  }).catch((e) => console.error("[weather-radio]", (e as Error).message));
}

engine.on((ev: EngineEvent) => {
  if (ev.type === "active") {
    if (isSharedActivity(ev)) activityLog.add({ freq: ev.freq, alphaTag: ev.channel.alphaTag, ts: ev.ts });
  }
  // Bring weather up only after the main scanner helper is up and tuning.
  if (!weatherStarted && ev.type === "tuned") {
    weatherStarted = true;
    startWeatherLane();
  }
  wsHub.broadcast(ev);
});

// Close Call identification chain: RepeaterBook (ham/GMRS, registered UA)
// then RadioReference (curated county DB, operator's premium credentials).
// Either or both may be configured; first hit wins.
const providers: LookupProvider[] = [];
if (config.lookup) {
  providers.push(new RepeaterBook({
    userAgent: config.lookup.userAgent,
    apiToken: config.lookup.apiToken,
    states: config.lookup.states,
    cacheDir: dirname(CONFIG_PATH),
  }));
  // GMRS repeaters: myGMRS is the authority (keyless). Needs the QTH for
  // nearest-wins on the eight shared channels.
  if (config.display) {
    providers.push(new MyGmrs({
      states: config.lookup.states,
      home: { lat: config.display.weatherLat, lon: config.display.weatherLon },
      userAgent: config.lookup.userAgent,
      cacheDir: dirname(CONFIG_PATH),
    }));
  }
  if (config.lookup.radioReference) {
    providers.push(new RadioReference(config.lookup.radioReference));
  }
  // FCC license proximity (stretch item): location backfill for business
  // channels RadioReference names but can't place. Same credentials; only
  // consulted when earlier providers left a hit location-less.
  if (config.lookup.radioReference && config.display) {
    const fcc = new FccProx({
      appKey: config.lookup.radioReference.appKey,
      username: config.lookup.radioReference.username,
      password: config.lookup.radioReference.password,
      home: { lat: config.display.weatherLat, lon: config.display.weatherLon },
      cacheDir: dirname(CONFIG_PATH),
    });
    providers.push(fcc);
    // Prime the metro license index in the background (gently paced; only
    // uncached callsigns are fetched, so after the first pass this is a
    // no-op). Once primed, bare-frequency Close Calls identify offline.
    const primeTimer = setTimeout(() => {
      void fcc.primeDetails().then((n) => {
        if (n > 0) console.error(`[fccprox] primed ${n} license details`);
      }).catch(() => { /* next boot resumes where it left off */ });
    }, 120_000);
    primeTimer.unref?.();
  }
}
// Business-frequency best-guess (LAST in the chain — only guesses when the
// authoritative providers came up empty). Independent of the RepeaterBook
// credentials: it needs only the QTH and a Google Places key (the map key
// unless a separate server key is configured).
if (config.display) {
  const placesKey = config.display.placesApiKey ?? config.display.googleMapsApiKey;
  if (placesKey) {
    providers.push(new BusinessGuess({
      apiKey: placesKey,
      home: { lat: config.display.weatherLat, lon: config.display.weatherLon },
      cacheDir: dirname(CONFIG_PATH),
    }));
  }
}
const lookup = providers.length > 0 ? composeLookups(providers) : undefined;

// Kiosk header weather (NWS). Identified with the registered UA when one is
// configured; absent display coords = no weather line, clock still shows.
const weather = config.display
  ? new NwsWeather({
      lat: config.display.weatherLat,
      lon: config.display.weatherLon,
      userAgent: config.lookup?.userAgent ?? "Kerchunk/1.0 (kiosk appliance)",
    })
  : undefined;

// Durable activity history beside the config (StateDirectory is writable).
const history = new HistoryStore({ path: join(dirname(CONFIG_PATH), "history.db") });
history.prune();
const pruneTimer = setInterval(() => history.prune(), 24 * 3600 * 1000);
pruneTimer.unref?.();

// Aircraft overlay (network ADS-B): only when enabled AND a QTH is configured
// (it reuses display.weatherLat/Lon, like the other QTH-anchored providers).
const aircraftFeed = config.aircraft?.enabled && config.display
  ? new AircraftFeed({
      home: { lat: config.display.weatherLat, lon: config.display.weatherLon },
      radiusKm: config.aircraft.radiusKm,
      pollIntervalMs: config.aircraft.pollIntervalMs,
      maxTargets: config.aircraft.maxTargets,
      url: config.aircraft.url,
    })
  : undefined;

// Live NEXRAD crop for the Weather Glass layer, centred on the QTH. On by
// default whenever a QTH is configured; display.radar.enabled=false opts out.
const radarCfg = config.display?.radar;
const radar = config.display && radarCfg?.enabled
  ? new RadarFeed({
      center: { lat: config.display.weatherLat, lon: config.display.weatherLon },
      span: radarCfg.spanDeg,
      refreshMs: radarCfg.refreshMs,
      staleMs: radarCfg.staleMs,
      fetchTimeoutMs: radarCfg.fetchTimeoutMs,
      product: radarCfg.source,
    })
  : undefined;

// GOES-19 GLM lightning for the Weather Glass blooms (spec 2026-10-13). Off by
// default: nothing draws it yet, and it downloads ~1-2.5 GB/day. Turn it on with
// display.lightning.enabled=true. The poll
// window follows the wall's replay delay so boot fills it and nothing older.
const lightningCfg = config.display?.lightning;
const lightning = config.display && lightningCfg?.enabled
  ? new LightningFeed({
      center: { lat: config.display.weatherLat, lon: config.display.weatherLon },
      span: lightningCfg.spanDeg,
      satellite: lightningCfg.satellite,
      pollMs: lightningCfg.pollMs,
      bufferMs: lightningCfg.bufferMs,
      staleMs: lightningCfg.staleMs,
      fetchTimeoutMs: lightningCfg.fetchTimeoutMs,
      maxCatchupFiles: lightningCfg.maxCatchupFiles,
      windowMs: config.display.glass.lightning.replayDelayMs + 45_000,
    })
  : undefined;

// Bound after createServer (it needs getConfig); beats before then are dropped.
let wallWatchdog: WallWatchdog | undefined;

// Shortwave schedules: fetched at runtime, a while after boot so they don't pile onto the
// cold start, and checked hourly after that. A failed fetch keeps the last good copy.
const schedules = new ScheduleStore({
  dir: join(dirname(CONFIG_PATH), "schedules"),
  home: { lat: config.display?.weatherLat ?? 39.1, lon: config.display?.weatherLon ?? -94.58 },
});
schedules.loadFromDisk();
const refreshSchedules = (): void => {
  if (schedules.due()) void schedules.refresh().catch((e) => console.error(`[schedule] ${(e as Error).message}`));
};
setTimeout(refreshSchedules, 120_000).unref();
setInterval(refreshSchedules, 3_600_000).unref();

// A corrupt log must not stop the radio, SAME included.
let receptionLog: ReceptionLog | undefined;
try { receptionLog = new ReceptionLog({ path: join(dirname(CONFIG_PATH), "reception.db") }); }
catch (e) { console.error(`[hf] reception log unavailable: ${(e as Error).message}`); }

// AirPlay receiver (config.airplay): shares the scanner's card through the helper's speaker
// handoff. Needs a helper that can hand it over, and never runs under the fake engine (a dev
// backend on the appliance must not take the real card).
const speakerEngine = engine instanceof WidebandEngine ? engine : null;
const airplay = speakerEngine
  ? new AirplayReceiver({
    port: PORT,
    confDir: dirname(CONFIG_PATH),
    onChange: () => wsHub.broadcast({ type: "airplay", ts: Date.now() }),
    // AirPlay's gain (config.airplay.gainDb) rides on the card's volume control only while the
    // phone has the card: raised after the scanner lets go, dropped before it takes the card back.
    // The scanner's mute doesn't apply to the phone: unmuted while it plays, and the saved mute
    // is back on before the scanner has the card again.
    releaseSpeaker: async (released) => {
      const a = getConfig().audio;
      const opts = { card: a.mixerCard, control: a.mixerControl };
      const level = () => setVolume(a.volume, { ...opts, boostDb: airplay?.volumeBoostDb() ?? 0 });
      if (released) { await speakerEngine.setSpeakerReleased(true); await level(); await setMuted(false, opts); }
      else { await level(); await setMuted(a.muted, opts); await speakerEngine.setSpeakerReleased(false); }
    },
  })
  : undefined;

const { server, getConfig, bootScanConfig } = createServer({
  modeStore: new ModeStore(join(dirname(CONFIG_PATH), "mode.json")),
  ...(receptionLog ? { receptionLog } : {}),
  hfCandidates: (hz, ts) => schedules.candidates(hz, ts),
  configStore, engine, weatherEngine, activityLog, wsHub, staticDir: STATIC_DIR,
  ...(airplay ? { airplay } : {}),
  lookup, weather, history, aircraftFeed, radar, lightning,
  spaceWeather: new SpaceWeather({ ttlMs: config.display?.hf.spaceWeatherMs ?? 1_800_000 }),
  ccSampleDir: join(dirname(CONFIG_PATH), "cc-samples"),
  selfProtect: true,
  wallHeartbeat: () => wallWatchdog?.beat(),
  // systemd uses Restart=on-failure, so an intentional non-zero exit performs
  // a full backend/helper restart without requiring passwordless systemctl.
  restartBackend: () => {
    void Promise.all([engine.stop(), weatherEngine?.stop() ?? Promise.resolve()])
      .finally(() => process.exit(1));
  },
  // Whole-machine power (power.ts). Stop the helpers first so the SDRs and the
  // exclusive ALSA sink are released cleanly, then ask systemd. systemctl only
  // queues the job and returns, so it needs no detaching to survive the halt.
  // A refused command exits non-zero, so systemd (Restart=on-failure) restarts
  // the backend and the radio comes back, the same path as restartBackend (#378).
  powerAction: (action) => {
    void runPowerAction(action, {
      stopEngines: () => Promise.all([engine.stop(), weatherEngine?.stop() ?? Promise.resolve()]),
      recover: () => process.exit(1),
    });
  },
});

// Wall watchdog: restart kerchunk-display when the wall page stops beating
// (renderer crash / hang). Not under the fake engine — a dev backend on the
// appliance must not bounce the real wall. Knobs: config.wallWatchdog.
if (engineKind !== "fake") {
  const DISPLAY_UNIT = "kerchunk-display";
  const systemctl = (args: string[], sudo: boolean) => new Promise<number>((resolve) => {
    const [cmd, argv] = sudo ? ["sudo", ["-n", "systemctl", ...args]] : ["systemctl", args];
    execFile(cmd, argv, { timeout: 30_000 }, (err) => {
      resolve(err ? (typeof err.code === "number" ? err.code : 1) : 0);
    });
  });
  wallWatchdog = new WallWatchdog({
    getSettings: () => getConfig().wallWatchdog ?? wallWatchdogSchema.parse({}),
    isDisplayActive: async () => (await systemctl(["is-active", "--quiet", DISPLAY_UNIT], false)) === 0,
    restartDisplay: async () => {
      const code = await systemctl(["restart", DISPLAY_UNIT], true);
      if (code !== 0) throw new Error(`systemctl restart ${DISPLAY_UNIT} exited ${code}`);
    },
  });
  setInterval(() => { void wallWatchdog?.check(); }, 15_000).unref();
}

const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws) => wsHub.attach(ws));
// A WebSocketServer "error" with no listener is an uncaught exception.
wss.on("error", (err) => console.error("[ws] server error:", err.message));

// A failed listen (EADDRINUSE: another backend, or a stale dev one, holds the
// port) must exit non-zero. The wss handler above swallows the server's error,
// and with nothing else keeping the loop alive the process then exited 0, which
// systemd's Restart=on-failure treats as a clean stop: the backend stayed down.
// Exit 1 so systemd retries every RestartSec until the port frees.
server.on("error", (err) => {
  if (server.listening) return;
  console.error(`[server] cannot listen on :${PORT}: ${err.message}`);
  void Promise.allSettled([airplay?.close(), engine.stop(), weatherEngine?.stop()])
    .finally(() => process.exit(1));
});

server.listen(PORT, () => {
  console.log(`kerchunk-kiosk listening on :${PORT} (engine: ${engineKind})`);
  // Fallback: if the main engine never emits "tuned" (all banks muted → empty
  // groups → no helper, never tunes), still bring the weather lane up so SAME
  // monitoring isn't lost. The first `tuned` (above) wins the race normally.
  if (weatherEngine && config.weatherChannel) {
    const weatherFallback = setTimeout(() => {
      if (!weatherStarted) { weatherStarted = true; startWeatherLane(); }
    }, 9000);
    weatherFallback.unref?.();
  }
  // getConfig() is the server's migrated config (legacy cc_ channels moved to
  // discoveries), not the pre-migration snapshot loaded above — so boot starts
  // the engine from the same source of truth the API path uses.
  engine.start(bootScanConfig())
    // Re-apply persisted volume/mute to the hardware mixer on boot, so the saved
    // setting actually takes effect instead of inheriting the OS mixer state.
    // Direct audio.js calls WITH the configured mixer card/control — the same
    // path the /api/audio endpoints use. engine.setVolume() hits amixer's
    // default card 0, which is the WRONG card whenever the HDA probe race
    // puts PCH at index 1 (volume then silently failed to persist on boot).
    .then(() => setVolume(config.audio.volume, { card: config.audio.mixerCard, control: config.audio.mixerControl }))
    .then(() => setMuted(config.audio.muted, { card: config.audio.mixerCard, control: config.audio.mixerControl }))
    .catch((err) => console.error("engine start failed:", err))
    // After the scanner has the card, so shairport-sync never races it for the card at boot.
    .finally(() => {
      void airplay?.apply(getConfig().airplay, getConfig().audio.sink)
        .catch((e) => console.error(`[airplay] ${(e as Error).message}`));
    });
  // mixerControl "auto" (default): when the live output changes (headphone jack
  // plugged/unplugged), re-apply the saved volume + mute to the new control.
  watchOutput({ card: config.audio.mixerCard, control: config.audio.mixerControl }, (control) => {
    const a = getConfig().audio;
    console.error(`[audio] output moved to ${control}: re-applying volume ${a.volume}${a.muted ? " (muted)" : ""}`);
    void setVolume(a.volume, { card: a.mixerCard, control, boostDb: airplay?.volumeBoostDb() ?? 0 })
      .then(() => setMuted(a.muted && !airplay?.overridesMute(), { card: a.mixerCard, control }));
  });
});

// Stop BOTH engines on shutdown: leaving the weather helper running orphans a
// second DSP helper process holding the weather SDR, which then blocks the next
// start from opening the device (systemd's cgroup kill masks this only in the
// service path).
const shutdown = async (): Promise<void> => {
  aircraftFeed?.stop();
  radar?.stop();
  lightning?.stop();
  await airplay?.close();
  await Promise.all([engine.stop(), weatherEngine?.stop() ?? Promise.resolve()]);
  server.close();
  process.exit(0);
};
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
