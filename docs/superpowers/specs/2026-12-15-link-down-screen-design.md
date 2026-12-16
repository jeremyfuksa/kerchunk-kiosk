# Link-down screen for the display client — design

**Date:** 2026-12-15 · **Status:** approved by the operator (direction B, both states, behaviour below) · Part of #379 · Builds on `2026-12-15-display-only-client-design.md` (PR #395)

## Intent

The TV wall is now a separate laptop (`kiosk-old`) showing the backend on the Pi (`kiosk.local`). When the link to the Pi is down, the operator should see it from across the room and know to **go check the Pi**. They also need to know how long it has been down, and that the TV laptop itself is fine.

Today both failure moments are bad:

1. **Never reached since boot:** the screen is black. The readiness gate (`wait-for-url.sh`, `ExecStartPre`) holds cage and Chromium back. Black looks the same as "TV off" or "laptop dead".
2. **Dropped mid-session:** the dashboard silently keeps its last picture. `lib/wsClient.ts` reconnects quietly and every failed fetch is swallowed. Map, log and weather freeze while the page *looks* live, and its clock stops too.

## Goals

- One full-screen "link down" state covers both moments. It is loud enough to read across the room and says what to do next.
- It appears only after the Pi has failed for a sustained period, not on a single missed check.
- The screen shows its own live clock, because the dashboard's clock is frozen during an outage.
- When the Pi answers again, the wall comes back by itself, with a fresh reload rather than stale state.
- Everything works with the Pi and the internet both unreachable: no network fonts, no CDN.

## Non-goals

- Any change to the backend or the dashboard. #372 rules out behaviour changes during the move. Teaching the dashboard to notice its own lost connection (option B in the conversation) may come later as its own PR.
- Recovering a page that crashes while Chromium stays up (the known #379 gap). This shell might help later, but it is not in scope.
- Diagnosing *why* the Pi is down, such as ping versus HTTP. The screen says check power, then Wi‑Fi.

## Anti-goals

- Flashing the warning on a brief blip.
- Anything animated beyond the clock and the minute count. The screen may sit on the TV for hours, and the wall's heat rules apply (`CLAUDE.md`: no standing animation, no full-screen blur over the map).
- A stale wall that can pass for live.
- Copy that blames this screen or apologises.

## Approaches considered

- **A. Shell page on the client (picked).** Chromium always opens a small local page. The page shows the dashboard full-screen in an iframe and covers everything with the link-down screen when the Pi is down. It covers both moments, needs no backend change, and stays inside the display-client code.
- **B. The dashboard notices its own lost connection.** This only covers the mid-session drop, and it changes the dashboard, which #372 forbids until the move lands.
- **C. Both.** A now, B later if wanted. Deferred.

Visual direction, from three mockups: **B, full takeover** (picked). A corner card over a dimmed wall, and an amber top band, were rejected in favour of the loudest option, which leaves nothing stale on screen.

## The screen (as approved)

The layout is the same for both states, at 1366×768. It uses the wall's tokens (`kiosk/src/frontend/tokens.css`).

```
                                                    6:56 PM      ← live clock, --kc-k-clock (4rem, 700, tabular)
                                               Tue, Dec 15       ← --kc-k-date (1.25rem, 500, --kc-dim)

   No link                       ← headline, --kc-k-warning #f2b84b, 800, new token 6.5rem (104px), lh .98
   to kiosk

   Down since 6:42 PM, 14 minutes                ← new token 2.125rem (34px), 600, --kc-ink, tabular
   Check the Pi at kiosk.local: power, then Wi‑Fi. The wall comes back      ← 1.625rem (26px), --kc-dim,
   on its own once it answers.                                                  ≤ 46ch

   This screen is fine. It's the Pi it can't reach.      ← 1.125rem (18px), --kc-mute, bottom-left
```

- Ground: `--kc-ground #15191f`. Font: Schibsted Grotesk, **bundled locally**. Content is left-aligned, inset 96px left and right, with the headline block starting at 190px. The clock sits top-right at 32px/36px, as on the wall.
- **Mid-session state:** headline "No link / to kiosk". The line reads "Down since {time}, {duration}". Next step: "…The wall comes back on its own once it answers."
- **Boot state** (never reached since this screen started): headline "No link / to kiosk yet". The line reads "Trying since this screen started at {time}". Next step: "…The wall appears on its own once it answers."
- The footer is the same in both states.
- `kiosk.local` in the copy is the **host of `KIOSK_URL`**, not a hardcoded string.
- **Duration** counts up once a minute, in words: "less than a minute", "1 minute", "14 minutes", "1 hour", "2 hours 5 minutes".
- **Time format** matches the wall clock: `h:mm AM/PM` with no leading zero, and a date like `Tue, Dec 15`.

New wall type steps get named tokens: `--kc-k-down-title` (6.5rem) and `--kc-k-down-since` (2.125rem). They are documented in `DESIGN.md` alongside the existing `--kc-k-*` steps. The 1.625rem and 1.125rem steps also become named tokens if no existing step fits.

## Behaviour (as approved)

- **Probe:** every `KIOSK_PROBE_INTERVAL` seconds (default 5), the local shell server checks whether the backend answers with HTTP 2xx/3xx (the same rule as the old `wait-for-url.sh`). The page reads the result from the server.
- **Down threshold:** the screen appears only after **no answer for `KIOSK_DOWN_AFTER` seconds in a row** (default 15). One failed probe shows nothing.
- **"Down since"** is the time of the **last successful probe**, not the time the screen noticed.
- **Boot:** if the Pi has never answered since the shell loaded, the boot state shows once the threshold passes. Before that, the plain ground shows, with no dashboard and no warning.
- **Recovery:** on the first successful probe after being down, the shell reloads the dashboard iframe fresh and removes the link-down screen.
- **Survives a Chromium restart:** "down since" lives in the shell server, not the page, so a Chromium crash, `pkill` or display restart mid-outage shows the real down-since time again. Only a laptop reboot resets it, and then the boot copy ("since this screen started") is literally true.
- **Short blips:** a blip shorter than the threshold never shows the screen. But if the iframe was loading during it, the load may have failed onto Chromium's error page, which cross-origin code can't detect. So after any failed probe followed by a success, the shell reloads the iframe if a load started during the failure window. *(Builder's call, from the builder check.)*
- **While down:** the iframe is unloaded (`about:blank`). This stops the frozen page from using CPU and heat, and it guarantees a fresh load on return.
- **Nothing moves** except the clock text (each minute) and the duration (each minute).

## Constraints

- Display machine: Ubuntu, cage + snap Chromium (`kerchunk-display.service`, PR #395). Its address knob is `KIOSK_URL` in `/etc/default/kerchunk-display`.
- **The shell is served by a loopback server, not opened as a file.** Snap Chromium is strictly confined: inside the snap, `/usr/local/lib/kerchunk-display` does not exist (verified on kiosk-old), and a `file://` page there cannot load. So a sidecar unit, `kerchunk-display-shell.service` (User=kiosk), runs a small Python 3 standard-library server bound to **127.0.0.1 only**, on port `KIOSK_SHELL_PORT` (default 8090). It:
  - serves the shell page, its script and the bundled fonts from `/usr/local/lib/kerchunk-display/shell/`;
  - probes `KIOSK_URL` itself;
  - exposes the state as JSON at `/status`, for example `{ "up": bool, "everUp": bool, "lastUpAt": ms|null, "startedAt": ms, "downAfterS": n, "kioskHost": "kiosk.local" }`.

  The display unit `Requires=` and comes `After=` it, and Chromium opens `--app=http://127.0.0.1:${KIOSK_SHELL_PORT}/`. Runtime files stay under `/usr/local/lib/kerchunk-display/`. There is no build step and no dependency on the repo at runtime. *(Builder's call, from the builder check.)*
- The dashboard must behave exactly as it does when opened directly:
  - Its WebSocket uses the page host. Inside the iframe that is `kiosk.local`, which is correct.
  - `POST /api/kiosk/reload` calls `location.reload()` inside the iframe, which reloads only the iframe.
  - The backend sends no `X-Frame-Options` or `frame-ancestors` header, as checked at `5503d0b`.
  - The dashboard never touches `window.top`.
- New knobs go in `/etc/default/kerchunk-display` with defaults in the units: `KIOSK_PROBE_INTERVAL=5`, `KIOSK_DOWN_AFTER=15` and `KIOSK_SHELL_PORT=8090`. Both units read the file. The setup script installs the shell and server and enables the sidecar. `docs/DEPLOY.md` documents the knobs.
- The readiness gate (`wait-for-url.sh` as `ExecStartPre`) is **removed**. The shell now owns the boot wait, and Chromium starts immediately. Its tests and docs go with it. Setup deletes the installed `/usr/local/lib/kerchunk-display/wait-for-url.sh` and removes the obsolete `KIOSK_WAIT_INTERVAL=` line from an existing knob file, leaving every other line alone, so upgraded machines stay clean. *(Builder's call.)*
- **Probe mechanism:** the shell server probes with Python's `urllib` (no redirects followed, a timeout below the interval). Only 2xx/3xx counts as up. The page polls `/status` on its own origin, so there are no CORS, Private Network Access or `file://` concerns. The page loads the dashboard iframe from `KIOSK_URL`, which is an `http://` page inside an `http://` page, so there are no mixed-content concerns.
- **Font:** Schibsted Grotesk woff2 files (weights 500, 600, 700, 800) and the OFL licence are vendored into the repo next to the shell. Nothing is fetched at runtime.
- **Tokens:** the shell's CSS copies the handful of wall tokens it needs. A vitest drift test asserts that those values match `tokens.css`, following the repo's existing drift-test pattern for the pin palette.

## Testing

- The page's pure logic (choosing boot, down or up from `/status`, and the duration and time formatting) lives in a plain ES module that the shell loads directly and vitest imports. This puts it in CI's `npm test`, which is required to pass.
- The shell server's probe and state logic (threshold, last-up time, 2xx/3xx rule) is tested with Python's `unittest` against a throwaway local HTTP server. The test runs from the display-client test script, and in CI if a step is added. CI does have Python.
- The token drift test is part of the same suite.
- Static checks of the units and setup, extending `test-display-client-units.sh`:
  - the display unit opens `http://127.0.0.1:${KIOSK_SHELL_PORT}/` and requires the sidecar;
  - the sidecar binds 127.0.0.1 only;
  - the gate is gone;
  - the knobs are passed;
  - no runtime path points into the repo or home.
- Proof on hardware, by screenshot (`grim` on wayland-0):
  - the boot state while the Pi is not serving;
  - with a temporary `KIOSK_URL` pointed at a local test server, the dashboard shows, then the mid-session state 15 s after stopping the server, then recovery after restarting it;
  - `pkill` Chromium still recovers.

## Left to the builder

- How the page learns `KIOSK_URL` (in `/status`, or a separate `/config`).
- The DOM and CSS structure, file names under `kiosk/scripts/display-client/`, and the probe timeout value (suggested ≤ 4 s, below the interval).
- Whether the clock ticks every second or every minute. Every minute, aligned to the boundary, suits the heat rules.
- The exact duration-string rules beyond the examples above, kept in plain words.

## Addendum: settling, against burn-in (approved: option C, card C2)

The operator raised burn-in: the screen may sit on the TV for hours, and the
approved layout never moves. Options considered: **A** the whole screen jumps
each minute, **B** a slow continuous drift (rejected: standing animation),
**C** the full screen for the first minutes, then a smaller, dimmer card that
jumps each minute (**picked**). Of two card mockups, **C2 "clock first"** was
picked over C1 (the same screen shrunk): someone glancing at the TV after the
first minutes mostly wants the time, and still sees what's wrong in amber.

**When:** once `now − since ≥ KIOSK_SETTLE_AFTER` seconds (default 600), where
`since` is the view's own since (last up for *down*, screen start for *boot*).
It lives in the server's clock, so a Chromium restart mid-outage settles at the
same moment. Before that, the full screen exactly as approved above.

**The settled card (C2), at 1366×768:**

```
   8:47 PM                                   ← new token --kc-k-down-clock 7rem, 700, tabular, --kc-ink
   Tue, Dec 15                               ← new token --kc-k-down-small 1.375rem, 500, --kc-dim
   No link to kiosk for 2 hours 5 minutes    ← new token --kc-k-down-line 2rem, 700, --kc-k-warning
   Check the Pi at kiosk.local.              ← --kc-k-down-small, --kc-dim
```

- Boot state line: "No link to kiosk yet, trying since 7:11 PM". Next line is the same.
- The card is drawn at `KIOSK_SETTLED_LIGHT` percent opacity (default 72).
- **Movement:** it jumps (no sliding, no transition) every `KIOSK_SETTLED_MOVE`
  seconds (default 60), on wall-clock boundaries. Spots come from the 8 outer
  cells of a 3×3 grid over the free area (viewport less a 2rem margin, less
  the card's size), visited in an order where consecutive cells are never
  neighbours, so each jump moves at least a third of the free area on one
  axis; a deterministic jitter inside the cell keeps the pattern from
  repeating exactly. The clock rides inside the card, so nothing stays put.
- Nothing else changes: no animation, no transition, no network.

**Knobs** (in `/etc/default/kerchunk-display`, defaults in the shell unit,
passed to the page in `/status`): `KIOSK_SETTLE_AFTER=600`,
`KIOSK_SETTLED_LIGHT=72`, `KIOSK_SETTLED_MOVE=60`.
