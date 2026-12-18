// The latch tracker (#386): every row of the issue's table and each special case, on a fake clock.
import { describe, it, expect } from "vitest";
import { LATCH_DEFAULTS, LatchTracker, type LatchChange, type LatchOpts } from "../src/backend/latch.js";
import { rarityFrom, RarityIndex } from "../src/backend/rarity.js";
import { HistoryStore } from "../src/backend/history.js";
import type { Channel } from "../src/backend/config/schema.js";
import type { EngineEvent } from "../src/backend/engine/ScannerEngine.js";

const T0 = 1_800_000_000_000;
const ch = (id: string, freq: number, over: Partial<Channel> = {}): Channel =>
  ({ id, freq, alphaTag: id, mode: "nfm", enabled: true, ...over });
const A = ch("a", 462_675_000, { tags: ["gmrs"], location: { lat: 39.1, lon: -94.6 } });
const B = ch("b", 463_350_000);
const CB19 = ch("cb_19", 27_185_000, { tags: ["cb"] });

function setup(over: Partial<LatchOpts> = {}, rarity?: (f: number, t: number) => number | null) {
  const changes: LatchChange[] = [];
  const t = new LatchTracker({
    opts: () => ({ ...LATCH_DEFAULTS, ...over }),
    ...(rarity ? { rarity } : {}),
    hfHeard: (c, floor) => c.db - floor >= 15,
    onChange: (c) => changes.push(c),
  });
  const ev = (e: EngineEvent, mode = "scan") => t.onEvent(e, mode);
  const tuned = (ts: number, ids: string[]) => ev({ type: "tuned", freqHz: 1, channelIds: ids, ts });
  const active = (c: Channel, ts: number, db?: number) => ev({ type: "active", channel: c, freq: c.freq, ts, ...(db !== undefined ? { db } : {}) });
  const release = (id: string, ts: number, reason?: "hop") => ev({ type: "release", channelId: id, ts, ...(reason ? { reason } : {}) });
  const get = (id: string) => t.snapshot().find((s) => s.id === id);
  return { t, changes, ev, tuned, active, release, get };
}

describe("the latch: the issue's table", () => {
  it("active latches on, and confirms an existing latch", () => {
    const { tuned, active, get } = setup();
    tuned(T0, ["a", "b"]);
    active(A, T0 + 700, -12.5);
    expect(get("a")).toMatchObject({ state: "live", radio: "city", firstSeen: T0 + 700, lastConfirmed: T0 + 700, looksConfirmed: 1, db: -12.5, alphaTag: "a", lat: 39.1 });
    tuned(T0 + 1_000, ["c"]);
    tuned(T0 + 2_000, ["a", "b"]);
    active(A, T0 + 2_700);
    expect(get("a")).toMatchObject({ state: "live", firstSeen: T0 + 700, lastConfirmed: T0 + 2_700, looksConfirmed: 2, db: -12.5 });
  });

  it("release with no reason closes now: the radio heard it end", () => {
    const { tuned, active, release, get, changes } = setup();
    tuned(T0, ["a"]);
    active(A, T0 + 700);
    release("a", T0 + 900);
    expect(get("a")).toBeUndefined();
    expect(changes.at(-1)).toEqual({ kind: "end", id: "a", reason: "ended", ts: T0 + 900 });
  });

  it("release with reason hop keeps the latch, and that look counts as heard", () => {
    const { tuned, active, release, get } = setup();
    tuned(T0, ["a"]);
    active(A, T0 + 700);
    release("a", T0 + 1_000, "hop");
    tuned(T0 + 1_000, ["b"]);
    expect(get("a")).toMatchObject({ state: "live", lastConfirmed: T0 + 1_000, looksMissed: 0 });
  });

  it("the next tuned after a full look that didn't hear it: one miss dims, two misses close", () => {
    const { tuned, active, release, get, changes } = setup();
    tuned(T0, ["a"]);
    active(A, T0 + 700);
    release("a", T0 + 1_000, "hop");
    tuned(T0 + 1_000, ["b"]);
    tuned(T0 + 2_000, ["a"]);            // looks at a, hears nothing
    tuned(T0 + 3_000, ["b"]);
    expect(get("a")).toMatchObject({ state: "dimming", looksMissed: 1 });
    tuned(T0 + 4_000, ["a"]);
    tuned(T0 + 5_000, ["b"]);
    expect(get("a")).toBeUndefined();
    expect(changes.at(-1)).toMatchObject({ kind: "end", id: "a", reason: "missed" });
  });

  it("a confirmation after a miss brings it back to live", () => {
    const { tuned, active, release, get } = setup();
    tuned(T0, ["a"]); active(A, T0 + 700); release("a", T0 + 1_000, "hop");
    tuned(T0 + 1_000, ["a"]);
    tuned(T0 + 2_000, ["b"]);
    expect(get("a")?.state).toBe("dimming");
    tuned(T0 + 3_000, ["a"]); active(A, T0 + 3_700); release("a", T0 + 4_000, "hop");
    tuned(T0 + 4_000, ["b"]);
    expect(get("a")).toMatchObject({ state: "live", looksMissed: 1, looksConfirmed: 2 });
  });

  it("a visit shorter than a full look is not a miss", () => {
    const { tuned, active, release, get } = setup();
    tuned(T0, ["a"]); active(A, T0 + 700); release("a", T0 + 1_000, "hop");
    tuned(T0 + 1_000, ["a"]);                // a priority peek, say
    tuned(T0 + 1_400, ["b"]);                // 400 ms: too short to hear anything
    tuned(T0 + 2_000, ["a"]);
    tuned(T0 + 2_500, ["b"]);
    expect(get("a")).toMatchObject({ state: "live", looksMissed: 0 });
  });

  it("no look at it for too long: it fades, then is forgotten; never shown as live", () => {
    const { tuned, active, release, get, t, changes } = setup();
    tuned(T0, ["a"]); active(A, T0 + 700); release("a", T0 + 1_000, "hop");
    tuned(T0 + 1_000, ["cb_19"]);            // the operator went to listen to CB
    t.tick(T0 + 1_000 + LATCH_DEFAULTS.fadeAfterMs - 1_000);
    expect(get("a")?.state).toBe("live");
    t.tick(T0 + 1_000 + LATCH_DEFAULTS.fadeAfterMs);
    expect(get("a")?.state).toBe("fading");
    t.tick(T0 + 1_000 + LATCH_DEFAULTS.fadeAfterMs + LATCH_DEFAULTS.forgetAfterMs);
    expect(get("a")).toBeUndefined();
    expect(changes.at(-1)).toMatchObject({ kind: "end", reason: "forgotten" });
  });

  it("a signal still open on a parked radio is being heard: it never fades", () => {
    const { tuned, active, get, t } = setup();
    tuned(T0, ["cb_19"]);                    // CB: one window, never hops
    active(CB19, T0 + 700);
    for (let m = 1; m <= 60; m++) t.tick(T0 + m * 60_000);
    expect(get("cb_19")).toMatchObject({ state: "live", radio: "cb", lastConfirmed: T0 + 3_600_000 });
  });

  it("the knobs: three misses to close", () => {
    const { tuned, active, release, get } = setup({ missesToClose: 3 });
    tuned(T0, ["a"]); active(A, T0 + 700); release("a", T0 + 1_000, "hop");
    for (let i = 1; i <= 2; i++) { tuned(T0 + i * 2_000, ["a"]); tuned(T0 + i * 2_000 + 1_000, ["b"]); }
    expect(get("a")?.state).toBe("dimming");
    tuned(T0 + 6_000, ["a"]); tuned(T0 + 7_000, ["b"]);
    expect(get("a")).toBeUndefined();
  });
});

describe("the latch: cases with their own rule", () => {
  it("Close Call ends on a timer, not on its release (it can't be confirmed again)", () => {
    const { tuned, active, release, get, t, changes } = setup();
    const cc = ch("cc_151820000", 151_820_000);
    tuned(T0, ["a"]);
    active(cc, T0 + 700);
    release("cc_151820000", T0 + 3_000);
    tuned(T0 + 4_000, ["b"]);
    expect(get("cc_151820000")?.state).toBe("live");
    t.tick(T0 + 700 + LATCH_DEFAULTS.closeCallMs);
    expect(get("cc_151820000")).toBeUndefined();
    expect(changes.at(-1)).toMatchObject({ kind: "end", reason: "timer" });
  });

  it("a filed discovery (cc_<uuid>) is an ordinary channel, not a Close Call", () => {
    const { tuned, active, release, get } = setup();
    const filed = ch("cc_9f2a1b3c", 151_820_000);
    tuned(T0, ["cc_9f2a1b3c"]); active(filed, T0 + 700); release("cc_9f2a1b3c", T0 + 900);
    expect(get("cc_9f2a1b3c")).toBeUndefined();
  });

  it("shortwave latches from the survey; each survey is one look at its window", () => {
    const { ev, get, changes } = setup();
    const survey = (ts: number, carriers: Array<{ hz: number; db: number }>, center = 9_600_000) =>
      ev({ type: "carriers", centerHz: center, floorDb: -20, carriers, ts }, "hf");
    survey(T0, [{ hz: 9_420_000, db: 0 }, { hz: 9_500_000, db: -12 }]);   // 20 dB over: heard; 8 dB: not
    expect(get("sw_9420000")).toMatchObject({ state: "live", radio: "shortwave", db: 20 });
    expect(get("sw_9500000")).toBeUndefined();
    survey(T0 + 5_000, [{ hz: 9_420_000, db: 1 }]);
    expect(get("sw_9420000")).toMatchObject({ looksConfirmed: 2, db: 21 });
    survey(T0 + 10_000, []);
    expect(get("sw_9420000")?.state).toBe("dimming");
    survey(T0 + 15_000, [], 15_400_000);      // another window: not a look at this one
    expect(get("sw_9420000")?.state).toBe("dimming");
    survey(T0 + 20_000, []);
    expect(get("sw_9420000")).toBeUndefined();
    expect(changes.at(-1)).toMatchObject({ kind: "end", reason: "missed" });
  });

  it("surveys count only in HF mode (the CB helper surveys too)", () => {
    const { ev, get } = setup();
    ev({ type: "carriers", centerHz: 27_200_000, floorDb: -20, carriers: [{ hz: 27_185_000, db: 0 }], ts: T0 }, "cb");
    expect(get("sw_27185000")).toBeUndefined();
  });

  it("shortwave fades on its own, slower clock", () => {
    const { ev, get, t } = setup();
    ev({ type: "carriers", centerHz: 9_600_000, floorDb: -20, carriers: [{ hz: 9_420_000, db: 0 }], ts: T0 }, "hf");
    t.tick(T0 + LATCH_DEFAULTS.fadeAfterMs);
    expect(get("sw_9420000")?.state).toBe("live");
    t.tick(T0 + LATCH_DEFAULTS.swFadeAfterMs);
    expect(get("sw_9420000")?.state).toBe("fading");
  });

  it("the HF listen lane is not a signal of its own", () => {
    const { active, get } = setup();
    active(ch("hf_9420000", 9_420_000, { tags: ["hf"] }), T0);
    expect(get("hf_9420000")).toBeUndefined();
  });

  it("strength: the open's dB is kept; an open without one keeps the last", () => {
    const { tuned, active, release, get } = setup();
    tuned(T0, ["b"]); active(B, T0 + 700, -9); release("b", T0 + 1_000, "hop");
    tuned(T0 + 1_000, ["b"]); active(B, T0 + 1_700); 
    expect(get("b")?.db).toBe(-9);
  });

  it("rarity is looked up once, when it latches", () => {
    let calls = 0;
    const { tuned, active, get } = setup({}, () => { calls++; return 0.8; });
    tuned(T0, ["a"]); active(A, T0 + 700); active(A, T0 + 800);
    expect(get("a")?.rarity).toBe(0.8);
    expect(calls).toBe(1);
  });

  it("every change is reported: updates carry the public view only", () => {
    const { tuned, active, changes } = setup();
    tuned(T0, ["a"]); active(A, T0 + 700);
    const u = changes.find((c) => c.kind === "update");
    expect(u && "signal" in u ? Object.keys(u.signal).sort() : []).toEqual(
      ["alphaTag", "db", "firstSeen", "freq", "id", "lastConfirmed", "lat", "lon", "looksConfirmed", "looksMissed", "radio", "rarity", "state", "tags"]);
  });
});

describe("rarity", () => {
  it("is the share of recorded days it wasn't heard at this hour", () => {
    expect(rarityFrom(0, 30)).toBe(1);
    expect(rarityFrom(30, 30)).toBe(0);
    expect(rarityFrom(3, 30)).toBe(0.9);
    expect(rarityFrom(0, 0)).toBeNull();
  });

  it("reads history for this local hour, once per hour", () => {
    const h = new HistoryStore({ path: ":memory:" });
    const at = (dayOffset: number, hour: number) => {
      const d = new Date(T0); d.setDate(d.getDate() - dayOffset); d.setHours(hour, 15, 0, 0); return d.getTime();
    };
    const hour = new Date(T0).getHours();
    for (let day = 1; day <= 4; day++) {
      h.record({ ts: at(day, hour), kind: "active", channelId: "a", freq: A.freq, alphaTag: "a" });
      // B: heard every day, but never at this hour
      h.record({ ts: at(day, (hour + 3) % 24), kind: "active", channelId: "b", freq: B.freq, alphaTag: "b" });
    }
    let queries = 0;
    const idx = new RarityIndex({ hourPresence: (s, u, hr) => { queries++; return h.hourPresence(s, u, hr); } });
    expect(idx.rarity(A.freq, T0)).toBe(0);
    expect(idx.rarity(B.freq, T0)).toBe(1);
    expect(idx.rarity(1, T0 + 1_000)).toBe(1);
    expect(queries).toBe(1);
  });
});
