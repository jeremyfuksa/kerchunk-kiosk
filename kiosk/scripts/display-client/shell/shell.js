// Link-down shell: shows the dashboard in an iframe while the Pi answers, and
// the link-down screen once it hasn't for KIOSK_DOWN_AFTER seconds. The shell
// server (shell_server.py) does the probing; this only reads /status.
// Spec: docs/superpowers/specs/2026-12-15-link-down-screen-design.md
import { copyFor, formatClock, hostOf, nextView } from "./view.js";

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const wall = /** @type {HTMLIFrameElement} */ ($("wall"));
const down = $("down");

let view = null;
let status = null;
let loadStartedAt = null;
let shownUrl = null; // what the iframe currently holds (null = blank)

function load(url) {
  wall.src = url;
  shownUrl = url;
  loadStartedAt = Date.now();
}

function render() {
  if (!view || !status) return;
  const now = new Date();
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

function apply() {
  if (view.kind === "up" && status) {
    if (shownUrl !== status.kioskUrl || view.reloadOnUp) load(status.kioskUrl);
    down.hidden = true;
    wall.hidden = false;
  } else if (view.kind === "down" || view.kind === "boot") {
    // Unload the frozen page: no stale wall, no CPU/heat, fresh load on return.
    if (shownUrl !== null) { wall.src = "about:blank"; shownUrl = null; }
    wall.hidden = true;
    render();
    down.hidden = false;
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

// The clock and the minute count are the only things that change while the
// screen is up: re-render once a minute, on the minute.
function tickEachMinute() {
  render();
  setTimeout(tickEachMinute, 60_000 - (Date.now() % 60_000) + 50);
}

poll();
tickEachMinute();
