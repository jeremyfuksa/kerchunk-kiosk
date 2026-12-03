#!/usr/bin/env node
// Stage weather on the wall: build a synthetic reflectivity grid and send it
// to POST /api/test/radar, which serves it in place of the live MRMS scan for
// --hold seconds. It renders through the real glass shader, so screenshots of
// a staged storm look exactly like the real thing would.
//
//   node scripts/preview-radar.mjs front      a cold front: squall line with
//                                             trailing stratiform rain
//   node scripts/preview-radar.mjs supercell  a tornadic supercell (hook echo)
//                                             over the metro, plus a broken line
//   node scripts/preview-radar.mjs clear      back to live radar now
//
// Options: --hold <s> (600), --seed <n> (1), --at <lat,lon> to move the storm
// (default: placed relative to the home QTH), --url (http://localhost:8080).
// The glass fades a new frame in over display.glass.radarFadeMs (20 s): wait
// that long before taking a screenshot.

const args = process.argv.slice(2);
const preset = args[0];
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
};
const url = opt("url", "http://localhost:8080");
const hold = Number(opt("hold", 600));
const seed = Number(opt("seed", 1));

if (!["front", "supercell", "clear"].includes(preset ?? "")) {
  console.error("usage: preview-radar.mjs front|supercell|clear [--hold s] [--seed n] [--at lat,lon] [--url u]");
  process.exit(2);
}

async function post(body) {
  const r = await fetch(`${url}/api/test/radar`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`POST /api/test/radar ${r.status}: ${text}`);
  return JSON.parse(text);
}

if (preset === "clear") {
  await post({ clear: true });
  console.log("[preview-radar] cleared; live radar restored");
  process.exit(0);
}

const meta = await (await fetch(`${url}/api/radar`)).json();
const cfg = await (await fetch(`${url}/api/config`)).json();
const { width: W, height: H, bounds: B } = meta;
const home = { lat: cfg.display?.weatherLat ?? (B.n + B.s) / 2, lon: cfg.display?.weatherLon ?? (B.w + B.e) / 2 };
const at = opt("at", null)?.split(",").map(Number);

// --- noise ------------------------------------------------------------------
function hash(x, y) {
  let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function vnoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const s = (t) => t * t * (3 - 2 * t);
  const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
  const u = s(xf), v = s(yf);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
/** Fractal noise in [-1, 1]; `scale` in km per base cell. */
function fbm(xKm, yKm, scale, octaves = 4) {
  let sum = 0, amp = 1, norm = 0, f = 1 / scale;
  for (let o = 0; o < octaves; o++) {
    sum += amp * (vnoise(xKm * f + o * 17.3, yKm * f - o * 9.1) * 2 - 1);
    norm += amp; amp *= 0.5; f *= 2;
  }
  return sum / norm;
}

// --- geometry ---------------------------------------------------------------
const KM_LAT = 111.2;
const KM_LON = 111.2 * Math.cos((home.lat * Math.PI) / 180);
/** Pixel centre → km east/north of `origin`. */
function kmFrom(origin, x, y) {
  const lon = B.w + ((x + 0.5) * (B.e - B.w)) / W;
  const lat = B.n - ((y + 0.5) * (B.n - B.s)) / H;
  return { e: (lon - origin.lon) * KM_LON, n: (lat - origin.lat) * KM_LAT };
}
/** Rotate east/north km into a frame whose +u points along `bearingDeg`. */
function rot(p, bearingDeg) {
  const t = (bearingDeg * Math.PI) / 180;
  const ux = Math.sin(t), uy = Math.cos(t);       // unit along bearing (east, north)
  return { u: p.e * ux + p.n * uy, v: -p.e * uy + p.n * ux }; // v = left of motion
}
const g = (d2, r) => Math.exp(-d2 / (2 * r * r));
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// --- presets: each returns dBZ (or null) for a point in km from `origin` ----
// A cold front crossing the metro: a narrow convective line along the
// leading edge, a weak transition zone, then a broad trailing stratiform
// shield. Oriented SSW→NNE, moving ESE, gently bowed where it's strongest.
function front(p) {
  const r = rot(p, 110);                            // u = toward motion (ESE)
  const along = r.v;                                // km along the line
  const bow = 7 * g(along * along, 30);             // bulge in the middle
  // ragged leading edge: big wiggles plus fine fringe
  const wobble = 6 * fbm(along, 3, 30, 3) + 2.5 * fbm(p.e, p.n, 4, 3);
  const d = r.u - bow - wobble;                     // >0 ahead of the line
  if (d > 50 || Math.abs(along) > 260) return null;
  const fine = fbm(p.e, p.n, 3.5, 4);               // pixel-scale grain
  const mid = fbm(p.e - 40, p.n + 20, 11, 4);
  // discrete cells strung along the line, 6–10 km apart
  const cellField = fbm(along, d * 0.6, 6, 3);
  const cells = Math.max(0, cellField + 0.15) ** 1.4;
  const lineMask = smooth(4, -2, d) * smooth(-16, -6, d);
  const line = (38 + 28 * cells + 6 * fine) * lineMask;
  // transition zone dip, then a patchy stratiform shield with a bright band
  const trans = (19 + 6 * mid + 4 * fine) * smooth(-6, -14, d) * smooth(-34, -24, d);
  const shield = 25 + 9 * mid + 4 * fine + 5 * g((d + 42) ** 2, 9);
  const holes = smooth(-0.35, -0.05, fbm(p.e + 90, p.n - 30, 16, 4));
  const strat = shield * holes * smooth(-12, -24, d) * smooth(-150 + 25 * mid, -95, d);
  // a few pre-frontal showers ahead of the line
  const pre = fbm(p.e + 300, p.n, 5, 3);
  const showers = d > 8 && d < 45 && pre > 0.42 ? 22 + 70 * (pre - 0.42) : 0;
  const ends = smooth(260, 160, Math.abs(along));
  return Math.max(line, strat, trans, showers) * ends;
}

// A classic tornadic supercell over the metro moving NE: an intense core,
// the forward-flank shield streaming downstream, a hook wrapping the
// mesocyclone on the rear (SW) flank with a weak-echo hole, and an inflow
// notch. Weaker cells trail to the SW along the same boundary.
function supercellAt(p, scale = 1, peak = 66) {
  const r = rot(p, 50);                              // u = toward NE motion
  const u = r.u / scale, v = r.v / scale;
  const tex = fbm(p.e * 1.3, p.n * 1.3, 4, 3);
  const mid = fbm(p.e - 20, p.n + 50, 9, 3);
  let dbz = -Infinity;
  // compact, slightly kidney-shaped core (rounder than it is long)
  dbz = Math.max(dbz, peak * Math.sqrt(g(u * u * 1.1 + (v - 1.5) ** 2 * 0.9, 7)) - 2 + 2 * tex);
  // forward-flank shield: broad, lighter, fanning downstream to the left
  if (u > -4) {
    const width = 8 + 0.22 * Math.max(0, u);
    const ff = g((v - 5 - 0.18 * u) ** 2, width) * smooth(70, 20, u);
    dbz = Math.max(dbz, (44 - 0.3 * Math.max(0, u)) * Math.sqrt(ff) + 5 * mid + 3 * tex);
  }
  // anvil-level light echo streaming far downstream
  if (u > 10) {
    const anv = g((v - 9 - 0.1 * u) ** 2, 16) * smooth(120, 55, u);
    dbz = Math.max(dbz, (22 + 5 * mid) * Math.sqrt(anv));
  }
  // rear-flank downdraft: the hook wraps the mesocyclone on the right-rear
  // (SW) flank. Arc from the core's back side around to the south, curling
  // inward and thinning toward its tip.
  const mu = -8, mv = -8;
  const du = u - mu, dv = v - mv;
  const rr = Math.hypot(du, dv);
  let a = (Math.atan2(dv, du) * 180) / Math.PI; if (a < 0) a += 360;
  if (a > 40 && a < 330) {
    const t = (a - 40) / 290;
    const rad = 7 - 3.2 * t;
    const w = 2.8 - 1.5 * t;
    const hook = g((rr - rad) ** 2, w) * (1 - 0.3 * t);
    dbz = Math.max(dbz, (56 - 12 * t) * Math.sqrt(hook) + 2 * tex);
  }
  // weak-echo hole at the mesocyclone, inflow notch on the right-front flank
  dbz -= 34 * g(rr * rr, 2.6);
  dbz -= 26 * g((u - 3) ** 2 * 0.5 + (v + 11) ** 2, 4.5);
  return dbz;
}
function supercell(p) {
  let dbz = supercellAt(p);
  // trailing cells down the boundary to the SW, each weaker
  const sw = (225 * Math.PI) / 180;
  for (const [k, km] of [[1, 55], [2, 100], [3, 150]]) {
    const jog = 8 * (k % 2 ? 1 : -1);               // not a ruler-straight line
    const q = { e: p.e - km * Math.sin(sw) + jog, n: p.n - km * Math.cos(sw) };
    dbz = Math.max(dbz, supercellAt(q, 0.8 - 0.1 * k, 60 - 4 * k) - 3);
  }
  // scattered showers in the warm sector
  const sh = fbm(p.e + 200, p.n - 100, 14, 4);
  dbz = Math.max(dbz, sh > 0.35 ? 20 + 60 * (sh - 0.35) : -Infinity);
  return dbz;
}

// Where each storm sits by default: the front's leading edge just past the
// metro; the supercell east of the city, where the hook on its SW flank
// stays clear of the wall's lower-left cards.
const origins = {
  front: { lat: home.lat - 0.05, lon: home.lon - 0.15 },
  supercell: { lat: home.lat - 0.16, lon: home.lon + 0.42 },
};
const origin = at ? { lat: at[0], lon: at[1] } : origins[preset];
const fn = preset === "front" ? front : supercell;

const out = new Uint8Array(W * H);
let echo = 0, maxDbz = -Infinity;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const dbz = fn(kmFrom(origin, x, y));
    if (dbz == null || !Number.isFinite(dbz) || dbz < 10) continue;
    const d = Math.min(75, dbz);
    out[y * W + x] = Math.max(1, Math.min(254, Math.round((d + 32) * 2)));
    echo++; maxDbz = Math.max(maxDbz, d);
  }
}
const res = await post({ indices: Buffer.from(out).toString("base64"), holdSeconds: hold });
console.log(`[preview-radar] ${preset}: ${echo} echo px, peak ${maxDbz.toFixed(0)} dBZ, held ${res.holdSeconds}s`);
