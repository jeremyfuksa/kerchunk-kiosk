// The Sleeve: AirPlay's stage on the wall (picked 2026-12-02 from three mockups). While a phone
// plays, the map pauses and the wall shows the cover, the track, and one quiet line about the
// radio. Pure, like cbView/hfView: the key holds everything drawn, so the DOM changes only when
// the track (or the radio line's minute) does. Nothing on it moves on its own.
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
  return { key: JSON.stringify([title, artist, album, art]), title, artist, album, art, radio };
}

export function sleeveHtml(v: SleeveView): string {
  const cover = v.art
    ? `<img class="kc-sleeve__cover" src="${esc(v.art)}" alt="">`
    : `<div class="kc-sleeve__cover kc-sleeve__cover--none" aria-hidden="true">${icoDisc}</div>`;
  return `${cover}
    <div class="kc-sleeve__text">
      <div class="kc-sleeve__title">${esc(v.title)}</div>
      ${v.artist ? `<div class="kc-sleeve__artist">${esc(v.artist)}</div>` : ""}
      ${v.album ? `<div class="kc-sleeve__album">${esc(v.album)}</div>` : ""}
    </div>
    <div class="kc-sleeve__radio"><i aria-hidden="true">●</i> <span>${esc(v.radio)}</span></div>`;
}

/** The still wash behind the cover: two deep tones taken from the cover's own colours, the
 *  upper-left and lower-right halves of a small RGBA sample. Painted once per picture.
 *  Each half takes its strongest hue (12 buckets, weighted by how colourful each pixel is), not
 *  the plain mean: a busy, many-coloured cover averages to grey (seen live 2026-12-02). */
export function washFromPixels(px: Uint8ClampedArray, w: number, h: number): { a: string; b: string } {
  const half = (upper: boolean): string => {
    const sums = Array.from({ length: 12 }, () => ({ weight: 0, r: 0, g: 0, b: 0, n: 0 }));
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if ((x / w + y / h < 1) !== upper) continue;
      const o = (y * w + x) * 4;
      const pr = px[o]!, pg = px[o + 1]!, pb = px[o + 2]!;
      r += pr; g += pg; b += pb; n++;
      const chroma = (Math.max(pr, pg, pb) - Math.min(pr, pg, pb)) / 255;
      if (chroma === 0) continue;
      const s = sums[Math.floor(hsl(pr / 255, pg / 255, pb / 255)[0] / 30) % 12]!;
      s.weight += chroma; s.r += pr; s.g += pg; s.b += pb; s.n++;
    }
    if (!n) return "#15191f";
    const light = upper ? 0.24 : 0.17;
    const top = sums.reduce((m, s) => (s.weight > m.weight ? s : m));
    // A nearly grey cover has no hue worth taking: the mean keeps it grey.
    return top.weight < 0.5 ? deepen(r / n, g / n, b / n, light) : deepen(top.r / top.n, top.g / top.n, top.b / top.n, light);
  };
  return { a: half(true), b: half(false) };
}

/** Keeps the hue, caps the saturation, and sets the lightness: a wash, never a poster. */
function deepen(r: number, g: number, b: number, light: number): string {
  const [hue, sat] = hsl(r / 255, g / 255, b / 255);
  return `hsl(${Math.round(hue)} ${Math.round(Math.min(sat, 0.55) * 100)}% ${Math.round(light * 100)}%)`;
}

function hsl(r: number, g: number, b: number): [number, number] {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d === 0) return [0, 0];
  const l = (max + min) / 2;
  const s = d / (1 - Math.abs(2 * l - 1));
  const hue = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  return [(hue + 360) % 360, s];
}
