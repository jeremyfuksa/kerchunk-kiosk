import type { ModeStore } from "./modeStore.js";
import { LATCH_DEFAULTS, LatchTracker } from "./latch.js";
import { RarityIndex, type HourPresenceSource } from "./rarity.js";
import { HfController, type HfConfig } from "./hf/controller.js";
import { HF_DEFAULTS, type HfTune, hasCarrier } from "./hf/sweep.js";
import { isUtility } from "./hf/schedule.js";
import type { Candidate, ReceptionLog } from "./hf/receptionLog.js";
import type { SpaceWeather } from "./spaceWeather.js";
import { createServer as httpCreateServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, normalize, extname } from "node:path";
import { randomUUID } from "node:crypto";
import { configSchema, HOME_DWELL_MS, channelObjectSchema, newChannelSchema, oneSubAudible, thermalLimits, type Config, type Channel } from "./config/schema.js";
import { ConfigStore } from "./config/ConfigStore.js";
import { ActivityLog } from "./activityLog.js";
import type { LookupProvider } from "./lookup.js";
import type { NwsWeather } from "./weather.js";
import type { HistoryStore } from "./history.js";
import { WsHub } from "./ws.js";
import type { EngineEvent, ScannerEngine, ScanConfig, ScanChannel } from "./engine/ScannerEngine.js";
import type { AircraftSource } from "./aircraft.js";
import type { RadarScan, RadarSource } from "./radar/RadarFeed.js";
import { gzipSync } from "node:zlib";
import type { LightningSource } from "./lightning/LightningFeed.js";
import { setVolume as amixerVolume, setMuted as amixerMuted, type AmixerOpts } from "./audio.js";
import { isScannable, isAudible, profileFor } from "./config/banks.js";
import { ccAudibleRanges } from "./config/family.js";
import { cbChannels, cbDefaultChannels } from "./config/cb.js";
import { DEFAULT_LANES_PER_GROUP } from "./config/engineDefaults.js";
import { collides, findDuplicateSets } from "./config/channelDedup.js";
import { solveK, estimateWatts, distKm, type Anchor } from "./powerEstimator.js";
import { parseSame, fipsMatch, fipsNames, isTest, isEom } from "./same.js";
import os from "node:os";
import { SystemStats, classifyHealth } from "./systemStats.js";
import { CcSampleStore } from "./ccSampleStore.js";
import { CcRecorder } from "./ccRecorder.js";
import { isLoopback } from "./wallWatchdog.js";
import type { AirplayReceiver } from "./airplay.js";

export interface ServerDeps {
  /** HF mode's record of what it heard. Absent = HF still runs, but nothing is logged. */
  receptionLog?: ReceptionLog;
  /** Likely stations for a frequency and time, likeliest first. */
  hfCandidates?: (hz: number, ts: number) => readonly Candidate[];
  /** Keeps the operator's mode across restarts. Absent = always boot in scan. */
  modeStore?: ModeStore;
  /** Optional identification chain — enriches Close Call channel names. */
  lookup?: LookupProvider;
  /** Boot enrichment pass pacing (tests shrink these). */
  lookupPass?: { initialDelayMs?: number; spacingMs?: number };
  /** Optional current-conditions provider for the kiosk header. */
  weather?: Pick<NwsWeather, "current">;
  /** Optional durable activity history (ROADMAP Idea 5). */
  history?: Pick<HistoryStore, "record" | "release" | "query" | "heardFreqs" | "sites" | "stats" | "deleteAlert" | "clearAlerts">
    & Partial<Pick<HistoryStore, "hourPresence">>
    & Partial<Pick<HistoryStore, "setRf">>;
  /** AirPlay receiver (airplay.ts). Absent = no AirPlay routes do anything. */
  airplay?: Pick<AirplayReceiver, "apply" | "setBlocked" | "onPlay" | "onStop" | "status" | "volumeBoostDb" | "overridesMute" | "art">;
  /** Dedicated weather radio engine (Idea 10): its SAME events feed the
   *  same tee as the main engine's. */
  weatherEngine?: ScannerEngine;
  configStore: ConfigStore;
  engine: ScannerEngine;
  activityLog: ActivityLog;
  wsHub: WsHub;
  staticDir: string;
  /** Request a supervised backend-process restart after the response is sent. */
  restartBackend?: () => void;
  /** Halt or reboot the whole appliance after the response is sent. Absent
   *  (tests, non-appliance hosts) makes the power route 503 rather than
   *  spawning anything. */
  powerAction?: (action: "reboot" | "poweroff") => void;
  /** Wall-page heartbeat sink (the display watchdog). Called only for beats
   *  from this machine — the wall is the local chromium, never a remote tab. */
  wallHeartbeat?: () => void;
  /** Enable temporary thermal load-shedding on the appliance process. */
  selfProtect?: boolean;
  /** Injectable `vcgencmd get_throttled` for SystemStats (tests fake a Pi). */
  statsReadPiThrottle?: () => Promise<string | null>;
  /** Injectable file reader for SystemStats (tests fake /sys thermal reads). */
  statsReadFile?: (path: string) => string;
  /** Optional network ADS-B aircraft overlay feed (off unless configured). */
  aircraftFeed?: AircraftSource;
  /** Live NEXRAD crop for the Weather Glass layer (off when display.radar.enabled is false). */
  radar?: RadarSource;
  /** NOAA solar flux, Kp and storm scales for the HF wall. */
  spaceWeather?: SpaceWeather;
  /** GOES GLM lightning for the Weather Glass blooms (off when display.lightning.enabled is false). */
  lightning?: LightningSource;
  /** Directory for Close Call audio clips (#222). Absent (tests that don't
   *  exercise it, non-appliance hosts) disables recording and 404s the sample
   *  routes rather than writing anywhere unexpected. */
  ccSampleDir?: string;
}

const MIME: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml",
};

// Identity of this backend process, reported on /api/status. The admin records
// it before a restart/reboot and watches for it to change — the only signal
// that survives a restart which completes between two polls.
const STARTED_AT = Date.now();
// Optional channel fields a PUT /api/channels/:id may clear by sending null.
const CLEARABLE_CHANNEL_FIELDS = ["ctcssHz", "dcsCode"] as const;

// "cb" = CB-only listening (config.cb.channels); never mixed into the scan.
const SPY_WINDOW_HZ = 600_000;
const HF_TOP_HZ = 30_000_000;
// All 40 CB channels (440 kHz) fit the window. The same count for every HF+ mode, so moving between them is a retune.
const SPY_LANES = 40;
export type ScanMode = "scan" | "home" | "weather" | "monitor" | "cb" | "hf";

/** The HF scanner's station: one AM lane the survey chose, held open while it's on the speaker. */
function hfChannel(freq: number): ScanChannel {
  return { id: `hf_${freq}`, freq, alphaTag: `${freq / 1000} kHz`, mode: "am", enabled: true, audible: true, tags: ["hf"] };
}

/** Shortwave stays out of the activity log and history: jeremyfuksa.com reads those, and it
 *  has its own reception log. */
export function isSharedActivity(ev: { channel: { tags?: readonly string[] } }): boolean {
  return !ev.channel.tags?.includes("hf");
}

/** Home (#385): the scan's channels and windows, sampled fairly because nobody is listening.
 *  Every channel is silent, so none holds, earns dwell or gets a priority revisit; every group
 *  gets the same short look (bank dwellWeight ignored, autoDwell off); Close Call never speaks.
 *  The lane count and rate are the scan's, so switching between scan and home is a retune. */
function homeScanConfig(scan: ScanConfig, cfg: Config): ScanConfig {
  return {
    ...scan,
    channels: scan.channels.map(({ dwellWeight: _w, ...c }) => ({ ...c, audible: false })),
    groupDwellMs: cfg.scan.homeDwellMs ?? HOME_DWELL_MS,
    autoDwell: { ...scan.autoDwell, enabled: false },
    priorityRevisit: { ...scan.priorityRevisit, enabled: false },
    ccAudibleHz: [],
    neverHold: true,
  };
}

/** Close Call and sweeps are what a thermal restart sheds. CB never runs either. */
export function nothingToShed(cfg: Config, mode: ScanMode): boolean {
  return mode === "cb" || mode === "hf" || (cfg.scan.closeCall === false && (cfg.scan.sweepRanges?.length ?? 0) === 0);
}

function spyLanes(cfg: Config): number {
  return Math.max(SPY_LANES, cfg.scan.lanesPerGroup ?? DEFAULT_LANES_PER_GROUP);
}

export function toScanConfig(
  cfg: Config,
  mode: ScanMode,
  monitorChannel: Channel | null = null,
  hfTune: HfTune | null = null,
): ScanConfig {
  if (mode === "home") return homeScanConfig(toScanConfig(cfg, "scan", null, null), cfg);
  const hfWindow = mode === "hf";
  const channels =
    mode === "weather"
      ? (cfg.weatherChannel ? [{ ...cfg.weatherChannel, enabled: true }] : [])
      : hfWindow
        ? (hfTune?.listenHz ? [hfChannel(hfTune.listenHz)] : [])
      : mode === "cb"
        ? cbChannels(cfg.cb?.channels ?? cbDefaultChannels(cfg.spyserver ? spyLanes(cfg) : cfg.scan.lanesPerGroup ?? DEFAULT_LANES_PER_GROUP, cfg.cb?.modes), cfg.cb?.names, cfg.cb)
      : mode === "monitor"
        // Deliberate listening is never family-gated: resolve audible
        // explicitly so live events (and the wall map) report true.
        ? (monitorChannel ? [{ ...monitorChannel, enabled: true, audible: monitorChannel.audible !== false }] : [])
        // Individual channel state is authoritative. Banks are collections
        // whose admin controls apply explicit bulk edits, never hidden runtime
        // overrides. knownHz below intentionally still covers EVERY configured
        // channel so archived channels are not rediscovered by Close Call.
        : [
            ...cfg.channels
              .filter((c) => isScannable(c, cfg.banks ?? []))
              // Bank scan profiles (Idea 7) resolve here too — the engine and
              // helper only ever see concrete per-channel numbers.
              .map((c) => ({
                ...c,
                audible: isAudible(c, cfg.banks ?? [], cfg.audio.audibleFamilies),
                ...profileFor(c, cfg.banks ?? []),
              })),
            // SAME (Idea 11): with a dedicated weather radio (Idea 10) the
            // decode moves there full-time (gold tier) and the scan stops
            // visiting; otherwise NWR rides along as a BACKGROUND channel —
            // its own group, demodulated into the decoder tap whenever the
            // hop visits, never opens/holds/speaks (visiting-slot tier).
            ...(cfg.weatherChannel && !cfg.radios?.some((r) => r.role === "weather")
              ? [{
                  ...cfg.weatherChannel,
                  id: "wx_same", alphaTag: "NWR (SAME decode)",
                  enabled: true, audible: false, background: true,
                }]
              : []),
          ];
  return {
    channels,
    sampleRate: cfg.scan.sampleRate,
    squelchLevel: cfg.scan.squelchLevel,
    dwellMs: cfg.scan.dwellMs,
    gain: cfg.scan.gain,
    audioSink: cfg.audio.sink,
    // Wideband engine tuning; RtlFmEngine/FakeEngine ignore these.
    windowBandwidthHz: cfg.scan.windowBandwidthHz,
    flatBandwidthHz: cfg.scan.flatBandwidthHz,
    // Helper spawn args: a change respawns the scanner via scanChanged below.
    lanesPerGroup: cfg.scan.lanesPerGroup,
    sampleRateHz: cfg.scan.sampleRateHz,
    groupDwellMs: cfg.scan.groupDwellMs,
    // Node-side scheduling (no helper arg): stripped from the PUT handler's
    // scanChanged diff and pushed live via engine.updateScheduling.
    autoDwell: cfg.scan.autoDwell,
    priorityRevisit: cfg.scan.priorityRevisit,
    openAboveFloorDb: cfg.scan.openAboveFloorDb,
    nativeQuietDb: cfg.scan.nativeQuietDb,
    nativeAmGainDb: cfg.scan.nativeAmGainDb,
    nativeSsbGainDb: cfg.scan.nativeSsbGainDb,
    fmAudioLpfHz: cfg.scan.fmAudioLpfHz,
    fmAudioHpfHz: cfg.scan.fmAudioHpfHz,
    // Speaker AGC + limiter knobs (config.audio). In the scan config so the
    // PUT handler's scanChanged diff respawns the helper when one changes —
    // like recordCloseCalls. Volume/mute are NOT here, so
    // they stay live (amixer) with no respawn.
    speakerAgc: {
      agcTargetDb: cfg.audio.agcTargetDb,
      agcMaxGainDb: cfg.audio.agcMaxGainDb,
      agcMinGainDb: cfg.audio.agcMinGainDb,
      agcAttackMs: cfg.audio.agcAttackMs,
      agcReleaseMs: cfg.audio.agcReleaseMs,
      agcHoldBelowDb: cfg.audio.agcHoldBelowDb,
      limiterCeiling: cfg.audio.limiterCeiling,
      limiterReleaseMs: cfg.audio.limiterReleaseMs,
    },
    // CB mode listens to its own window only: no band sweep, no Close Call.
    sweepRanges: mode === "cb" || mode === "hf" ? [] : cfg.scan.sweepRanges,
    // Weather-only AND direct-tune both hold the lone channel open/audible
    // with no squelch — the operator chose to listen to exactly this.
    monitor: mode === "weather" || mode === "monitor" || hfWindow,
    // Close Call suppression covers everything already known about:
    // configured channels, filed discoveries, and permanent lockouts.
    knownHz: [
      ...(cfg.weatherChannel ? [cfg.weatherChannel.freq] : []),
      ...cfg.channels.map((c) => c.freq),
      ...(cfg.discoveries ?? []).map((d) => d.freq),
      ...(cfg.scan.lockoutHz ?? []),
    ],
    ...(mode === "scan" ? { ccAudibleHz: ccAudibleRanges(cfg.audio.audibleFamilies) } : {}),
    closeCall: mode === "cb" || mode === "hf" ? false : cfg.scan.closeCall,
    // CB and direct-tuned HF go through the HF+: the RTL radios can't hear below
    // 30 MHz. The window must fit inside SpyServer's 660 kHz.
    ...((mode === "cb" || mode === "hf" || (mode === "monitor" && monitorChannel && monitorChannel.freq < HF_TOP_HZ)) && cfg.spyserver
      ? { spyserver: cfg.spyserver, windowBandwidthHz: SPY_WINDOW_HZ, flatBandwidthHz: SPY_WINDOW_HZ, lanesPerGroup: spyLanes(cfg) }
      : {}),
    ...(hfWindow && hfTune ? { fixedCenterHz: hfTune.centerHz } : {}),
    closeCallDb: cfg.scan.closeCallDb,
    lockoutHz: cfg.scan.lockoutHz,
    // PCM tee gate: the helper builds --audio-fd when close call recording
    // wants it. recordCloseCalls is deliberately part of
    // scan config (not audio) so the PUT handler's scanChanged diff restarts
    // the engine when the operator flips it — required to (re)build the tee.
    recordCloseCalls: cfg.scan.recordCloseCalls === true,
    // SAME gate: decode only on a helper that actually carries NWR. toScanConfig
    // injects the wx_same background channel into the main scan only when there
    // is no dedicated weather radio (above); weather mode sets channels to the
    // weather channel directly (monitor mode only matches if the operator tuned
    // NWR itself). So "this helper's channels include the weather frequency" is
    // exactly "this helper demodulates NWR".
    // A dedicated weather radio already decodes full-time: a break-in's scanner is
    // only there for the audio.
    sameEnable: !!cfg.weatherChannel
      && !cfg.radios?.some((r) => r.role === "weather")
      && channels.some((c) => c.freq === cfg.weatherChannel!.freq),
  };
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(data);
}

export function createServer(deps: ServerDeps): { server: Server; getConfig: () => Config; bootScanConfig: () => ScanConfig } {
  const { configStore, engine, activityLog, staticDir } = deps;
  let config = configStore.load();
  // POST /api/test/radar: a staged reflectivity grid served in place of the
  // live scan until it expires or is cleared.
  let radarPreview: { scan: RadarScan; timer: ReturnType<typeof setTimeout> } | null = null;
  const endRadarPreview = (): void => {
    if (!radarPreview) return;
    clearTimeout(radarPreview.timer);
    radarPreview = null;
    const live = deps.radar?.latest();
    if (live) deps.wsHub.broadcast({ type: "radar", scanTime: live.scanTime, ts: Date.now() });
  };
  // Config revision. PUT /api/config replaces the document wholesale, and
  // thirteen other code paths in this file also write it — a discovery
  // arriving, the lookup chain filling in a location, an RF estimate landing.
  // A client that GETs, edits, then PUTs was therefore able to erase anything
  // the server wrote in between, silently. Every persist bumps this; a PUT may
  // carry the revision it read (If-Match) and is rejected if it is stale.
  let configRev = 0;
  // Per-process salt: configRev restarts at 0, so without this a tab holding
  // W/"cfg-3" from before a restart would match an unrelated post-restart
  // state and be accepted — precisely the stale write the guard exists to
  // refuse. Any If-Match minted by a previous process now fails forever.
  const configBootId = randomUUID().slice(0, 8);
  const configEtag = (): string => `W/"cfg-${configBootId}-${configRev}"`;
  function saveConfig(cfg: Config, opts: { telemetry?: boolean } = {}): void {
    // Telemetry persists (rfDb — a server-owned EMA on a 30 s debounce)
    // deliberately do NOT advance the revision. They carry no
    // operator-visible state and a client round-trips them unchanged, so
    // bumping would have let the radio's own housekeeping reject the
    // operator's edit on any busy band — a worse failure than the one this
    // guard exists to prevent. Losing one EMA sample to a client write is
    // harmless; they re-derive continuously.
    if (!opts.telemetry) configRev++;
    configStore.save(cfg, opts);
  }
  // Runtime mode. Deliberately not read from or written to config: the kiosk
  // always boots into scan mode. "monitor" = direct tune (review a discovery
  // or any channel); its target lives only in memory.
  // The operator's mode survives a restart. One that can't run any more falls back to scan.
  const savedMode = deps.modeStore?.load();
  let mode: ScanMode = savedMode
    && !(savedMode.mode === "monitor" && !savedMode.monitor)
    && !(savedMode.mode === "weather" && !config.weatherChannel)
    && !(savedMode.mode === "hf" && !config.spyserver)
    ? savedMode.mode : "scan";
  let monitorChannel: Channel | null = mode === "monitor" ? savedMode?.monitor ?? null : null;
  // This runs from the helper's event stream, with nothing above it: a bad database must not
  // take the service down, and mode persistence would make that a crash loop.
  const logSafely = (write: () => void): void => {
    try { write(); } catch (e) { console.error(`[hf] reception log: ${(e as Error).message}`); }
  };
  // The wall polls every 5 s; this makes it poll now, so a hit or a mode change shows on time.
  const statusChanged = (): void => { deps.wsHub.broadcast({ type: "statusChanged", ts: Date.now() }); };
  // Weather wins the speaker: AirPlay is stopped for as long as the scanner is in weather mode
  // (a SAME break-in or the operator's choice). Call after every mode change.
  const syncAirplay = (): void => {
    void deps.airplay?.setBlocked(mode === "weather")
      .catch((e) => console.error(`[airplay] ${(e as Error).message}`));
  };
  syncAirplay();
  const hf = new HfController({
    config: () => config.hf as HfConfig | undefined,
    apply: (tune) => {
      if (tune.listenHz !== null) logSafely(() => deps.receptionLog?.markOnSpeaker(Date.now(), tune.listenHz!));
      statusChanged();
      if (engine.state !== "running") return;   // an operator stop stays stopped
      void switchMode(scanConfigFor("hf", null)).catch((e) => console.error(`[hf] retune failed: ${(e as Error).message}`));
    },
    onSurvey: (tune, carriers) => logSafely(() => {
      const now = Date.now();
      deps.receptionLog?.record(now, tune.band, carriers, deps.hfCandidates ?? (() => []), config.hf?.windowMs ?? HF_DEFAULTS.windowMs,
        (c) => hasCarrier(c, { ...HF_DEFAULTS, ...(config.hf as HfConfig | undefined) }));
      // A row can appear while the station plays (a schedule slot turns over, or noon): it played too.
      if (tune.listenHz !== null) deps.receptionLog?.markOnSpeaker(now, tune.listenHz);
    }),
    onVisit: (visit) => logSafely(() => deps.receptionLog?.recordVisit(visit)),
    ...(deps.hfCandidates ? { isMatched: (hz: number) => deps.hfCandidates!(hz, Date.now()).some((c) => !isUtility(c)) } : {}),
  });
  engine.on((ev) => { if (mode === "hf") hf.onEngineEvent(ev); });
  if (mode === "hf") hf.start();

  // ── The latch (#386): what's on, kept until a look says otherwise. Served whole by
  // GET /api/signals and as changes over the WebSocket ("latch" / "latchEnd").
  const rarityIndex = deps.history?.hourPresence ? new RarityIndex(deps.history as HourPresenceSource) : null;
  const latch = new LatchTracker({
    opts: () => ({ ...LATCH_DEFAULTS, ...config.latch }),
    rarity: (freq, now) => rarityIndex?.rarity(freq, now) ?? null,
    hfHeard: (c, floorDb) => {
      const o = { ...HF_DEFAULTS, ...(config.hf as HfConfig | undefined) };
      return hasCarrier(c, o) && c.db - floorDb >= o.minListenDb;
    },
    onChange: (c) => deps.wsHub.broadcast(c.kind === "update"
      ? { type: "latch", signal: c.signal, ts: Date.now() }
      : { type: "latchEnd", id: c.id, reason: c.reason, ts: c.ts }),
  });
  engine.on((ev) => {
    try { latch.onEvent(ev, mode); } catch (e) { console.error(`[latch] ${(e as Error).message}`); }
  });
  const latchTimer = setInterval(() => {
    try { latch.tick(Date.now()); } catch (e) { console.error(`[latch] ${(e as Error).message}`); }
  }, 5_000);
  latchTimer.unref?.();
  const hfStatus = (t: HfTune) => {
    const cands = t.listenHz !== null && hf.listenIsCarrier() ? deps.hfCandidates?.(t.listenHz, Date.now()) ?? [] : [];
    return { ...t, candidate: cands[0] ?? null, others: cands.slice(1).map((c) => c.station) };
  };
  // Called only for the operator's own choices: a SAME break-in's "weather" is temporary.
  const saveMode = (): void => {
        try { deps.modeStore?.save({ mode, monitor: monitorChannel }); }
    catch (e) { console.error(`[mode] save failed: ${(e as Error).message}`); }
  };

  // One-time migration: earlier Close Call builds filed discoveries as
  // DISABLED cc_* channels in the main table. Move them where they belong.
  {
    const legacy = config.channels.filter((c) => c.id.startsWith("cc_") && !c.enabled);
    if (legacy.length > 0) {
      const existing = new Set((config.discoveries ?? []).map((d) => d.freq));
      config = {
        ...config,
        channels: config.channels.filter((c) => !(c.id.startsWith("cc_") && !c.enabled)),
        discoveries: [
          ...(config.discoveries ?? []),
          ...legacy.filter((c) => !existing.has(c.freq)).map((c) => ({
            id: c.id, freq: c.freq,
            alphaTag: c.alphaTag.replace(/ \(Close Call\)$/, ""),
            ts: Date.now(),
          })),
        ],
      };
      saveConfig(config);
    }
  }

  // Boot enrichment pass: fill location (and stamp lookedUpAt) for channels
  // that have never been identified. Sequential and paced — the providers
  // cache hard, but RadioReference still sees up to one query per county for
  // each NEW frequency, and their guidance is "don't hammer". Misses are
  // stamped too, so a frequency that matches nothing is asked about at most
  // once per 30 days, not on every boot.
  if (deps.lookup) {
    const LOOKUP_RETRY_MS = 30 * 24 * 3600 * 1000;
    const initialDelayMs = deps.lookupPass?.initialDelayMs ?? 15_000;
    const spacingMs = deps.lookupPass?.spacingMs ?? 1_000;
    const passTimer = setTimeout(async () => {
      const now = Date.now();
      const pending = config.channels.filter((c) =>
        !c.location && (!c.lookedUpAt || now - c.lookedUpAt > LOOKUP_RETRY_MS));
      for (const ch of pending) {
        try {
          // The channel's existing name is the hint FccProx needs to
          // name-gate license candidates before frequency-confirming.
          const hit = await deps.lookup!.lookup(ch.freq, { name: ch.alphaTag });
          config = {
            ...config,
            channels: config.channels.map((c) =>
              c.id === ch.id
                ? { ...c, lookedUpAt: Date.now(), ...(hit?.location ? { location: hit.location } : {}) }
                : c),
          };
          saveConfig(config);
        } catch { /* provider failure: try again next boot */ }
        await new Promise((r) => setTimeout(r, spacingMs));
      }
      // Discoveries too: anything filed before mode/location capture existed
      // (or that missed) gets one identification attempt per 30 days.
      const pendingDisc = (config.discoveries ?? []).filter((d) =>
        (!d.mode || !d.location) && (!d.lookedUpAt || now - d.lookedUpAt > LOOKUP_RETRY_MS));
      for (const disc of pendingDisc) {
        try {
          const hit = await deps.lookup!.lookup(disc.freq);
          config = {
            ...config,
            discoveries: (config.discoveries ?? []).map((d) =>
              d.id === disc.id
                ? {
                    ...d, lookedUpAt: Date.now(),
                    ...(hit ? { alphaTag: hit.tag } : {}),
                    ...(hit?.mode ? { mode: hit.mode } : {}),
                    ...(hit?.location ? { location: hit.location } : {}),
                    ...(hit?.listen ? { audible: hit.listen === "voice" } : {}),
                  }
                : d),
          };
          saveConfig(config);
        } catch { /* next boot */ }
        await new Promise((r) => setTimeout(r, spacingMs));
      }
    }, initialDelayMs);
    passTimer.unref?.();
  }

  // Cold-start readiness for the kiosk "WARMING UP" overlay. Tracked from the
  // engine's warm-up milestones, NOT engine.state (which flips to "running"
  // before the helper is up). A page that loads AFTER warm-up never receives
  // the WS warmup events, so it reads this flag once on mount to skip the
  // overlay; an actively-observed fresh boot drives the overlay over WS.
  let warmed = false;
  engine.on((ev) => {
    if (ev.type !== "warmup") return;
    if (ev.phase === "booting") warmed = false;
    else if (ev.phase === "ready") warmed = true;
  });

  // Mission-health inputs (spec 2026-06-09). The engine emits `error` on helper-
  // spawn escalation; tally a trailing window so a crash-loop reads as TROUBLE
  // while a single recovered restart is only STRESSED. engineStartedAt feeds the
  // warm-up grace so a cold boot reads "warming up", not "broken".
  let engineStartedAt = Date.now();
  // recentErrors is pruned lazily (on each helperRestartsRecent read), so its
  // size stays bounded only because /api/system is polled every ~3s; entries
  // older than ERROR_WINDOW_MS are dropped then.
  const recentErrors: number[] = [];
  const ERROR_WINDOW_MS = 120_000;
  engine.on((ev) => {
    // Resets on a fresh start() (emits warmup/booting), NOT on a crash-recovery
    // respawn (which re-spawns the helper without re-emitting booting). So
    // msSinceStart measures time since the last full engine start, not last respawn.
    if (ev.type === "warmup" && ev.phase === "booting") engineStartedAt = Date.now();
    if (ev.type === "error") recentErrors.push(ev.ts);
  });
  // The dedicated weather engine's failures feed the SAME health signal — a
  // crash-looping SAME/NWR helper is a weather-safety problem and must not stay
  // invisible while /api/system otherwise reads healthy.
  // With a weather radio configured the scanner doesn't decode SAME, so this helper down means no
  // alerts in any mode. "running" only comes once a respawned helper has proven itself.
  let sameDown = false;
  deps.weatherEngine?.on((ev) => {
    if (ev.type === "error") {
      sameDown = true;
      recentErrors.push(ev.ts);
      console.error(`[weather-engine] ${ev.message ?? ev.code ?? "error"}`);
    } else if (ev.type === "status" && (ev.state === "running" || ev.state === "stopped")) {
      sameDown = false;
    }
  });
  function helperRestartsRecent(nowMs: number): number {
    while (recentErrors.length > 0 && nowMs - recentErrors[0]! > ERROR_WINDOW_MS) recentErrors.shift();
    return recentErrors.length;
  }

  // Durable history tee: every opening/discovery/release, enriched with the
  // channel's tags/location at the moment it happened.
  if (deps.history) {
    const history = deps.history;
    engine.on((ev) => {
      if (ev.type === "active") {
        if (!isSharedActivity(ev)) return;
        history.record({
          ts: ev.ts, kind: "active", channelId: ev.channel.id,
          freq: ev.freq, alphaTag: ev.channel.alphaTag, mode: ev.channel.mode,
          tags: ev.channel.tags,
          lat: ev.channel.location?.lat, lon: ev.channel.location?.lon,
        });
      } else if (ev.type === "release") {
        history.release(ev.channelId, ev.ts);
      } else if (ev.type === "closecall") {
        history.record({
          ts: ev.ts, kind: "closecall", channelId: `cc_${ev.freqHz}`,
          freq: ev.freqHz, alphaTag: `Close Call ${(ev.freqHz / 1e6).toFixed(4)}`,
        });
      }
    });
  }

  // ── Alerts (ROADMAP Idea 6): a hit on a flagged channel, outside its
  // cooldown, flashes the kiosk (WS "alert"), lands in the alert feed
  // (history kind "alert"), optionally pushes to ntfy, and — when the channel
  // is see-only — pulls its audio into the speaker for the hold window.
  // Synthesized HERE, not in the engine: alert flags and knobs are config,
  // which the engine deliberately knows nothing about.
  const lastAlertTs = new Map<string, number>();
  engine.on((ev) => {
    if (ev.type !== "active") return;
    const ch = config.channels.find((c) => c.id === ev.channel.id);
    if (!ch?.alert) return;
    const cooldownMs = (config.alerts?.cooldownMinutes ?? 15) * 60_000;
    const last = lastAlertTs.get(ch.id);
    if (last !== undefined && ev.ts - last < cooldownMs) return;
    lastAlertTs.set(ch.id, ev.ts);
    const holdSeconds = config.alerts?.holdSeconds ?? 30;
    deps.wsHub.broadcast({ type: "alert", channel: ch, freq: ev.freq, holdSeconds, ts: ev.ts });
    deps.history?.record({
      ts: ev.ts, kind: "alert", channelId: ch.id, freq: ev.freq,
      alphaTag: ch.alphaTag, mode: ch.mode, tags: ch.tags,
      lat: ch.location?.lat, lon: ch.location?.lon,
    });
    // Pull-in: a see-only channel is demodulated but muted — break it into
    // the speaker. An audible channel is already playing; nothing to do.
    // Home is silent (#385): the banner still shows, the speaker stays shut.
    if (mode !== "home" && !isAudible(ch, config.banks ?? [], config.audio.audibleFamilies)) {
      engine.alertUnmute?.(ch.id, holdSeconds);
    }
    const ntfyUrl = config.alerts?.ntfyUrl;
    if (ntfyUrl) {
      void fetch(ntfyUrl, {
        method: "POST",
        headers: { Title: `Kerchunk alert: ${ch.alphaTag}`, Priority: "high", Tags: "rotating_light" },
        body: `${ch.alphaTag} active on ${(ev.freq / 1e6).toFixed(4)} MHz`,
      }).catch(() => { /* push is best-effort */ });
    }
  });

  // Close Call discoveries persist as DISABLED channels for operator review.
  // Saved WITHOUT persistAndReload: a disabled channel doesn't affect
  // scanning, and an engine restart here would kill the live discovery audio
  // (the helper is playing the find on a spare lane right now).

  // RF telemetry tee: per-transmission median received power -> channel.rfDb
  // (EMA, persisted on a trailing debounce). This is
  // the ERP estimator's measurement input.
  let rfSaveTimer: NodeJS.Timeout | null = null;
  function scheduleTelemetrySave(): void {
    if (rfSaveTimer) clearTimeout(rfSaveTimer);
    rfSaveTimer = setTimeout(() => { rfSaveTimer = null; saveConfig(config, { telemetry: true }); }, 30_000);
    rfSaveTimer.unref?.();
  }
  // Heard CTCSS tone / DCS code -> channel.heardCtcssHz / heardDcs, through
  // the same telemetry save. Only a CHANGED value touches config (every
  // transmission reports).
  engine.on((ev) => {
    if (ev.type !== "tone") return;
    const ch = config.channels.find((c) => c.id === ev.channelId);
    if (!ch) return;
    const patch: Partial<Channel> = {};
    if (ev.ctcssHz !== undefined && ch.heardCtcssHz !== ev.ctcssHz) patch.heardCtcssHz = ev.ctcssHz;
    if (ev.dcs !== undefined && ch.heardDcs !== ev.dcs) patch.heardDcs = ev.dcs;
    if (!Object.keys(patch).length) return;
    config = {
      ...config,
      channels: config.channels.map((c) =>
        c.id === ev.channelId ? { ...c, ...patch } : c),
    };
    scheduleTelemetrySave();
  });
  engine.on((ev) => {
    if (ev.type !== "rf") return;
    deps.history?.setRf?.(ev.channelId, ev.db);
    const ch = config.channels.find((c) => c.id === ev.channelId);
    if (!ch) return;
    const next = ch.rfDb === undefined ? ev.db : ch.rfDb + 0.3 * (ev.db - ch.rfDb);
    config = {
      ...config,
      channels: config.channels.map((c) =>
        c.id === ev.channelId ? { ...c, rfDb: Math.round(next * 10) / 10 } : c),
    };
    scheduleTelemetrySave();
  });

  // ── ERP estimator (operator idea): licensed channels are calibration
  // anchors; everything located + measured gets an estimated powerWatts so
  // its blips render at physical coverage. Estimates stay refreshable
  // (powerEstimated flag); licensed values are never touched.
  function runPowerEstimate(): { anchors: number; estimated: Array<{ alphaTag: string; watts: number }> } {
    const home = config.display
      ? { lat: config.display.weatherLat, lon: config.display.weatherLon }
      : null;
    if (!home) return { anchors: 0, estimated: [] };
    const anchors: Anchor[] = config.channels
      .filter((c) => c.rfDb !== undefined && c.location?.lat != null && c.location?.lon != null
        && c.location.powerWatts && !c.location.powerEstimated)
      .map((c) => ({
        rfDb: c.rfDb!, powerWatts: c.location!.powerWatts!,
        distKm: distKm(home, { lat: c.location!.lat!, lon: c.location!.lon! }),
        freqMhz: c.freq / 1e6,
      }));
    const k = solveK(anchors);
    if (k === null) return { anchors: anchors.length, estimated: [] };
    const estimated: Array<{ alphaTag: string; watts: number }> = [];
    config = {
      ...config,
      channels: config.channels.map((c) => {
        // Require BOTH lat and lon: a lat-only location (schema allows it, and
        // RepeaterBook gates the two independently) would make distKm NaN →
        // NaN watts → configStore.save throws (powerWatts must be positive).
        if (c.rfDb === undefined || c.location?.lat == null || c.location?.lon == null) return c;
        if (c.location.powerWatts && !c.location.powerEstimated) return c; // licensed
        const watts = estimateWatts(
          c.rfDb, distKm(home, { lat: c.location.lat, lon: c.location.lon }),
          c.freq / 1e6, k);
        if (c.location.powerWatts === watts) return c;
        estimated.push({ alphaTag: c.alphaTag, watts });
        return { ...c, location: { ...c.location, powerWatts: watts, powerEstimated: true } };
      }),
    };
    if (estimated.length > 0) saveConfig(config);
    return { anchors: anchors.length, estimated };
  }
  // try/catch: this runs unattended every 12 h — an exception here (e.g. a
  // provider hit with a malformed location) would be an unhandled throw inside
  // setInterval and take the process down.
  const estTimer = setInterval(() => {
    try { runPowerEstimate(); }
    catch (e) { console.error(`[power-estimate] ${(e as Error).message}`); }
  }, 12 * 3600 * 1000);
  estTimer.unref?.();

  // ── System health (ROADMAP Idea 16): host + DSP-helper stats, sampled
  // into a 5-minute ring. openCount rides the engine's own events so a
  // spike correlates with what the radio was doing at that moment.
  const openIds = new Set<string>();
  engine.on((ev) => {
    if (ev.type === "active") openIds.add(ev.channel.id);
    else if (ev.type === "release") openIds.delete(ev.channelId);
    else if (ev.type === "status" || ev.type === "idle") openIds.clear();
  });
  let safetyMode = false;
  let safetyTransition = false;
  // True for the duration of a SAME weather break-in. While set, safetyMode
  // tracks the temperature but must NOT bounce the engine: a break-in is brief
  // (minutes), the operator needs the warning audio uninterrupted, and the
  // hardware thermal-throttle is the real backstop. (A live alert decoded at a
  // 89°C resting peak pushed the sustained-monitor break-in past 90°C and the
  // restart-to-shed cut the audio with a cold-start chop.)
  let breakIn = false;
  // The mode a break-in preempted, so the revert resumes it (CB stays CB).
  let breakInFrom: "scan" | "home" | "cb" | "hf" = "scan";
  const sysStats = new SystemStats({
    helperPid: () => (engine as { helperPid?: number | null }).helperPid ?? null,
    openCount: () => openIds.size,
    dataDir: "/var/lib/kerchunk-kiosk",
    ...(deps.statsReadFile ? { readFile: deps.statsReadFile } : {}),
    ...(deps.statsReadPiThrottle ? { readPiThrottle: deps.statsReadPiThrottle } : {}),
    tripC: () => thermalLimits(config.thermal).tripC,
    onSample: (sample) => {
      if (!deps.selfProtect) return;
      // config.thermal (#377): 90/78 on the MacBook, seeded 75/68 on a Pi.
      const { tripC, recoverC } = thermalLimits(config.thermal);
      const shouldProtect = sample.tempC !== null && sample.tempC >= tripC;
      const recovered = sample.tempC !== null && sample.tempC <= recoverC;
      if (safetyTransition || (shouldProtect === safetyMode) || (!safetyMode && !shouldProtect) || (safetyMode && !recovered)) return;
      safetyMode = shouldProtect; // track the flag for /api/system regardless
      console.error(`[safety] tempC=${sample.tempC} safetyMode=${safetyMode}${breakIn ? " (break-in active: not bouncing)" : ""}`);
      // Never tear the engine down mid weather break-in (see `breakIn` above).
      if (breakIn) return;
      // Only bounce the engine when shedding would actually change the running
      // config. With Close Call already off and no sweeps there is NOTHING to
      // shed, so a restart would just re-show the kiosk "WARMING UP" overlay and
      // add heat on every thermal blip — exactly the wrong move near the limit.
      if (nothingToShed(config, mode)) return;
      safetyTransition = true;
      void engine.stop().then(() => engine.start(scanConfigFor(mode, monitorChannel)))
        // Contained, not rethrown: this chain runs from the stats sampler with
        // no request handler above it — an uncaught rejection here kills the
        // backend mid-thermal-event, the one moment self-protect must survive.
        .catch((e) => console.error(`[safety] shed restart failed: ${(e as Error).message}`))
        .finally(() => { safetyTransition = false; });
    },
  });
  sysStats.start();

  // ── SAME / EAS (ROADMAP Idea 11): decoded headers off the NWR lane.
  // Visiting-slot tier — the decoder only hears NWR while its window is
  // tuned, so this catches SOME alert bursts, honestly supplementary.
  // Headers repeat 3x: dedupe by raw text for 90 s. Matching alerts ride
  // the existing alert plumbing (banner + feed + ntfy).
  let lastSame: { raw: string; ts: number } | null = null;
  let sameRevertTimer: NodeJS.Timeout | null = null;
  // EOM (NNNN) ends a transmission; resume scanning after a short grace window
  // so clustered alerts (a new header inside the window) hold straight through.
  const EOM_GRACE_MS = 8_000;
  let sameEomTimer: NodeJS.Timeout | null = null;
  // Re-point the live graph (retune) rather than stop()+start() wherever the
  // engine is meant to keep playing through a config change — channel edits,
  // mode/monitor switches. A restart replays the WARMING UP overlay and the
  // cold-start audio chop; retune avoids both, and itself respawns only when
  // the new config can't fit the live channelizer (see WidebandEngine.retune).
  // Returns the promise so callers that must finish before responding can await
  // it; the helperless RtlFm fallback always cold-starts.
  const switchMode = (cfg: ScanConfig): Promise<void> =>
    engine.retune ? engine.retune(cfg) : engine.stop().then(() => engine.start(cfg));
  // Shared revert: clears both timers, lifts the break-in freeze, and (unless
  // the operator changed mode in the meantime) hops back to the mode the
  // break-in preempted — scan, or CB-only listening.
  const revertToScan = (): void => {
    if (sameRevertTimer) { clearTimeout(sameRevertTimer); sameRevertTimer = null; }
    if (sameEomTimer) { clearTimeout(sameEomTimer); sameEomTimer = null; }
    breakIn = false;                  // break-in over; thermal management resumes
    if (mode !== "weather") return;   // operator changed it; leave alone
    mode = breakInFrom;
    syncAirplay();
    statusChanged();
    if (mode === "hf") hf.resume();
    void switchMode(scanConfigFor(mode, null))
      .catch((e) => console.error(`[switchMode] revert-to-${mode} failed: ${(e as Error).message}`));
  };
  const onSameEvent = (ev: EngineEvent): void => {
    if (ev.type !== "same") return;
    // End of message: resume scanning after the grace window, but only while a
    // break-in is actually in progress. A stray NNNN otherwise is ignored.
    if (isEom(ev.raw)) {
      if (mode === "weather" && breakIn) {
        if (sameEomTimer) clearTimeout(sameEomTimer);
        sameEomTimer = setTimeout(revertToScan, EOM_GRACE_MS);
        sameEomTimer.unref?.();
      }
      return;
    }
    const hdr = parseSame(ev.raw);
    if (!hdr) return;
    if (lastSame && lastSame.raw === hdr.raw && ev.ts - lastSame.ts < 90_000) return;
    lastSame = { raw: hdr.raw, ts: ev.ts };
    const covered = fipsMatch(hdr.fips, config.alerts?.sameFips);
    const counties = fipsNames(hdr.fips, config.alerts?.sameFips);
    const test = isTest(hdr.event);
    // Everything decoded lands in history (the proof the lossy tier works);
    // the banner fires for covered real alerts (tests only when asked).
    deps.history?.record({
      ts: ev.ts, kind: "alert", channelId: "same",
      freq: config.weatherChannel?.freq ?? 162_550_000,
      alphaTag: `${hdr.eventName} — ${hdr.sender}${covered ? "" : " (out of area)"}`,
      mode: "SAME", tags: ["same"],
    });
    if (!covered || (test && !config.alerts?.sameTests)) return;
    // A fresh covered header means an active message is playing — cancel any
    // pending EOM resume so a clustered follow-on alert holds straight through.
    if (sameEomTimer) { clearTimeout(sameEomTimer); sameEomTimer = null; }
    const holdSeconds = Math.min(300, Math.max(60, hdr.purgeMinutes * 60));
    // Break-in (the Idea 11 pitch's second behavior): preempt the scan (or CB
    // listening) so the NWR voice message PLAYS, then revert — consumer weather-radio break-in.
    // The EOM resume (above) ends it early when the broadcast actually stops;
    // this timer is the safety net if no NNNN is decoded. Never preempts a
    // monitor. The helperless RtlFm path falls back to stop()+start() in
    // switchMode.
    if (!test && (mode === "scan" || mode === "home" || mode === "cb" || mode === "hf") && config.weatherChannel) {
      breakInFrom = mode;
      if (mode === "hf") hf.pause();
      mode = "weather";
      monitorChannel = null;
      breakIn = true;   // freeze safetyMode bounces until we revert
      syncAirplay();
      void switchMode(scanConfigFor("weather", null))
        .catch((e) => console.error(`[switchMode] weather break-in failed: ${(e as Error).message}`));
      if (sameRevertTimer) clearTimeout(sameRevertTimer);
      sameRevertTimer = setTimeout(
        revertToScan,
        Math.min(10 * 60_000, Math.max(120_000, hdr.purgeMinutes * 60_000)),
      );
      sameRevertTimer.unref?.();
    }
    deps.wsHub.broadcast({
      type: "alert",
      channel: {
        id: "same", freq: config.weatherChannel?.freq ?? 162_550_000,
        alphaTag: hdr.eventName, mode: "nfm", enabled: true,
      },
      freq: config.weatherChannel?.freq ?? 162_550_000,
      holdSeconds, ts: ev.ts,
      // Affected counties (the matched ones) ride the banner so the operator
      // sees WHERE at a glance, not just the alert type.
      ...(counties ? { counties } : {}),
    });
    const ntfyUrl = config.alerts?.ntfyUrl;
    if (ntfyUrl) {
      void fetch(ntfyUrl, {
        method: "POST",
        headers: { Title: `SAME: ${hdr.eventName}`, Priority: "urgent", Tags: "warning" },
        body: `${hdr.eventName} from ${hdr.sender}, ${hdr.purgeMinutes} min — ${hdr.raw}`,
      }).catch(() => { /* push is best-effort */ });
    }
  };
  engine.on(onSameEvent);
  deps.weatherEngine?.on(onSameEvent);

  // Persistence-before-filing: one FFT transient used to file a discovery
  // forever; now a frequency must hit TWICE (helper cooldown spaces hits
  // >=5 min) before it earns a row. Real signals come back; junk doesn't.
  // Every hit still plays live and lands in history regardless.
  const ccSeen = new Map<number, number>();
  const CC_FILE_AFTER = 2;
  engine.on((ev) => {
    if (ev.type !== "closecall") return;
    // Channels are the operator's choices; discoveries are the radio's finds.
    if (config.channels.some((c) => c.freq === ev.freqHz)) return;
    const existing = (config.discoveries ?? []).find((d) => d.freq === ev.freqHz);
    if (existing) {
      const hitCount = (existing.hitCount ?? CC_FILE_AFTER) + 1;
      const unidentified = existing.alphaTag.startsWith("Close Call ") && !existing.location && !existing.mode;
      config = {
        ...config,
        discoveries: (config.discoveries ?? []).map((d) => d.id === existing.id ? {
          ...d, hitCount, lastSeenAt: ev.ts,
          ...(unidentified && hitCount >= 6 && !d.suppressedAt
            ? { suppressedAt: ev.ts, suppressionReason: "Repeated unidentified carrier" } : {}),
        } : d),
      };
      saveConfig(config);
      return;
    }
    const seen = (ccSeen.get(ev.freqHz) ?? 0) + 1;
    ccSeen.set(ev.freqHz, seen);
    if (seen < CC_FILE_AFTER) return;
    const discovery = {
      id: `cc_${randomUUID().slice(0, 8)}`,
      freq: ev.freqHz,
      alphaTag: `Close Call ${(ev.freqHz / 1e6).toFixed(4)}`,
      ts: Date.now(),
      hitCount: seen,
      lastSeenAt: ev.ts,
    };
    config = { ...config, discoveries: [...(config.discoveries ?? []), discovery] };
    saveConfig(config);
    // Best-effort identification — a miss or API failure keeps the plain name.
    if (deps.lookup) {
      void deps.lookup.lookup(ev.freqHz).then((hit) => {
        if (!hit) return;
        config = {
          ...config,
          discoveries: (config.discoveries ?? []).map((d) =>
            d.id === discovery.id
              ? {
                  ...d, alphaTag: hit.tag,
                  ...(hit.mode ? { mode: hit.mode } : {}),
                  ...(hit.location ? { location: hit.location } : {}),
                  // Listenability triage (operator rule): identified data/
                  // paging/digital files as seen-not-heard.
                  ...(hit.listen ? { audible: hit.listen === "voice" } : {}),
                }
              : d),
        };
        saveConfig(config);
      }).catch(() => { /* enrichment is optional */ });
    }
  });

  // Close Call sample recording (#222). The recorder reads every knob through a
  // closure so a live config PUT takes effect without rebuilding it. It is
  // always subscribed and no-ops while disabled — the helper simply sends no
  // audio when the tee isn't built.
  const ccStore = deps.ccSampleDir ? new CcSampleStore(deps.ccSampleDir) : null;
  const ccRecorder = ccStore
    ? new CcRecorder({
        store: ccStore,
        enabled: () => config.scan.recordCloseCalls === true,
        // Mirrors the filing guard above: the operator's own channels and
        // locked-out frequencies are not discoveries and never get a clip.
        isRecordable: (freqHz) =>
          !config.channels.some((c) => c.freq === freqHz)
          && !(config.scan.lockoutHz ?? []).includes(freqHz),
        maxSeconds: () => config.scan.closeCallSampleSeconds ?? 20,
        maxBytes: () => (config.scan.closeCallSampleMaxMb ?? 50) * 1024 * 1024,
        knownFreqs: () => (config.discoveries ?? []).map((d) => d.freq),
      })
    : null;
  if (ccRecorder) {
    const onAudio = (engine as { onAudio?: (l: (c: Buffer) => void) => () => void })
      .onAudio?.bind(engine);
    onAudio?.((chunk) => ccRecorder.onPcm(chunk));
    engine.on((ev) => {
      if (ev.type === "audible") { ccRecorder.onAudible(ev.channel?.id ?? null); return; }
      // The engine also drops speaker ownership SILENTLY — a group hop, the
      // max-hold force-hop, a helper respawn and stop() all clear its
      // `audibleId` with no `audible` event. `tuned` (emitted by every tune,
      // including the force-hop's and the post-respawn first one) and a
      // non-running `status` are the only signals that the lane which owned
      // the speaker no longer does; without them the recorder keeps appending
      // a different window's audio into the clip.
      if (ev.type === "tuned" || (ev.type === "status" && ev.state !== "running")) {
        ccRecorder.reset();
      }
    });
  }

  /** Discovery id -> its frequency, the key clips are stored under. */
  function discoveryFreq(id: string): number | null {
    return (config.discoveries ?? []).find((d) => d.id === id)?.freq ?? null;
  }

  // Persist config AND re-point the scanner so changes (e.g. editing channels in
  // the admin) take effect immediately, instead of only after a service restart.
  // Uses switchMode's retune path: a channel add/edit/delete only changes the
  // tuned channel set (carried in the live `tune` command), never a helper
  // spawn arg — so it re-points in place with no "WARMING UP" overlay or audio
  // chop. (switchMode falls back to stop()+start() on the helperless engine.)
  // Engine scan config with the thermal shed applied. Whenever safetyMode is
  // set (box ≥ config.thermal.tripC), Close Call + sweeps stay OFF no matter WHICH path re-tunes
  // the engine — a channel edit, a SAME break-in revert, or a config PUT would
  // otherwise silently bring Close Call back on a hot box while /api/system
  // still reports it paused. Identical to toScanConfig when not protecting.
  // (function declaration: hoisted so the onSample handler above can call it.)
  function scanConfigFor(m: ScanMode, mc: Channel | null): ScanConfig {
    const base = safetyMode
      ? { ...config, scan: { ...config.scan, closeCall: false, sweepRanges: [] } }
      : config;
    return toScanConfig(base, m, mc, m === "hf" ? hf.current() ?? hf.firstTune() : null);
  }

  async function persistAndReload(): Promise<void> {
    saveConfig(config);
    await switchMode(scanConfigFor(mode, monitorChannel));
  }

  // amixer target from config: volume/mute must hit the card+control that
  // actually drives the configured sink (e.g. headphone jack = card 2 / "PCM";
  // HDMI typically has none). Undefined fields fall back to amixer's defaults.
  function mixerOpts(): AmixerOpts {
    // While AirPlay plays, the control also carries its gain (config.airplay.gainDb).
    return { card: config.audio.mixerCard, control: config.audio.mixerControl, boostDb: deps.airplay?.volumeBoostDb() ?? 0 };
  }

  // Mutating API requests run one at a time. Handlers await engine restarts
  // (helper teardown/spawn on hardware) mid-request, and a second
  // mutation landing inside that window can interleave stop/start into two
  // concurrent start() calls — two helpers contending for the SDR. GETs
  // stay concurrent.
  let mutation: Promise<unknown> = Promise.resolve();

  const server = httpCreateServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      const method = req.method ?? "GET";

      if (path.startsWith("/api/")) {
        if (method === "GET") {
          await handleApi(method, path, req, res);
        } else {
          const run = mutation.then(() => handleApi(method, path, req, res));
          mutation = run.catch(() => {}); // a failed request must not wedge the chain
          await run;
        }
        return;
      }
      serveStatic(path, res);
    } catch (err) {
      // A malformed JSON body throws in readBody — that's a client error (400),
      // not a server fault (500).
      if (err instanceof SyntaxError) { json(res, 400, { error: "invalid JSON body" }); return; }
      json(res, 500, { error: (err as Error).message });
    }
  });

  async function handleApi(method: string, path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (method === "GET" && path === "/api/config") return json(res, 200, config, { ETag: configEtag() });

    if (method === "PUT" && path === "/api/config") {
      const body = await readBody(req);
      // Optimistic concurrency. Absent If-Match keeps older clients working
      // exactly as before; a stale one is refused rather than allowed to
      // overwrite a newer server-side write.
      const ifMatch = req.headers["if-match"];
      if (typeof ifMatch === "string" && ifMatch !== configEtag()) {
        return json(res, 409, {
          error: "The configuration changed on the appliance while you were editing, "
            + "so your change was not applied. Please try it again.",
        }, { ETag: configEtag() });
      }
      const parsed = configSchema.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "invalid config", issues: parsed.error.issues });
      const prev = config;
      config = parsed.data;
      saveConfig(config);
      // Triage cleanup (#222): a discovery that left the list has been added,
      // dismissed, or locked out — its clip has done its job. Done here rather
      // than in each admin action so every path (row buttons, drawer, bulk
      // select) is covered by one rule that cannot drift.
      if (ccStore) {
        const stillFiled = new Set((config.discoveries ?? []).map((d) => d.freq));
        for (const d of prev.discoveries ?? []) {
          if (!stillFiled.has(d.freq)) ccStore.delete(d.freq);
        }
      }
      // Monitor orphan cleanup: if the monitored frequency was removed from
      // every list by this update, fall back to scanning instead of sitting
      // on a frequency that no longer exists anywhere.
      if (mode === "monitor" && monitorChannel) {
        const f = monitorChannel.freq;
        const stillKnown = config.channels.some((c) => c.freq === f)
          || (config.discoveries ?? []).some((d) => d.freq === f);
        if (!stillKnown) { mode = "scan"; monitorChannel = null; saveMode(); syncAirplay(); }
      }
      // Restart the engine only when the change is scan-RELEVANT. Pure
      // metadata (dismissing discoveries, lockout edits) only moves knownHz —
      // push that to the helper live instead of bouncing audio for ~1s.
      const before = toScanConfig(prev, mode, monitorChannel);
      const after = toScanConfig(config, mode, monitorChannel);
      // lockoutHz is stripped along with knownHz: knownHz already folds the
      // lockout list in (so the live push below carries it), and the engine's
      // own lockoutHz field is only a fallback it never reads when the server
      // supplies knownHz. Leaving it in the diff made every lockout-only edit
      // take the restart branch this comparison exists to avoid.
      // Scheduling knobs (autoDwell, priorityRevisit) are Node-side hop timing, not helper
      // state: stripped here too and applied live, so tuning them never
      // bounces audio.
      const strip = (s: ScanConfig) => ({ ...s, knownHz: [], lockoutHz: [], autoDwell: undefined, priorityRevisit: undefined });
      // The wall map reads audibleFamilies at load (silent/scatter decisions):
      // reload it when the list actually changed.
      const familiesChanged = JSON.stringify(prev.audio.audibleFamilies)
        !== JSON.stringify(config.audio.audibleFamilies);
      const scanChanged = JSON.stringify(strip(before)) !== JSON.stringify(strip(after));
      if (scanChanged) {
        await engine.stop();
        await engine.start(scanConfigFor(mode, monitorChannel));
      } else {
        if (JSON.stringify(before.knownHz) !== JSON.stringify(after.knownHz)) {
          engine.updateKnownHz?.(after.knownHz ?? []);
        }
        if (JSON.stringify([before.autoDwell, before.priorityRevisit])
          !== JSON.stringify([after.autoDwell, after.priorityRevisit])) {
          engine.updateScheduling?.({ autoDwell: after.autoDwell, priorityRevisit: after.priorityRevisit });
        }
      }
      if (familiesChanged) deps.wsHub.broadcast({ type: "reload", ts: Date.now() });
      void deps.airplay?.apply(config.airplay, config.audio.sink)
        .catch((e) => console.error(`[airplay] ${(e as Error).message}`));
      return json(res, 200, config);
    }

    if (method === "GET" && path === "/api/channels") return json(res, 200, config.channels);

    if (method === "POST" && path === "/api/channels") {
      const body = await readBody(req);
      const parsed = newChannelSchema.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "invalid channel", issues: parsed.error.issues });
      const conflict = config.channels.find((c) => collides(c, { ...parsed.data, id: "" }));
      if (conflict) return json(res, 409, {
        error: `frequency already used by ${conflict.alphaTag || `${(conflict.freq / 1e6).toFixed(4)} MHz`}`,
        conflictsWith: { id: conflict.id, alphaTag: conflict.alphaTag },
      });
      const channel: Channel = { id: `ch_${randomUUID().slice(0, 8)}`, ...parsed.data };
      config = { ...config, channels: [...config.channels, channel] };
      await persistAndReload();
      return json(res, 201, channel);
    }

    if (method === "GET" && path === "/api/channels/duplicates") {
      return json(res, 200, findDuplicateSets(config.channels));
    }

    if (method === "POST" && path === "/api/channels/duplicates/resolve") {
      const sets = findDuplicateSets(config.channels);
      // Losers = every row in each set except the richest (index 0).
      const remove = new Set<string>();
      for (const set of sets) for (const entry of set.channels.slice(1)) remove.add(entry.channel.id);
      if (remove.size > 0) {
        config = { ...config, channels: config.channels.filter((c) => !remove.has(c.id)) };
        await persistAndReload();
      }
      return json(res, 200, { removed: remove.size, setsResolved: sets.length });
    }

    const chMatch = /^\/api\/channels\/([^/]+)$/.exec(path);
    if (chMatch) {
      const id = chMatch[1]!;
      if (method === "PUT") {
        if (!config.channels.some((c) => c.id === id)) return json(res, 404, { error: "unknown channel" });
        const body = await readBody(req);
        // Optional fields a PUT may CLEAR by sending null (the merge below
        // would otherwise keep the old value for an absent key).
        const cleared: Array<(typeof CLEARABLE_CHANNEL_FIELDS)[number]> = [];
        const rest = body !== null && typeof body === "object" ? { ...(body as Record<string, unknown>) } : body;
        if (rest !== null && typeof rest === "object") {
          for (const k of CLEARABLE_CHANNEL_FIELDS) {
            if ((rest as Record<string, unknown>)[k] === null) { cleared.push(k); delete (rest as Record<string, unknown>)[k]; }
          }
        }
        const parsed = channelObjectSchema.partial().safeParse(rest);
        if (!parsed.success) return json(res, 400, { error: "invalid channel" });
        const existing = config.channels.find((c) => c.id === id)!;
        const strip = (c: Channel): Channel => {
          if (!cleared.length) return c;
          const out = { ...c };
          for (const k of cleared) delete out[k];
          return out;
        };
        const candidate = strip({ ...existing, ...parsed.data } as Channel);
        // CTCSS and DCS are exclusive on the MERGED channel: switching schemes
        // means sending null for the old one (the admin drawer does).
        if (!oneSubAudible(candidate)) return json(res, 400, { error: "ctcssHz and dcsCode are mutually exclusive" });
        const conflict = config.channels.find((c) => c.id !== id && collides(c, candidate));
        if (conflict) return json(res, 409, {
          error: `frequency already used by ${conflict.alphaTag || `${(conflict.freq / 1e6).toFixed(4)} MHz`}`,
          conflictsWith: { id: conflict.id, alphaTag: conflict.alphaTag },
        });
        config = { ...config, channels: config.channels.map((c) => c.id === id ? strip({ ...c, ...parsed.data, id }) : c) };
        await persistAndReload();
        return json(res, 200, config.channels.find((c) => c.id === id));
      }
      if (method === "DELETE") {
        // 404 on an unknown id instead of a misleading 204 + a needless full
        // persist and engine retune (audio-path churn for a no-op delete).
        if (!config.channels.some((c) => c.id === id)) return json(res, 404, { error: "unknown channel" });
        config = { ...config, channels: config.channels.filter((c) => c.id !== id) };
        await persistAndReload();
        return json(res, 204, null);
      }
    }

    if (method === "POST" && path === "/api/scan/skip") {
      const body = await readBody(req).catch(() => undefined);
      const holdoff = Number(body?.holdoffSeconds);
      if (mode === "hf") hf.skip();
      else engine.skip?.(Number.isFinite(holdoff) && holdoff > 0 ? holdoff : undefined);
      return json(res, 200, { ok: true });
    }

    // Banner design/verification tool: fire (or clear) a canned weather alert
    // through the SAME broadcast path so the real dashboard banner shows on
    // demand — no SDR, no storm. `clear` re-broadcasts with holdSeconds 0, so
    // `until` is already past and the dashboard drops the banner on next paint.
    if (method === "POST" && path === "/api/test/alert") {
      const body = await readBody(req).catch(() => undefined);
      const clear = body?.clear === true;
      // alphaTag lets the admin button cycle storm types to design each theme;
      // it defaults to a tornado warning (the loudest, most-design-critical one).
      const alphaTag = typeof body?.alphaTag === "string" && body.alphaTag.trim()
        ? body.alphaTag.trim() : "TORNADO WARNING";
      const freq = config.weatherChannel?.freq ?? 162_550_000;
      const counties = fipsNames(config.alerts?.sameFips ?? [], config.alerts?.sameFips) || "Clay, Platte, Jackson";
      deps.wsHub.broadcast({
        type: "alert",
        channel: { id: "test", freq, alphaTag, mode: "nfm", enabled: true },
        freq,
        holdSeconds: clear ? 0 : 600,
        ts: Date.now(),
        ...(clear ? {} : { counties }),
      });
      return json(res, 200, { ok: true });
    }

    // Wall preview driver: play a synthetic transmission on a located channel
    // through the WS only — no engine, no audio, no history — so the operator
    // can watch the passive wall (CLAUDE.md "Previewing wall states"). lat/lon
    // override the broadcast location so a test can place a site off-frame.
    if (method === "POST" && path === "/api/test/tx") {
      const body = await readBody(req).catch(() => undefined);
      const located = config.channels.filter((c) => c.enabled && c.location?.lat != null && c.location.lon != null);
      // A cb_<n> id previews a CB transmission (spec 2026-10-14): CB channels
      // aren't configured channels and have no location.
      const cbN = typeof body?.channelId === "string" ? /^cb_(\d{1,2})$/.exec(body.channelId)?.[1] : undefined;
      const cbCh = cbN !== undefined ? cbChannels([Number(cbN)], config.cb?.names, config.cb)[0] : undefined;
      const found = cbCh ?? (typeof body?.channelId === "string"
        ? located.find((c) => c.id === body.channelId)
        : located[Math.floor(Math.random() * located.length)]);
      if (!found) return json(res, 404, { error: "no such located or CB channel" });
      const lat = Number(body?.lat), lon = Number(body?.lon);
      const ch = Number.isFinite(lat) && Number.isFinite(lon)
        ? { ...found, location: { ...found.location!, lat, lon } }
        : found;
      const holdRaw = Number(body?.holdMs);
      const holdMs = Math.min(60_000, Math.max(1_000, Number.isFinite(holdRaw) ? holdRaw : 6_000));
      const t0 = Date.now();
      deps.wsHub.broadcast({ type: "active", channel: ch, freq: ch.freq, ts: t0 });
      deps.wsHub.broadcast({ type: "audible", channel: ch, ts: t0 });
      let n = 0;
      const sig = setInterval(() => {
        deps.wsHub.broadcast({ type: "signal", dbfs: -30 + 15 * Math.sin(n++ / 2), ts: Date.now() });
      }, 400);
      sig.unref?.();
      const end = setTimeout(() => {
        clearInterval(sig);
        deps.wsHub.broadcast({ type: "release", channelId: ch.id, ts: Date.now() });
        deps.wsHub.broadcast({ type: "audible", channel: null, ts: Date.now() });
      }, holdMs);
      end.unref?.();
      return json(res, 200, { ok: true, channelId: ch.id, holdMs });
    }

    if (method === "POST" && path === "/api/scan/start") { await engine.start(scanConfigFor(mode, monitorChannel)); return json(res, 200, { state: engine.state }); }
    if (method === "POST" && path === "/api/scan/stop") { await engine.stop(); return json(res, 200, { state: engine.state }); }

    if (method === "POST" && path === "/api/audio/volume") {
      const body = await readBody(req);
      const percent = Number(body?.percent);
      // Validate BEFORE mutating config: an out-of-range/NaN percent that
      // reaches config poisons every later full save (configSchema requires
      // int 0-100), and a telemetry save would then persist it as null and
      // corrupt the file on next boot.
      if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
        return json(res, 400, { error: "percent must be an integer 0-100" });
      }
      config = { ...config, audio: { ...config.audio, volume: percent } };
      await amixerVolume(percent, mixerOpts());
      saveConfig(config);
      return json(res, 200, { volume: config.audio.volume });
    }
    if (method === "POST" && path === "/api/audio/mute") {
      const body = await readBody(req);
      const muted = Boolean(body?.muted);
      config = { ...config, audio: { ...config.audio, muted } };
      // This is the scanner's mute: while AirPlay plays the card stays unmuted, and
      // the saved value is applied when the phone hands the card back.
      await amixerMuted(muted && !deps.airplay?.overridesMute(), mixerOpts());
      saveConfig(config);
      return json(res, 200, { muted: config.audio.muted });
    }

    if (method === "GET" && path === "/api/weather-channel") {
      return json(res, 200, { weatherChannel: config.weatherChannel ?? null });
    }
    if (method === "PUT" && path === "/api/weather-channel") {
      const body = await readBody(req);
      const parsed = newChannelSchema.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "invalid weather channel", issues: parsed.error.issues });
      const weatherChannel: Channel = { id: `wx_${randomUUID().slice(0, 8)}`, ...parsed.data };
      config = { ...config, weatherChannel };
      // Re-point the engine, not just save: the weather channel feeds the
      // wx_same ride-along channel, sameEnable, and knownHz in toScanConfig, so
      // first-time NWR setup must start SAME decoding now (and a frequency
      // change must re-tune) rather than waiting for an unrelated edit/reboot.
      await persistAndReload();
      return json(res, 200, { weatherChannel });
    }
    // The phone's cover art for the wall's Sleeve. ?n= (status().track.art) only busts caches.
    if (method === "GET" && path === "/api/airplay/art") {
      const art = deps.airplay?.art();
      if (!art) return json(res, 404, { error: "no cover art" });
      res.writeHead(200, { "content-type": art.type, "content-length": art.bytes.length, "cache-control": "no-cache" });
      res.end(art.bytes);
      return;
    }
    if (method === "GET" && path === "/api/airplay") {
      if (!deps.airplay) return json(res, 404, { error: "AirPlay not available" });
      return json(res, 200, deps.airplay.status());
    }

    // shairport-sync's play hooks (airplay.ts). Local only: they move the sound card. The play
    // hook answers once the scanner has let go of the card, so shairport-sync can open it.
    if (method === "POST" && (path === "/api/airplay/play" || path === "/api/airplay/stop")) {
      if (!isLoopback(req.socket.remoteAddress)) return json(res, 403, { error: "local only" });
      if (!deps.airplay) return json(res, 404, { error: "AirPlay not available" });
      if (path === "/api/airplay/stop") { await deps.airplay.onStop(); return json(res, 200, deps.airplay.status()); }
      const ok = await deps.airplay.onPlay();
      return json(res, ok ? 200 : 409, deps.airplay.status());
    }

    if (method === "POST" && path === "/api/mode") {
      const body = await readBody(req);
      const next = body?.mode;
      if (next !== "scan" && next !== "home" && next !== "weather" && next !== "cb" && next !== "hf") return json(res, 400, { error: "invalid mode" });
      if (next === "hf" && !config.spyserver) return json(res, 400, { error: "no SpyServer configured" });
      if (next === "weather" && !config.weatherChannel) {
        return json(res, 400, { error: "no weather channel configured" });
      }
      hf.stop();
      // The operator's choice replaces a break-in in progress, so its revert can't undo it.
      if (sameRevertTimer) { clearTimeout(sameRevertTimer); sameRevertTimer = null; }
      if (sameEomTimer) { clearTimeout(sameEomTimer); sameEomTimer = null; }
      breakIn = false;
      mode = next;
      monitorChannel = null;
      syncAirplay();
      if (mode === "hf") hf.start();
      saveMode();
      statusChanged();
      await switchMode(scanConfigFor(mode, null));
      return json(res, 200, { mode, state: engine.state });
    }

    if (method === "POST" && path === "/api/monitor") {
      const body = await readBody(req);
      const freq = Number(body?.freq);
      if (!Number.isInteger(freq) || freq <= 0) return json(res, 400, { error: "invalid freq" });
      // Demod mode: explicit request > the configured channel/discovery at
      // this frequency > nfm. Auditioning AM airband must not demod as FM.
      // (Discovery modes are identification strings — DMR, NFM, AM — so only
      // the demodulatable ones count.)
      const asDemod = (m: unknown): Channel["mode"] | undefined => {
        const low = typeof m === "string" ? m.toLowerCase() : "";
        return low === "fm" || low === "nfm" || low === "am" || low === "lsb" || low === "usb" ? low : undefined;
      };
      const known = config.channels.find((c) => c.freq === freq)
        ?? (config.discoveries ?? []).find((d) => d.freq === freq);
      const mode_ = asDemod(body?.mode) ?? asDemod(known?.mode) ?? "nfm";
      monitorChannel = {
        id: "mon_direct", freq,
        alphaTag: typeof body?.alphaTag === "string" ? body.alphaTag : (freq / 1e6).toFixed(4),
        mode: mode_, enabled: true,
      };
      hf.stop();
      mode = "monitor";
      syncAirplay();
      saveMode();
      statusChanged();
      await switchMode(scanConfigFor(mode, monitorChannel));
      return json(res, 200, { mode, monitor: monitorChannel });
    }

    if (method === "POST" && path === "/api/monitor/stop") {
      hf.stop();
      mode = "scan";
      monitorChannel = null;
      syncAirplay();
      saveMode();
      statusChanged();
      await switchMode(scanConfigFor(mode, null));
      return json(res, 200, { mode, state: engine.state });
    }

    if (method === "POST" && path === "/api/power/estimate") {
      return json(res, 200, runPowerEstimate());
    }

    if (method === "GET" && path === "/api/system") {
      const snap = sysStats.snapshot();
      const nowMs = Date.now();
      const health = snap.now
        ? classifyHealth({
            now: snap.now,
            engineState: engine.state,
            warmed,
            safetyMode,
            helperRestartsRecent: helperRestartsRecent(nowMs),
            sameDown,
            msSinceStart: nowMs - engineStartedAt,
          })
        : // Near-unreachable: SystemStats.start() takes a synchronous first sample
          // at boot, so snap.now is almost always set. TROUBLE is the honest read
          // for a genuine no-telemetry case — we can't confirm the radio is working.
          { verdict: "trouble" as const, reason: "No telemetry yet." };
      return json(res, 200, { ...snap, safetyMode, health, limits: sysStats.limits(), coreCount: os.cpus().length, scanCoverage: engine.scanCoverage?.() ?? null });
    }

    if (method === "GET" && path === "/api/recommendations/archive") {
      if (!deps.history) return json(res, 404, { error: "no history store" });
      const cutoff = Date.now() - 30 * 86_400_000;
      // Uncapped DISTINCT-freq reads: query()'s 5000-row cap saw only ~17 h of
      // a busy month, so "unheard in 30 days" really meant "quiet since
      // yesterday".
      const heard = deps.history.heardFreqs({ sinceMs: cutoff, kind: "active" });
      const heardBefore = deps.history.heardFreqs({ untilMs: cutoff, kind: "active" });
      return json(res, 200, config.channels
        .filter((c) => c.enabled && !c.priority && c.location?.source !== "operator"
          && heardBefore.has(c.freq) && !heard.has(c.freq))
        .map((c) => ({ id: c.id, freq: c.freq, alphaTag: c.alphaTag, audible: c.audible !== false })));
    }

    if (method === "GET" && path === "/api/discoveries/samples") {
      // Which triage rows have something to play. One readdir, so the admin can
      // fold this into its existing 15 s discoveries poll instead of probing
      // every row. Keyed by discovery id — the frequency keying is an
      // implementation detail of the store.
      if (!ccStore) return json(res, 200, {});
      const byFreq = new Map(ccStore.list().map((m) => [m.freqHz, m]));
      const out: Record<string, { bytes: number; seconds: number; ts: number }> = {};
      for (const d of config.discoveries ?? []) {
        const meta = byFreq.get(d.freq);
        if (meta) out[d.id] = { bytes: meta.bytes, seconds: meta.seconds, ts: meta.ts };
      }
      return json(res, 200, out);
    }

    const sampleGet = /^\/api\/discoveries\/([^/]+)\/sample\.wav$/.exec(path);
    if (method === "GET" && sampleGet?.[1]) {
      if (!ccStore) return json(res, 404, { error: "no sample" });
      const freq = discoveryFreq(decodeURIComponent(sampleGet[1]));
      if (freq === null) return json(res, 404, { error: "no sample" });
      // Read the clip fully before a byte of the response is written. Clips are
      // seconds of 8 kHz mono and this route is operator-initiated, so
      // buffering costs nothing — and it closes two holes a piped
      // createReadStream had. (1) An unhandled stream `error`: the store's
      // sweep, the triage-diff delete in PUT /api/config and DELETE
      // .../sample all unlink the file, and a play click can land between the
      // stat and the open. A Node stream `error` with no listener THROWS —
      // uncaught exception, process exit, radio off the air. (2) A
      // Content-Length taken from an earlier stat, which the frequency's next
      // hit could invalidate mid-send, hanging the client. It also drops the
      // fd leak `pipe()` left behind on every aborted <audio> fetch.
      let clip: Buffer;
      try {
        clip = await readFile(ccStore.pathFor(freq));
      } catch {
        return json(res, 404, { error: "no sample" });
      }
      res.writeHead(200, {
        "Content-Type": "audio/wav",
        "Content-Length": String(clip.length),
        // A clip is overwritten by the frequency's next hit, so it must never
        // be cached under a URL that outlives it.
        "Cache-Control": "no-store",
      });
      res.end(clip);
      return;
    }

    const sampleDel = /^\/api\/discoveries\/([^/]+)\/sample$/.exec(path);
    if (method === "DELETE" && sampleDel?.[1]) {
      if (!ccStore) return json(res, 404, { error: "no sample" });
      const freq = discoveryFreq(decodeURIComponent(sampleDel[1]));
      if (freq === null || !ccStore.delete(freq)) return json(res, 404, { error: "no sample" });
      return json(res, 200, { ok: true });
    }

    if (method === "POST" && path === "/api/kiosk/reload") {
      // Soft kiosk reload: the dashboard WS client reloads its page —
      // fresh bundle + re-fetched Maps script/style, no systemd involved.
      deps.wsHub.broadcast({ type: "reload", ts: Date.now() });
      return json(res, 200, { ok: true });
    }

    if (method === "POST" && path === "/api/kiosk/heartbeat") {
      // Ambient pages beat every 15 s from inside a rAF; the watchdog restarts
      // kerchunk-display when the local wall's beats stop. Remote viewers get
      // the same 204 but don't count.
      if (isLoopback(req.socket.remoteAddress)) deps.wallHeartbeat?.();
      res.writeHead(204).end();
      return;
    }

    if (method === "POST" && path === "/api/kiosk/diag") {
      // Kiosk render diagnostic: the wall page reports its map renderer and
      // frame pacing once per load (no devtools on the appliance). Journal only.
      const b = await readBody(req);
      const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
      if (b?.kind === "pacing") {
        // Event-paced glass (spec 2026-10-02): how often the wall really redraws.
        if (!num(b.glassRedrawsPerMin)) return json(res, 400, { error: "expected { kind: 'pacing', glassRedrawsPerMin }" });
        // smokeRendersPerMin (glass smoke): the cached smoke pass should track
        // smoke ticks, not the redraw rate — the tell if the cache stops working.
        const smoke = num(b.smokeRendersPerMin) ? ` smoke renders=${Math.round(b.smokeRendersPerMin * 10) / 10}/min` : "";
        console.error(`[kiosk] glass redraws=${Math.round(b.glassRedrawsPerMin * 10) / 10}/min${smoke}`);
        return json(res, 200, { ok: true });
      }
      if (!b || typeof b.renderingType !== "string" || !num(b.fps) || !num(b.p95Ms) || !num(b.maxMs)) {
        return json(res, 400, { error: "expected { renderingType, fps, p95Ms, maxMs }" });
      }
      const rt = b.renderingType.replace(/[^A-Z_]/gi, "").slice(0, 16);
      const glass = typeof b.glass === "string" ? ` glass=${b.glass.replace(/[^a-z0-9:-]/gi, "").slice(0, 32)}` : "";
      console.error(`[kiosk] map rendering=${rt} display=${b.fps} fps p95=${b.p95Ms} ms max=${b.maxMs} ms${glass}`);
      return json(res, 200, { ok: true });
    }

    if (method === "POST" && path === "/api/backend/restart") {
      if (!deps.restartBackend) return json(res, 503, { error: "backend restart unavailable" });
      json(res, 202, { ok: true });
      setTimeout(() => deps.restartBackend?.(), 100).unref?.();
      return;
    }

    // Whole-machine power control. Deliberately one route with an action
    // field: reboot and poweroff differ only in the word handed to systemd.
    if (method === "POST" && path === "/api/system/power") {
      if (!deps.powerAction) return json(res, 503, { error: "power control unavailable" });
      const body = await readBody(req).catch(() => undefined);
      const action = body?.action;
      if (action !== "reboot" && action !== "poweroff") {
        return json(res, 400, { error: "action must be \"reboot\" or \"poweroff\"" });
      }
      json(res, 202, { ok: true, action });
      setTimeout(() => deps.powerAction?.(action), 100).unref?.();
      return;
    }

    if (method === "GET" && path === "/api/history") {
      if (!deps.history) return json(res, 404, { error: "no history store" });
      const sp = new URL(req.url ?? "/", "http://localhost").searchParams;
      const num = (k: string) => sp.has(k) ? Number(sp.get(k)) : undefined;
      const rows = deps.history.query({
        sinceMs: num("since"), untilMs: num("until"), freq: num("freq"),
        tag: sp.get("tag") ?? undefined,
        kind: sp.get("kind") ?? undefined,
        limit: num("limit"),
      });
      // History labels are frozen at hit time; serve the channel's CURRENT name
      // (by freq) so a rename shows everywhere, falling back to the stored label
      // for freqs no longer configured.
      const nameByFreq = new Map(config.channels.map((c) => [c.freq, c.alphaTag]));
      return json(res, 200, rows.map((r) => ({ ...r, alphaTag: nameByFreq.get(r.freq) ?? r.alphaTag })));
    }

    if (method === "GET" && path === "/api/history/sites") {
      if (!deps.history) return json(res, 404, { error: "no history store" });
      // Resolve each site's frozen per-freq labels to current channel names,
      // falling back to the latest stored label for freqs no longer configured.
      const nameByFreq = new Map(config.channels.map((c) => [c.freq, c.alphaTag]));
      const sites = deps.history.sites().map((s) => ({
        lat: s.lat, lon: s.lon, hits: s.hits, lastTs: s.lastTs, freq: s.freq,
        names: [...new Set(s.channels.map((c) => nameByFreq.get(c.freq) ?? c.alphaTag).filter(Boolean))],
      }));
      return json(res, 200, sites);
    }

    // Alert-feed housekeeping (Idea 6): the operator clears reviewed alerts.
    // Only alert rows are touched — the underlying hits and every stat survive.
    if (method === "DELETE" && path === "/api/history/alerts") {
      if (!deps.history) return json(res, 404, { error: "no history store" });
      return json(res, 200, { removed: deps.history.clearAlerts() });
    }
    const alertMatch = /^\/api\/history\/alerts\/(\d+)$/.exec(path);
    if (method === "DELETE" && alertMatch) {
      if (!deps.history) return json(res, 404, { error: "no history store" });
      const deleted = deps.history.deleteAlert(Number(alertMatch[1]));
      return deleted ? json(res, 204, null) : json(res, 404, { error: "unknown alert" });
    }

    if (method === "GET" && path === "/api/stats") {
      if (!deps.history) return json(res, 404, { error: "no history store" });
      const sp = new URL(req.url ?? "/", "http://localhost").searchParams;
      const since = sp.has("since") ? Number(sp.get("since")) : Date.now() - 86_400_000;
      const stats = deps.history.stats(since);
      // Insights groups hits by freq; show each freq's CURRENT channel name,
      // falling back to its latest stored label for freqs no longer configured.
      const nameByFreq = new Map(config.channels.map((c) => [c.freq, c.alphaTag]));
      stats.topChannels = stats.topChannels.map((t) => ({ ...t, alphaTag: nameByFreq.get(t.freq) ?? t.alphaTag }));
      return json(res, 200, stats);
    }

    if (method === "GET" && path === "/api/lightning") {
      if (!deps.lightning) return json(res, 404, { error: "lightning disabled" });
      const lsp = new URL(req.url ?? "/", "http://localhost").searchParams;
      const since = Number(lsp.get("since"));
      return json(res, 200, {
        flashes: deps.lightning.since(lsp.has("since") && Number.isFinite(since) ? since : -Infinity),
        stale: deps.lightning.isStale(),
        latestEnd: deps.lightning.latestEnd(),
      });
    }

    // Wall preview driver for weather: serve a caller-built reflectivity grid
    // (same crop as the live scan; index = (dBZ + 32) * 2, 0 = no echo) in
    // place of the real scan for holdSeconds, so a staged storm renders through
    // the real glass shader (scripts/preview-radar.mjs builds them). Expires on
    // its own; {clear:true} restores the live scan now.
    if (method === "POST" && path === "/api/test/radar") {
      if (!deps.radar) return json(res, 404, { error: "radar disabled" });
      const live = deps.radar.latest();
      if (!live) return json(res, 503, { error: "no radar scan yet" });
      const body = await readBody(req).catch(() => undefined);
      if (body?.clear === true) {
        endRadarPreview();
        return json(res, 200, { ok: true });
      }
      const bytes = typeof body?.indices === "string" ? new Uint8Array(Buffer.from(body.indices, "base64")) : null;
      if (!bytes || bytes.length !== live.width * live.height) {
        return json(res, 400, { error: `indices must be base64 of ${live.width}x${live.height} bytes` });
      }
      const holdRaw = Number(body?.holdSeconds);
      const holdSeconds = Math.min(3600, Math.max(5, Number.isFinite(holdRaw) ? holdRaw : 600));
      const now = Date.now();
      const scan = { ...live, scanTime: now, fetchedAt: now, bytes, gz: gzipSync(bytes) };
      if (radarPreview) clearTimeout(radarPreview.timer);
      const timer = setTimeout(endRadarPreview, holdSeconds * 1000);
      timer.unref?.();
      radarPreview = { scan, timer };
      deps.wsHub.broadcast({ type: "radar", scanTime: now, ts: now });
      return json(res, 200, { ok: true, holdSeconds, width: live.width, height: live.height, bounds: live.bounds });
    }

    if (method === "GET" && (path === "/api/radar" || path === "/api/radar/frame")) {
      if (!deps.radar) return json(res, 404, { error: "radar disabled" });
      const scan = radarPreview?.scan ?? deps.radar.latest();
      if (!scan) return json(res, 503, { error: "no radar scan yet" });
      if (path === "/api/radar") {
        return json(res, 200, {
          scanTime: scan.scanTime, fetchedAt: scan.fetchedAt, bounds: scan.bounds,
          width: scan.width, height: scan.height, stale: radarPreview ? false : deps.radar.isStale(),
        });
      }
      // Geometry rides in the ETag: after a spanDeg/QTH change inside one
      // scan, a cached frame of the OLD crop must not revalidate as current.
      const etag = `"${scan.scanTime}-${scan.width}x${scan.height}-${scan.bounds.w},${scan.bounds.n}"`;
      if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag }); res.end(); return; }
      res.writeHead(200, {
        "content-type": "application/octet-stream", "content-encoding": "gzip",
        etag, "cache-control": "no-cache",
      });
      res.end(scan.gz);
      return;
    }

    if (method === "GET" && path === "/api/weather") {
      if (!deps.weather) return json(res, 404, { error: "no weather configured" });
      return json(res, 200, await deps.weather.current());
    }

    if (method === "GET" && path === "/api/space-weather") {
      if (!deps.spaceWeather) return json(res, 404, { error: "no space weather configured" });
      return json(res, 200, deps.spaceWeather.current());
    }

    if (method === "GET" && path === "/api/status") {
      return json(res, 200, {
        state: engine.state, mode, monitor: monitorChannel,
        // How many channels the current mode actually scans — 0 with every
        // bank muted, where the kiosk should say "standby", not "scanning".
        // (HF always has a window, with or without a station on it.)
        scanCount: mode === "hf" ? 1 : toScanConfig(config, mode, monitorChannel).channels.length,
        // The kiosk shows a MUTED badge — mute doesn't restart the engine,
        // so the dashboard polls this instead of waiting for a WS event.
        muted: config.audio.muted,
        // Cold-start readiness: false until the engine completes its first warm
        // sweep. Lets a late-loading kiosk page skip the WARMING UP overlay.
        warmed,
        // True only while a SAME break-in holds the scanner on NWR — the admin
        // warns before a reboot. `mode === "weather"` can't tell a break-in
        // from an operator-selected weather mode.
        breakIn,
        // The weather radio's helper keeps failing, so no SAME alerts in any mode.
        sameDown,
        // When this backend process started. The admin's system-action watcher
        // compares it across a restart/reboot to know a *new* process is up.
        startedAt: STARTED_AT,
        ...(mode === "hf" && hf.current() ? { hf: hfStatus(hf.current()!) } : {}),
      });
    }
    if (method === "GET" && path === "/api/signals") return json(res, 200, { ts: Date.now(), signals: latch.snapshot() });

    if (method === "GET" && path === "/api/hf/log") {
      const nights = deps.receptionLog?.nights() ?? [];
      const asked = new URL(req.url ?? "/", "http://localhost").searchParams.get("night");
      if (asked !== null && !/^\d{4}-\d{2}-\d{2}$/.test(asked)) return json(res, 400, { error: "invalid night" });
      const night = asked ?? nights[0]?.night ?? null;
      return json(res, 200, { nights, night, rows: night && deps.receptionLog ? deps.receptionLog.rows(night) : [] });
    }
    if (method === "GET" && path === "/api/logs") return json(res, 200, activityLog.entries());

    return json(res, 404, { error: "not found" });
  }

  function serveStatic(path: string, res: ServerResponse): void {
    const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
    let filePath = join(staticDir, safe === "/" || safe === "/map" || safe === "/art" || safe === "/wall" ? "index.html" : safe);
    if (!existsSync(filePath) || !extname(filePath)) filePath = join(staticDir, "index.html");
    if (!existsSync(filePath)) { res.writeHead(404); res.end("not found"); return; }
    const mime = MIME[extname(filePath)] ?? "application/octet-stream";
    // Cache discipline: HTML must revalidate every load (it names the
    // hashed bundles — a cached copy resurrects the OLD UI after deploys,
    // bitten 2026-06-07); the hashed assets themselves are immutable.
    const hashed = /assets\//.test(filePath);
    res.writeHead(200, {
      "content-type": mime,
      "Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(readFileSync(filePath));
  }

  // Aircraft overlay: the poller emits a full snapshot each tick; rebroadcast
  // it verbatim and tie its lifecycle to the server so tests/shutdown clean up.
  if (deps.aircraftFeed) {
    deps.aircraftFeed.onUpdate((targets) => {
      deps.wsHub.broadcast({ type: "aircraft", targets, ts: Date.now() });
    });
    deps.aircraftFeed.start();
    server.on("close", () => deps.aircraftFeed?.stop());
  }

  // Radar: announce each new scan so pages fetch the frame once per scan.
  // (While a /api/test/radar preview holds, pages refetch and still get it.)
  if (deps.radar) {
    deps.radar.onScan((scan) => {
      deps.wsHub.broadcast({ type: "radar", scanTime: scan.scanTime, ts: Date.now() });
    });
    deps.radar.start();
    server.on("close", () => deps.radar?.stop());
  }

  // Lightning: push each batch of fresh flashes; pages schedule them locally.
  if (deps.lightning) {
    deps.lightning.onFlashes((flashes) => {
      deps.wsHub.broadcast({ type: "lightning", flashes, ts: Date.now() });
    });
    deps.lightning.start();
    server.on("close", () => deps.lightning?.stop());
  }

  // Expose the server's (migrated) config so the boot path in index.ts starts
  // the engine from the SAME snapshot the API uses, not a pre-migration copy
  // loaded before createServer ran (CLAUDE.md's boot-vs-API divergence warning).
  // Boot goes through toScanConfig, in the saved mode, same as the API path.
  return { server, getConfig: () => config, bootScanConfig: () => scanConfigFor(mode, monitorChannel) };
}
