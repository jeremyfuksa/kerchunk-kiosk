# Display-only client — design

**Date:** 2026-12-15 · **Status:** approved

## Intent

The Kerchunk backend moved to `kiosk.local`. The old appliance laptop (now
hostname `kiosk-old`) becomes a **display only**: cage + Chromium showing
`http://kiosk.local:8080/dashboard` on its HDMI output. Everything else of the
old backend role is archived, then removed from it.

## Goals

- The HDMI screen shows the kiosk.local dashboard, boots straight into it, and
  survives kiosk.local being down at boot (waits rather than freezing on a
  Chromium error page).
- The display setup lives in this repo (installable from a fresh clone), and the
  running machine needs no repo checkout at runtime.
- Nothing unique is lost: unmerged git work goes to GitHub as `archive/*`
  branches; state, footage and research files go to kiosk.local as a checksummed
  tarball before any local delete.

## Non-goals

- Changing the backend, the dashboard, or anything on kiosk.local beyond
  receiving the archive.
- Migrating `history.db` / `reception.db` into kiosk.local's live backend
  (archived only; the operator can import later).

## Anti-goals

- Deleting anything before its archive copy is verified.
- A display unit that still depends on `~/kerchunk-kiosk` existing.

## Approaches

1. **Archive, then delete** (picked by the operator) — push unmerged work to
   `archive/*`, copy files to kiosk.local, verify, then remove.
2. Delete only fully-pushed folders, leave the rest — leaves the box half-clean.
3. Stop/disable services, keep all files — no cleanup.

## Decided

- URL: `http://kiosk.local:8080/dashboard`.
- Knob: `/etc/default/kerchunk-display` → `KIOSK_URL=…` (plus
  `KIOSK_WAIT_INTERVAL`, seconds between readiness probes, default 2).
- Kept on the machine: logind lid drop-in, `video=eDP-1:d` cmdline, disabled
  display manager, snap Chromium, `wlrctl`, sudoers, `campfire/`,
  `keyrings-pre-kiosk-backup/`.
- Removed: `kerchunk-kiosk` backend unit + override, timelapse capture/encode
  units + timer, `/var/lib/kerchunk-kiosk`, `~/timelapse`, the repo clones,
  research/screenshot folders, loose home-dir artifacts, the old per-repo Claude
  project memory.

## Builder's calls

- Runtime scripts install to `/usr/local/lib/kerchunk-display/`
  (`wait-for-url.sh`, `park-cursor.sh`), so the cursor-park unit stops pointing
  into the repo.
- Proof on hardware runs the new unit against the still-running local backend
  first (`KIOSK_URL=http://localhost:8080/dashboard`), then flips to kiosk.local.

## Known open item (out of scope, flagged)

jeremyfuksa.com polls `http://kiosk:8080` over the tailnet. No tailnet node is
named `kiosk` today (this box is `kiosk-old`; kiosk.local isn't on the tailnet),
so that site's kiosk feed depends on kiosk.local joining the tailnet as `kiosk`.
