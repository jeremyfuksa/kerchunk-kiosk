// Types for view.js (the shell page loads the .js directly; no build step).

/** GET /status from shell_server.py */
export interface Status {
  lastProbeOk: boolean | null;
  everUp: boolean;
  lastUpAt: number | null;
  startedAt: number;
  failStartedAt: number | null;
  downAfterS: number;
  probeIntervalS: number;
  kioskUrl: string;
  now: number;
  /** seconds on the full screen before the card settles (KIOSK_SETTLE_AFTER) */
  settleAfterS: number;
  /** the settled card's opacity, percent (KIOSK_SETTLED_LIGHT) */
  settledLight: number;
  /** seconds between the card's jumps (KIOSK_SETTLED_MOVE) */
  settledMoveS: number;
  /** seconds without a beat from the dashboard before the frame is reloaded (KIOSK_FRAME_STALE) */
  frameStaleS: number;
  /** the longest wait between reloads while they keep failing, seconds (KIOSK_FRAME_MAX_WAIT) */
  frameMaxWaitS: number;
}

/** The frame watch (#379): see view.js. */
export interface FrameWatch {
  armed: boolean;
  lastBeatAt: number | null;
  loadAt: number | null;
  waitMs: number;
}

export interface View {
  kind: "starting" | "boot" | "up" | "down";
  since: number | null;
  blipSince: number | null;
  reloadOnUp: boolean;
}

export function nextView(prev: View | null, status: Status | null, loadStartedAt: number | null): View;
export function formatDuration(ms: number): string;
export function formatClock(d: Date): { time: string; date: string };
export function hostOf(url: string): string;
export function copyFor(
  view: View,
  host: string,
  now: Date,
): { title: [string, string]; since: string; next: string; foot: string } | null;
export function settleFor(view: View, status: Status, nowMs: number): { slot: number; fx: number; fy: number } | null;
export function settledCopyFor(
  view: View,
  host: string,
  now: Date,
): { time: string; date: string; line: string; next: string } | null;
export function nextTickIn(nowMs: number, moveS: number): number;
export function splitClock(time: string): [string, string, string];
export function frameWatchStart(staleMs: number): FrameWatch;
export function frameBeat(w: FrameWatch, now: number, staleMs: number): FrameWatch;
export function frameLoaded(w: FrameWatch, now: number): FrameWatch;
export function frameStale(w: FrameWatch, now: number): boolean;
export function frameReloaded(w: FrameWatch, now: number, maxMs: number): FrameWatch;
