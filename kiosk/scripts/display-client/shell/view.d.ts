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
