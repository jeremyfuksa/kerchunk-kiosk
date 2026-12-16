import type { EngineEvent } from "../../backend/engine/ScannerEngine.js";
import { ReconnectingWs } from "../lib/wsClient.js";
import { api, type AirplayDto, type HfStatus } from "../lib/api.js";
import { fmtFreq, esc } from "../lib/format.js";
import { alertTheme } from "./alertTheme.js";
import { reloadOnMapFailure } from "./mapRetry.js";
import { hfHtml, hfView, mapShouldRun, type HfHeard, type HfView } from "./hfView.js";
import { countrySelector } from "./ituCountry.js";
import worldSvg from "./world.svg?raw";
import { atlasDots, atlasTraces, hitAction, traceKey, tracesSvg, type HitKey } from "./atlas.js";
import { greylineDue, greylineSvg, skySvg, stagePx, STAGE_VIEWBOX } from "./greyline.js";
import { atlasSnapshotSvg, paintSnapshot, runZoom, zoomFor, type ZoomDirection, hfLogWanted } from "./zoom.js";
import { HF_WALL_DEFAULTS, HitAnimator } from "./hitAnim.js";
import { miller } from "./miller.js";
import { spaceWeatherHtml } from "./spaceWeatherView.js";
import { mountActivityMap } from "../map/map.js";
import { fromDeg, setWind } from "../lib/wind.js";
import { cornerView, sentenceCase, meterFill, METER_SEGMENTS } from "./cornerView.js";
import { pillHtml, glassHtml, cornerPaint, pillDetailText, alertFlip, type CornerMemo } from "./corner.js";
import { createPoller } from "./poller.js";
import { segmentsLit, dbText } from "../faceplate/lcd.js";
import icoSun from "lucide-static/icons/sun.svg?raw";
import icoMoon from "lucide-static/icons/moon.svg?raw";
import icoCloud from "lucide-static/icons/cloud.svg?raw";
import icoCloudSun from "lucide-static/icons/cloud-sun.svg?raw";
import icoRain from "lucide-static/icons/cloud-rain.svg?raw";
import icoStorm from "lucide-static/icons/cloud-lightning.svg?raw";
import icoSnow from "lucide-static/icons/cloud-snow.svg?raw";
import icoFog from "lucide-static/icons/cloud-fog.svg?raw";
import icoWind from "lucide-static/icons/wind.svg?raw";
import icoArrow from "lucide-static/icons/navigation-2.svg?raw";
import { CB_EMPTY, cbReduce, cbSeed, type CbState, type CbHistoryRow } from "./cbDial.js";
import { cbView, cbHtml, CB_VIEW_DEFAULTS, type CbView } from "./cbView.js";
import { CB_VIEWBOX, cbSkyState, cbSkySvg, mastTop, mastsSvg } from "./cbHorizon.js";
import { CbRings } from "./cbRings.js";
import { subsolar, sunAltitude } from "./sun.js";
import { CB_ALL, CB_NAMES_DEFAULT, cbDefaultChannels } from "../../backend/config/cb.js";
import { DEFAULT_LANES_PER_GROUP } from "../../backend/config/engineDefaults.js";
import type { MapHandle } from "../map/map.js";
import {
  advanceSleeve, SLEEVE_CLOCK_START, SLEEVE_DEFAULTS, sleeveCoverHtml, sleeveCreditHtml, sleeveFrameHtml, sleeveOn,
  sleevePhase, sleeveTextHtml, sleeveView, washFromPixels, type SleevePhase, type SleeveView,
} from "./sleeveView.js";
import "./dashboard.css";

export interface NowPlaying { freq: number; alphaTag: string; tags?: readonly string[]; }
export interface LogRow { freq: number; alphaTag: string; ts: number; }
export interface AlertBanner { freq: number; alphaTag: string; until: number; counties?: string; }
export interface DashState {
  nowPlaying: NowPlaying | null;
  /** Center frequency of the tuned window (names the idle pill: "VHF high 160.9"). */
  tunedHz: number | null;
  /** Active alert banner; cleared by paint once `until` passes. */
  alert: AlertBanner | null;
  log: LogRow[];
  error: string | null;
  /** Latest signal level (dB) of the audible channel; null when silent. */
  signalDb: number | null;
  /** Engine state from status events — "starting" renders as retuning. */
  engineState: string;
  // True once an "audible" event has been seen: the engine reports speaker
  // ownership explicitly (wideband), so "active" stops driving nowPlaying —
  // many channels can be active while exactly one is audible. RtlFm never
  // emits audible, so there active keeps driving (its active IS audible).
  audibleDriven: boolean;
  // Cold-start warm-up: the "WARMING UP" overlay shows while !warmed. Driven by
  // engine "warmup" events (live boot) and corrected by the /api/status `warmed`
  // poll (late-load). Default warmed=true so an already-warm page never flashes
  // the overlay — a fresh boot's "booting" event (or a warmed:false poll) shows it.
  warmed: boolean;
  warmupPhase: string | null;
  warmupStep: number;
  warmupOf: number;
}

export function initialState(): DashState {
  return { nowPlaying: null, tunedHz: null, alert: null, log: [], error: null, signalDb: null, engineState: "running", audibleDriven: false, warmed: true, warmupPhase: null, warmupStep: 0, warmupOf: 4 };
}

/** Merge live WS log rows (already in state) with a historical backfill fetch:
 *  newest-first, deduped by ts+freq, capped at 100. The initial getLogs()
 *  resolves AFTER the WS is live, so wholesale-replacing state.log dropped any
 *  "active" rows that arrived in between; merging keeps them. */
export function mergeLogs(live: LogRow[], fetched: LogRow[]): LogRow[] {
  const seen = new Set(live.map((r) => `${r.ts}:${r.freq}`));
  return [...live, ...fetched.filter((r) => !seen.has(`${r.ts}:${r.freq}`))]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 100);
}

export function reduce(s: DashState, ev: EngineEvent): DashState {
  switch (ev.type) {
    // active/idle prove the engine is working, so they also clear any stale
    // error: a page whose WS was reconnecting during a backend restart misses
    // the status:running event and would otherwise show the old error forever.
    // Not while the helper is unproven: it may be gone again in 2 s, blinking the error off.
    case "active":
      return {
        ...s,
        error: ev.unproven ? s.error : null,
        // The Recent log records every opening; nowPlaying only follows when
        // the engine doesn't report audibility explicitly.
        nowPlaying: s.audibleDriven ? s.nowPlaying : { freq: ev.freq, alphaTag: ev.channel.alphaTag, ...(ev.channel.tags ? { tags: ev.channel.tags } : {}) },
        log: [{ freq: ev.freq, alphaTag: ev.channel.alphaTag, ts: ev.ts }, ...s.log].slice(0, 100),
      };
    case "audible":
      return {
        ...s,
        error: ev.unproven ? s.error : null,
        audibleDriven: true,
        nowPlaying: ev.channel ? { freq: ev.channel.freq, alphaTag: ev.channel.alphaTag, ...(ev.channel.tags ? { tags: ev.channel.tags } : {}) } : null,
        signalDb: ev.channel ? s.signalDb : null,
      };
    case "signal":
      return { ...s, signalDb: ev.dbfs };
    case "tuned":
      return { ...s, tunedHz: ev.freqHz };
    case "alert":
      // The banner outlives the transmission: holdSeconds is the operator's
      // attention window, not the squelch's.
      return { ...s, alert: {
        freq: ev.freq, alphaTag: ev.channel.alphaTag,
        until: ev.ts + ev.holdSeconds * 1000,
        ...(ev.counties ? { counties: ev.counties } : {}),
      } };
    case "warmup":
      // booting (re)shows the overlay; ready clears it; the middle phases just
      // advance the bar. warmed is left unchanged for spawning/tuned so a late
      // page that already learned warmed=true (status poll) isn't re-hidden.
      return {
        ...s,
        warmupPhase: ev.phase, warmupStep: ev.step, warmupOf: ev.of,
        warmed: ev.phase === "ready" ? true : ev.phase === "booting" ? false : s.warmed,
      };
    case "idle":
      return { ...s, error: ev.unproven ? s.error : null, nowPlaying: s.audibleDriven ? s.nowPlaying : null };
    case "error":
      // A hard engine error (e.g. NO_DEVICE) during warm-up must not stay
      // hidden behind the opaque full-screen overlay — force it cleared so the
      // error shows through. A later booting/ready re-establishes warm-up.
      return { ...s, error: ev.message, warmed: true };
    case "status":
      // Any engine state transition means playback context reset: a restart
      // (e.g. channel edit) kills the helper without squelch-close events, so
      // now-playing must not survive it — a fresh active/audible
      // re-establishes it (audibleDriven resets too: the engine kind may change).
      // The alert banner is NOT playback context: it's an operator-attention
      // window with its own `until` timer (and a weather break-in's retune
      // would otherwise wipe the warning it just raised), so it rides through.
      return ev.state === "running"
        ? { ...s, error: null, nowPlaying: null, signalDb: null, engineState: ev.state, audibleDriven: false }
        : { ...s, nowPlaying: null, signalDb: null, engineState: ev.state, audibleDriven: false };
    default:
      return s;
  }
}

function fmtTime(ts: number): string { return new Date(ts).toLocaleTimeString(); }

// Re-exported for tests (kept stable from the pre-refactor public surface).
export { esc } from "../lib/format.js";

const GREYLINE_CHECK_MS = 30_000;
const MAP_DRAW_WAIT_MS = 3_000;
const ZOOM_TEXT_FADE_MS = 250;

export function renderDashboard(root: HTMLElement): void {
  let state = initialState();

  root.innerHTML = `
    <div class="dash">
      <div id="mapBase" class="mapBase"></div>
      <div id="riskPill" class="kc-risk" role="status" hidden></div>
      <header class="kc-clock">
        <div id="clock" class="kc-clock__time"></div>
        <div id="wx" class="kc-wx"></div>
        <div id="clockDate" class="kc-clock__date"></div>
        <div id="sameDown" class="kc-clock__sameDown" hidden>SAME alerts off: weather radio down</div>
        <div id="hfSpace" class="kc-space"></div>
      </header>
      <div class="kc-stage">
        <div id="corner" class="kc-corner">
          <div id="alertBar" class="alertBar"></div>
          <div class="kc-corner__slot" role="status">
            <div id="pillHost" class="kc-corner__pill"></div>
            <div id="glassHost" class="kc-corner__glass"></div>
          </div>
        </div>
        <aside class="kc-recent"><h2>Recently heard</h2><ul id="logList"></ul></aside>
      </div>
      <div id="cbStage" class="kc-cb" aria-hidden="true"><svg id="cbSky" class="kc-cb__layer" viewBox="${CB_VIEWBOX}"></svg><svg id="cbMasts" class="kc-cb__layer" viewBox="${CB_VIEWBOX}"></svg><svg id="cbLive" class="kc-cb__layer kc-cb__live" viewBox="${CB_VIEWBOX}"></svg><div id="cbContent"></div></div>
      <div id="hfStage" class="kc-hf" aria-hidden="true"><svg id="hfSky" class="kc-hf__layer" viewBox="${STAGE_VIEWBOX}"></svg><div id="hfLand" class="kc-hf__layer"></div><svg id="hfDots" class="kc-hf__layer" viewBox="${STAGE_VIEWBOX}"></svg><svg id="hfTraces" class="kc-hf__layer" viewBox="${STAGE_VIEWBOX}"></svg><svg id="hfLive" class="kc-hf__layer" viewBox="${STAGE_VIEWBOX}"></svg><div id="hfPulse" class="kc-hf__pulse"></div><div id="hfContent"></div></div>
      <canvas id="hfSnap" class="kc-hf__snap" aria-hidden="true" hidden></canvas>
      <div id="hfHaze" class="kc-hf__haze" aria-hidden="true"></div>
      <div id="sleeve" class="kc-sleeve" aria-hidden="true"></div>
    </div>`;
  // ── Poll budget ─────────────────────────────────────────────────────────
  // Three independent timers (status 5 s, system 10 s, weather 10 min) used to
  // collide every 10 s, and the appliance has been observed to deadlock on 2+
  // concurrent requests (see CLAUDE.md). One ticker now runs them strictly one
  // at a time. Cadences are the knobs.
  const POLL_MS = { status: 5_000, risk: 10_000, weather: 600_000, spaceWeather: 60_000 };
  const POLL_TICK_MS = 1_000;
  const poller = createPoller();

  const dashEl = root.querySelector<HTMLElement>(".dash")!;
  const riskEl = root.querySelector<HTMLElement>("#riskPill")!;
  // True once the WebGL map mounts (the .mapStage layout). Under it, the Recent
  // log is display:none, so paint() skips rebuilding it.
  let mapMounted = false;
  let mapHandle: MapHandle | null = null;
  void reloadOnMapFailure(
    mountActivityMap(root.querySelector<HTMLElement>("#mapBase")!, { interactive: false })
      .then((h) => {
        if (!h) return;
        mapMounted = true;
        mapHandle = h;
        dashEl.classList.add("mapStage");
        if (!mapShouldRun(cbOn, hfOn, apOn)) h.pause(); // the page loaded under a stage before the map mounted
      }),
    () => location.reload(),
  );
  let lastRiskSig = "";
  function paintRisk(): Promise<void> {
    return fetch("/api/system").then((r) => r.ok ? r.json() : null).then((s) => {
      const severe = s?.alerts?.filter((a: { severity: string }) => a.severity === "severe") ?? [];
      const sig = severe.map((a: { title: string }) => a.title).join("|");
      if (sig === lastRiskSig) return; // unchanged — skip the innerHTML write (usually "")
      lastRiskSig = sig;
      riskEl.textContent = severe.length
        ? `Machine warning · ${severe.map((a: { title: string }) => a.title).join(" · ")}`
        : "";
      riskEl.hidden = severe.length === 0;
    }).catch(() => {});
  }
  poller.poll("risk", paintRisk, POLL_MS.risk);

  // ── CB stage (spec 2026-10-14 "the dial"): in mode cb the map is hidden and
  // paused and the dial takes the screen. The model folds every WS event in
  // (cheap; non-CB events are ignored); the DOM is touched only while on.
  let cb: CbState = CB_EMPTY;
  let cbOn = false;
  let cbTimer: ReturnType<typeof setInterval> | null = null;
  let cbKey = "";
  let cbSegEls: HTMLElement[] = [];
  let cbDbEl: HTMLElement | null = null;
  const cbEl = root.querySelector<HTMLElement>("#cbStage")!;
  const cbSkyEl = root.querySelector<SVGSVGElement>("#cbSky")!;
  const cbMastsEl = root.querySelector<SVGSVGElement>("#cbMasts")!;
  const cbContentEl = root.querySelector<HTMLElement>("#cbContent")!;
  const cbRings = new CbRings(root.querySelector<SVGSVGElement>("#cbLive")!, () => hfOpts);
  let cbSkyKey = "";
  let cbHitKnown = false;
  let cbHit: number | null = null;
  // How far back the entry backfill reaches (log rows can predate the fade).
  const CB_HISTORY_MS = 24 * 60 * 60_000;
  let cbOpts = {
    names: CB_NAMES_DEFAULT as Readonly<Record<string, string>>,
    monitored: cbDefaultChannels(DEFAULT_LANES_PER_GROUP) as readonly number[],
    ...CB_VIEW_DEFAULTS,
  };
  // Same shared request the map's mount makes (api.getConfig dedupes it).
  void api.getConfig().then((cfg) => {
    cbOpts = {
      names: cfg.cb?.names ?? CB_NAMES_DEFAULT,
      monitored: cfg.cb?.channels ?? cbDefaultChannels(cfg.spyserver ? CB_ALL.length : cfg.scan.lanesPerGroup ?? DEFAULT_LANES_PER_GROUP, cfg.cb?.modes),
      ...CB_VIEW_DEFAULTS,
      ...cfg.display?.cb,
    };
    // The stage may already be up on the defaults: re-arm the fade tick at the
    // configured cadence and repaint with the real names/channels/rows.
    if (cbTimer) { clearInterval(cbTimer); cbTimer = setInterval(schedule, cbOpts.stepTickMs); }
    if (cbOn) { cbKey = ""; schedule(); }
  }).catch(() => { /* defaults stand */ });

  // ── HF's Atlas stage. The still layers mount once, and only the live layer moves.
  const hfEl = root.querySelector<HTMLElement>("#hfStage")!;
  const hfSkyEl = root.querySelector<SVGSVGElement>("#hfSky")!;
  const hfLandEl = root.querySelector<HTMLElement>("#hfLand")!;
  const hfDotsEl = root.querySelector<SVGSVGElement>("#hfDots")!;
  const hfSnapEl = root.querySelector<HTMLCanvasElement>("#hfSnap")!;
  const hfTracesEl = root.querySelector<SVGSVGElement>("#hfTraces")!;
  const hfLiveEl = root.querySelector<SVGSVGElement>("#hfLive")!;
  let hfOpts = HF_WALL_DEFAULTS;
  const hitAnim = new HitAnimator(hfLiveEl, root.querySelector<HTMLElement>("#hfPulse")!, () => hfOpts);
  const hfContentEl = root.querySelector<HTMLElement>("#hfContent")!;
  let hfOn = false;
  let hfDotsKey = "";
  let hfTracesKey = "";
  let hfGreylineAt = 0;
  let hfGreylineTimer: ReturnType<typeof setInterval> | null = null;
  let hfTintKey = "";
  let hfHitKnown = false;
  let hfHit: HitKey | null = null;
  let hfFading: HitKey | null = null;
  let hfLost: HitKey | null = null;      // the station a receiver error took off the wall
  let hfTraceUnder = false;              // this station's site already had its trace when the hit began
  let hfDrawn: ReadonlySet<string> = new Set();
  let hfLogRev = 0;
  let hfLayersKey = "";
  let hfLit = -1;
  function syncMap(): void {
    if (mapShouldRun(cbOn, hfOn, apOn)) mapHandle?.resume(); else mapHandle?.pause();
  }
  let hf: HfStatus | null = null;
  let hfLog: HfHeard[] = [];
  let hfBand = "";
  let hfListenHz: number | null = null;
  let hfKey = "";
  let hfSegEls: HTMLElement[] = [];
  let hfHome = { lat: 39.1, lon: -94.58 };
  void api.getConfig().then((cfg) => {
    hfHome = { lat: cfg.display?.weatherLat ?? hfHome.lat, lon: cfg.display?.weatherLon ?? hfHome.lon };
    hfOpts = { ...HF_WALL_DEFAULTS, ...cfg.display?.hf };
    hfTracesKey = "";
    if (hfHit) hitAnim.hold(hfHit, hfHome);   // drawn from the default home, if the config came late
    schedule();
  }).catch(() => { /* default stands */ });
  let hfLogLoaded = false;
  poller.poll("hfHeard", () => {
    if (!hfLogWanted(hfOn, hfLogLoaded)) return Promise.resolve();
    return api.getHfLog(null).then((log) => {
      hfLog = log.rows as HfHeard[];
      hfLogRev++;
      hfLogLoaded = true;
      schedule();
    }).catch(() => { /* the list fills next window */ });
  }, Number.POSITIVE_INFINITY);

  const hfSpaceEl = root.querySelector<HTMLElement>("#hfSpace")!;
  let hfSpaceKey = "";
  // NOAA is behind a cache on the backend, so this is cheap. It's only asked while the Atlas is showing.
  poller.poll("spaceWeather", () => {
    if (!hfOn) return Promise.resolve();
    return api.getSpaceWeather().then((sw) => {
      const html = spaceWeatherHtml(sw, hfOpts);
      if (html !== hfSpaceKey) { hfSpaceKey = html; hfSpaceEl.innerHTML = html; }
    }).catch(() => { /* the last line stands until the next poll */ });
  }, POLL_MS.spaceWeather);

  function redrawGreyline(): void {
    const now = Date.now();
    if (!greylineDue(hfGreylineAt, now, hfOpts.greylineStepMs)) return;
    hfGreylineAt = now;
    const group = hfSkyEl.querySelector("#hfGreyline");
    if (group) group.innerHTML = greylineSvg(now);
    schedule();
  }

  // The zoom moves a flat picture of the Atlas, never the live layers, which can't re-raster that fast. The real
  // stage sits finished underneath and shows when the picture is hidden. A change of mind finishes it at once.
  let zoomDone: (() => void) | null = null;
  function finishZoom(): void {
    const done = zoomDone;
    zoomDone = null;
    done?.();
  }
  function atlasPicture(): Promise<void> {
    const css = getComputedStyle(root);
    const color = (name: string): string => css.getPropertyValue(name).trim();
    const home = miller(hfHome.lat, hfHome.lon);
    const { clientWidth: width, clientHeight: height } = hfEl;
    const svg = atlasSnapshotSvg({
      sky: skySvg(Date.now()), world: worldSvg, dots: atlasDots(hfLog), traces: atlasTraces(hfLog, hfHome, null, hfGreylineAt, hfOpts.traceFadeMs),
      traceOpacity: hfOpts.traceOpacity, home, width, height, viewBox: STAGE_VIEWBOX,
      colors: { land: color("--kc-hf-land"), border: color("--kc-hf-border"), dot: color("--kc-hf-dot"), glass: color("--kc-glass") },
    });
    return paintSnapshot(hfSnapEl, svg, width, height);
  }
  function startZoom(direction: ZoomDirection, after: () => void): void {
    const origin = stagePx(miller(hfHome.lat, hfHome.lon), hfEl.clientWidth);
    hfSnapEl.hidden = false;
    const run = runZoom(direction, hfSnapEl, root.querySelector<HTMLElement>("#mapBase")!, root.querySelector<HTMLElement>("#hfHaze")!, origin, hfOpts.zoomMs);
    dashEl.classList.add("hfZoom");
    const done = (): void => {
      run.stop();
      hfSnapEl.hidden = true;
      dashEl.classList.remove("hfZoom");
      after();
    };
    zoomDone = done;
    void run.finished.then(() => { if (zoomDone === done) finishZoom(); });
  }
  /** Paints the picture, then zooms, unless something else has happened by then. No picture, no zoom. */
  function zoomWhenReady(direction: ZoomDirection, ready: Promise<unknown>, after: () => void): void {
    const pending = (): void => { after(); };
    zoomDone = pending;
    void Promise.all([atlasPicture(), ready]).then(
      () => { if (zoomDone === pending) { zoomDone = null; startZoom(direction, after); } },
      () => { if (zoomDone === pending) finishZoom(); },
    );
  }

  function setHfStage(on: boolean, zoom: ZoomDirection | null): void {
    if (on === hfOn) return;
    finishZoom();
    hfOn = on;
    hfEl.setAttribute("aria-hidden", String(!on));
    if (on) dashEl.classList.add("hfStage");
    // Zooming in to HF, the map stays live until it's out of sight. Zooming back, it must be drawn first.
    if (zoom !== "out") syncMap();
    if (on) {
      if (!hfSkyEl.firstElementChild) { hfGreylineAt = Date.now(); hfSkyEl.innerHTML = skySvg(hfGreylineAt); }
      else redrawGreyline();
      hfGreylineTimer ??= setInterval(redrawGreyline, GREYLINE_CHECK_MS);
      if (!hfLandEl.firstElementChild) {
        hfLandEl.innerHTML = worldSvg;
        const svg = hfLandEl.querySelector("svg")!;
        svg.setAttribute("viewBox", STAGE_VIEWBOX);
        svg.removeAttribute("width");
        svg.removeAttribute("height");
      }
      poller.request("hfHeard");
      poller.request("spaceWeather");
      if (zoom === "out") {
        dashEl.classList.add("hfZoomWait");   // the map stays up until the picture is ready
        zoomWhenReady("out", Promise.resolve(), () => {
          dashEl.classList.remove("hfZoomWait");
          syncMap();
          for (const el of [hfContentEl, hfLiveEl]) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ZOOM_TEXT_FADE_MS });
        });
      }
    } else {
      hfKey = "";
      if (hfGreylineTimer) { clearInterval(hfGreylineTimer); hfGreylineTimer = null; }
      hfTintKey = "";
      hfHitKnown = false;
      hfHit = null;
      hfFading = null;
      hfLost = null;
      hfLayersKey = "";
      // The picture has no text or live line, so those fade before it takes over.
      let fades: Animation[] = [];
      const leave = (): void => {
        for (const f of fades) f.cancel();
        hitAnim.clear();
        dashEl.classList.remove("hfStage");
      };
      if (zoom === "in" && mapHandle) {
        fades = [hfContentEl, hfLiveEl].map((el) => el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ZOOM_TEXT_FADE_MS, fill: "forwards" }));
        zoomWhenReady("in", Promise.all([mapHandle.whenDrawn(MAP_DRAW_WAIT_MS), ...fades.map((f) => f.finished)]), leave);
      } else leave();
    }
  }

  function paintHf(): void {
    const v = hfView({ hf, error: state.error, muted, signalDb: state.signalDb });
    if (v.key !== hfKey) {
      hfKey = v.key;
      hfEl.style.setProperty("--kc-hf-live", v.liveColor);
      hfContentEl.innerHTML = hfHtml(v);
      hfSegEls = Array.from(hfContentEl.querySelectorAll<HTMLElement>(".kc-hf__seg i"));
      hfLit = v.lit;
    } else if (v.lit !== hfLit) {
      hfLit = v.lit;
      hfSegEls.forEach((el, k) => el.classList.toggle("on", k < v.lit));
    }
    paintHfLayers(v);
  }

  /** Each layer repaints only when what it shows has changed. */
  function paintHfLayers(v: HfView): void {
    applyHit(v.liveStation);
    // Traces age on the greyline's clock, so they only ever change on its slow step.
    const live = hfTraceUnder ? null : v.liveStation ?? hfFading;
    const layersKey = `${hfLogRev}|${hfGreylineAt}|${live ? traceKey(live) : ""}|${hfOpts.traceOpacity}|${hfOpts.traceFadeMs}|${hfHome.lat},${hfHome.lon}`;
    if (layersKey !== hfLayersKey) {
      hfLayersKey = layersKey;
      paintStillLayers(live);
    }
    const tintKey = `${v.tint}|${v.liveColor}`;
    if (tintKey !== hfTintKey) {
      hfTintKey = tintKey;
      hitAnim.tint(tintPaths(v.tint), v.liveColor);
    }
  }

  function paintStillLayers(live: HitKey | null): void {
    const dots = atlasDots(hfLog);
    const dotsKey = JSON.stringify(dots);
    if (dotsKey !== hfDotsKey) {
      hfDotsKey = dotsKey;
      hfDotsEl.innerHTML = dots.map((d) => `<circle cx="${d.x.toFixed(1)}" cy="${d.y.toFixed(1)}" r="${d.r.toFixed(1)}" opacity="${d.opacity.toFixed(2)}"/>`).join("");
    }
    const traces = atlasTraces(hfLog, hfHome, live, hfGreylineAt, hfOpts.traceFadeMs);
    hfDrawn = new Set(traces.map((t) => t.key));
    const tracesKey = `${hfOpts.traceOpacity}|${hfHome.lat},${hfHome.lon}|${traces.map((t) => `${t.key}@${t.level}`).join(";")}`;
    if (tracesKey !== hfTracesKey) {
      hfTracesKey = tracesKey;
      const home = miller(hfHome.lat, hfHome.lon);
      hfTracesEl.innerHTML = tracesSvg(traces, hfOpts.traceOpacity)
        + `<circle class="kc-hf__qth" cx="${home.x.toFixed(1)}" cy="${home.y.toFixed(1)}" r="6"/>`;
    }
  }

  function applyHit(next: HitKey | null): void {
    const action = hitAction(hfHitKnown, hfHit, next, hfLost);
    const prev = hfHit;
    hfHitKnown = true;
    hfHit = next;
    if (!state.error) hfLost = null;
    else if (prev) hfLost = prev;
    if (action === "hold" && next) { hfFading = null; hitAnim.hold(next, hfHome); }
    if ((action === "start" || action === "replace") && next) {
      const under = hfDrawn.has(traceKey(next));
      hitAnim.start(next, hfHome);   // may finish a fade, whose callback clears hfTraceUnder
      hfTraceUnder = under;
    }
    if (action === "end") {
      hfFading = prev;
      hitAnim.end(() => { hfFading = null; hfTraceUnder = false; schedule(); }, hfTraceUnder);
    }
  }

  function tintPaths(iso: string | null): string[] {
    if (!iso) return [];
    return Array.from(hfLandEl.querySelectorAll(countrySelector(iso))).flatMap((p) => p.getAttribute("d") ?? []);
  }

  function setCbStage(on: boolean): void {
    if (on === cbOn) return;        // idempotent: a break-in round trip can't stack timers
    cbOn = on;
    dashEl.classList.toggle("cbStage", on);
    cbEl.setAttribute("aria-hidden", String(!on));
    syncMap();
    if (on) {
      poller.request("cbHistory");
      cbTimer = setInterval(schedule, cbOpts.stepTickMs); // fade steps; paint skips if nothing moved
    } else {
      if (cbTimer) { clearInterval(cbTimer); cbTimer = null; }
      cbKey = "";
      cbContentEl.innerHTML = "";
      cbRings.clear();
      cbHitKnown = false;
      cbHit = null;
    }
    schedule();
  }

  // Runs once per CB entry (request()), through the sequential lane.
  poller.poll("cbHistory", () => {
    if (!cbOn) return Promise.resolve();
    return api.getHistory<CbHistoryRow[]>({ tag: "cb", since: Date.now() - CB_HISTORY_MS, limit: 200 })
      .then((rows) => { cb = cbSeed(cb, rows); schedule(); })
      .catch(() => { /* the dial fills from live events */ });
  }, Number.POSITIVE_INFINITY);

  // ── The Sleeve: AirPlay on the wall (sleeveView.ts). A new track shows the full Sleeve with
  // the map paused, then it shrinks to a credit in the bottom-right corner and the stage
  // underneath runs (#391). Read on each "airplay" WS event through the sequential lane, and once
  // a minute as a fallback, so a missed event can't leave the wall stuck on a finished song.
  const sleeveEl = root.querySelector<HTMLElement>("#sleeve")!;
  let airplay: AirplayDto | null = null;
  let apOn = false;                       // the FULL Sleeve is up: the map pauses under it
  let apPhase: SleevePhase = "off";
  let sleeveClock = SLEEVE_CLOCK_START;
  let sleeveFullMs = SLEEVE_DEFAULTS.fullMs;
  let sleeveTimer: ReturnType<typeof setTimeout> | undefined;
  let sleeveKey = "";
  let sleeveArt: string | null | undefined;   // undefined = no cover drawn yet
  let sleeveArtWant: string | null | undefined;
  void api.getConfig().then((cfg) => {
    sleeveFullMs = cfg.display?.sleeve?.fullMs ?? SLEEVE_DEFAULTS.fullMs;
  }).catch(() => { /* default stands */ });
  function sleeveNow(): SleeveView {
    const top = state.log[0];
    return sleeveView({ airplay, lastHeard: top ? { alphaTag: top.alphaTag, ts: top.ts } : null, now: Date.now() });
  }
  function syncSleeve(): void {
    const on = sleeveOn(airplay);
    const now = Date.now();
    sleeveClock = advanceSleeve(sleeveClock, on, on ? sleeveNow().announce : "", now, sleeveFullMs);
    const phase = sleevePhase(sleeveClock, on, now);
    clearTimeout(sleeveTimer);
    if (phase === "full") sleeveTimer = setTimeout(syncSleeve, sleeveClock.fullUntil - now + 20);
    if (phase !== apPhase) {
      const cover = sleeveEl.querySelector<HTMLElement>(".kc-sleeve__cover");
      const from = cover && apPhase !== "off" ? cover.getBoundingClientRect() : null;
      apPhase = phase;
      apOn = phase === "full";
      dashEl.classList.toggle("sleeveStage", phase === "full");
      dashEl.classList.toggle("sleeveCredit", phase === "credit");
      sleeveEl.setAttribute("aria-hidden", String(phase === "off"));
      syncMap();
      if (phase === "off") {
        sleeveKey = ""; sleeveArt = undefined; sleeveArtWant = undefined; sleeveEl.innerHTML = "";
      } else {
        paintSleeve();
        if (from) moveCover(from);
      }
    }
    schedule();
  }
  /** The cover's one move, between the full Sleeve and the credit: it is drawn at its new spot,
   *  then slid there from the old one. Transform only, about a second, once per change. */
  function moveCover(from: DOMRect): void {
    const el = sleeveEl.querySelector<HTMLElement>(".kc-sleeve__cover");
    if (!el) return;
    const to = el.getBoundingClientRect();
    if (!to.width || !from.width) return;
    el.style.transition = "none";
    el.style.transform = `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width})`;
    void el.offsetWidth;
    el.style.transition = "";
    el.style.transform = "";
  }
  poller.poll("airplay", () => api.getAirplay()
    .then((a) => { airplay = a; syncSleeve(); })
    .catch(() => { /* keep what's showing; the next event or minute retries */ }), 60_000);
  function paintSleeve(): void {
    const v = sleeveNow();
    if (!sleeveEl.firstElementChild) sleeveEl.innerHTML = sleeveFrameHtml();
    const line = sleeveEl.querySelector<HTMLElement>(".kc-sleeve__radio span");
    if (line && line.textContent !== v.radio) line.textContent = v.radio;
    if (v.key === sleeveKey) return;
    sleeveKey = v.key;
    sleeveEl.querySelector(".kc-sleeve__text")!.innerHTML = sleeveTextHtml(v);
    sleeveEl.querySelector(".kc-sleeve__credit")!.innerHTML = sleeveCreditHtml(v);
    if (v.art === sleeveArtWant) return;
    sleeveArtWant = v.art;
    const cover = sleeveEl.querySelector<HTMLElement>(".kc-sleeve__cover")!;
    if (v.art === null) { showCover(cover, null, null); return; }
    // The new picture replaces the old one only once it has loaded, so a track change never
    // flashes an empty cover. The wash is painted once per picture from a 12 px sample of it.
    const want = v.art;
    const img = new Image();
    img.alt = "";
    img.addEventListener("load", () => {
      if (sleeveArtWant !== want || !sleeveEl.contains(cover)) return;
      const c = document.createElement("canvas");
      c.width = c.height = 12;
      const g = c.getContext("2d", { willReadFrequently: true });
      let wash: { a: string; b: string } | null = null;
      if (g) { g.drawImage(img, 0, 0, 12, 12); wash = washFromPixels(g.getImageData(0, 0, 12, 12).data, 12, 12); }
      showCover(cover, img, wash);
    }, { once: true });
    img.src = want;
  }
  function showCover(cover: HTMLElement, img: HTMLImageElement | null, wash: { a: string; b: string } | null): void {
    const art = img ? img.getAttribute("src") : null;
    if (art === sleeveArt && sleeveArt !== undefined) return;
    sleeveArt = art;
    if (img) cover.replaceChildren(img); else cover.innerHTML = sleeveCoverHtml(null);
    if (wash) {
      sleeveEl.style.setProperty("--sleeve-a", wash.a);
      sleeveEl.style.setProperty("--sleeve-b", wash.b);
    } else {
      sleeveEl.style.removeProperty("--sleeve-a");
      sleeveEl.style.removeProperty("--sleeve-b");
    }
  }

  const logEl = root.querySelector<HTMLElement>("#logList")!;
  // Coalesce repaints to one per animation frame: a burst of WS events in a
  // single frame collapses to ONE paint() instead of N full renders.
  let rafPending = false;
  function schedule(): void {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; paint(); });
  }
  // Mode and break-in come from /api/status (mode flips restart the engine, so
  // the status event re-polls); they name the pill and the glass's meta line.
  let mode: "scan" | "home" | "weather" | "monitor" | "cb" | "hf" = "scan";
  let modeSeen = false;
  let breakIn = false;
  function paintStatus(): Promise<void> {
    return api.getStatus()
      .then((s) => {
        const sc = s.scanCount ?? -1;
        const mu = s.muted ?? false;
        const bi = s.breakIn ?? false;
        root.querySelector<HTMLElement>("#sameDown")!.hidden = !s.sameDown;
        // Late-load correction ONLY: a page that opened after warm-up never sees
        // the WS warmup events, so trust the server flag. But once we've observed
        // the live WS warmup stream, IT is authoritative — otherwise an in-flight
        // poll (snapshotted warmed=true) could land after a fresh "booting" and
        // wrongly end the warm-up pill mid-restart.
        const wm = (!sawWarmupEvent && typeof s.warmed === "boolean") ? s.warmed : state.warmed;
        // The 5s poll usually reads identical values — only repaint on a change.
        const changed = s.mode !== mode || sc !== scanCount || mu !== muted || bi !== breakIn || wm !== state.warmed;
        const zoom = matchMedia("(prefers-reduced-motion: reduce)").matches ? null : zoomFor(modeSeen ? mode : null, s.mode, bi, mapHandle !== null);
        modeSeen = true;
        // Finishes a zoom this change makes wrong; a zoom it starts begins below.
        if (s.mode !== mode || bi !== breakIn) finishZoom();
        mode = s.mode; scanCount = sc; muted = mu; breakIn = bi;
        setCbStage(s.mode === "cb");
        setHfStage(s.mode === "hf", zoom);
        const hfWas = JSON.stringify(hf);
        hf = s.hf ?? null;
        if (hf && hf.band !== hfBand) { hfBand = hf.band; poller.request("hfHeard"); }
        if ((hf?.listenHz ?? null) !== hfListenHz) { hfListenHz = hf?.listenHz ?? null; poller.request("hfHeard"); }
        if (JSON.stringify(hf) !== hfWas) schedule();
        if (wm !== state.warmed) state = { ...state, warmed: wm };
        if (changed) schedule();
      })
      .catch(() => {});
  }
  // Mute flips in the admin without an engine restart — polled so the kiosk
  // tracks it within a few seconds.
  poller.poll("status", paintStatus, POLL_MS.status);

  let scanCount = -1; // unknown until the first status fetch
  // Once the live WS warmup stream is seen, it owns `warmed` (the /api/status
  // poll stops correcting it) — prevents a stale in-flight poll from clobbering
  // a fresh booting/ready during a restart.
  let sawWarmupEvent = false;
  let muted = false;



  const alertEl = root.querySelector<HTMLElement>("#alertBar")!;
  let alertTimer: ReturnType<typeof setTimeout> | null = null;

  function paintAlert(): void {
    if (state.alert && Date.now() >= state.alert.until) {
      state = { ...state, alert: null };
    }
    if (state.alert) {
      // Stacked above the corner: a header strip, then the alert TYPE big, then
      // the affected counties as a prominent second line (no frequency — the
      // NWR channel number means nothing to someone glancing across the room).
      // The theme (severity tier + storm kind) sets size, color, and icon; CSS
      // keys the palette off the `tier` class + `data-kind` attribute.
      const theme = alertTheme(state.alert.alphaTag);
      const tierLabel = theme.tier === "watch" ? "Watch"
        : theme.tier === "statement" ? "Statement" : "Warning";
      alertEl.dataset.kind = theme.kind;
      alertEl.classList.remove("warning", "watch", "statement");
      alertEl.classList.add(theme.tier);
      alertEl.innerHTML = `<div class="alertHead">`
        + `<span class="alertGlyph">${theme.icon}</span>`
        + `<span class="alertLabel">${tierLabel}</span></div>`
        + `<div class="alertTag">${esc(sentenceCase(state.alert.alphaTag))}</div>`
        + (state.alert.counties ? `<div class="alertCounties">${esc(state.alert.counties)}</div>` : "");
      alertEl.classList.add("on");
      // One repaint exactly at expiry — no polling.
      if (alertTimer) clearTimeout(alertTimer);
      alertTimer = setTimeout(paintAlert, Math.max(0, state.alert.until - Date.now()) + 50);
    } else {
      alertEl.classList.remove("on");
      alertEl.innerHTML = "";
      if (alertTimer) { clearTimeout(alertTimer); alertTimer = null; }
    }
  }

  // ── The corner (spec 2026-10-01): the idle pill or the wall-size glass.
  // cornerView decides what shows; cornerPaint decides what to rebuild; the
  // .is-glass class drives the CSS grow/release transitions. Signal ticks on
  // the same channel only move the segments and the dB text.
  const cornerEl = root.querySelector<HTMLElement>("#corner")!;
  const pillHost = root.querySelector<HTMLElement>("#pillHost")!;
  const glassHost = root.querySelector<HTMLElement>("#glassHost")!;
  const slotEl = root.querySelector<HTMLElement>(".kc-corner__slot")!;
  let memo: CornerMemo | null = null;
  let segEls: HTMLElement[] = [];
  let dbEl: HTMLElement | null = null;

  function paint(): void {
    paintAlert();
    const v = cornerView({
      warmed: state.warmed, warmupPhase: state.warmupPhase, warmupStep: state.warmupStep, warmupOf: state.warmupOf,
      error: state.error, engineState: state.engineState, nowPlaying: state.nowPlaying, tunedHz: state.tunedHz,
      scanCount, muted, mode, breakIn,
    });
    const p = cornerPaint(memo, v);
    memo = p.memo;
    if (v.show === "pill") {
      if (p.rebuildPill) pillHost.innerHTML = pillHtml(v);
      else {
        // A window hop: patch the text, keep the node (and its running sweep).
        const d = pillHost.querySelector<HTMLElement>(".kc-pill__detail");
        const text = pillDetailText(v.detail);
        if (d && d.textContent !== text) d.textContent = text;
      }
    }
    if (v.show === "glass") {
      if (p.rebuildGlass) {
        glassHost.innerHTML = glassHtml(v, state.signalDb);
        segEls = Array.from(glassHost.querySelectorAll<HTMLElement>(".kc-lcd__seg i"));
        dbEl = glassHost.querySelector<HTMLElement>(".kc-lcd__db");
      } else {
        const lit = segmentsLit(meterFill(state.signalDb), METER_SEGMENTS);
        segEls.forEach((el, i) => el.classList.toggle("on", i < lit));
        if (dbEl) dbEl.textContent = dbText(state.signalDb);
      }
    }
    const wasGlass = cornerEl.classList.contains("is-glass");
    if (wasGlass !== (v.show === "glass") && alertEl.classList.contains("on")) {
      // FLIP the alert card so it rides with the growing/shrinking glass
      // instead of jumping by the slot's height change.
      const before = slotEl.offsetHeight;
      cornerEl.classList.toggle("is-glass", v.show === "glass");
      const flip = alertFlip(before, slotEl.offsetHeight, v.show);
      if (flip) {
        alertEl.style.transition = "none";
        alertEl.style.transform = `translateY(${flip.offsetPx}px)`;
        void alertEl.offsetHeight; // commit the start position
        alertEl.style.transition = `transform var(${flip.durationVar}) cubic-bezier(0.2, 0.8, 0.2, 1)`;
        alertEl.style.transform = "";
      }
    } else {
      cornerEl.classList.toggle("is-glass", v.show === "glass");
    }
    // Only the showing host is in the status region; the other is still
    // mounted (it animates out) but must not be read.
    pillHost.setAttribute("aria-hidden", String(v.show === "glass"));
    glassHost.setAttribute("aria-hidden", String(v.show === "pill"));
    paintLog();
    if (cbOn) paintCb();
    if (hfOn) paintHf();
    if (apPhase !== "off") paintSleeve();
  }

  // Under the full-screen map layout the Recent log is display:none — skip the
  // 100-row innerHTML rebuild entirely (it was burning CPU to draw nothing).
  function paintLog(): void {
    if (mapMounted) return;
    logEl.innerHTML = state.log
      .map((r) => `<li><span class="t">${fmtTime(r.ts)}</span> ${fmtFreq(r.freq)} ${esc(r.alphaTag)}</li>`)
      .join("");
  }

  function applyCbHit(v: CbView): void {
    const key = (n: number | null): HitKey | null => (n === null ? null : { hz: n, lat: 0, lon: 0, band: "" });
    const action = hitAction(cbHitKnown, key(cbHit), key(v.liveN));
    cbHitKnown = true;
    cbHit = v.liveN;
    if (action === "end") { cbRings.end(); return; }
    const top = v.ticks.find((t) => t.n === v.liveN);
    if (!top) return;
    // The live mast is drawn at its just-heard height, whatever step it had.
    const { x, y } = mastTop({ ...top, step: 4 });
    if (action === "hold") cbRings.hold(x, y);
    if (action === "start" || action === "replace") cbRings.start(x, y);
  }

  function paintCb(): void {
    const v = cbView({ cb, now: Date.now(), liveFreq: state.nowPlaying?.freq ?? null, error: state.error, muted, ...cbOpts });
    const sky = cbSkyState(sunAltitude(hfHome.lat, hfHome.lon, subsolar(Date.now())));
    if (sky !== cbSkyKey) {
      cbSkyKey = sky;
      cbSkyEl.innerHTML = cbSkySvg(sky);
    }
    applyCbHit(v);
    if (v.key !== cbKey) {
      cbKey = v.key;
      cbContentEl.innerHTML = cbHtml(v, state.signalDb);
      cbMastsEl.innerHTML = mastsSvg(v.ticks, v.liveN);
      cbSegEls = Array.from(cbContentEl.querySelectorAll<HTMLElement>(".kc-cb__seg i"));
      cbDbEl = cbContentEl.querySelector<HTMLElement>(".kc-cb__db");
    } else if (v.readout.state === "live") {
      // Signal ticks on the same channel only move the meter and the dB text.
      const lit = segmentsLit(meterFill(state.signalDb), METER_SEGMENTS);
      cbSegEls.forEach((el, k) => el.classList.toggle("on", k < lit));
      if (cbDbEl) cbDbEl.textContent = dbText(state.signalDb);
    }
  }

  // Clock: tick on the minute boundary (kiosk readout, no seconds noise).
  const clockEl = root.querySelector<HTMLElement>("#clock")!;
  const dateEl = root.querySelector<HTMLElement>("#clockDate")!;
  function paintClock(): void {
    const now = new Date();
    clockEl.textContent = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    dateEl.textContent = now.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
    // Re-tick at the next minute boundary, not every 5s — the readout has no
    // seconds, so 12 wakeups/min were 11 wasted (+1s guard past the rollover).
    setTimeout(paintClock, 60_000 - (Date.now() % 60_000) + 1000);
    if (apOn) schedule();   // the Sleeve's "2 m ago"
  }
  paintClock();

  // Weather: NWS via the backend cache; absent/failed = the block just hides.
  const wxEl = root.querySelector<HTMLElement>("#wx")!;

  const WX_ICONS: Record<string, string> = {
    sun: icoSun, moon: icoMoon, cloud: icoCloud, cloudsun: icoCloudSun, rain: icoRain,
    storm: icoStorm, snow: icoSnow, fog: icoFog, wind: icoWind,
  };

  function wxIcon(condition: string, day: boolean): string {
    const c = condition.toLowerCase();
    const name =
      /thunder|t-storm|tstm/.test(c) ? "storm"
      : /snow|sleet|ice|flurr|wintry/.test(c) ? "snow"
      : /rain|shower|drizzle/.test(c) ? "rain"
      : /fog|mist|haze|smoke/.test(c) ? "fog"
      : /wind|breezy|blustery/.test(c) ? "wind"
      : /partly|mostly sunny|mostly clear/.test(c) ? (day ? "cloudsun" : "moon")
      : /cloud|overcast/.test(c) ? "cloud"
      : day ? "sun" : "moon";
    return `<span class="kc-wx__icon" aria-hidden="true">${WX_ICONS[name]}</span>`;
  }

  // Wind → a direction ARROW (icon) + speed NUMBER, no words. NWS gives the
  // direction the wind comes FROM ("SW 3 mph"); the arrow points where it BLOWS.
  function windBlock(wind: string): string {
    const speed = /(\d+)/.exec(wind)?.[1];
    if (!speed) return "";
    const from = fromDeg(wind);
    const arrow = from === undefined ? ""
      : `<span class="kc-wx__arrow" aria-hidden="true" style="transform:rotate(${(from + 180) % 360}deg)">${icoArrow}</span>`;
    return `<span class="kc-wx__wind">${arrow}<span>${speed}</span></span>`;
  }

  function paintWeather(): Promise<void> {
    return fetch("/api/weather")
      .then((r) => (r.ok ? r.json() : null))
      .then((wx: { tempF: number; condition: string; wind: string; isDaytime: boolean } | null) => {
        setWind(wx?.wind);   // feeds the glass smoke's drift (lib/wind.ts)
        // Glanceable: condition ICON + temp NUMBER + wind arrow + speed. The
        // condition WORDS are dropped — the icon already says it from across the room.
        wxEl.innerHTML = wx
          ? `${wxIcon(wx.condition, wx.isDaytime)}<span class="kc-wx__temp">${Math.round(wx.tempF)}°</span>${wx.wind ? windBlock(wx.wind) : ""}`
          : "";
      })
      .catch(() => {});
  }
  poller.poll("weather", paintWeather, POLL_MS.weather);

  api.getLogs().then((rows) => { state = { ...state, log: mergeLogs(state.log, rows) }; paint(); }).catch(() => {});
  const proto = location.protocol === "https:" ? "wss" : "ws";
  new ReconnectingWs(`${proto}://${location.host}/ws`, (ev) => {
    if (ev.type === "reload") { location.reload(); return; }
    if (ev.type === "warmup") sawWarmupEvent = true; // WS now owns `warmed`
    state = reduce(state, ev);
    cb = cbReduce(cb, ev);
    // Mode, mute and break-in can change on these: re-poll status through the
    // lane (a break-in is a retune, so only the alert announces it).
    if (ev.type === "status" || ev.type === "alert" || ev.type === "statusChanged") poller.request("status");
    if (ev.type === "airplay") poller.request("airplay");
    schedule(); // coalesce: a burst of events in one frame => one paint()
  }).connect();
  paint();

  // One timer drives every poll registered above, sequentially.
  setInterval(() => { void poller.tick(); }, POLL_TICK_MS);
  void poller.tick();
}
