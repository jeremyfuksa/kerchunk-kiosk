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
    return status.now - status.startedAt >= threshold
      ? { kind: "boot", since: status.startedAt, blipSince: null, reloadOnUp: false }
      : { ...STARTING };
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
