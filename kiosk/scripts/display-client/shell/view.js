// Link-down screen: pure view logic, shared by the shell page (loaded as-is,
// no build) and vitest. Spec: docs/superpowers/specs/2026-12-15-link-down-screen-design.md

/** @typedef {import("./view.js").Status} Status */
/** @typedef {import("./view.js").View} View */

const STARTING = Object.freeze({ kind: "starting", since: null, blipSince: null, reloadOnUp: false });

/**
 * Decide what the screen shows from the shell server's /status.
 * @param {View|null} prev
 * @param {Status|null} status  null when /status could not be fetched
 * @param {number|null} loadStartedAt  when the shell last set the iframe's src
 * @returns {View}
 */
export function nextView(prev, status, loadStartedAt) {
  // A failed /status read (shell server restarting) changes nothing on screen.
  if (!status) return prev ?? { ...STARTING };
  const threshold = status.downAfterS * 1000;

  if (!status.everUp) {
    // A server that never saw the Pi answer, under a page that already showed
    // a state: the server restarted (a crash restart leaves Chromium up). The
    // page's down-since is the true one; the wall stays until the threshold.
    if (prev && (prev.kind === "down" || prev.kind === "boot")) return prev;
    if (status.now - status.startedAt < threshold) {
      return prev?.kind === "up" ? { ...prev, reloadOnUp: false } : { ...STARTING };
    }
    return { kind: "boot", since: status.startedAt, blipSince: null, reloadOnUp: false };
  }
  const lastUpAt = /** @type {number} */ (status.lastUpAt);
  if (!status.lastProbeOk && status.now - lastUpAt >= threshold) {
    return { kind: "down", since: lastUpAt, blipSince: null, reloadOnUp: false };
  }

  // Up, possibly mid-blip (failing, but under the threshold).
  const blipSince = status.failStartedAt;
  let reloadOnUp = false;
  if (blipSince === null && prev) {
    if (prev.kind === "down" || prev.kind === "boot") reloadOnUp = true;
    else if (prev.kind === "up" && prev.blipSince !== null && loadStartedAt !== null && loadStartedAt >= prev.blipSince) {
      // A load during the blip may have landed on Chromium's error page,
      // which the shell can't see cross-origin: reload once it's clean.
      reloadOnUp = true;
    }
  }
  return { kind: "up", since: null, blipSince, reloadOnUp };
}

/** @param {number} n @param {string} word */
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** @param {number} ms @returns {string} */
export function formatDuration(ms) {
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "less than a minute";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return plural(m, "minute");
  return m === 0 ? plural(h, "hour") : `${plural(h, "hour")} ${plural(m, "minute")}`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** @param {Date} d @returns {{ time: string, date: string }} */
export function formatClock(d) {
  const h = d.getHours();
  const time = `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  return { time, date: `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}` };
}

/** @param {string} url @returns {string} */
export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return url; }
}

const FOOT = "This screen is fine. It's the Pi it can't reach.";

/**
 * @param {View} view @param {string} host @param {Date} now
 * @returns {{ title: [string, string], since: string, next: string, foot: string } | null}
 */
export function copyFor(view, host, now) {
  if (view.kind === "down" && view.since !== null) {
    return {
      title: ["No link", "to kiosk"],
      since: `Down since ${formatClock(new Date(view.since)).time}, ${formatDuration(now.getTime() - view.since)}`,
      next: `Check the Pi at ${host}: power, then Wi‑Fi. The wall comes back on its own once it answers.`,
      foot: FOOT,
    };
  }
  if (view.kind === "boot" && view.since !== null) {
    return {
      title: ["No link", "to kiosk yet"],
      since: `Trying since this screen started at ${formatClock(new Date(view.since)).time}`,
      next: `Check the Pi at ${host}: power, then Wi‑Fi. The wall appears on its own once it answers.`,
      foot: FOOT,
    };
  }
  return null;
}

// ── Settling against burn-in (spec addendum, option C, card C2) ──────────────

// The 8 outer cells of a 3×3 grid (index = row*3 + col), in an order where
// consecutive cells (and the wrap back to the first) are never neighbours:
// each differs by 2 in column or row, so every jump crosses a third of the
// free area. The centre is left out because it neighbours every cell.
const CELLS = [0, 5, 6, 1, 8, 3, 2, 7];

/** Deterministic [0, 1) pair from an integer (splitmix32-style). */
function jitter(n) {
  let h = (n ^ 0x9e3779b9) >>> 0;
  const next = () => {
    h = (h + 0x6d2b79f5) >>> 0;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return [next(), next()];
}

/**
 * Where the settled card sits, or null while the full screen shows.
 * fx/fy are fractions of the free area (viewport less margin less card).
 * @param {View} view @param {Status} status @param {number} nowMs
 * @returns {{ slot: number, fx: number, fy: number } | null}
 */
export function settleFor(view, status, nowMs) {
  if ((view.kind !== "down" && view.kind !== "boot") || view.since === null) return null;
  // Defaults match the shell unit's, for a page served by an older server.
  if (nowMs - view.since < (status.settleAfterS ?? 600) * 1000) return null;
  const slot = Math.floor(nowMs / ((status.settledMoveS ?? 60) * 1000));
  const cell = CELLS[((slot % CELLS.length) + CELLS.length) % CELLS.length];
  const [jx, jy] = jitter(slot);
  return { slot, fx: ((cell % 3) + jx) / 3, fy: (Math.floor(cell / 3) + jy) / 3 };
}

/**
 * The settled card's copy (C2: clock first).
 * @param {View} view @param {string} host @param {Date} now
 * @returns {{ time: string, date: string, line: string, next: string } | null}
 */
export function settledCopyFor(view, host, now) {
  if ((view.kind !== "down" && view.kind !== "boot") || view.since === null) return null;
  const line = view.kind === "down"
    ? `No link to kiosk for ${formatDuration(now.getTime() - view.since)}`
    : `No link to kiosk yet, trying since ${formatClock(new Date(view.since)).time}`;
  return { ...formatClock(now), line, next: `Check the Pi at ${host}.` };
}

/**
 * ms until the next re-render: the next minute (clock, duration) or the next
 * move boundary, whichever comes first. Never 0.
 * @param {number} nowMs @param {number} moveS @returns {number}
 */
export function nextTickIn(nowMs, moveS) {
  const until = (period) => period - (nowMs % period);
  return Math.min(until(60_000), until(moveS * 1000));
}

/**
 * "9:52 PM" → ["9", ":", "52 PM"], so the page can set the colon in
 * proportional figures (tabular ones widen it in this font).
 * @param {string} time @returns {[string, string, string]}
 */
export function splitClock(time) {
  const i = time.indexOf(":");
  return i < 0 ? [time, "", ""] : [time.slice(0, i), ":", time.slice(i + 1)];
}

// ── Frame watch (#379) ──────────────────────────────────────────────────────
// The dashboard in the frame beats every 15 s from inside a paint and posts
// each beat to this page (src/frontend/main.ts). The Pi's WallWatchdog only
// hears beats from its own loopback, so on a client a dashboard renderer that
// crashed ("Aw, Snap!" after a V8 OOM) or froze would stay that way. The frame
// runs in its own renderer process (another site), so this page outlives it
// and reloads the frame when the beats stop.
//
// Armed by the first beat: a dashboard that never beats (an older backend) is
// never reloaded. A reload that doesn't bring the beats back doubles the wait,
// up to maxMs; the next beat resets it.

/**
 * @param {number} staleMs
 * @returns {import("./view.js").FrameWatch}
 */
export function frameWatchStart(staleMs) {
  return { armed: false, lastBeatAt: null, loadAt: null, waitMs: staleMs };
}

/** A beat from the frame. @param {import("./view.js").FrameWatch} w @param {number} now @param {number} staleMs */
export function frameBeat(w, now, staleMs) {
  return { ...w, armed: true, lastBeatAt: now, waitMs: staleMs };
}

/** The shell set the frame's src (any load). @param {import("./view.js").FrameWatch} w @param {number} now */
export function frameLoaded(w, now) {
  return { ...w, loadAt: now };
}

/**
 * True when an armed frame has gone waitMs without a beat since its last beat
 * or load, whichever is later.
 * @param {import("./view.js").FrameWatch} w @param {number} now @returns {boolean}
 */
export function frameStale(w, now) {
  if (!w.armed) return false;
  const since = Math.max(w.lastBeatAt ?? 0, w.loadAt ?? 0);
  return now - since > w.waitMs;
}

/** After a reload for silence: wait twice as long next time, up to maxMs. */
export function frameReloaded(w, now, maxMs) {
  return { ...w, loadAt: now, waitMs: Math.min(w.waitMs * 2, maxMs) };
}
