// Keeps the wall's LightningState fed (spec 2026-10-13 glass lightning). WS
// "lightning" events carry fresh flashes; poll() fills in from
// /api/lightning on page load and as a 60-s backstop for events missed across
// a backend restart. Dedupe lives in LightningState, so overlap is harmless.
import type { Flash } from "../../backend/lightning/types.js";

export interface LightningSyncDeps {
  fetchSince: (since: number) => Promise<Flash[] | null>;
  onFlashes: (flashes: Flash[]) => void;
  /** replayDelayMs + 30 s: everything that could still bloom. */
  lookbackMs: number;
  now?: () => number;
}

export class LightningSync {
  private inFlight: Promise<void> | null = null;
  private readonly now: () => number;

  constructor(private readonly d: LightningSyncDeps) {
    this.now = d.now ?? Date.now;
  }

  poll(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const f = await this.d.fetchSince(this.now() - this.d.lookbackMs);
        if (f && f.length > 0) this.d.onFlashes(f);
      } catch { /* the next poll or WS event recovers */ } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  ingest(flashes: Flash[]): void {
    if (flashes.length > 0) this.d.onFlashes(flashes);
  }
}

// Abort a hung request so it can't pin inFlight and starve the 60-s backstop.
const FETCH_TIMEOUT_MS = 15_000;

export async function httpFetchSince(since: number): Promise<Flash[] | null> {
  const r = await fetch(`/api/lightning?since=${Math.floor(since)}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!r.ok) return null;
  const j = await r.json() as { flashes?: unknown };
  return Array.isArray(j.flashes) ? j.flashes as Flash[] : null;
}
