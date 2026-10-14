import { describe, it, expect, vi } from "vitest";
import { LightningSync } from "../src/frontend/map/lightningSync.js";
import type { Flash } from "../src/backend/lightning/types.js";

const fl = (t: number): Flash => ({ t, lat: 39.3, lon: -94.5, energyFj: 40, areaKm2: 250 });

describe("LightningSync", () => {
  it("poll asks for the last lookbackMs and hands flashes on", async () => {
    const fetchSince = vi.fn(async () => [fl(1)]);
    const onFlashes = vi.fn();
    await new LightningSync({ fetchSince, onFlashes, lookbackMs: 105_000, now: () => 1_000_000 }).poll();
    expect(fetchSince).toHaveBeenCalledWith(895_000);
    expect(onFlashes).toHaveBeenCalledWith([fl(1)]);
  });

  it("a 404 (feed off), an empty list, or a throw hands nothing on", async () => {
    const onFlashes = vi.fn();
    for (const fetchSince of [async () => null, async () => [], async () => { throw new Error("net"); }]) {
      await new LightningSync({ fetchSince, onFlashes, lookbackMs: 1, now: () => 0 }).poll();
    }
    expect(onFlashes).not.toHaveBeenCalled();
  });

  it("concurrent polls share one request", async () => {
    let resolve!: (f: Flash[]) => void;
    const fetchSince = vi.fn(() => new Promise<Flash[]>((r) => { resolve = r; }));
    const s = new LightningSync({ fetchSince, onFlashes: () => {}, lookbackMs: 1, now: () => 0 });
    const a = s.poll(), b = s.poll();
    resolve([]);
    await Promise.all([a, b]);
    expect(fetchSince).toHaveBeenCalledTimes(1);
  });

  it("ingest passes WS flashes straight on, ignoring empty batches", () => {
    const onFlashes = vi.fn();
    const s = new LightningSync({ fetchSince: async () => null, onFlashes, lookbackMs: 1 });
    s.ingest([]);
    s.ingest([fl(2)]);
    expect(onFlashes).toHaveBeenCalledTimes(1);
  });
});
