import { describe, it, expect } from "vitest";
import { LiveStore } from "../src/frontend/admin/liveStore.js";

// connect() touches browser globals (WebSocket, location)
// that don't exist under the node test environment — covered by the
// on-hardware/screenshot proof instead. requestResync() and the initial
// flag are pure state, so they're covered here.
describe("LiveStore resync flag", () => {
  it("starts pending (bootstrap needs one /api/status fetch)", () => {
    const live = new LiveStore();
    expect(live.resyncPending).toBe(true);
  });
  it("a WS (re)open drops what's playing and queues a resync", () => {
    const live = new LiveStore();
    live.set({ nowPlaying: { freq: 1, alphaTag: "A" }, audibleDriven: true });
    live.resyncPending = false;
    const seen: Array<unknown> = [];
    live.subscribe((s) => seen.push(s.nowPlaying));
    live.onSocketOpen();
    expect(live.state.nowPlaying).toBeNull();
    expect(live.state.audibleDriven).toBe(false);
    expect(live.resyncPending).toBe(true);
    expect(seen.at(-1)).toBeNull(); // subscribers repainted
  });
  it("status is due on a pending resync or after the minimum cadence", () => {
    const live = new LiveStore();
    expect(live.statusDue(0, 60_000)).toBe(true); // bootstrap
    live.resyncPending = false; live.statusAt = 1_000;
    expect(live.statusDue(30_000, 60_000)).toBe(false);
    expect(live.statusDue(61_000, 60_000)).toBe(true);
    live.requestResync();
    expect(live.statusDue(2_000, 60_000)).toBe(true);
  });
  it("requestResync sets the flag back on", () => {
    const live = new LiveStore();
    live.resyncPending = false;
    live.requestResync();
    expect(live.resyncPending).toBe(true);
  });
});

describe("LiveStore audio writes vs stale config reads", () => {
  const read = { volume: 70, muted: false };

  it("applies a read when no write happened", () => {
    const live = new LiveStore();
    expect(live.applyAudio(live.audioMark(), { volume: 41, muted: true })).toBe(true);
    expect(live.state.volume).toBe(41);
    expect(live.state.muted).toBe(true);
  });

  it("drops a read that started before a write", async () => {
    const live = new LiveStore();
    const mark = live.audioMark(); // poll's GET /api/config goes out
    await live.writeAudio({ volume: 20 }, async () => {}); // operator lets go
    expect(live.applyAudio(mark, read)).toBe(false); // old value comes back
    expect(live.state.volume).toBe(20);
  });

  it("drops a read that lands while the write is still unsent", async () => {
    const live = new LiveStore();
    let release!: () => void;
    const sent = live.writeAudio({ muted: true }, () => new Promise<void>((r) => { release = r; }));
    expect(live.applyAudio(live.audioMark(), read)).toBe(false);
    expect(live.state.muted).toBe(true);
    release();
    await sent;
    expect(live.applyAudio(live.audioMark(), { volume: 20, muted: true })).toBe(true);
  });

  it("a failed send still lets later reads through", async () => {
    const live = new LiveStore();
    await expect(live.writeAudio({ volume: 5 }, () => Promise.reject(new Error("refused")))).rejects.toThrow();
    expect(live.applyAudio(live.audioMark(), read)).toBe(true);
    expect(live.state.volume).toBe(70);
  });
});
