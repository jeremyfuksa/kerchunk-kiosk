import { describe, it, expect } from "vitest";
import { heardAgo, sleeveHtml, sleeveOn, sleeveView, washFromPixels } from "../src/frontend/dashboard/sleeveView.js";
import { mapShouldRun } from "../src/frontend/dashboard/hfView.js";

const NOW = 1_800_000_000_000;
const track = { title: "Static Bloom", artist: "Harbor Lights", album: "Night Desk", art: 3 };

describe("the Sleeve", () => {
  it("is up only while a phone plays and weather hasn't taken the speaker", () => {
    expect(sleeveOn(null)).toBe(false);
    expect(sleeveOn({ playing: false, blocked: false })).toBe(false);
    expect(sleeveOn({ playing: true, blocked: true })).toBe(false);
    expect(sleeveOn({ playing: true, blocked: false })).toBe(true);
  });

  it("pauses the map like the other stages", () => {
    expect(mapShouldRun(false, false, true)).toBe(false);
    expect(mapShouldRun(false, false, false)).toBe(true);
  });

  it("shows the track, the cover, and what the radio last heard", () => {
    const v = sleeveView({ airplay: { playing: true, blocked: false, track }, lastHeard: { alphaTag: "Liberty Fire", ts: NOW - 125_000 }, now: NOW });
    expect(v).toMatchObject({ title: "Static Bloom", artist: "Harbor Lights", album: "Night Desk", art: "/api/airplay/art?n=3" });
    expect(v.radio).toBe("Scanner listening quietly · last heard Liberty Fire, 2 m ago");
    const html = sleeveHtml(v);
    expect(html).toContain('src="/api/airplay/art?n=3"');
    expect(html).toContain("Harbor Lights");
  });

  it("falls back to a plain tile and a plain title when the phone sends nothing", () => {
    const v = sleeveView({ airplay: { playing: true, blocked: false, track: null }, lastHeard: null, now: NOW });
    expect(v.title).toBe("Playing over AirPlay");
    expect(v.art).toBeNull();
    const html = sleeveHtml(v);
    expect(html).toContain("kc-sleeve__cover--none");
    expect(html).not.toContain("kc-sleeve__artist");
  });

  it("escapes what the phone sends", () => {
    const v = sleeveView({ airplay: { playing: true, blocked: false, track: { ...track, title: "<b>x</b>" } }, lastHeard: null, now: NOW });
    expect(sleeveHtml(v)).not.toContain("<b>");
  });

  it("redraws only when something drawn changes", () => {
    const a = sleeveView({ airplay: { playing: true, blocked: false, track }, lastHeard: null, now: NOW });
    const b = sleeveView({ airplay: { playing: true, blocked: false, track }, lastHeard: { alphaTag: "Liberty Fire", ts: NOW }, now: NOW + 5_000 });
    expect(a.key).toBe(b.key);   // the radio line is patched in place, never a rebuild
    expect(sleeveView({ airplay: { playing: true, blocked: false, track: { ...track, art: 4 } }, lastHeard: null, now: NOW }).key).not.toBe(a.key);
  });

  it("says how long ago in the wall's short form", () => {
    expect(heardAgo(NOW - 10_000, NOW)).toBe("just now");
    expect(heardAgo(NOW - 59 * 60_000, NOW)).toBe("59 m ago");
    expect(heardAgo(NOW - 3 * 3_600_000, NOW)).toBe("3 h ago");
  });

  it("washes between the cover's two strongest colours", () => {
    // blue, blue, red, grey: blue first, red second.
    const px = new Uint8ClampedArray([40, 120, 220, 255, 40, 120, 220, 255, 220, 40, 40, 255, 128, 128, 128, 255]);
    const w = washFromPixels(px, 4, 1);
    expect(w.a).toMatch(/^hsl\(21\d 60% 30%\)$/);
    expect(w.b).toBe("hsl(0 60% 20%)");
  });

  it("shows a one-colour cover in two depths, and keeps a grey cover grey", () => {
    const blue = new Uint8ClampedArray([40, 120, 220, 255, 40, 120, 220, 255]);
    expect(washFromPixels(blue, 2, 1).b).toMatch(/^hsl\(21\d 60% 13%\)$/);
    const grey = new Uint8ClampedArray([100, 100, 100, 255, 140, 140, 140, 255]);
    expect(washFromPixels(grey, 2, 1)).toEqual({ a: "hsl(0 0% 26%)", b: "hsl(0 0% 15%)" });
  });
});
