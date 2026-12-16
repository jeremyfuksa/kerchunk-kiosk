// Link-down screen view logic (display-only client).
// Spec: docs/superpowers/specs/2026-12-15-link-down-screen-design.md
import { describe, expect, it } from "vitest";
import {
  copyFor, formatClock, formatDuration, frameBeat, frameLoaded, frameReloaded, frameStale, frameWatchStart,
  hostOf, nextTickIn, nextView, settledCopyFor, settleFor, splitClock,
} from "../scripts/display-client/shell/view.js";
import type { Status, View } from "../scripts/display-client/shell/view.js";

const MIN = 60_000;

function status(over: Partial<Status>): Status {
  return {
    lastProbeOk: true, everUp: true, lastUpAt: 0, startedAt: 0, failStartedAt: null,
    downAfterS: 15, probeIntervalS: 5, kioskUrl: "http://kiosk.local:8080/dashboard", now: 0,
    settleAfterS: 600, settledLight: 72, settledMoveS: 60, frameStaleS: 60, frameMaxWaitS: 1800,
    ...over,
  };
}

describe("formatDuration", () => {
  it("reads in plain words", () => {
    expect(formatDuration(30_000)).toBe("less than a minute");
    expect(formatDuration(MIN)).toBe("1 minute");
    expect(formatDuration(14 * MIN)).toBe("14 minutes");
    expect(formatDuration(60 * MIN)).toBe("1 hour");
    expect(formatDuration(2 * 60 * MIN + 5 * MIN)).toBe("2 hours 5 minutes");
    expect(formatDuration(60 * MIN + MIN)).toBe("1 hour 1 minute");
  });
});

describe("formatClock", () => {
  it("matches the wall clock", () => {
    expect(formatClock(new Date(2026, 11, 15, 18, 56))).toEqual({ time: "6:56 PM", date: "Tue, Dec 15" });
  });
  it("advances the date across midnight", () => {
    expect(formatClock(new Date(2026, 11, 16, 0, 3))).toEqual({ time: "12:03 AM", date: "Wed, Dec 16" });
  });
});

describe("hostOf", () => {
  it("names the host, not port, path or query", () => {
    expect(hostOf("http://kiosk.local:8080/dashboard")).toBe("kiosk.local");
    expect(hostOf("http://10.0.0.5:8080/dashboard?x=1")).toBe("10.0.0.5");
  });
});

describe("nextView", () => {
  const down = status({ lastProbeOk: false, lastUpAt: 0, failStartedAt: 5_000, now: 15_000 });

  it("is down once the Pi has not answered for downAfterS", () => {
    expect(nextView(null, down, null)).toMatchObject({ kind: "down", since: 0 });
  });
  it("stays up just under the threshold", () => {
    expect(nextView(null, { ...down, now: 14_999 }, null).kind).toBe("up");
  });
  it("is boot when never reached past the threshold, starting before it", () => {
    const never = status({ everUp: false, lastUpAt: null, lastProbeOk: false, failStartedAt: 0, startedAt: 0 });
    expect(nextView(null, { ...never, now: 15_000 }, null)).toMatchObject({ kind: "boot", since: 0 });
    expect(nextView(null, { ...never, now: 1_000 }, null).kind).toBe("starting");
  });
  it("reloads fresh on recovery", () => {
    const prev = nextView(null, down, null);
    expect(nextView(prev, status({ lastUpAt: 20_000, now: 20_000 }), null)).toMatchObject({ kind: "up", reloadOnUp: true });
  });
  it("nextView keeps prev on null status", () => {
    const prev = nextView(null, down, null);
    expect(nextView(prev, null, null)).toEqual(prev);
    expect(nextView(null, null, null)).toEqual({ kind: "starting", since: null, blipSince: null, reloadOnUp: false });
  });
  // The shell server can crash-restart under a running Chromium (Requires=
  // doesn't pass an automatic restart on): /status then reads like a fresh
  // boot. The page knows better than the new server.
  it("keeps the down screen and its since when the shell server restarts mid-outage", () => {
    const prev: View = { kind: "down", since: 1_000, blipSince: null, reloadOnUp: false };
    const fresh = status({ everUp: false, lastProbeOk: null, lastUpAt: null, startedAt: 500_000 });
    expect(nextView(prev, { ...fresh, now: 505_000 }, null)).toEqual(prev);
    expect(nextView(prev, { ...fresh, now: 600_000 }, null)).toEqual(prev);
  });
  it("keeps the wall up through a shell restart until the threshold says otherwise", () => {
    const prev: View = { kind: "up", since: null, blipSince: null, reloadOnUp: false };
    const fresh = status({ everUp: false, lastProbeOk: null, lastUpAt: null, startedAt: 500_000 });
    expect(nextView(prev, { ...fresh, now: 505_000 }, null)).toEqual(prev);
    expect(nextView(prev, { ...fresh, now: 515_000 }, null)).toMatchObject({ kind: "boot", since: 500_000 });
  });
  it("tracks a blip below the threshold without showing the screen", () => {
    const v = nextView(null, status({ lastProbeOk: false, failStartedAt: 2_000, lastUpAt: 1_000, now: 3_000 }), null);
    expect(v).toMatchObject({ kind: "up", blipSince: 2_000, reloadOnUp: false });
  });
  it("reloads after a blip if a load started during it", () => {
    const prev: View = { kind: "up", since: null, blipSince: 2_000, reloadOnUp: false };
    expect(nextView(prev, status({ lastUpAt: 4_000, now: 4_000 }), 2_500).reloadOnUp).toBe(true);
  });
  it("does not reload after a blip with no load in flight", () => {
    const prev: View = { kind: "up", since: null, blipSince: 2_000, reloadOnUp: false };
    expect(nextView(prev, status({ lastUpAt: 4_000, now: 4_000 }), 1_000).reloadOnUp).toBe(false);
  });
  it("does not reload on an ordinary up after up", () => {
    const prev: View = { kind: "up", since: null, blipSince: null, reloadOnUp: false };
    expect(nextView(prev, status({ now: 9_000 }), 1_000).reloadOnUp).toBe(false);
  });
});

describe("copyFor", () => {
  const since = new Date(2026, 11, 15, 18, 42).getTime();
  const now = new Date(2026, 11, 15, 18, 56);

  it("down: exact approved copy", () => {
    expect(copyFor({ kind: "down", since, blipSince: null, reloadOnUp: false }, "kiosk.local", now)).toEqual({
      title: ["No link", "to kiosk"],
      since: "Down since 6:42 PM, 14 minutes",
      next: "Check the Pi at kiosk.local: power, then Wi‑Fi. The wall comes back on its own once it answers.",
      foot: "This screen is fine. It's the Pi it can't reach.",
    });
  });
  it("boot: the 'yet' copy", () => {
    const started = new Date(2026, 11, 15, 19, 1).getTime();
    expect(copyFor({ kind: "boot", since: started, blipSince: null, reloadOnUp: false }, "kiosk.local", now)).toEqual({
      title: ["No link", "to kiosk yet"],
      since: "Trying since this screen started at 7:01 PM",
      next: "Check the Pi at kiosk.local: power, then Wi‑Fi. The wall appears on its own once it answers.",
      foot: "This screen is fine. It's the Pi it can't reach.",
    });
  });
  it("no copy while up or starting", () => {
    expect(copyFor({ kind: "up", since: null, blipSince: null, reloadOnUp: false }, "kiosk.local", now)).toBeNull();
    expect(copyFor({ kind: "starting", since: null, blipSince: null, reloadOnUp: false }, "kiosk.local", now)).toBeNull();
  });
});

// Addendum: settling against burn-in (option C, card C2).
describe("settleFor", () => {
  const down: View = { kind: "down", since: 1_000_000, blipSince: null, reloadOnUp: false };
  const s = status({});

  it("stays full-screen until KIOSK_SETTLE_AFTER has passed since the view's since", () => {
    expect(settleFor(down, s, 1_000_000 + 600_000 - 1)).toBeNull();
    expect(settleFor(down, s, 1_000_000 + 600_000)).not.toBeNull();
  });

  it("settles the boot state from when the screen started", () => {
    const boot: View = { kind: "boot", since: 5_000, blipSince: null, reloadOnUp: false };
    expect(settleFor(boot, s, 5_000 + 599_999)).toBeNull();
    expect(settleFor(boot, s, 5_000 + 600_000)).not.toBeNull();
  });

  it("falls back to the default knobs when /status lacks them (older server)", () => {
    const old = { ...s } as Partial<Status>;
    delete old.settleAfterS; delete old.settledMoveS; delete old.settledLight;
    expect(settleFor(down, old as Status, 1_000_000 + 599_999)).toBeNull();
    const spot = settleFor(down, old as Status, 1_000_000 + 600_000)!;
    expect(Number.isFinite(spot.slot) && Number.isFinite(spot.fx) && Number.isFinite(spot.fy)).toBe(true);
  });

  it("never settles while up or starting", () => {
    expect(settleFor({ kind: "up", since: null, blipSince: null, reloadOnUp: false }, s, 1e12)).toBeNull();
    expect(settleFor({ kind: "starting", since: null, blipSince: null, reloadOnUp: false }, s, 1e12)).toBeNull();
  });

  it("changes spot on KIOSK_SETTLED_MOVE wall-clock boundaries", () => {
    const t = 1_800_000_000_000; // a minute boundary
    const a = settleFor(down, s, t)!;
    expect(settleFor(down, s, t + 59_999)).toEqual(a);
    expect(settleFor(down, s, t + 60_000)!.slot).toBe(a.slot + 1);
    const fast = status({ settledMoveS: 30 });
    expect(settleFor(down, fast, t + 30_000)!.slot).toBe(settleFor(down, fast, t)!.slot + 1);
  });

  it("jumps at least a third of the free area each time, and stays inside it", () => {
    const t0 = 1_800_000_000_000;
    let prev = settleFor(down, s, t0)!;
    for (let i = 1; i <= 200; i++) {
      const cur = settleFor(down, s, t0 + i * 60_000)!;
      for (const v of [cur.fx, cur.fy]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
      const far = Math.abs(cur.fx - prev.fx) >= 1 / 3 || Math.abs(cur.fy - prev.fy) >= 1 / 3;
      expect(far, `slot ${cur.slot} too close to ${prev.slot}`).toBe(true);
      prev = cur;
    }
  });

  it("does not repeat the same spots every lap", () => {
    const t0 = 1_800_000_000_000;
    const a = settleFor(down, s, t0)!;
    const b = settleFor(down, s, t0 + 8 * 60_000)!; // same cell, one lap later
    expect([a.fx, a.fy]).not.toEqual([b.fx, b.fy]);
  });
});

describe("settledCopyFor", () => {
  const now = new Date(2026, 11, 15, 20, 47);
  it("down: clock first, then how long", () => {
    const since = new Date(2026, 11, 15, 18, 42).getTime();
    expect(settledCopyFor({ kind: "down", since, blipSince: null, reloadOnUp: false }, "kiosk.local", now)).toEqual({
      time: "8:47 PM",
      date: "Tue, Dec 15",
      line: "No link to kiosk for 2 hours 5 minutes",
      next: "Check the Pi at kiosk.local.",
    });
  });
  it("boot: the 'yet' line", () => {
    const since = new Date(2026, 11, 15, 19, 11).getTime();
    const c = settledCopyFor({ kind: "boot", since, blipSince: null, reloadOnUp: false }, "kiosk.local", now)!;
    expect(c.line).toBe("No link to kiosk yet, trying since 7:11 PM");
    expect(c.next).toBe("Check the Pi at kiosk.local.");
  });
  it("nothing while up", () => {
    expect(settledCopyFor({ kind: "up", since: null, blipSince: null, reloadOnUp: false }, "kiosk.local", now)).toBeNull();
  });
});

describe("nextTickIn", () => {
  const t = 1_800_000_000_000; // a minute boundary
  it("waits for the next minute when moves are a minute apart", () => {
    expect(nextTickIn(t + 20_000, 60)).toBe(40_000);
  });
  it("wakes at the next move boundary when that comes first", () => {
    expect(nextTickIn(t + 20_000, 30)).toBe(10_000);
    expect(nextTickIn(t + 40_000, 30)).toBe(20_000);
  });
  it("never returns zero on a boundary", () => {
    expect(nextTickIn(t, 60)).toBe(60_000);
  });
});

describe("splitClock", () => {
  // The settled card sets the colon apart: tabular figures in Schibsted Grotesk
  // widen it, so "9:52 PM" read as "9 : 52 PM" at 7rem on the TV.
  it("splits at the colon", () => {
    expect(splitClock("9:52 PM")).toEqual(["9", ":", "52 PM"]);
    expect(splitClock("12:03 AM")).toEqual(["12", ":", "03 AM"]);
  });
});

describe("frame watch (#379)", () => {
  const STALE = 60_000;
  const MAX = 30 * MIN;

  it("never reloads a frame that has not beaten yet (an older backend)", () => {
    const w = frameLoaded(frameWatchStart(STALE), 0);
    expect(frameStale(w, 24 * 60 * MIN)).toBe(false);
  });

  it("goes stale only after waitMs without a beat", () => {
    const w = frameBeat(frameLoaded(frameWatchStart(STALE), 0), 10_000, STALE);
    expect(frameStale(w, 10_000 + STALE)).toBe(false);
    expect(frameStale(w, 10_000 + STALE + 1)).toBe(true);
  });

  it("each beat pushes the deadline out", () => {
    let w = frameBeat(frameWatchStart(STALE), 0, STALE);
    for (let t = 15_000; t <= 10 * MIN; t += 15_000) w = frameBeat(w, t, STALE);
    expect(frameStale(w, 10 * MIN + STALE)).toBe(false);
  });

  it("a fresh load gets the full wait before it is judged", () => {
    let w = frameBeat(frameWatchStart(STALE), 0, STALE);
    w = frameLoaded(w, 5 * MIN); // the link came back: reloaded long after the last beat
    expect(frameStale(w, 5 * MIN + STALE)).toBe(false);
    expect(frameStale(w, 5 * MIN + STALE + 1)).toBe(true);
  });

  it("a reload that doesn't help doubles the wait, up to the cap", () => {
    let w = frameBeat(frameWatchStart(STALE), 0, STALE);
    let t = STALE + 1;
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      expect(frameStale(w, t)).toBe(true);
      w = frameReloaded(frameLoaded(w, t), t, MAX);
      waits.push(w.waitMs);
      expect(frameStale(w, t + w.waitMs)).toBe(false);
      t += w.waitMs + 1;
    }
    expect(waits.slice(0, 5)).toEqual([2 * MIN, 4 * MIN, 8 * MIN, 16 * MIN, 30 * MIN]);
    expect(waits.at(-1)).toBe(MAX);
  });

  it("the next beat after a reload resets the wait", () => {
    let w = frameBeat(frameWatchStart(STALE), 0, STALE);
    w = frameReloaded(w, STALE + 1, MAX);
    w = frameReloaded(w, 4 * MIN, MAX);
    w = frameBeat(w, 4 * MIN + 20_000, STALE);
    expect(w.waitMs).toBe(STALE);
  });
});
