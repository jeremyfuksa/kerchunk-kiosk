// The latch tracker (#386, spec 2026-12-15-home-view "The latch"): a signal turns on when it is
// heard and stays on until another look says otherwise. It is the logic under whatever home
// picture is chosen (#388), so it knows nothing about drawing. Pure: time comes from the events
// and from tick(now), so tests drive it with a fake clock.
//
//   active                         latch on, or confirm
//   release (no reason)            close now: the radio heard it end
//   release, reason "hop"          keep: the radio left while it was still on
//   the next tuned, after a full   one miss dims, two misses close
//   look that didn't hear it
//   no look for too long           fade; never shown as live
//
// Close Call (cc_<hz>) can't be confirmed again once found (its frequency joins knownHz), so it
// ends on a timer. Shortwave has no active events: it latches from the carriers survey, and each
// survey is one look at its window.
import type { EngineEvent } from "./engine/ScannerEngine.js";

export type LatchRadio = "city" | "cb" | "shortwave";
export type LatchState = "live" | "dimming" | "fading";

export interface LatchSignal {
  id: string;
  freq: number;
  radio: LatchRadio;
  state: LatchState;
  /** When it was first heard, and when a look last heard it. The true ends fall between looks. */
  firstSeen: number;
  lastConfirmed: number;
  /** Looks that heard it, and looks that didn't (all of them, not only the current run). */
  looksConfirmed: number;
  looksMissed: number;
  /** dB at open: the helper's open level for city and CB, dB over the floor for shortwave. */
  db: number | null;
  /** 0 = heard at this hour every day, 1 = never before at this hour. null = no history yet. */
  rarity: number | null;
  alphaTag?: string;
  tags?: string[];
  lat?: number;
  lon?: number;
}

export interface LatchOpts {
  /** A visit shorter than this heard nothing it could have (settle, warm-up, open): not a miss. */
  fullLookMs: number;
  /** Consecutive missed looks that close a signal. One fewer dims it. */
  missesToClose: number;
  /** No look at a city or CB signal for this long: it fades. */
  fadeAfterMs: number;
  /** The same for shortwave, whose windows come round far more slowly. */
  swFadeAfterMs: number;
  /** A faded signal is dropped this long after it started fading. */
  forgetAfterMs: number;
  /** A Close Call find stays on this long after it was last heard. */
  closeCallMs: number;
}

export const LATCH_DEFAULTS: LatchOpts = {
  fullLookMs: 650,
  missesToClose: 2,
  fadeAfterMs: 5 * 60_000,
  swFadeAfterMs: 45 * 60_000,
  forgetAfterMs: 60 * 60_000,
  closeCallMs: 60_000,
};

export type LatchEndReason = "ended" | "missed" | "timer" | "forgotten";
export type LatchChange =
  | { kind: "update"; signal: LatchSignal }
  | { kind: "end"; id: string; reason: LatchEndReason; ts: number };

/** The survey's half-width around a shortwave window's centre (SpyServer's 600 kHz window). */
const SW_HALF_WINDOW_HZ = 300_000;

interface Entry extends LatchSignal {
  misses: number;          // consecutive missed looks
  heardThisLook: boolean;
  open: boolean;           // between its active and its release: being heard right now
  lastLookedAt: number;
  fadingSince: number;
}

export interface LatchDeps {
  opts: () => LatchOpts;
  /** Rarity for this frequency at this time; null when there's no history to judge by. */
  rarity?: (freq: number, now: number) => number | null;
  /** Whether a survey carrier counts as heard (the HF sweep's own test). */
  hfHeard?: (c: { hz: number; db: number; peakHz?: number; steadyDb?: number }, floorDb: number) => boolean;
  onChange?: (c: LatchChange) => void;
}

export class LatchTracker {
  private readonly signals = new Map<string, Entry>();
  private look: { ts: number; ids: ReadonlySet<string> } | null = null;

  constructor(private readonly deps: LatchDeps) {}

  /** Every engine event; `mode` is the server's mode when it arrived. */
  onEvent(ev: EngineEvent, mode: string): void {
    switch (ev.type) {
      case "active": {
        // Shortwave latches from the survey; its listen lane is the sweep's choice, not a signal.
        if (ev.channel.tags?.includes("hf")) return;
        const radio: LatchRadio = ev.channel.tags?.includes("cb") ? "cb" : "city";
        this.confirm(ev.channel.id, ev.freq, radio, ev.ts, ev.db ?? null, {
          alphaTag: ev.channel.alphaTag,
          ...(ev.channel.tags ? { tags: [...ev.channel.tags] } : {}),
          ...(ev.channel.location ? { lat: ev.channel.location.lat, lon: ev.channel.location.lon } : {}),
        }, true);
        return;
      }
      case "release": {
        const e = this.signals.get(ev.channelId);
        if (!e) return;
        e.open = false;
        if (ev.reason === "hop") {
          // On when the radio left: that look heard it.
          e.heardThisLook = true;
          e.lastConfirmed = ev.ts;
          this.emitUpdate(e);
          return;
        }
        if (isCloseCall(e.id)) return;   // ends on its timer
        this.end(e, "ended", ev.ts);
        return;
      }
      case "tuned":
        this.endLook(ev.ts);
        this.look = { ts: ev.ts, ids: new Set(ev.channelIds) };
        return;
      case "carriers":
        if (mode === "hf") this.survey(ev);
        return;
      default:
    }
  }

  /** Timers: Close Call ends, fades and forgetting. Call every few seconds. */
  tick(now: number): void {
    const o = this.deps.opts();
    for (const e of [...this.signals.values()]) {
      if (e.open) {
        // Still open on a parked radio: it is being heard right now.
        e.lastLookedAt = now;
        e.lastConfirmed = now;
      }
      if (isCloseCall(e.id) && now - e.lastConfirmed >= o.closeCallMs) { this.end(e, "timer", now); continue; }
      const fadeAfter = e.radio === "shortwave" ? o.swFadeAfterMs : o.fadeAfterMs;
      if (e.state !== "fading" && now - e.lastLookedAt >= fadeAfter) {
        e.state = "fading";
        e.fadingSince = now;
        this.emitUpdate(e);
        continue;
      }
      if (e.state === "fading" && now - e.fadingSince >= o.forgetAfterMs) this.end(e, "forgotten", now);
    }
  }

  snapshot(): LatchSignal[] {
    return [...this.signals.values()].sort((a, b) => a.firstSeen - b.firstSeen).map(publicView);
  }

  private confirm(
    id: string, freq: number, radio: LatchRadio, ts: number, db: number | null,
    about: Pick<LatchSignal, "alphaTag" | "tags" | "lat" | "lon">, open: boolean,
  ): void {
    let e = this.signals.get(id);
    if (!e) {
      e = {
        id, freq, radio, state: "live", firstSeen: ts, lastConfirmed: ts,
        looksConfirmed: 0, looksMissed: 0, db, rarity: this.deps.rarity?.(freq, ts) ?? null, ...about,
        misses: 0, heardThisLook: false, open, lastLookedAt: ts, fadingSince: 0,
      };
      this.signals.set(id, e);
    }
    if (!e.heardThisLook) { e.looksConfirmed++; e.heardThisLook = true; }
    e.misses = 0;
    e.state = "live";
    e.lastConfirmed = ts;
    e.lastLookedAt = ts;
    e.open = open;
    if (db !== null) e.db = db;
    this.emitUpdate(e);
  }

  /** The radio moved on. A full look at a latched signal that didn't hear it is a miss. */
  private endLook(ts: number): void {
    const look = this.look;
    const full = look !== null && ts - look.ts >= this.deps.opts().fullLookMs;
    if (look && full) {
      for (const id of look.ids) {
        const e = this.signals.get(id);
        if (!e) continue;
        e.lastLookedAt = ts;
        if (!e.heardThisLook) this.miss(e, ts);
      }
    }
    for (const e of this.signals.values()) e.heardThisLook = false;
  }

  /** One survey is one look at its window. */
  private survey(ev: Extract<EngineEvent, { type: "carriers" }>): void {
    const heard = new Set<string>();
    for (const c of ev.carriers) {
      if (this.deps.hfHeard && !this.deps.hfHeard(c, ev.floorDb)) continue;
      const id = `sw_${c.hz}`;
      heard.add(id);
      this.confirm(id, c.hz, "shortwave", ev.ts, Math.round((c.db - ev.floorDb) * 10) / 10, {}, false);
    }
    for (const e of [...this.signals.values()]) {
      if (e.radio !== "shortwave" || Math.abs(e.freq - ev.centerHz) > SW_HALF_WINDOW_HZ) continue;
      e.lastLookedAt = ev.ts;
      if (!heard.has(e.id)) this.miss(e, ev.ts);
      e.heardThisLook = false;   // each survey is its own look
    }
  }

  private miss(e: Entry, ts: number): void {
    e.misses++;
    e.looksMissed++;
    if (e.misses >= this.deps.opts().missesToClose) { this.end(e, "missed", ts); return; }
    e.state = "dimming";
    this.emitUpdate(e);
  }

  private end(e: Entry, reason: LatchEndReason, ts: number): void {
    this.signals.delete(e.id);
    this.deps.onChange?.({ kind: "end", id: e.id, reason, ts });
  }

  private emitUpdate(e: Entry): void {
    this.deps.onChange?.({ kind: "update", signal: publicView(e) });
  }
}

/** A live Close Call lane (cc_<hz>). A filed discovery is a channel with a cc_<uuid> id: not this. */
function isCloseCall(id: string): boolean {
  return /^cc_\d+$/.test(id);
}

function publicView(e: Entry): LatchSignal {
  const { misses: _m, heardThisLook: _h, open: _o, lastLookedAt: _l, fadingSince: _f, ...pub } = e;
  return pub;
}
