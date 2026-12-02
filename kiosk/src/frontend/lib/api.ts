import type { Config, Channel } from "../../backend/config/schema.js";

/** GET /api/airplay (backend airplay.ts status()), as the wall reads it. */
export interface AirplayTrackDto { title: string; artist: string; album: string; art: number | null }
export interface AirplayDto { playing: boolean; blocked: boolean; track?: AirplayTrackDto | null }

/** GET /api/channels/duplicates — richest row first in each set. */
export interface DuplicateSet { freq: number; channels: Array<{ channel: Channel; completeness: number }> }
/** GET /api/recommendations/archive — tracked channels not heard in 30 days. */
export interface ArchiveRec { id: string; freq: number; alphaTag: string; audible: boolean }

async function j<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text) as { error?: string; issues?: Array<{ path?: Array<string | number>; message?: string }> };
      // A zod 400 ("invalid config") says nothing on its own: name the first
      // failing field so the card can show why the save was refused.
      const issue = parsed.issues?.[0];
      const detail = issue?.message ? `: ${(issue.path ?? []).join(".")} — ${issue.message}` : "";
      throw new Error((parsed.error ?? text) + detail);
    } catch (e) {
      if (e instanceof SyntaxError) throw new Error(`${res.status} ${text}`);
      throw e;
    }
  }
  return res.json() as Promise<T>;
}

/** Resolve on 2xx, else throw the server's message (same text rules as j). */
async function ok(res: Response): Promise<void> {
  if (!res.ok) await j<never>(res);
}

// `/api/config` is the admin's most-called route — ~24 call sites, several on
// timers, and a burst of six during page init. The appliance has been observed
// to deadlock on concurrent requests (see CLAUDE.md), so callers that ask at
// the same moment share one round trip.
//
// Deliberately NOT a cache: the in-flight promise is dropped as soon as it
// settles, so a later caller always re-reads. And every caller gets its own
// clone, because most of them are read-modify-write (`cfg.banks = …` then
// `putConfig`) and sharing one object would let two edits stomp each other.
let configInFlight: Promise<{ cfg: Config; etag: string | null }> | null = null;

/** The revision the caller's copy was read at, carried on the object itself so
 *  the ~24 `getConfig()` → mutate → `putConfig()` call sites need no changes.
 *  A Symbol is invisible to JSON.stringify, so the request body stays clean. */
const CONFIG_REV = Symbol("configRev");

function fetchConfigShared(): Promise<Config> {
  configInFlight ??= fetch("/api/config")
    .then(async (r) => ({ cfg: await j<Config>(r), etag: r.headers.get("ETag") }))
    .finally(() => { configInFlight = null; });
  return configInFlight.then(({ cfg, etag }) => {
    // structuredClone drops Symbols, so stamp the copy, not the original.
    const copy = structuredClone(cfg) as Config & { [CONFIG_REV]?: string | null };
    copy[CONFIG_REV] = etag;
    return copy;
  });
}

export interface HfCandidate { station: string; itu?: string; country?: string; language?: string; site?: string; lat?: number; lon?: number; powerKw?: number; distanceKm?: number }
export interface HfStatus { band: string; centerHz: number; listenHz: number | null; loHz?: number; hiHz?: number; candidate?: HfCandidate | null; others?: string[] }

export interface SpaceWeatherNow { solarFlux: number | null; kp: number | null; r: number | null; s: number | null; g: number | null }

export const api = {
  // 404 = no receiver on this backend (fake engine, or no AirPlay): treated as "not playing".
  getAirplay: (signal?: AbortSignal) => fetch("/api/airplay", { signal }).then((r) => (r.ok ? r.json() as Promise<AirplayDto> : null)),
  getSpaceWeather: (signal?: AbortSignal) => fetch("/api/space-weather", { signal }).then(j<SpaceWeatherNow>),
  getConfig: fetchConfigShared,
  putConfig: (cfg: Config) => {
    // Send back the revision this copy was read at. The server refuses a write
    // built from a stale read (409) instead of silently erasing whatever it
    // wrote in between — a discovery landing, a lookup filling in a location.
    const rev = (cfg as Config & { [CONFIG_REV]?: string | null })[CONFIG_REV];
    return fetch("/api/config", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        ...(rev ? { "if-match": rev } : {}),
      },
      body: JSON.stringify(cfg),
    }).then(j<Config>);
  },
  getChannels: () => fetch("/api/channels").then(j<Channel[]>),
  addChannel: (c: Omit<Channel, "id">) =>
    fetch("/api/channels", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(c) }).then(j<Channel>),
  deleteChannel: (id: string) => fetch(`/api/channels/${id}`, { method: "DELETE" }),
  getDuplicates: () => fetch("/api/channels/duplicates").then(j<DuplicateSet[]>),
  resolveDuplicates: () =>
    fetch("/api/channels/duplicates/resolve", { method: "POST" }).then(j<{ removed: number; setsResolved: number }>),
  getArchiveRecommendations: () => fetch("/api/recommendations/archive").then(j<ArchiveRec[]>),
  // ctcssHz / dcsCode: null clears a set tone or code (the server merges
  // patches field-wise).
  updateChannel: (id: string, patch: Partial<Omit<Channel, "id" | "ctcssHz" | "dcsCode">> & { ctcssHz?: number | null; dcsCode?: string | null }) =>
    fetch(`/api/channels/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }).then(j<Channel>),
  setVolume: (percent: number) =>
    fetch("/api/audio/volume", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ percent }) }),
  setMuted: (muted: boolean) =>
    fetch("/api/audio/mute", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ muted }) }),
  getStatus: (signal?: AbortSignal) => fetch("/api/status", { signal }).then(j<{ state: string; mode: "scan" | "weather" | "monitor" | "cb" | "hf"; hf?: HfStatus; monitor: Channel | null; scanCount: number; muted?: boolean; warmed?: boolean; breakIn?: boolean; sameDown?: boolean; startedAt?: number }>),
  monitor: (freq: number, alphaTag?: string) =>
    fetch("/api/monitor", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ freq, alphaTag }) }).then(j<{ mode: string }>),
  monitorStop: () =>
    fetch("/api/monitor/stop", { method: "POST" }).then(j<{ mode: string }>),
  getDiscoverySamples: () =>
    fetch("/api/discoveries/samples")
      .then(j<Record<string, { bytes: number; seconds: number; ts: number }>>),
  deleteDiscoverySample: (id: string) =>
    fetch(`/api/discoveries/${encodeURIComponent(id)}/sample`, { method: "DELETE" }),
  getWeatherChannel: () => fetch("/api/weather-channel").then(j<{ weatherChannel: Channel | null }>),
  setWeatherChannel: (c: Omit<Channel, "id">) =>
    fetch("/api/weather-channel", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(c) }).then(j<{ weatherChannel: Channel }>),
  setMode: (mode: "scan" | "weather" | "cb" | "hf") =>
    fetch("/api/mode", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }) }).then(j<{ mode: "scan" | "weather" | "cb" | "hf"; state: string }>),
  skip: (holdoffSeconds?: number) =>
    fetch("/api/scan/skip", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(holdoffSeconds ? { holdoffSeconds } : {}) }).then(ok),
  testAlert: (opts?: { alphaTag?: string; clear?: boolean }) =>
    fetch("/api/test/alert", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(opts ?? {}) }).then(j<{ ok: boolean }>),
  dismissAlert: (id: number) => fetch(`/api/history/alerts/${id}`, { method: "DELETE" }).then(ok),
  clearAlerts: () => fetch("/api/history/alerts", { method: "DELETE" }).then(j<{ removed: number }>),
  reloadKiosk: () => fetch("/api/kiosk/reload", { method: "POST" }).then(j<{ ok: boolean }>),
  restartBackend: () => fetch("/api/backend/restart", { method: "POST" }).then(j<{ ok: boolean }>),
  powerAction: (action: "reboot" | "poweroff") =>
    fetch("/api/system/power", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) }).then(j<{ ok: boolean; action: string }>),
  getLogs: () => fetch("/api/logs").then(j<{ freq: number; alphaTag: string; ts: number }[]>),
  getSystem: <T = unknown>() => fetch("/api/system").then(j<T>),
  getStats: <T = unknown>(sinceMs: number) => fetch(`/api/stats?since=${sinceMs}`).then(j<T>),
  getHfLog: (night: string | null) =>
    fetch(`/api/hf/log${night ? `?night=${encodeURIComponent(night)}` : ""}`).then(j<{ nights: Array<{ night: string; count: number }>; night: string | null; rows: unknown[] }>),
  getHistory: <T = unknown>(q: Record<string, string | number>) =>
    fetch(`/api/history?${new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]))}`).then(j<T>),
};
