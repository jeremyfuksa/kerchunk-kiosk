import { describe, it, expect } from "vitest";
import {
  LightningState, MAX_STRIKE_RADIUS_KM, minAt, strikeEnergy, strikeRadiusM, type LightningTimings,
} from "../src/frontend/map/lightningState.js";
import type { Flash } from "../src/backend/lightning/types.js";

const K: LightningTimings = { stepMs: 3000, replayDelayMs: 75_000, bloomSteps: 2, bloomIntensity: 0.75, bloomScale: 1, maxBlooms: 32 };
const BASE = 1_800_000_000_000;                     // a multiple of 6000: smoke and lightning grids coincide
const fl = (t: number, o: Partial<Flash> = {}): Flash => ({ t, lat: 39.3, lon: -94.5, energyFj: 100, areaKm2: 200, ...o });

describe("bloom maths", () => {
  it("energy curve: 0.35 floor, log rise, capped at 1", () => {
    expect(strikeEnergy(0)).toBeCloseTo(0.35);
    expect(strikeEnergy(9)).toBeCloseTo(0.35 + 1 / 3);
    expect(strikeEnergy(1e6)).toBe(1);
  });
  it("radius = √(area/π) km × scale, capped so a giant flash can't wash the stage", () => {
    expect(strikeRadiusM(Math.PI * 100, 1)).toBeCloseTo(10_000);
    expect(strikeRadiusM(Math.PI * 100, 0.5)).toBeCloseTo(5_000);
    expect(strikeRadiusM(50_000, 1)).toBeCloseTo(MAX_STRIKE_RADIUS_KM * 1000);
  });
  it("minAt treats null as never", () => {
    expect([minAt(null, null), minAt(5, null), minAt(null, 7), minAt(5, 7)]).toEqual([null, 5, 7, 5]);
  });
});

describe("LightningState", () => {
  it("fires on the first tick at/after t + delay, then 2 steps (1, 0.5), then gone", () => {
    const s = new LightningState(K);
    const t = BASE + 1_000;                                     // fire = ceil((t+75000)/3000)*3000 = BASE+78000
    expect(s.add([fl(t)], BASE)).toBe(BASE + 78_000);           // waiting: next change = its fire tick
    expect(s.frame(BASE + 77_999).strikes).toHaveLength(0);
    const a = s.frame(BASE + 78_000);
    expect(a.strikes).toHaveLength(1);
    expect(a.strikes[0]!.intensity).toBeCloseTo(0.75 * 1 * strikeEnergy(100));
    expect(a.nextChangeAt).toBe(BASE + 81_000);
    expect(s.frame(BASE + 81_500).strikes[0]!.intensity).toBeCloseTo(0.75 * 0.5 * strikeEnergy(100));
    const gone = s.frame(BASE + 84_000);
    expect(gone.strikes).toHaveLength(0);
    expect(gone.nextChangeAt).toBeNull();                        // idle: zero redraws
  });

  it("ticks land on the smoke grid (stepMs 3000 divides smokeStepMs 6000)", () => {
    const s = new LightningState(K);
    s.add([fl(BASE + 2_345)], BASE);
    const at = s.frame(BASE).nextChangeAt!;
    expect(at % 3000).toBe(0);
    // of two consecutive lightning ticks exactly one is on the 6000-ms smoke grid
    expect([at, at + 3000].filter((x) => x % 6000 === 0)).toHaveLength(1);
  });

  it("the same flash via WS and backfill blooms once", () => {
    const s = new LightningState(K);
    s.add([fl(BASE)], BASE);
    s.add([fl(BASE), { ...fl(BASE) }], BASE);
    expect(s.frame(BASE + 75_000).strikes).toHaveLength(1);
  });

  it("a flash one tick late fires on the next tick; two ticks late is dropped", () => {
    const s = new LightningState(K);
    const now = BASE + 90_000;
    s.add([fl(now - 75_000 - 3_000)], now);                    // fire tick = now − 3000: one tick late
    s.add([fl(now - 75_000 - 6_000, { lat: 1 })], now);        // two ticks late
    expect(s.frame(now).strikes).toHaveLength(0);
    const f = s.frame(now + 3_000);
    expect(f.strikes).toHaveLength(1);
    expect(f.strikes[0]!.lat).toBe(39.3);
  });

  it("a flash due on the current tick shows immediately", () => {
    const s = new LightningState(K);
    const now = BASE + 90_000;
    expect(s.add([fl(now - 75_000)], now + 1_000)).toBe(now + 1_000);
    expect(s.frame(now + 1_000).strikes).toHaveLength(1);
  });

  it("caps blooms at maxBlooms, strongest first", () => {
    const s = new LightningState({ ...K, maxBlooms: 2 });
    s.add([fl(BASE, { energyFj: 1, lat: 1 }), fl(BASE, { energyFj: 1000, lat: 2 }), fl(BASE, { energyFj: 10, lat: 3 })], BASE);
    expect(s.frame(BASE + 75_000).strikes.map((x) => x.lat)).toEqual([2, 3]);
  });

  it("bloomSteps 1: a re-delivered flash after its bloom ends does not bloom again", () => {
    const s = new LightningState({ ...K, bloomSteps: 1 });
    const fire = BASE + 78_000;
    s.add([fl(BASE + 1_000)], BASE);
    expect(s.frame(fire).strikes).toHaveLength(1);
    expect(s.frame(fire + 3_000).strikes).toHaveLength(0);
    s.add([fl(BASE + 1_000)], fire + 3_000);
    expect(s.frame(fire + 6_000).strikes).toHaveLength(0);
    expect(s.frame(fire + 3_000).nextChangeAt).toBeNull();
    expect(s.frame(fire + 6_000).nextChangeAt).toBeNull();
  });

  it("clear() drops everything pending", () => {
    const s = new LightningState(K);
    s.add([fl(BASE)], BASE);
    s.clear();
    expect(s.frame(BASE + 75_000)).toEqual({ strikes: [], nextChangeAt: null });
  });

  it("prunes expired flashes (a page open for days doesn't grow)", () => {
    const s = new LightningState(K);
    for (let i = 0; i < 500; i++) s.add([fl(BASE + i * 1000, { lat: i })], BASE + i * 1000);
    s.frame(BASE + 2_000_000);
    expect((s as unknown as { byKey: Map<string, unknown> }).byKey.size).toBe(0);
  });
});
