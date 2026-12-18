import type { LatchEndReason, LatchSignal } from "../latch.js";
import type { Channel } from "../config/schema.js";
import type { Flash } from "../lightning/types.js";
import type { CoverageKind } from "./coverage.js";
import type { AutoDwellConfig, PriorityRevisitConfig } from "./scanSchedule.js";

// A channel as the engine scans it: the config channel plus per-channel
// scan-profile overrides resolved from its banks (ROADMAP Idea 7). The
// engine/helper never see banks — only these concrete numbers.
export type ScanChannel = Channel & {
  openAboveFloorDb?: number;
  hangMs?: number;
  dwellWeight?: number;
  /** Continuous-carrier decoder feed (NWR/SAME): demodulated on the SAME
   *  lane, never opens/holds/speaks. */
  background?: boolean;
};

export interface SpeakerAgcConfig {
  agcTargetDb?: number;
  agcMaxGainDb?: number;
  agcMinGainDb?: number;
  agcAttackMs?: number;
  agcReleaseMs?: number;
  agcHoldBelowDb?: number;
  limiterCeiling?: number;
  limiterReleaseMs?: number;
}

export interface ScanConfig {
  channels: ScanChannel[];
  sampleRate: number;
  squelchLevel: number;
  dwellMs: number;
  gain: number | "auto";
  audioSink: string;
  // Wideband engine tuning (optional; RtlFmEngine/FakeEngine ignore these).
  windowBandwidthHz?: number;
  // Set = the helper reads this SpyServer instead of the engine's RTL-SDR. It's
  // spawn-time state: crossing sources respawns the helper (WidebandEngine.retune).
  spyserver?: { host: string; port: number; gain?: number; digitalGain?: number; audioBufferMs: number; amAudioLpfHz?: number };
  // Park on exactly this center with exactly `channels`, which may be none: HF windows
  // are chosen for the band, not fitted around channels.
  fixedCenterHz?: number;
  // Flat part of the SDR passband for edge-aware grouping (see schema).
  flatBandwidthHz?: number;
  // kerchunk-dsp lane slots per group (--lanes; default 12) and front-end
  // sample rate (--rate; default 2.4 Msps). Spawn-time helper args (see schema).
  lanesPerGroup?: number;
  sampleRateHz?: number;
  groupDwellMs?: number;
  // Home mode (#385): nothing holds the window, not even a Close Call lane or an alert
  // pull-in, so every group gets exactly its dwell.
  neverHold?: boolean;
  // Activity-weighted dwell (config.scan.autoDwell, see scanSchedule.ts).
  // Node-side scheduling only: the server pushes a change live through
  // updateScheduling — never a helper respawn.
  autoDwell?: AutoDwellConfig;
  // Priority revisit (config.scan.priorityRevisit, see scanSchedule.ts) —
  // same live path as autoDwell.
  priorityRevisit?: PriorityRevisitConfig;
  openAboveFloorDb?: number;
  // Quieting threshold on kerchunk-dsp's dB scale (see schema).
  nativeQuietDb?: number;
  // AM speaker gain offset in dB (see schema) — the AM pre-gain into the AGC.
  nativeAmGainDb?: number;
  // LSB speaker gain offset in dB (see schema) — the SSB pre-gain into the AGC.
  nativeSsbGainDb?: number;
  // FM speaker audio low-pass cutoff in Hz (see schema).
  fmAudioLpfHz?: number;
  // FM speaker high-pass cutoff in Hz, 0 = off (see schema).
  fmAudioHpfHz?: number;
  // Speaker AGC + limiter knobs (config.audio, see schema). Only the scanner
  // helper gets these; the weather helper's hand-built config omits them.
  speakerAgc?: SpeakerAgcConfig;
  // Monitor mode (weather-only): hold the channel open and audible with NO
  // squelch. A lone continuously-keyed station (NOAA) can't be squelched
  // against its own carrier — and the operator chose to listen to exactly
  // this channel, so gating it is wrong anyway.
  monitor?: boolean;
  // Close Call (wideband only): discover + play strong non-configured
  // transmissions in the window. knownHz suppression is built from ALL
  // config channels by the engine.
  closeCall?: boolean;
  closeCallDb?: number;
  // Band-sweep (stretch): empty windows the rotation visits so Close Call
  // can hunt away from programmed channels. Costs one stop per cycle.
  sweepRanges?: Array<{ loHz: number; hiHz: number }>;
  lockoutHz?: number[];
  // Frequencies Close Call must never fire on (channels + discoveries +
  // lockouts). Computed by the server, which owns all three lists.
  knownHz?: number[];
  // Close Call speaker gate (spec 2026-10-13): audible [lo, hi] Hz ranges,
  // sent on every tune. Absent = every CC hit audible.
  ccAudibleHz?: Array<[number, number]>;
  // Close Call sample recording: when true the wideband helper builds the
  // fd-3 PCM tee, so the server can record a clip at each Close Call hit.
  // Off => no tee, no idle cost.
  recordCloseCalls?: boolean;
  // SAME decode wanted on THIS helper: true exactly when it carries NWR
  // (derived in toScanConfig / set by the dedicated weather engine). Gates the
  // multimon-ng spawn + the last-lane decoder tap (used by helperArgs in P2).
  sameEnable?: boolean;
}

export type EngineState = "stopped" | "starting" | "running" | "error";

/** Visual class of an aircraft, derived from its ADS-B emitter category.
 *  Drives the map glyph + color. "airliner" covers all jets (A2–A5); the A2
 *  small/regional/biz subset renders smaller via `category`. */
export type AircraftKind = "airliner" | "prop" | "helicopter" | "military" | "unknown";

/** One airborne aircraft as plotted on the kiosk map (network ADS-B, not RF). */
export interface AircraftTarget {
  hex: string;          // ICAO 24-bit address — stable identity for reconcile
  callsign: string;     // flight / registration, trimmed; never empty
  lat: number;
  lon: number;
  heading: number | null; // degrees true (track); null when unknown
  kind: AircraftKind;     // glyph + color class
  category: string | null; // raw ADS-B emitter category (e.g. "A2"); sizes the glyph
}

export type EngineEvent =
  // `unproven` on active, audible and idle: from a helper that has yet to outlast a stall, so it
  // doesn't prove the engine recovered. The wall keeps its error up until status "running".
  // db: the helper's open level, when it sent one (the latch keeps it as the signal's strength).
  | { type: "active"; channel: Channel; freq: number; ts: number; unproven?: true; db?: number }
  // Which channel OWNS THE SPEAKER right now (null = silence). Distinct from
  // "active": the wideband engine monitors many channels at once, so several
  // can be active while exactly one is audible (first-active-wins hold).
  // RtlFmEngine never emits this — there, active IS audible.
  | { type: "audible"; channel: Channel | null; ts: number; unproven?: true }
  // Per-channel squelch close (idle fires only when ALL channels close) —
  // lets history pair openings with closings for durations.
  // reason "hop": the radio left while the channel was still open, so it didn't end (#386).
  // No reason: the radio heard it end. Consumers that don't care ignore it.
  | { type: "release"; channelId: string; ts: number; reason?: "hop" }
  | { type: "idle"; ts: number; unproven?: true }
  // Close Call discovery: strong RF on a non-configured frequency in the
  // tuned window. The server persists it as a disabled channel; any audio
  // from it arrives via normal active/audible events (synthesized channel).
  | { type: "closecall"; freqHz: number; ts: number }
  // The helper's carrier survey of the live window (SpyServer helpers, about every 5 s).
  | { type: "carriers"; centerHz: number; floorDb: number; carriers: Array<{ hz: number; db: number; peakHz?: number; steadyDb?: number }>; ts: number }
  // Median received RF power over one closed transmission (helper telemetry)
  // — feeds the ERP estimator (channel.rfDb -> location.powerWatts).
  | { type: "rf"; channelId: string; db: number; ts: number }
  // The sub-audible squelch the helper heard on an open FM channel — once per
  // transmission: a CTCSS tone (Hz) and/or a DCS code ("023N", on-air normal
  // form). Feeds channel.heardCtcssHz / heardDcs (server-owned telemetry).
  | { type: "tone"; channelId: string; ctcssHz?: number; dcs?: string; ts: number }
  // A SAME/EAS line decoded off the weather channel (multimon-ng via the
  // helper's SAME lane). Raw text; the server parses and decides.
  | { type: "same"; raw: string; ts: number }
  | { type: "signal"; dbfs: number; ts: number }
  // The engine (re)tuned its window: which channels are under demod RIGHT
  // NOW. Fires on every group hop (~groupDwellMs) — drives the kiosk's
  // bank indicator (which bank is being scanned, hardware-scanner style).
  | { type: "tuned"; freqHz: number; channelIds: string[]; ts: number }
  // Alert fired (ROADMAP Idea 6): a hit on a channel flagged alert, outside
  // its cooldown. Synthesized by the SERVER (which owns alert config), not
  // the engine — it rides the same union so the WS hub and dashboards treat
  // it like any other event.
  | { type: "alert"; channel: Channel; freq: number; holdSeconds: number; ts: number; counties?: string }
  // Aircraft overlay snapshot (network ADS-B via AircraftFeed). Full snapshot
  // each poll — the frontend reconciles its markers against it. Synthesized by
  // the server from the poller, like "alert"; rides the union so the WS hub
  // and dashboards treat it like any other event.
  | { type: "aircraft"; targets: AircraftTarget[]; ts: number }
  // A new radar scan landed in RadarFeed (Weather Glass): the page fetches
  // /api/radar/frame once. Synthesized by the server, like "aircraft".
  | { type: "radar"; scanTime: number; ts: number }
  // New GLM flashes landed in LightningFeed (Weather Glass blooms). clear:true
  // (test route only) drops the wall's pending flashes. Synthesized by the server.
  | { type: "lightning"; flashes: Flash[]; clear?: boolean; ts: number }
  | { type: "status"; state: EngineState; ts: number }
  // Cold-start warm-up progress (drives the kiosk "WARMING UP" overlay). A
  // distinct type — NOT a status substate — so it never trips the WS replay
  // reset or the dashboard's nowPlaying/alert resets. Ordered milestones:
  // booting (start kicked) → spawning (graph constructing) → tuned (helper up,
  // first tune acked) → ready (first full sweep warmed = detection trustworthy).
  // `step`/`of` drive the stepped progress bar.
  | { type: "warmup"; phase: "booting" | "spawning" | "tuned" | "ready"; step: number; of: number; ts: number }
  // Operator pressed "Reload kiosk" in the admin: dashboard pages reload
  // themselves (fresh JS/CSS/map style without touching the display
  // service). Synthesized by the server, like "alert".
  | { type: "reload"; ts: number }
  | { type: "statusChanged"; ts: number }
  // The latch (#386): server-made, WS only. One signal changed, or one stopped being shown.
  | { type: "latch"; signal: LatchSignal; ts: number }
  | { type: "latchEnd"; id: string; reason: LatchEndReason; ts: number }
  // AirPlay started, stopped or changed track (airplay.ts): the wall re-reads GET /api/airplay.
  | { type: "airplay"; ts: number }
  | { type: "error"; code: string; message: string; ts: number };

export type EngineListener = (event: EngineEvent) => void;

export interface ScannerEngine {
  start(config: ScanConfig): Promise<void>;
  stop(): Promise<void>;
  /** Bump the current audio: force-close the audible channel (scanner SKIP key). A long holdoffSeconds = temp lockout. Optional — engines without live audio control may omit it. */
  skip?(holdoffSeconds?: number): void;
  /** Update Close Call suppression live (no restart, no audio impact). Optional. */
  updateKnownHz?(knownHz: number[]): void;
  /** Alert pull-in: open a see-only channel's audio for holdSeconds (its lane is already demodulating — this just routes it to the speaker). Optional. */
  alertUnmute?(channelId: string, holdSeconds: number): void;
  /**
   * Apply a new scan config to the LIVE DSP helper without a restart: re-center
   * the SDR and re-point the existing lanes (a hop, not a cold start), so a
   * mode switch (e.g. a weather break-in) doesn't replay the warm-up overlay or
   * the cold-start audio chop. Optional — engines without a persistent helper
   * (RtlFm) omit it and callers fall back to stop()+start().
   */
  retune?(config: ScanConfig): Promise<void>;
  /** Apply Node-side scan-scheduling knobs live (no tune, no respawn).
   *  Optional — engines that don't group-hop ignore scheduling. */
  updateScheduling?(s: Pick<ScanConfig, "autoDwell" | "priorityRevisit">): void;
  /** Rolling scan-coverage fractions (spec 2026-10-13); engines without a
   *  hop loop omit it. */
  scanCoverage?(): Record<CoverageKind, number> & { windowMs: number };
  /** AirPlay handoff: let go of the sound card (true) or take it back (false) without a restart.
   *  Optional — only an engine that owns the speaker in a persistent helper implements it. */
  setSpeakerReleased?(released: boolean): Promise<void>;
  setVolume(percent: number): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  readonly state: EngineState;
  on(listener: EngineListener): void;
  off(listener: EngineListener): void;
}
