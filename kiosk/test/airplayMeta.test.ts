import { describe, it, expect } from "vitest";
import { MetaParser, TrackState, sniffImage } from "../src/backend/airplayMeta.js";

const hex = (s: string) => Buffer.from(s, "latin1").toString("hex");
function item(type: string, code: string, data?: Buffer | string): string {
  const buf = data === undefined ? null : Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  const head = `<item><type>${hex(type)}</type><code>${hex(code)}</code><length>${buf?.length ?? 0}</length>`;
  return buf ? `${head}\n<data encoding="base64">\n${buf.toString("base64")}</data></item>\n` : `${head}</item>\n`;
}
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

describe("MetaParser", () => {
  it("decodes items, even when they arrive split across reads", () => {
    const p = new MetaParser();
    const text = item("core", "minm", "Static Bloom") + item("ssnc", "pbeg");
    const out = [...p.push(text.slice(0, 40)), ...p.push(text.slice(40))];
    expect(out.map((i) => [i.type, i.code, i.data.toString()])).toEqual([["core", "minm", "Static Bloom"], ["ssnc", "pbeg", ""]]);
  });

  it("skips junk between items", () => {
    const p = new MetaParser();
    expect(p.push("garbage" + item("core", "asar", "Harbor Lights")).map((i) => i.data.toString())).toEqual(["Harbor Lights"]);
  });
});

describe("TrackState", () => {
  function feed(t: TrackState, s: string): boolean {
    let changed = false;
    for (const i of new MetaParser().push(s)) changed = t.apply(i) || changed;
    return changed;
  }

  it("commits a bundle's title, artist and album at its end", () => {
    const t = new TrackState();
    expect(feed(t, item("ssnc", "mdst") + item("core", "minm", "Static Bloom") + item("core", "asar", "Harbor Lights")
      + item("core", "asal", "Night Desk") + item("ssnc", "mden"))).toBe(true);
    expect(t.track()).toEqual({ title: "Static Bloom", artist: "Harbor Lights", album: "Night Desk", art: null });
  });

  it("takes cover art, numbering each picture so the wall refetches", () => {
    const t = new TrackState();
    feed(t, item("ssnc", "mdst") + item("core", "minm", "A") + item("ssnc", "mden") + item("ssnc", "PICT", JPEG));
    expect(t.track()?.art).toBe(1);
    expect(t.art()).toEqual({ bytes: JPEG, type: "image/jpeg" });
    expect(feed(t, item("ssnc", "PICT", JPEG))).toBe(false);   // the same cover again: no reload
    expect(t.track()?.art).toBe(1);
    feed(t, item("ssnc", "PICT", Buffer.alloc(0)));   // an empty picture = no art
    expect(t.track()?.art).toBeNull();
  });

  it("clears on play end, and a repeat of the same metadata isn't a change", () => {
    const t = new TrackState();
    const bundle = item("ssnc", "mdst") + item("core", "minm", "A") + item("ssnc", "mden");
    feed(t, bundle);
    expect(feed(t, bundle)).toBe(false);
    expect(feed(t, item("ssnc", "pend"))).toBe(true);
    expect(t.track()).toBeNull();
  });
});

it("sniffs jpeg and png, and refuses anything else", () => {
  expect(sniffImage(JPEG)).toBe("image/jpeg");
  expect(sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toBe("image/png");
  expect(sniffImage(Buffer.from("<svg>"))).toBeNull();
});
