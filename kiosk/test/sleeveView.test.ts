import { describe, it, expect } from "vitest";
import {
  advanceSleeve, heardAgo, SLEEVE_CLOCK_START, SLEEVE_DEFAULTS, sleeveCoverHtml, sleeveCreditHtml, sleeveFrameHtml, sleeveOn,
  sleevePhase, sleeveTextHtml, sleeveView, washFromPixels, type SleeveClock,
} from "../src/frontend/dashboard/sleeveView.js";
import { configSchema, defaultConfig } from "../src/backend/config/schema.js";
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

  it("pauses the map like the other stages (the full Sleeve only)", () => {
    expect(mapShouldRun(false, false, true)).toBe(false);
    expect(mapShouldRun(false, false, false)).toBe(true);
  });

  it("shows the track, the cover, and what the radio last heard", () => {
    const v = sleeveView({ airplay: { playing: true, blocked: false, track }, lastHeard: { alphaTag: "Liberty Fire", ts: NOW - 125_000 }, now: NOW });
    expect(v).toMatchObject({ title: "Static Bloom", artist: "Harbor Lights", album: "Night Desk", art: "/api/airplay/art?n=3" });
    expect(v.radio).toBe("Scanner listening quietly · last heard Liberty Fire, 2 m ago");
    expect(sleeveCoverHtml(v.art)).toContain('src="/api/airplay/art?n=3"');
    expect(sleeveTextHtml(v)).toContain("Harbor Lights");
    expect(sleeveTextHtml(v)).toContain("Night Desk");
    const credit = sleeveCreditHtml(v);
    expect(credit).toContain("Static Bloom");
    expect(credit).toContain("Harbor Lights");
    expect(credit).not.toContain("Night Desk");   // the album stays on the full Sleeve
  });

  it("falls back to a plain tile and a plain title when the phone sends nothing", () => {
    const v = sleeveView({ airplay: { playing: true, blocked: false, track: null }, lastHeard: null, now: NOW });
    expect(v.title).toBe("Playing over AirPlay");
    expect(v.art).toBeNull();
    expect(sleeveCoverHtml(v.art)).toContain("kc-sleeve__none");
    expect(sleeveTextHtml(v)).not.toContain("kc-sleeve__artist");
    expect(sleeveCreditHtml(v)).not.toContain("kc-sleeve__ca");
  });

  it("escapes what the phone sends", () => {
    const v = sleeveView({ airplay: { playing: true, blocked: false, track: { ...track, title: "<b>x</b>" } }, lastHeard: null, now: NOW });
    expect(sleeveTextHtml(v)).not.toContain("<b>");
    expect(sleeveCreditHtml(v)).not.toContain("<b>");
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

describe("the Sleeve shrinking to a credit (#391)", () => {
  const FULL = 5_000;
  const on = (c: SleeveClock, key: string, now: number) => advanceSleeve(c, true, key, now, FULL);

  it("a track that starts while the page is up gets the full Sleeve, then the credit", () => {
    let c = advanceSleeve(SLEEVE_CLOCK_START, false, "", NOW, FULL);   // page up, nothing playing
    c = on(c, "a", NOW);
    expect(sleevePhase(c, true, NOW)).toBe("full");
    expect(sleevePhase(c, true, NOW + FULL - 1)).toBe("full");
    expect(sleevePhase(c, true, NOW + FULL)).toBe("credit");
  });

  it("a new track goes back to the full Sleeve; the same track never does", () => {
    let c = on(advanceSleeve(SLEEVE_CLOCK_START, false, "", NOW, FULL), "a", NOW);
    c = on(c, "a", NOW + 60_000);
    expect(sleevePhase(c, true, NOW + 60_000)).toBe("credit");
    c = on(c, "b", NOW + 90_000);
    expect(sleevePhase(c, true, NOW + 90_000)).toBe("full");
    expect(sleevePhase(c, true, NOW + 90_000 + FULL)).toBe("credit");
  });

  it("a page that loads mid-song goes straight to the credit", () => {
    const c = on(SLEEVE_CLOCK_START, "a", NOW);
    expect(sleevePhase(c, true, NOW)).toBe("credit");
  });

  it("0 goes straight to the credit", () => {
    const c = advanceSleeve(advanceSleeve(SLEEVE_CLOCK_START, false, "", NOW, 0), true, "a", NOW, 0);
    expect(sleevePhase(c, true, NOW)).toBe("credit");
  });

  it("stopping clears it, and playing again announces the track again", () => {
    let c = on(advanceSleeve(SLEEVE_CLOCK_START, false, "", NOW, FULL), "a", NOW);
    c = advanceSleeve(c, false, "", NOW + 10_000, FULL);
    expect(sleevePhase(c, false, NOW + 10_000)).toBe("off");
    c = on(c, "a", NOW + 20_000);
    expect(sleevePhase(c, true, NOW + 20_000)).toBe("full");
  });

  it("weather taking the speaker takes the Sleeve and the credit off", () => {
    const c = on(advanceSleeve(SLEEVE_CLOCK_START, false, "", NOW, FULL), "a", NOW);
    expect(sleevePhase(c, sleeveOn({ playing: true, blocked: true }), NOW)).toBe("off");
  });

  it("cover art arriving after the title is not a new track", () => {
    const a = sleeveView({ airplay: { playing: true, blocked: false, track: { ...track, art: null } }, lastHeard: null, now: NOW });
    const b = sleeveView({ airplay: { playing: true, blocked: false, track }, lastHeard: null, now: NOW });
    expect(a.announce).toBe(b.announce);
    expect(a.key).not.toBe(b.key);   // the cover still changes
  });

  it("the map keeps running under the credit", () => {
    const c = on(SLEEVE_CLOCK_START, "a", NOW);
    expect(mapShouldRun(false, false, sleevePhase(c, true, NOW) === "full")).toBe(true);
  });

  it("mounts one cover, shared by the full Sleeve and the credit", () => {
    expect(sleeveFrameHtml().match(/kc-sleeve__cover/g)).toHaveLength(1);
  });

  it("display.sleeve.fullMs defaults to 5 s, allows 0, and caps at 2 minutes", () => {
    const base = () => ({ ...defaultConfig(), display: { weatherLat: 39.1, weatherLon: -94.58 } });
    expect(configSchema.parse(base()).display!.sleeve.fullMs).toBe(SLEEVE_DEFAULTS.fullMs);
    expect(configSchema.parse({ ...base(), display: { ...base().display, sleeve: { fullMs: 0 } } }).display!.sleeve.fullMs).toBe(0);
    expect(() => configSchema.parse({ ...base(), display: { ...base().display, sleeve: { fullMs: 200_000 } } })).toThrow();
  });
});
