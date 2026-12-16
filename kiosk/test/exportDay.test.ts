// The home-view day exporter (#384): day bounds and the export shape.
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { dayBounds, exportDay, listDays, localDay, FORMAT } from "../scripts/export-day.mjs";

const TZ = "America/Chicago";
const H = 3_600_000;

describe("day bounds", () => {
  it("an ordinary day is 24 h from local midnight (CST = UTC-6)", () => {
    const { start, end } = dayBounds("2026-12-15", TZ);
    expect(new Date(start).toISOString()).toBe("2026-12-15T06:00:00.000Z");
    expect(end - start).toBe(24 * H);
  });
  it("spring forward is 23 h, fall back is 25 h", () => {
    const spring = dayBounds("2026-03-08", TZ);
    expect(spring.end - spring.start).toBe(23 * H);
    const fall = dayBounds("2026-11-01", TZ);
    expect(new Date(fall.start).toISOString()).toBe("2026-11-01T05:00:00.000Z");
    expect(fall.end - fall.start).toBe(25 * H);
  });
  it("localDay agrees with the bounds at both edges", () => {
    const { start, end } = dayBounds("2026-12-15", TZ);
    expect(localDay(start, TZ)).toBe("2026-12-15");
    expect(localDay(end - 1, TZ)).toBe("2026-12-15");
    expect(localDay(end, TZ)).toBe("2026-12-16");
  });
  it("rejects a malformed day", () => {
    expect(() => dayBounds("12/15/2026", TZ)).toThrow();
  });
});

function fixture() {
  const h = new DatabaseSync(":memory:");
  h.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
    freq INTEGER NOT NULL, alphaTag TEXT NOT NULL, mode TEXT, band TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]',
    lat REAL, lon REAL, durationMs INTEGER, transcript TEXT, rfDb REAL)`);
  const { start, end } = dayBounds("2026-12-15", TZ);
  const ins = h.prepare(`INSERT INTO events (ts, kind, freq, alphaTag, mode, band, tags, lat, lon, durationMs, rfDb) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run(start - 1, "active", 1, "Yesterday", "nfm", "uhf", "[]", null, null, 100, null);
  ins.run(start + 2 * H, "active", 463350000, "St Luke's", "nfm", "uhf", '["public-safety"]', 39.2, -94.6, 3000, 22.5);
  ins.run(start + H, "alert", 162550000, "WEEKLY TEST", null, "vhf", '["same"]', null, null, null, null);
  ins.run(start + 3 * H, "active", 2, "Bad tags", "nfm", "uhf", "not json", null, null, null, null);
  ins.run(end, "active", 3, "Tomorrow", "nfm", "uhf", "[]", null, null, null, null);
  const r = new DatabaseSync(":memory:");
  r.exec(`CREATE TABLE reception (id INTEGER PRIMARY KEY, first_ts INTEGER, last_ts INTEGER, freq_hz INTEGER, band TEXT);
          CREATE TABLE window_visit (id INTEGER PRIMARY KEY, started_ts INTEGER, ended_ts INTEGER, center_hz INTEGER, band TEXT, surveys INTEGER, playable INTEGER);`);
  r.prepare(`INSERT INTO reception (first_ts, last_ts, freq_hz, band) VALUES (?,?,?,?)`).run(start - H, start + 1, 9_420_000, "31m"); // overlaps midnight
  r.prepare(`INSERT INTO reception (first_ts, last_ts, freq_hz, band) VALUES (?,?,?,?)`).run(start - 2 * H, start - H, 6_000_000, "49m"); // before
  r.prepare(`INSERT INTO window_visit (started_ts, ended_ts, center_hz, band, surveys, playable) VALUES (?,?,?,?,?,?)`).run(start + H, start + H + 60_000, 9_500_000, "31m", 3, 1);
  return { h, r, start };
}

describe("exportDay", () => {
  it("keeps only the day's events, time-ordered, with t from local midnight", () => {
    const { h, r, start } = fixture();
    const doc = exportDay(h, r, "2026-12-15", TZ);
    expect(doc.format).toBe(FORMAT);
    expect(doc.events.map((e) => e.alphaTag)).toEqual(["WEEKLY TEST", "St Luke's", "Bad tags"]);
    expect(doc.events[0]!.t).toBe(H);
    expect(doc.events[1]).toMatchObject({ ts: start + 2 * H, tags: ["public-safety"], lat: 39.2, rfDb: 22.5, durationMs: 3000 });
    expect(doc.events[2]!.tags).toEqual([]); // unparseable tags become []
    expect(doc.caveats.length).toBeGreaterThan(0);
  });
  it("includes HF receptions that overlap the day, and the day's windows", () => {
    const { h, r } = fixture();
    const doc = exportDay(h, r, "2026-12-15", TZ);
    expect(doc.hf.receptions.map((x: { band: string }) => x.band)).toEqual(["31m"]);
    expect(doc.counts).toEqual({ events: 3, withRfDb: 1, withLocation: 1, hfReceptions: 1, hfWindows: 1 });
  });
  it("works without a reception database", () => {
    const { h } = fixture();
    expect(exportDay(h, null, "2026-12-15", TZ).hf).toEqual({ receptions: [], windows: [] });
  });
});

describe("listDays", () => {
  it("counts events, channels, alerts and first sightings per local day", () => {
    const { h } = fixture();
    const days = listDays(h, TZ);
    expect(days.map((d) => d.day)).toEqual(["2026-12-14", "2026-12-15", "2026-12-16"]);
    expect(days[1]).toMatchObject({ events: 3, channels: 3, alerts: 1, newChannels: 3 });
  });
});
