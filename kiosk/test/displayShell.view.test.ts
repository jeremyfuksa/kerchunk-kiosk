// Link-down screen view logic (display-only client).
// Spec: docs/superpowers/specs/2026-12-15-link-down-screen-design.md
import { describe, expect, it } from "vitest";
import { copyFor, formatClock, formatDuration, hostOf, nextView } from "../scripts/display-client/shell/view.js";
import type { Status, View } from "../scripts/display-client/shell/view.js";

const MIN = 60_000;

function status(over: Partial<Status>): Status {
  return {
    lastProbeOk: true, everUp: true, lastUpAt: 0, startedAt: 0, failStartedAt: null,
    downAfterS: 15, probeIntervalS: 5, kioskUrl: "http://kiosk.local:8080/dashboard", now: 0,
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
