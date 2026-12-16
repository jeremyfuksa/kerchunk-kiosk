// The Sleeve: AirPlay's stage on the wall (picked 2026-12-02 from three mockups). A new track
// shows the full Sleeve for `display.sleeve.fullMs`, map paused: the cover, the track, and one quiet
// line about the radio. Then it shrinks to a small credit in the bottom-right corner (#391, picked
// 2026-12-16 on the TV) and whatever stage is underneath runs. Pure, like cbView/hfView: the key
// holds everything drawn, so the DOM changes only when the track (or the radio line's minute)
// does. Nothing on it moves on its own; the cover moves once, between its two spots.
import { esc } from "../lib/format.js";
import type { AirplayDto } from "../lib/api.js";
import icoDisc from "lucide-static/icons/disc-3.svg?raw";

export interface SleeveInput {
  airplay: AirplayDto | null;
  /** The newest row in the activity log (the scanner keeps listening while the phone plays). */
  lastHeard: { alphaTag: string; ts: number } | null;
  now: number;
}

export interface SleeveView {
  /** Changes only with the track or the cover (a rebuild). */
  key: string;
  /** The track alone, without the cover: a new one is announced with the full Sleeve. Art that
   *  arrives after its track's title is not a new track. */
  announce: string;
  title: string;
  artist: string;
  album: string;
  /** Cover art URL; null = the plain tile. */
  art: string | null;
  radio: string;
}

/** Weather blocks AirPlay outright, so a playing receiver is never in the way of an alert. */
export function sleeveOn(a: AirplayDto | null): boolean {
  return !!a && a.playing && !a.blocked;
}

export function heardAgo(ts: number, now: number): string {
  const min = Math.floor((now - ts) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} m ago`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h ago` : "over a day ago";
}

export function sleeveView(i: SleeveInput): SleeveView {
  const t = i.airplay?.track ?? null;
  const title = t?.title || "Playing over AirPlay";
  const artist = t?.artist ?? "";
  const album = t?.album ?? "";
  const art = t?.art != null ? `/api/airplay/art?n=${t.art}` : null;
  const radio = i.lastHeard
    ? `Scanner listening quietly · last heard ${i.lastHeard.alphaTag || "a signal"}, ${heardAgo(i.lastHeard.ts, i.now)}`
    : "Scanner listening quietly";
  // The radio line changes every minute and is patched in place, so it stays out of the key:
  // a rebuild would reload the cover.
  return { key: JSON.stringify([title, artist, album, art]), announce: JSON.stringify([title, artist, album]), title, artist, album, art, radio };
}

export const SLEEVE_DEFAULTS = { fullMs: 5_000 };

export type SleevePhase = "off" | "full" | "credit";

/** Which track the wall last announced, and until when the full Sleeve shows.
 *  `key` undefined: this page hasn't seen AirPlay's state yet. "" = nothing playing. */
export interface SleeveClock { key: string | undefined; fullUntil: number }
export const SLEEVE_CLOCK_START: SleeveClock = { key: undefined, fullUntil: 0 };

/** A new track (or playback starting) gets the full Sleeve for `fullMs`. A page that loads
 *  mid-song goes straight to the credit: the song isn't new to the room. */
export function advanceSleeve(c: SleeveClock, on: boolean, announce: string, now: number, fullMs: number): SleeveClock {
  if (!on) return c.key === "" ? c : { key: "", fullUntil: 0 };
  if (announce === c.key) return c;
  if (c.key === undefined) return { key: announce, fullUntil: 0 };
  return { key: announce, fullUntil: now + fullMs };
}

export function sleevePhase(c: SleeveClock, on: boolean, now: number): SleevePhase {
  if (!on) return "off";
  return now < c.fullUntil ? "full" : "credit";
}

/** Mounted once while AirPlay plays. The cover is one element that moves between the full
 *  Sleeve and the credit; its picture is swapped in place, so a new track never empties it. */
export function sleeveFrameHtml(): string {
  return `<div class="kc-sleeve__wash"></div>
    <div class="kc-sleeve__text"></div>
    <div class="kc-sleeve__radio"><i aria-hidden="true">●</i> <span></span></div>
    <div class="kc-sleeve__credit"></div>
    <div class="kc-sleeve__cover"></div>`;
}

/** What goes inside the cover: the picture, or the plain tile when the phone sends none. */
export function sleeveCoverHtml(art: string | null): string {
  return art
    ? `<img src="${esc(art)}" alt="">`
    : `<div class="kc-sleeve__none" aria-hidden="true">${icoDisc}</div>`;
}

export function sleeveTextHtml(v: SleeveView): string {
  return `<div class="kc-sleeve__title">${esc(v.title)}</div>
      ${v.artist ? `<div class="kc-sleeve__artist">${esc(v.artist)}</div>` : ""}
      ${v.album ? `<div class="kc-sleeve__album">${esc(v.album)}</div>` : ""}`;
}

/** The credit: title and artist only. The album stays on the full Sleeve. */
export function sleeveCreditHtml(v: SleeveView): string {
  return `<div class="kc-sleeve__ct">${esc(v.title)}</div>
      ${v.artist ? `<div class="kc-sleeve__ca"><i aria-hidden="true">●</i>${esc(v.artist)}</div>` : ""}`;
}

/** The still wash behind the cover: a gradient between the cover's two strongest colours,
 *  painted once per picture from a small RGBA sample. Averaging pixels turned busy covers grey
 *  (seen live 2026-12-02), so colours are picked instead: hues go in 12 buckets weighted by how
 *  colourful each pixel is; a is the heaviest bucket, b the heaviest at least 60 degrees from
 *  it (or a deeper a when the cover has one colour). A grey cover stays grey. */
export function washFromPixels(px: Uint8ClampedArray, w: number, h: number): { a: string; b: string } {
  const buckets = Array.from({ length: 12 }, (_, i) => ({ i, weight: 0, r: 0, g: 0, b: 0, n: 0 }));
  let r = 0, g = 0, b = 0, n = 0;
  for (let o = 0; o < w * h * 4; o += 4) {
    const pr = px[o]!, pg = px[o + 1]!, pb = px[o + 2]!;
    r += pr; g += pg; b += pb; n++;
    const chroma = (Math.max(pr, pg, pb) - Math.min(pr, pg, pb)) / 255;
    if (chroma < 0.08) continue;
    const k = buckets[Math.floor(hsl(pr / 255, pg / 255, pb / 255)[0] / 30) % 12]!;
    k.weight += chroma; k.r += pr; k.g += pg; k.b += pb; k.n++;
  }
  if (!n) return { a: "#15191f", b: "#15191f" };
  const ranked = [...buckets].sort((x, y) => y.weight - x.weight);
  const first = ranked[0]!;
  // A nearly grey cover has no colour worth taking: keep it grey.
  if (first.weight < 0.5) return { a: tone(r / n, g / n, b / n, 0.26, 0), b: tone(r / n, g / n, b / n, 0.15, 0) };
  const apart = (k: { i: number }): boolean => Math.min(Math.abs(k.i - first.i), 12 - Math.abs(k.i - first.i)) >= 2;
  const second = ranked.find((k) => apart(k) && k.weight >= first.weight * 0.2);
  const a = tone(first.r / first.n, first.g / first.n, first.b / first.n, 0.3, 0.35);
  const bb = second
    ? tone(second.r / second.n, second.g / second.n, second.b / second.n, 0.2, 0.35)
    : tone(first.r / first.n, first.g / first.n, first.b / first.n, 0.13, 0.35);
  return { a, b: bb };
}

/** Keeps the hue, holds the saturation between a floor (so the colour shows) and 60% (a wash,
 *  never a poster), and sets the lightness. */
function tone(r: number, g: number, b: number, light: number, minSat: number): string {
  const [hue, sat] = hsl(r / 255, g / 255, b / 255);
  const s = minSat === 0 ? Math.min(sat, 0.6) : Math.max(minSat, Math.min(sat, 0.6));
  return `hsl(${Math.round(hue)} ${Math.round(s * 100)}% ${Math.round(light * 100)}%)`;
}

function hsl(r: number, g: number, b: number): [number, number] {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d === 0) return [0, 0];
  const l = (max + min) / 2;
  const s = d / (1 - Math.abs(2 * l - 1));
  const hue = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  return [(hue + 360) % 360, s];
}
