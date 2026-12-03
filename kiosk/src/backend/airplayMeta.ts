// shairport-sync's metadata pipe: what the phone is playing, for the wall's Sleeve.
//
// The pipe carries items like
//   <item><type>636f7265</type><code>6d696e6d</code><length>5</length>
//   <data encoding="base64">
//   SGVsbG8=</data></item>
// where type and code are four ASCII characters in hex. "core" items are the DAAP tags the phone
// sends (minm title, asar artist, asal album); "ssnc" items are shairport-sync's own (mdst/mden
// bracket a metadata bundle, PICT is cover art, pend is the end of play).

export interface MetaItem { type: string; code: string; data: Buffer; }

export interface AirplayTrack {
  title: string;
  artist: string;
  album: string;
  /** Cover art's number (GET /api/airplay/art), bumped for every picture; null = none. */
  art: number | null;
}

const ITEM = /<item><type>([0-9a-f]{8})<\/type><code>([0-9a-f]{8})<\/code><length>(\d+)<\/length>(?:\s*<data encoding="base64">\s*([A-Za-z0-9+/=\s]*?)<\/data>)?<\/item>/g;
// Past this, a buffer with no complete item is junk: drop all but the tail.
const MAX_BUFFER = 8 * 1024 * 1024;

const ascii = (h: string): string => Buffer.from(h, "hex").toString("latin1");

/** Splits the pipe's text into items, keeping any partial item for the next read. */
export class MetaParser {
  private buf = "";

  push(chunk: string): MetaItem[] {
    this.buf += chunk;
    const out: MetaItem[] = [];
    let end = 0;
    ITEM.lastIndex = 0;
    for (let m = ITEM.exec(this.buf); m; m = ITEM.exec(this.buf)) {
      out.push({ type: ascii(m[1]!), code: ascii(m[2]!), data: Buffer.from((m[4] ?? "").replace(/\s+/g, ""), "base64") });
      end = ITEM.lastIndex;
    }
    this.buf = this.buf.slice(end);
    // Keep only from the last item start: anything before it can never complete.
    const start = this.buf.lastIndexOf("<item>");
    this.buf = start < 0 ? "" : this.buf.slice(start);
    if (this.buf.length > MAX_BUFFER) this.buf = "";
    return out;
  }
}

export function sniffImage(b: Buffer): "image/jpeg" | "image/png" | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 4 && b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "image/png";
  return null;
}

/** What's playing, folded from the items. apply() says whether the wall needs to know. */
export class TrackState {
  private current: AirplayTrack | null = null;
  private pending: { title: string; artist: string; album: string } | null = null;
  private picture: { bytes: Buffer; type: "image/jpeg" | "image/png" } | null = null;
  private artRev = 0;

  track(): AirplayTrack | null { return this.current; }
  art(): { bytes: Buffer; type: string } | null { return this.picture; }

  clear(): boolean {
    const had = this.current !== null;
    this.current = null;
    this.pending = null;
    this.picture = null;
    return had;
  }

  apply(i: MetaItem): boolean {
    const key = `${i.type}/${i.code}`;
    const text = (): string => i.data.toString("utf8").trim();
    switch (key) {
      case "ssnc/mdst": this.pending = { title: "", artist: "", album: "" }; return false;
      case "core/minm": if (this.pending) this.pending.title = text(); return false;
      case "core/asar": if (this.pending) this.pending.artist = text(); return false;
      case "core/asal": if (this.pending) this.pending.album = text(); return false;
      case "ssnc/mden": {
        if (!this.pending) return false;
        const next = { ...this.pending, art: this.current?.art ?? null };
        this.pending = null;
        if (this.current && next.title === this.current.title && next.artist === this.current.artist && next.album === this.current.album) return false;
        this.current = next;
        return true;
      }
      case "ssnc/PICT": {
        const type = sniffImage(i.data);
        // Phones resend the same cover (seen live: 27 pictures in one session); a repeat would
        // only make the wall reload it.
        if (type && this.picture && this.current?.art != null && this.picture.bytes.equals(i.data)) return false;
        this.picture = type ? { bytes: i.data, type } : null;
        const art = type ? ++this.artRev : null;
        this.current = { ...(this.current ?? { title: "", artist: "", album: "" }), art };
        return true;
      }
      case "ssnc/pend": return this.clear();
      default: return false;
    }
  }
}
