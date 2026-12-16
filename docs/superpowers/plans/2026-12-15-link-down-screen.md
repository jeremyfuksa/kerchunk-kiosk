# Link-down screen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the display client's black boot wait and silent frozen wall with a full-screen "No link to kiosk" screen, served by a local shell that wraps the dashboard.

**Architecture:** A loopback Python server (`kerchunk-display-shell.service`) probes `KIOSK_URL`, remembers the last-up time, and serves a small shell page plus `/status`. Chromium opens the shell. The shell shows the dashboard in a full-screen iframe while the Pi is up, and the link-down screen (direction B) once it has been unreachable for `KIOSK_DOWN_AFTER` seconds.

**Tech Stack:** Python 3 standard library (server, `unittest`); plain ES module + vanilla JS/CSS for the page (no build); vitest for page logic and the token drift test; systemd; cage + snap Chromium.

**Spec:** `docs/superpowers/specs/2026-12-15-link-down-screen-design.md`

## Global Constraints

- Copy is exact:
  - **down:** headline "No link" / "to kiosk"; line "Down since {time}, {duration}"; next step "Check the Pi at {host}: power, then Wi‑Fi. The wall comes back on its own once it answers."
  - **boot:** headline "No link" / "to kiosk yet"; line "Trying since this screen started at {time}"; next step "Check the Pi at {host}: power, then Wi‑Fi. The wall appears on its own once it answers."
  - **footer (both):** "This screen is fine. It's the Pi it can't reach."
- `{host}` is the hostname of `KIOSK_URL`, never hardcoded. Times use `h:mm AM/PM` with no leading zero; dates look like `Tue, Dec 15`. Durations read "less than a minute", "1 minute", "14 minutes", "1 hour", "2 hours 5 minutes".
- Knobs live in `/etc/default/kerchunk-display`, with defaults in the units: `KIOSK_URL=http://kiosk.local:8080/dashboard`, `KIOSK_PROBE_INTERVAL=5`, `KIOSK_DOWN_AFTER=15`, `KIOSK_SHELL_PORT=8090`.
- The shell server binds **127.0.0.1 only**. Only HTTP 2xx/3xx counts as up. Redirects are not followed. The probe timeout is below the interval.
- Runtime files live under `/usr/local/lib/kerchunk-display/`. Nothing at runtime points into the repo or `/home`, and there are no network fonts or CDNs.
- Visuals: Schibsted Grotesk (vendored, OFL), ground `#15191f`, warning `#f2b84b`. New tokens are `--kc-k-down-title: 6.5rem`, `--kc-k-down-since: 2.125rem`, `--kc-k-down-body: 1.625rem` and `--kc-k-down-foot: 1.125rem`, added to `tokens.css` and `DESIGN.md`. Nothing animates except the clock and duration text, which update once a minute.
- Never restart `kerchunk-display` without asking the operator first.

## Review Focus

- **The Pi answers TCP but never responds (half-booted):** the probe must time out and count as down. Covered by `test_probe_timeout_is_failure` (Task 1).
- **The Pi is up but `/dashboard` returns 404 (a half-deployed backend):** this counts as down, so the wall never shows a 404 page. Covered by `test_probe_404_is_failure` (Task 1).
- **The shell server restarts, or `/status` fails once:** the page keeps its current view instead of flashing a warning. Covered by `nextView keeps prev on null status` (Task 2).
- **`KIOSK_URL` with a port, path or query** (for example `http://10.0.0.5:8080/dashboard?x=1`): the copy names the host `10.0.0.5`. Covered by `hostOf` tests (Task 2).
- **The clock crosses midnight during an outage:** the date line advances. Covered by `formatClock` tests (Task 2).

---

### Task 1: Shell server (probe, state, HTTP)

**Files:**
- Create: `kiosk/scripts/display-client/shell_server.py`
- Test: `kiosk/scripts/display-client/test_shell_server.py`

**Interfaces:**
- Produces:
  - `probe_once(url: str, timeout_s: float) -> bool`: True only for a final status of 2xx/3xx, without following redirects. False on any error or timeout.
  - `class LinkState(started_at_ms: int)`, with:
    - `.record(ok: bool, now_ms: int) -> None`
    - `.snapshot() -> dict` with exactly these keys: `{"lastProbeOk": bool|None, "everUp": bool, "lastUpAt": int|None, "startedAt": int, "failStartedAt": int|None}`. `failStartedAt` is the time of the first failure in the current run of failures, or None after a success.
  - `make_server(port: int, shell_dir: str, state: LinkState, config: dict) -> http.server.ThreadingHTTPServer`, bound to `127.0.0.1`.
  - `GET /status` returns `{**state.snapshot(), "downAfterS": int, "probeIntervalS": float, "kioskUrl": str, "now": int}` with `Cache-Control: no-store`.
  - `GET /` serves `shell_dir/index.html`. Other paths serve static files from `shell_dir`, with no directory listing and no `..` escapes.
  - `main()` reads the env vars `KIOSK_URL`, `KIOSK_PROBE_INTERVAL` (default 5), `KIOSK_DOWN_AFTER` (default 15), `KIOSK_SHELL_PORT` (default 8090) and `KIOSK_SHELL_DIR` (default `/usr/local/lib/kerchunk-display/shell`). It runs the probe loop on a daemon thread, with timeout `min(4, interval * 0.8)`, and serves forever. A non-numeric env value falls back to its default, with a log line.

- [ ] **Step 1: Write failing tests** with `unittest`, each against a throwaway `ThreadingHTTPServer` on a random loopback port:
  - `test_probe_200_is_up`
  - `test_probe_302_is_up_without_following` (the redirect target is a closed port)
  - `test_probe_404_is_failure`
  - `test_probe_closed_port_is_failure`
  - `test_probe_timeout_is_failure`: the handler sleeps 2 s, with timeout 0.5; assert False in under 1.5 s.
  - `test_state_tracks_last_up_and_fail_start`: record ok@1000, fail@2000, fail@3000. Snapshot has `lastUpAt == 1000`, `failStartedAt == 2000`, `everUp == True`. Then ok@4000 gives `failStartedAt is None`.
  - `test_state_never_up`: fail@1000 gives `everUp == False` and `lastUpAt is None`.
  - `test_status_endpoint_shape`: the GET `/status` keys equal the set above.
  - `test_binds_loopback_only`: `server.server_address[0] == "127.0.0.1"`.
  - `test_static_no_escape`: GET `/../shell_server.py` returns 404.
- [ ] **Step 2: Run, expect failures.** Run `python3 -m unittest discover -s kiosk/scripts/display-client -p 'test_*.py' -v`. Expected: errors (module missing).
- [ ] **Step 3: Implement `shell_server.py`** to the interfaces above. Use `urllib.request` with an opener whose redirect handler returns None, so 3xx surfaces as `HTTPError`. Treat `HTTPError` codes 300–399 as up.
- [ ] **Step 4: Run again, expect all to pass.**
- [ ] **Step 5: Commit:** `feat(display-client): loopback shell server with link probe`.

### Task 2: Page logic module

**Files:**
- Create: `kiosk/scripts/display-client/shell/view.js` (plain ES module, JSDoc)
- Create: `kiosk/scripts/display-client/shell/view.d.ts`, so `npm run typecheck` accepts the test's import.
- Test: `kiosk/test/displayShell.view.test.ts`

**Interfaces:**
- Consumes: the `/status` JSON shape from Task 1.
- Produces:
  - `nextView(prev: View|null, status: Status|null, loadStartedAt: number|null) -> View`, where `View = { kind: "starting"|"boot"|"up"|"down", since: number|null, blipSince: number|null, reloadOnUp: boolean }`. `loadStartedAt` is when the shell last set the iframe's `src`.
    - A null status returns `prev`, or `{kind:"starting", since:null, blipSince:null, reloadOnUp:false}` if there is no `prev`.
    - **"down":** `everUp` and `!lastProbeOk` and `now - lastUpAt >= downAfterS*1000`; `since = lastUpAt`.
    - **"boot":** `!everUp` and `now - startedAt >= downAfterS*1000`; `since = startedAt`.
    - **"starting":** `!everUp` and below the threshold.
    - **"up":** otherwise.
    - `blipSince`: in "up", it equals `status.failStartedAt` while a sub-threshold failure run is in progress, and is null otherwise.
    - `reloadOnUp` is true when the result is "up" with a clean probe (`failStartedAt === null`) and either:
      - `prev` was "down" or "boot"; or
      - `prev.blipSince !== null` and `loadStartedAt !== null && loadStartedAt >= prev.blipSince` (a load may have failed onto Chromium's error page during the blip).

      It is false otherwise, so a blip with no load in flight causes no reload.
  - `formatDuration(ms: number) -> string`
  - `formatClock(d: Date) -> { time: string, date: string }`
  - `hostOf(url: string) -> string`
  - `copyFor(view: View, host: string, now: Date) -> { title: [string, string], since: string, next: string, foot: string } | null`, returning null for "up" and "starting".

- [ ] **Step 1: Write failing tests** (vitest) with the spec's exact values:
  - **`formatDuration`:**
    - `formatDuration(30_000)` is "less than a minute"
    - `formatDuration(60_000)` is "1 minute"
    - `formatDuration(14*60_000)` is "14 minutes"
    - `formatDuration(3_600_000)` is "1 hour"
    - `formatDuration(2*3_600_000 + 5*60_000)` is "2 hours 5 minutes"
  - **`formatClock`:**
    - `formatClock(new Date(2026,11,15,18,56))` gives `{time:"6:56 PM", date:"Tue, Dec 15"}`
    - `formatClock(new Date(2026,11,16,0,3))` gives `{time:"12:03 AM", date:"Wed, Dec 16"}` (crosses midnight)
  - **`hostOf`:**
    - `hostOf("http://kiosk.local:8080/dashboard")` is "kiosk.local"
    - `hostOf("http://10.0.0.5:8080/dashboard?x=1")` is "10.0.0.5"
  - **`nextView`:**
    - Status `{everUp:true, lastProbeOk:false, lastUpAt:0, now:15_000, downAfterS:15, …}` gives kind "down" with `since` 0.
    - The same status at `now:14_999` gives "up".
    - `{everUp:false, startedAt:0, now:15_000, downAfterS:15}` gives "boot"; at `now:1_000` it gives "starting".
    - From prev "down", an ok status gives "up" with `reloadOnUp:true`.
    - **"nextView keeps prev on null status":** `nextView(downView, null, null)` equals `downView`.
    - **Blip with a load in flight:** prev `{kind:"up", blipSince:2000}`, `loadStartedAt` 2500, clean status: `reloadOnUp` is true.
    - **Blip with no load:** the same, with `loadStartedAt` 1000: `reloadOnUp` is false.
  - **`copyFor`:**
    - The down view yields exactly the Global Constraints strings. With since `6:42 PM` and now 14 minutes later, the line is "Down since 6:42 PM, 14 minutes".
    - The boot view yields the "yet" strings.
- [ ] **Step 2: Run, expect failures.** Run `cd kiosk && npx vitest run test/displayShell.view.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `view.js`** with these signatures, and write `view.d.ts` declaring them.
- [ ] **Step 4: Run the test, then the whole suite and typecheck.** Run `npx vitest run test/displayShell.view.test.ts && npm test && npm run typecheck`. Expected: PASS, typecheck clean.
- [ ] **Step 5: Commit:** `feat(display-client): link-down view logic`.

### Task 3: Shell page, styles, font, tokens

**Files:**
- Create: `kiosk/scripts/display-client/shell/index.html`
- Create: `kiosk/scripts/display-client/shell/shell.css`
- Create: `kiosk/scripts/display-client/shell/shell.js`
- Create: `kiosk/scripts/display-client/shell/fonts/SchibstedGrotesk[wght].ttf`
- Create: `kiosk/scripts/display-client/shell/fonts/OFL.txt`
- Modify: `kiosk/src/frontend/tokens.css` (add `--kc-k-down-title: 6.5rem`, `--kc-k-down-since: 2.125rem`, `--kc-k-down-body: 1.625rem` and `--kc-k-down-foot: 1.125rem`, beside the `--kc-k-*` block)
- Modify: `DESIGN.md` (document all four steps)
- Test: `kiosk/test/displayShell.tokens.test.ts`

**Interfaces:**
- Consumes: everything Task 2 produces (`nextView`, `copyFor`, `formatClock`, `hostOf`, `formatDuration`) and Task 1's `/status`.
- Produces: the static shell under `shell/`, which Task 4 installs to `/usr/local/lib/kerchunk-display/shell/`.

- [ ] **Step 1: Write the failing drift test.** It uses `readProps` from `test/cssTokens.ts`. The `:root` of `shell.css` must match `tokens.css` for:
  - `--kc-ground`, `--kc-ink`, `--kc-dim`, `--kc-mute`, `--kc-k-warning`
  - `--kc-k-clock`, `--kc-k-date`, `--kc-k-down-title`, `--kc-k-down-since`, `--kc-k-down-body`, `--kc-k-down-foot`

  Also assert that `shell.css` contains no `http` URL, `backdrop-filter`, `animation` or `transition`.
- [ ] **Step 2: Run, expect FAIL.** Run `cd kiosk && npx vitest run test/displayShell.tokens.test.ts`.
- [ ] **Step 3: Vendor the font.** Fetch Schibsted Grotesk (variable `wght`) and `OFL.txt` from github.com/google/fonts `ofl/schibstedgrotesk/`. Check that the file is a TTF (`file` reports TrueType).
- [ ] **Step 4: Add the four tokens** to `tokens.css` and `DESIGN.md`.
- [ ] **Step 5: Write `shell.css` and `index.html`** to the spec's layout:
  - 1366×768 reference; clock top 32px / right 36px; body left 96px, top 190px, right 96px; footer bottom 44px, left 96px.
  - Body copy uses `--kc-k-down-body` and the footer uses `--kc-k-down-foot`.
  - An `<iframe id="wall">` full-viewport with no border; the link-down screen is a sibling, hidden by default.
  - `@font-face` with a relative `fonts/` URL; `cursor: none`.
- [ ] **Step 6: Write `shell.js`:**
  - Polls `/status` every `probeIntervalS` seconds; a fetch error passes null.
  - Applies `nextView(prev, status, loadStartedAt)`, recording `loadStartedAt = Date.now()` whenever it sets the iframe's `src`:
    - **up:** iframe `src = kioskUrl` if it isn't already loaded, or reload it when `reloadOnUp` is set; the screen is hidden.
    - **down/boot:** iframe `src = "about:blank"`; screen shown; copy from `copyFor`.
    - **starting:** both hidden on the ground.
  - Re-renders the clock and copy on a timer aligned to the minute boundary. No other timers.
- [ ] **Step 7: Run again, expect PASS.** Run `npx vitest run test/displayShell.tokens.test.ts && npm test && npm run typecheck`.
- [ ] **Step 8: Check locally.** Run `KIOSK_URL=http://127.0.0.1:1/ KIOSK_DOWN_AFTER=3 KIOSK_SHELL_DIR=kiosk/scripts/display-client/shell python3 kiosk/scripts/display-client/shell_server.py` and confirm `curl -s 127.0.0.1:8090/status` shows `"everUp": false`. Then `curl -sI 127.0.0.1:8090/` should return 200.
- [ ] **Step 9: Commit:** `feat(display-client): link-down shell page`.

### Task 4: Units, setup, removal of the old gate, docs, CI

**Files:**
- Create: `kiosk/systemd/kerchunk-display-shell.service`
- Modify: `kiosk/systemd/kerchunk-display-client.service`
- Modify: `kiosk/scripts/setup-display-client.sh`
- Modify: `kiosk/scripts/display-client/kerchunk-display.default`
- Modify: `kiosk/scripts/display-client/test-display-client-units.sh`
- Delete: `kiosk/scripts/display-client/wait-for-url.sh`
- Delete: `kiosk/scripts/display-client/test-wait-for-url.sh`
- Modify: `docs/DEPLOY.md` (the display-client section)
- Modify: `.github/workflows/ci.yml` (add the display-client tests step)

**Interfaces:**
- Consumes: `shell_server.py` `main()` env contract (Task 1) and the `shell/` directory (Task 3).
- Produces:
  - **Installed paths:** `/usr/local/lib/kerchunk-display/shell_server.py` and `/usr/local/lib/kerchunk-display/shell/`.
  - **Sidecar:** `/etc/systemd/system/kerchunk-display-shell.service` with `User=kiosk`, `Restart=always`, `Environment=` defaults for all four knobs, `EnvironmentFile=-/etc/default/kerchunk-display` and `ExecStart=/usr/bin/python3 /usr/local/lib/kerchunk-display/shell_server.py`.
  - **Display unit:** `Requires=` and `After=kerchunk-display-shell.service`; no `ExecStartPre`; no `TimeoutStartSec=infinity`; `Environment=KIOSK_SHELL_PORT=8090` plus the same `EnvironmentFile`; `--app=http://127.0.0.1:${KIOSK_SHELL_PORT}/`.

- [ ] **Step 1: Update the static tests first** (`test-display-client-units.sh`):
  - the sidecar exists, runs as `User=kiosk` and has `Restart=always`;
  - the display unit has `Requires=kerchunk-display-shell.service`;
  - no `ExecStartPre` and no `wait-for-url` anywhere in the units;
  - `--app=http://127.0.0.1:${KIOSK_SHELL_PORT}/`;
  - both units have `EnvironmentFile=-/etc/default/kerchunk-display`;
  - the defaults file holds no `KIOSK_WAIT_INTERVAL` and lists the three new knobs commented, with values 5/15/8090;
  - setup removes `/usr/local/lib/kerchunk-display/wait-for-url.sh` and deletes only `^KIOSK_WAIT_INTERVAL=` lines (`sed -i '/^KIOSK_WAIT_INTERVAL=/d'`);
  - setup enables the sidecar;
  - nothing in the units references `/home/`.

  Keep the existing checks that still apply.
- [ ] **Step 2: Run, expect the new checks to FAIL.** Run `bash kiosk/scripts/display-client/test-display-client-units.sh`.
- [ ] **Step 3: Implement** the units, defaults, setup and deletions. Rewrite `docs/DEPLOY.md` with the knobs table, the logs commands (`journalctl -u kerchunk-display-shell` for the probe; `-t cage` for Chromium) and the removal of the gate. Add a CI step to the `build-and-test` job, run from the repo root: `python3 -m unittest discover -s kiosk/scripts/display-client -p 'test_*.py' && bash kiosk/scripts/display-client/test-display-client-units.sh`.
- [ ] **Step 4: Run every test, expect PASS.** Run the unittest discover from Task 1, the static test script, then `npm test` and `npm run typecheck` (from `kiosk/`).
- [ ] **Step 5: Commit:** `feat(display-client): serve the shell; drop the wait gate`.

### Task 5: Install and prove on kiosk-old, then PR

- [ ] **Step 1: Install.** Run `sudo bash kiosk/scripts/setup-display-client.sh`. Verify:
  - `/usr/local/lib/kerchunk-display/wait-for-url.sh` is gone;
  - `/etc/default/kerchunk-display` has no `KIOSK_WAIT_INTERVAL`;
  - `systemctl is-active kerchunk-display-shell` reports active;
  - `curl -s 127.0.0.1:8090/status` returns the JSON.
- [ ] **Step 2 (ask the operator first): show the boot state.** Run `sudo systemctl restart kerchunk-display`. After about 20 s, take a screenshot with `XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-0 grim <scratch>/boot.png` and read it. Expected: "No link to kiosk yet", in the wall font, with a live clock. (kiosk.local isn't serving, which is the real case.)
- [ ] **Step 3: Show up, down and recovery against a stand-in.**
  - Serve a stand-in page: `python3 -m http.server 8099 --bind 0.0.0.0 --directory <scratch>/fake` (a page saying "FAKE DASHBOARD").
  - Set `KIOSK_URL=http://127.0.0.1:8099/` in the knob file, then `sudo systemctl restart kerchunk-display-shell` (asking first) so the sidecar re-reads the setting.
  - Screenshot: the stand-in page shows.
  - Stop the stand-in. After more than 15 s, screenshot: "No link to kiosk", "Down since {time of stop}".
  - `pkill -f snap/chromium`. After it restarts, screenshot: the same "Down since" time is kept.
  - Restart the stand-in. Within 10 s, screenshot: the stand-in page is back.
- [ ] **Step 4: Restore.** Set `KIOSK_URL=http://kiosk.local:8080/dashboard` and restart both units (asking first). Expected: the boot state.
- [ ] **Step 5: Push and open the PR** (body: `Part of #379`, the screenshots described, the pending kiosk.local items). Merge after CI is green, then clean up per CLAUDE.md.

---

### Task 6: Settling against burn-in (spec addendum, card C2)

**Files:**
- Modify: `kiosk/scripts/display-client/shell/view.js`, `view.d.ts`, `index.html`, `shell.js`, `shell.css`
- Modify: `kiosk/scripts/display-client/shell_server.py`, `test_shell_server.py`
- Modify: `kiosk/systemd/kerchunk-display-shell.service`, `kerchunk-display.default`, `test-display-client-units.sh`, `docs/DEPLOY.md`
- Modify: `kiosk/src/frontend/tokens.css`, `DESIGN.md`, `kiosk/test/displayShell.tokens.test.ts`
- Test: `kiosk/test/displayShell.view.test.ts`

**Interfaces:**
- Status gains `settleAfterS: number`, `settledLight: number` (percent), `settledMoveS: number`.
- `settleFor(view: View, status: Status, nowMs: number): { slot: number, fx: number, fy: number } | null` — null unless down/boot and `nowMs − since ≥ settleAfterS·1000`; `slot = floor(nowMs / (settledMoveS·1000))`; fx, fy in [0, 1].
- `settledCopyFor(view: View, host: string, now: Date): { time: string, date: string, line: string, next: string } | null`
- `nextTickIn(nowMs: number, moveS: number): number` — ms to the next minute or move boundary, whichever is first.

- [ ] Failing tests: settleFor null before the threshold, for up/starting, and for a boot view settles from startedAt; consecutive slots land in non-neighbouring cells (|Δcol| = 2 or |Δrow| = 2) for 200 slots; fx, fy always in [0, 1]; same slot → same spot. settledCopyFor down: "No link to kiosk for 2 hours 5 minutes" / "Check the Pi at kiosk.local."; boot: "No link to kiosk yet, trying since 7:11 PM". nextTickIn(…, 60) is the minute boundary; (…, 30) the half minute.
- [ ] Failing python test: /status carries the three settle keys; env knobs reach it.
- [ ] Failing token test: `--kc-k-down-clock 7rem`, `--kc-k-down-line 2rem`, `--kc-k-down-small 1.375rem`, shared with the shell.
- [ ] Failing unit-script checks: the shell unit sets the three defaults; the default file documents them.
- [ ] Implement; shell.js places the card in px from fx/fy and its measured size, sets opacity from settledLight (clamped 10–100), and ticks with nextTickIn.
- [ ] Prove on the TV with a stand-in and `KIOSK_SETTLE_AFTER=30`, `KIOSK_SETTLED_MOVE=60`: full screen, then the card, then a jump; recovery from the settled card.
