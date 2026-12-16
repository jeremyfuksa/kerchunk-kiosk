// Link-down shell: shows the dashboard in an iframe while the Pi answers, and
// the link-down screen once it hasn't for KIOSK_DOWN_AFTER seconds. The shell
// server (shell_server.py) does the probing; this only reads /status.
// Spec: docs/superpowers/specs/2026-12-15-link-down-screen-design.md
import {
  copyFor, formatClock, frameBeat, frameLoaded, frameReloaded, frameStale, frameWatchStart,
  hostOf, nextTickIn, nextView, settledCopyFor, settleFor, splitClock,
} from "./view.js";

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const wall = /** @type {HTMLIFrameElement} */ ($("wall"));
const down = $("down");
const full = $("full");
const settled = $("settled");

let view = null;
let status = null;
let loadStartedAt = null;
let shownUrl = null; // what the iframe currently holds (null = blank)

// Frame watch (#379, view.js): reload the dashboard when its beats stop.
const FRAME_CHECK_MS = 5000;
const staleMs = () => (status?.frameStaleS ?? 60) * 1000;
const maxWaitMs = () => (status?.frameMaxWaitS ?? 1800) * 1000;
let watch = frameWatchStart(staleMs());

function load(url) {
  wall.src = url;
  shownUrl = url;
  loadStartedAt = Date.now();
  watch = frameLoaded(watch, loadStartedAt);
}

// Only the framed dashboard's own messages count: e.source is checked, not
// the message's say-so.
window.addEventListener("message", (e) => {
  if (e.source !== wall.contentWindow || e.data?.type !== "kerchunk-beat") return;
  watch = frameBeat(watch, Date.now(), staleMs());
});

function checkFrame() {
  const now = Date.now();
  if (view?.kind === "up" && status && shownUrl !== null && frameStale(watch, now)) {
    const quietS = Math.round((now - Math.max(watch.lastBeatAt ?? 0, watch.loadAt ?? 0)) / 1000);
    // Tell the shell server first, so the reload shows in its journal.
    fetch("/frame-reloaded", { method: "POST", body: String(quietS) }).catch(() => {});
    load(status.kioskUrl);
    watch = frameReloaded(watch, now, maxWaitMs());
  }
  setTimeout(checkFrame, FRAME_CHECK_MS);
}

function render() {
  if (!view || !status) return;
  const now = new Date();
  const spot = settleFor(view, status, now.getTime());
  if (spot) return renderSettled(now, spot);
  settled.hidden = true;
  full.hidden = false;
  const copy = copyFor(view, hostOf(status.kioskUrl), now);
  if (!copy) return;
  const clock = formatClock(now);
  $("time").textContent = clock.time;
  $("date").textContent = clock.date;
  $("title1").textContent = copy.title[0];
  $("title2").textContent = copy.title[1];
  $("since").textContent = copy.since;
  $("next").textContent = copy.next;
  $("foot").textContent = copy.foot;
}

// The settled card (burn-in): fill it, measure it, and put it at its spot in
// the free area (viewport less a 2rem margin less the card). No transition:
// it jumps.
function renderSettled(now, spot) {
  const copy = settledCopyFor(view, hostOf(status.kioskUrl), now);
  if (!copy) return;
  const [h, colon, rest] = splitClock(copy.time);
  const c = document.createElement("span");
  c.className = "settled__colon";
  c.textContent = colon;
  $("stime").replaceChildren(h, c, rest);
  $("sdate").textContent = copy.date;
  $("sline").textContent = copy.line;
  $("snext").textContent = copy.next;
  full.hidden = true;
  settled.hidden = false;
  settled.style.opacity = String(Math.min(100, Math.max(10, status.settledLight ?? 72)) / 100);
  const margin = 2 * parseFloat(getComputedStyle(document.documentElement).fontSize);
  const freeW = Math.max(0, window.innerWidth - 2 * margin - settled.offsetWidth);
  const freeH = Math.max(0, window.innerHeight - 2 * margin - settled.offsetHeight);
  settled.style.left = `${Math.round(margin + spot.fx * freeW)}px`;
  settled.style.top = `${Math.round(margin + spot.fy * freeH)}px`;
}

function apply() {
  if (view.kind === "up" && status) {
    if (shownUrl !== status.kioskUrl || view.reloadOnUp) load(status.kioskUrl);
    down.hidden = true;
    wall.hidden = false;
  } else if (view.kind === "down" || view.kind === "boot") {
    // Unload the frozen page: no stale wall, no CPU/heat, fresh load on return.
    if (shownUrl !== null) { wall.src = "about:blank"; shownUrl = null; }
    wall.hidden = true;
    down.hidden = false; // before render: the settled card is measured to place it
    render();
  } else {
    // starting: plain ground until the threshold says otherwise.
    wall.hidden = true;
    down.hidden = true;
  }
}

async function poll() {
  let s = null;
  try {
    const r = await fetch("/status", { cache: "no-store" });
    if (r.ok) s = await r.json();
  } catch { /* shell server restarting: keep what's on screen */ }
  if (s) status = s;
  view = nextView(view, s, loadStartedAt);
  apply();
  setTimeout(poll, (status?.probeIntervalS ?? 5) * 1000);
}

// The clock, the minute count and (once settled) the card's spot are the only
// things that change while the screen is up: re-render on the minute, and on
// each KIOSK_SETTLED_MOVE boundary if that comes sooner.
function tick() {
  render();
  setTimeout(tick, nextTickIn(Date.now(), status?.settledMoveS ?? 60) + 50);
}

poll();
tick();
checkFrame();
