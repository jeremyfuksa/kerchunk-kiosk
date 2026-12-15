# Display-only client Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn `kiosk-old` into a display that shows `http://kiosk.local:8080/dashboard`, after archiving and removing the old backend role.

**Architecture:** A new display-client unit (cage + Chromium) whose ExecStart runs a readiness wait on `$KIOSK_URL` then execs Chromium; URL lives in `/etc/default/kerchunk-display`. Runtime scripts install outside the repo. Old services and files are archived (GitHub branches + a tarball on kiosk.local) and then deleted.

**Tech Stack:** bash, systemd, cage, snap Chromium, wlrctl, git/gh, ssh/rsync.

**Spec:** `docs/superpowers/specs/2026-12-15-display-only-client-design.md`

## Global Constraints

- URL default: `http://kiosk.local:8080/dashboard`; knob file `/etc/default/kerchunk-display` (`KIOSK_URL`, `KIOSK_WAIT_INTERVAL=2`).
- Runtime scripts live in `/usr/local/lib/kerchunk-display/`; no installed unit may reference `/home/kiosk/kerchunk-kiosk`.
- Nothing is deleted before its archive is verified (GitHub ref exists / tarball sha256 matches on kiosk.local).
- `systemctl restart|stop kerchunk-display` / `kerchunk-kiosk` need operator confirmation at the moment of running (interrupts the screen/audio).
- PR after hardware proof; merge with `gh pr merge <n> --merge --delete-branch`.

## Review Focus

- kiosk.local down at boot → screen waits (log line every probe interval), then shows the dashboard once it answers; never a stuck Chromium error page. Tested in Task 2 Step 2.
- kiosk.local returns non-2xx (e.g. 502 from a proxy, 404 path) → treat as not ready; only 2xx/3xx launches. Tested in Task 2 Step 2.
- `/etc/default/kerchunk-display` missing → unit still starts with the built-in default URL. Tested in Task 3 Step 3.
- mDNS (`kiosk.local`) not yet resolvable at early boot → same as down: keep waiting. Covered by the wait loop (curl fails on resolution).
- Backend restarts mid-session → the dashboard's own WS reconnect; `POST /api/kiosk/reload` on kiosk.local must still reach this wall (Task 4 Step 3).
- Page crashes while Chromium stays up → stays crashed: `WallWatchdog` only restarts a *local* `kerchunk-display` (#379). Not solved here; recorded as an open item on #379.

---

### Task 1: Archive unmerged git work to GitHub

**Files:** none (git refs only).

- [ ] **Step 1:** In `~/kerchunk-kiosk`, for each branch in `git branch --no-merged origin/main` that is not identical to its upstream (`deploy/cb-fernsdr-hf`, `feat/glass-lightning`, `proof/fixes`, `tmp/proof-cb-wall`, plus `feat/cb-fernsdr` / `fix/cb-am-carrier-gate` only if ahead of origin), push as `archive/<branch-name-with-/-as-->`: `git push origin <branch>:refs/heads/archive/<name>`.
- [ ] **Step 2:** Push the stash commit: `git push origin stash@{0}:refs/heads/archive/silent-chatter-stash`.
- [ ] **Step 3:** In `~/kerchunk-hf` (detached at origin/main, dirty native files): `git switch -c archive/hf-native-cli-wip`, commit the 4 modified files (`wip: native cli/outputs edits from kiosk-old`), push.
- [ ] **Step 4: Verify:** `git ls-remote origin 'refs/heads/archive/*'` lists every ref above, each SHA equal to the local source.

### Task 2: `wait-for-url.sh`

**Files:**
- Create: `kiosk/scripts/display-client/wait-for-url.sh`

**Interfaces:**
- Produces: `wait-for-url.sh <url> -- <cmd...>` — polls `<url>` with `curl -fsS -o /dev/null --max-time 5` every `${KIOSK_WAIT_INTERVAL:-2}`s until it returns 2xx/3xx (curl `-f` fails ≥400; follow no redirects), logging `[wait-for-url] waiting for <url>` on the first and every 30th failure and `[wait-for-url] <url> is up` on success, then `exec`s `<cmd...>`. No timeout.

- [ ] **Step 1:** Write the script (`set -euo pipefail`, `bash -n` clean).
- [ ] **Step 2: Test against a throwaway server:**
  - `KIOSK_WAIT_INTERVAL=1 ./wait-for-url.sh http://127.0.0.1:8765/ -- echo LAUNCHED &`, wait 3 s → only "waiting" logged, no LAUNCHED.
  - Start `python3 -m http.server 8765 --bind 127.0.0.1` in an empty scratch dir → "is up" then `LAUNCHED` within 2 s.
  - Repeat with `http://127.0.0.1:8765/missing` → never launches (404).
- [ ] **Step 3: Commit** `feat(display-client): wait-for-url readiness gate`.

### Task 3: Display-client unit, defaults file, setup script

**Files:**
- Create: `kiosk/systemd/kerchunk-display-client.service`
- Create: `kiosk/systemd/kerchunk-cursor-park-client.service`
- Create: `kiosk/scripts/display-client/kerchunk-display.default`
- Create: `kiosk/scripts/setup-display-client.sh`

**Interfaces:**
- Consumes: `wait-for-url.sh` (Task 2), existing `kiosk/scripts/park-cursor.sh`.
- Produces: installed `/etc/systemd/system/kerchunk-display.service` (same name as today, so the cursor-park `PartOf=` keeps working), `/etc/systemd/system/kerchunk-cursor-park.service`, `/etc/default/kerchunk-display`, `/usr/local/lib/kerchunk-display/{wait-for-url.sh,park-cursor.sh}`.

- [ ] **Step 1:** Unit = `kerchunk-display-ubuntu.service` minus `After=/Wants=kerchunk-kiosk.service`, plus `After=network-online.target`, `Wants=network-online.target`, `Environment=KIOSK_URL=http://kiosk.local:8080/dashboard`, `EnvironmentFile=-/etc/default/kerchunk-display`, and `ExecStart=/usr/bin/cage -- /usr/local/lib/kerchunk-display/wait-for-url.sh ${KIOSK_URL} -- /snap/bin/chromium <same flags> --app=${KIOSK_URL}`. Cursor-park unit = the ubuntu one with `ExecStart=/usr/local/lib/kerchunk-display/park-cursor.sh`.
- [ ] **Step 2:** Defaults file: commented `KIOSK_URL=http://kiosk.local:8080/dashboard` and `KIOSK_WAIT_INTERVAL=2` (uncommented). Setup script: installs scripts (0755), units, defaults file only if absent (never clobbers a tuned knob), the logind lid drop-in and grub `video=eDP-1:d consoleblank=0` (copied idempotently from `setup-kiosk-ubuntu.sh`), `apt install -y cage wlrctl curl`, `daemon-reload`, `enable` both units. Does not start/restart anything; prints "restart kerchunk-display to apply".
- [ ] **Step 3: Verify:** `systemd-analyze verify kiosk/systemd/kerchunk-display-client.service kiosk/systemd/kerchunk-cursor-park-client.service` clean (path-only warnings acceptable pre-install); `grep -r /home/kiosk/kerchunk-kiosk kiosk/systemd/*-client.service` → no match; with the defaults file renamed away, `systemctl show -p Environment` after install still shows the built-in `KIOSK_URL`.
- [ ] **Step 4:** Add a "Display-only client" section to `docs/DEPLOY.md` (setup command, knob location, how to change URL). Commit `feat(display-client): systemd unit + setup for display-only laptops`.

### Task 4: Install and prove on hardware

- [ ] **Step 1:** Run `kiosk/scripts/setup-display-client.sh`. Write `/etc/default/kerchunk-display` with `KIOSK_URL=http://localhost:8080/dashboard` (proof against the still-running local backend).
- [ ] **Step 2 (confirm with operator first):** `sudo systemctl restart kerchunk-display`. Verify: `journalctl -u kerchunk-display -n 30` shows "is up"; `grim` screenshot via `WAYLAND_DISPLAY=wayland-0` shows the dashboard.
- [ ] **Step 3:** Set `KIOSK_URL=http://kiosk.local:8080/dashboard`, restart (confirm). Verify: journal shows "waiting for http://kiosk.local:8080/dashboard" while kiosk.local is not serving; once it serves, "is up" and screenshot shows its dashboard.
- [ ] **Step 3b:** `pkill -f snap/chromium` → journal shows the unit restart and the dashboard back within ~15 s (screenshot). When kiosk.local serves: `curl -X POST http://kiosk.local:8080/api/kiosk/reload` → wall visibly reloads.
- [ ] **Step 4:** Push branch, open PR (body: `Part of #379`; list which #379 done-items were proven and which await kiosk.local) (spec + plan + Task 2–3 files), merge, clean up per CLAUDE.md.

### Task 5: Archive files to kiosk.local (needs operator to have accepted kiosk.local's SSH host key)

- [ ] **Step 1:** `sudo tar -C / -czf <scratch>/kiosk-old-archive-2026-12-15.tgz` of: `var/lib/kerchunk-kiosk`, `home/kiosk/timelapse`, `home/kiosk/{kiosk-iq,hissab,dsdtools,camcap,kerchunk-verify,screens,shots,kc-shots}`, home-dir `*.png *.wav *.json *.html chromelog.txt`. Record `sha256sum`.
- [ ] **Step 2:** `ssh kiosk.local mkdir -p ~/kiosk-old-archive && rsync -a --partial` the tarball + `.sha256` there.
- [ ] **Step 3: Verify:** `ssh kiosk.local 'cd ~/kiosk-old-archive && sha256sum -c *.sha256'` → `OK`; `tar -tzf` on the remote lists `var/lib/kerchunk-kiosk/config.json` and `history.db`.

### Task 6: Remove the old role

**Gate:** kiosk.local answers `curl -fsS http://kiosk.local:8080/api/status` and the screen shows its dashboard (the way back #380 wanted is then the Task 5 archive + GitHub, not an installed backend).

- [ ] **Step 1 (confirm with operator first — stops audio):** `sudo systemctl disable --now kerchunk-kiosk kerchunk-timelapse kerchunk-timelapse-encode.timer`; remove those unit files, `kerchunk-timelapse-encode.service`, and `/etc/systemd/system/kerchunk-kiosk.service.d/`; `daemon-reload`.
- [ ] **Step 2:** Delete (only after Tasks 1 and 5 verified): `/var/lib/kerchunk-kiosk`, `~/timelapse`, `~/kerchunk-kiosk`, `~/kerchunk-hf`, `~/{kiosk-iq,hissab,dsdtools,camcap,kerchunk-verify,chrome-verify,screens,shots,kc-shots}`, the archived home-dir loose files, the local tarball, `~/.claude/projects/-home-kiosk-kerchunk-kiosk`.
- [ ] **Step 3: Verify:** `systemctl list-unit-files 'kerchunk*'` → only `kerchunk-display.service`, `kerchunk-cursor-park.service`; `systemctl is-active kerchunk-display` → active; `grep -r kerchunk-kiosk /etc/systemd/system` → nothing; reboot-free check that screen still shows dashboard (screenshot).
- [ ] **Step 4:** Update auto-memory: add a project memory "kiosk-old is display-only for kiosk.local; knob at /etc/default/kerchunk-display".
