#!/usr/bin/env node
// Export one recorded day as a single JSON file of time-ordered events, so
// home-view prototypes (#388) can replay real days without SQLite (#384).
//
// Read COPIES of the databases, taken with SQLite's backup call (the backend
// may be writing the live ones):
//   sudo sqlite3 /var/lib/kerchunk-kiosk/history.db ".backup '/path/history.db'"
//
//   node scripts/export-day.mjs --history H.db --reception R.db --list
//   node scripts/export-day.mjs --history H.db --reception R.db --day 2026-12-09 --out day.json
//
// Options: --tz (default America/Chicago) sets where a day starts and ends.
// Recorded data never goes in the repo: it is public. Write --out elsewhere.
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

export const FORMAT = "kerchunk-day/1";

export const CAVEATS = [
  "Recorded before #385/#386: the scanner held on audible channels and gave busy groups longer looks, so busy things look busier than they are.",
  "Silent channels' durations are cut to about one look at each hop. Lean on rarity and strength, not length or timing.",
  "Short calls between looks are missed.",
  "Good enough to choose a look; not good enough to tune the latch.",
  "Strength (rfDb) is missing on many events (about 60% across Nov-Dec 2026); see counts.withRfDb. Every event has a duration; nearly all have a location.",
];

/** Offset of `tz` from UTC at instant `ms`, in ms (CST = -6 h). */
export function tzOffsetMs(ms, tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** UTC ms of local midnight starting `day` (YYYY-MM-DD) in `tz`. Exact across DST changes. */
export function localMidnight(day, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new Error(`--day must be YYYY-MM-DD, got ${day}`);
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  let t = wall - tzOffsetMs(wall, tz);
  t = wall - tzOffsetMs(t, tz); // second pass lands on the right side of a DST change
  return t;
}

/** [start, end) of `day` in `tz`. A DST day is 23 or 25 hours long. */
export function dayBounds(day, tz) {
  const start = localMidnight(day, tz);
  const [y, mo, d] = day.split("-").map(Number);
  const next = new Date(Date.UTC(y, mo - 1, d + 1)).toISOString().slice(0, 10);
  return { start, end: localMidnight(next, tz) };
}

/** Local YYYY-MM-DD of instant `ms` in `tz`. */
export function localDay(ms, tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

function parseTags(raw) {
  try { const t = JSON.parse(raw); return Array.isArray(t) ? t : []; } catch { return []; }
}

/** Build the export for one day from open databases. Pure apart from the reads. */
export function exportDay(history, reception, day, tz) {
  const { start, end } = dayBounds(day, tz);
  const rows = history.prepare(
    `SELECT ts, kind, freq, alphaTag, mode, band, tags, lat, lon, durationMs, rfDb
       FROM events WHERE ts >= ? AND ts < ? ORDER BY ts, id`,
  ).all(start, end);
  const events = rows.map((r) => ({
    ts: r.ts, t: r.ts - start, kind: r.kind, freq: r.freq, alphaTag: r.alphaTag,
    mode: r.mode ?? null, band: r.band, tags: parseTags(r.tags),
    lat: r.lat ?? null, lon: r.lon ?? null, durationMs: r.durationMs ?? null, rfDb: r.rfDb ?? null,
  }));
  let hf = { receptions: [], windows: [] };
  if (reception) {
    hf = {
      // A reception spans first..last heard; keep any that overlap the day.
      receptions: reception.prepare(
        `SELECT * FROM reception WHERE first_ts < ? AND last_ts >= ? ORDER BY first_ts`,
      ).all(end, start),
      windows: reception.prepare(
        `SELECT * FROM window_visit WHERE started_ts >= ? AND started_ts < ? ORDER BY started_ts`,
      ).all(start, end),
    };
  }
  return {
    format: FORMAT, day, tz, startTs: start, endTs: end,
    caveats: CAVEATS,
    counts: {
      events: events.length,
      withRfDb: events.filter((e) => e.rfDb !== null).length,
      withLocation: events.filter((e) => e.lat !== null && e.lon !== null).length,
      hfReceptions: hf.receptions.length, hfWindows: hf.windows.length,
    },
    events, hf,
  };
}

/** One line per recorded day, to help choose an ordinary one and a strange one. */
export function listDays(history, tz) {
  const rows = history.prepare(`SELECT ts, freq, alphaTag, kind FROM events ORDER BY ts`).all();
  const days = new Map();
  const seen = new Set();
  for (const r of rows) {
    const day = localDay(r.ts, tz);
    let d = days.get(day);
    if (!d) days.set(day, d = { day, events: 0, alerts: 0, freqs: new Map(), firstSeen: 0 });
    d.events++;
    if (r.kind === "alert") d.alerts++;
    const f = d.freqs.get(r.freq) ?? { alphaTag: r.alphaTag, n: 0 };
    f.n++; d.freqs.set(r.freq, f);
    if (!seen.has(r.freq)) { seen.add(r.freq); d.firstSeen++; }
  }
  return [...days.values()].map((d) => {
    const top = [...d.freqs.values()].sort((a, b) => b.n - a.n)[0];
    return {
      day: d.day, events: d.events, channels: d.freqs.size, alerts: d.alerts,
      // The first recorded day counts every channel as new; read it as a baseline.
      newChannels: d.firstSeen,
      top: top ? `${top.alphaTag} (${Math.round((100 * top.n) / d.events)}%)` : "",
    };
  });
}

function main() {
  const { values } = parseArgs({
    options: {
      history: { type: "string" }, reception: { type: "string" },
      day: { type: "string" }, out: { type: "string" },
      tz: { type: "string", default: "America/Chicago" }, list: { type: "boolean", default: false },
    },
  });
  if (!values.history) { console.error("need --history (a backup copy, not the live file)"); process.exit(2); }
  const history = new DatabaseSync(values.history, { readOnly: true });
  const reception = values.reception ? new DatabaseSync(values.reception, { readOnly: true }) : null;
  if (values.list) {
    console.table(listDays(history, values.tz));
    return;
  }
  if (!values.day || !values.out) { console.error("need --day YYYY-MM-DD and --out FILE (or --list)"); process.exit(2); }
  const doc = exportDay(history, reception, values.day, values.tz);
  writeFileSync(values.out, JSON.stringify(doc));
  console.log(`${values.day}: ${doc.counts.events} events, ${doc.counts.hfReceptions} HF receptions, ${doc.counts.hfWindows} HF windows -> ${values.out}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
