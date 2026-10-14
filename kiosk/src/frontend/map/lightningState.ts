// Pure lightning scheduler for Weather Glass (spec 2026-10-13 glass
// lightning). Each GLM flash blooms on the first stepMs grid tick at/after
// its strike time + replayDelayMs (delayed replay: blooms keep the storm's
// rhythm, not GLM's 20-s file clumps), bright then dimmer for bloomSteps
// ticks, then gone. The grid is the same epoch grid smoke uses, so with
// stepMs dividing smokeStepMs the redraws coincide. frame() says when the
// scene next changes: waiting flashes cost no redraws.
import { gridTick, nextTick } from "./glassState.js";
import type { Flash } from "../../backend/lightning/types.js";

export interface LightningTimings {
  stepMs: number; replayDelayMs: number; bloomSteps: number;
  bloomIntensity: number; bloomScale: number; maxBlooms: number;
}
export interface Strike { lat: number; lng: number; radiusM: number; intensity: number }
export interface StrikeFrame { strikes: Strike[]; nextChangeAt: number | null }

/** Uniform-array size compiled into STRIKE_FS (glassShaders.ts) — keep in sync. */
export const MAX_STRIKES = 64;
/** GLM flashes can span thousands of km²; past this a bloom would wash the stage. */
export const MAX_STRIKE_RADIUS_KM = 30;
/** Memory guard for a pathological burst; a real storm holds ~30 pending. */
const MAX_PENDING = 2000;

/** Mockup curve (bloom-tick.html): weak flashes stay faint, strong ones saturate. */
export function strikeEnergy(energyFj: number): number {
  return Math.min(1, 0.35 + Math.log10(1 + Math.max(0, energyFj)) / 3);
}

export function strikeRadiusM(areaKm2: number, scale: number): number {
  return Math.min(MAX_STRIKE_RADIUS_KM, Math.sqrt(Math.max(0, areaKm2) / Math.PI)) * 1000 * scale;
}

/** Earliest of two optional change times (null = never). */
export function minAt(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

interface Sched { f: Flash; fireAt: number }

export class LightningState {
  private readonly byKey = new Map<string, Sched>();

  constructor(private readonly t: LightningTimings) {}

  /** Schedule flashes (deduped); returns when the scene next changes. */
  add(flashes: readonly Flash[], now: number): number | null {
    const step = this.t.stepMs, cur = gridTick(now, step);
    let dueNow = false;
    for (const f of flashes) {
      const key = `${f.t}|${f.lat}|${f.lon}`;
      if (this.byKey.has(key)) continue;
      let fireAt = Math.ceil((f.t + this.t.replayDelayMs) / step) * step;
      const late = Math.round((cur - fireAt) / step);
      if (late >= 2) continue;                  // stale: a reconnect must not dump blooms
      if (late === 1) fireAt = nextTick(now, step);
      this.byKey.set(key, { f, fireAt });
      if (fireAt <= now) dueNow = true;
    }
    if (this.byKey.size > MAX_PENDING) {
      const oldest = [...this.byKey].sort((a, b) => a[1].fireAt - b[1].fireAt);
      for (const [k] of oldest.slice(0, this.byKey.size - MAX_PENDING)) this.byKey.delete(k);
    }
    const next = this.frame(now).nextChangeAt;
    // A flash already showing this tick needs a draw now, not a tick later (half level).
    return dueNow ? now : next;
  }

  clear(): void { this.byKey.clear(); }

  frame(now: number): StrikeFrame {
    const step = this.t.stepMs, cur = gridTick(now, step), steps = Math.max(1, this.t.bloomSteps);
    const strikes: Strike[] = [];
    let pending = Infinity;
    for (const [k, s] of this.byKey) {
      const i = Math.round((cur - s.fireAt) / step);
      // Tombstone: keep the dedupe key one extra tick (bloomSteps 1) so a WS/backfill
      // re-delivery can't reschedule it. Renders nothing, doesn't affect nextChangeAt.
      if (i >= Math.max(steps, 2)) { this.byKey.delete(k); continue; }
      if (i >= steps) continue;
      if (i < 0) { pending = Math.min(pending, s.fireAt); continue; }
      strikes.push({
        lat: s.f.lat, lng: s.f.lon,
        radiusM: strikeRadiusM(s.f.areaKm2, this.t.bloomScale),
        intensity: this.t.bloomIntensity * (1 - i / steps) * strikeEnergy(s.f.energyFj),
      });
    }
    strikes.sort((a, b) => b.intensity - a.intensity);
    const cap = Math.min(MAX_STRIKES, Math.max(1, this.t.maxBlooms));
    const nextChangeAt = strikes.length > 0 ? nextTick(now, step) : Number.isFinite(pending) ? pending : null;
    return { strikes: strikes.slice(0, cap), nextChangeAt };
  }
}
