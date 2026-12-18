// Rarity for the latch (#386, spec "What the visual gets"): how unusual a signal is for this hour,
// against its own history. 0 = heard at this hour on every recorded day; 1 = never at this hour.
// Keyed by frequency (history keeps no channel id). One query per local hour, cached.

export interface HourPresenceSource {
  hourPresence(sinceMs: number, untilMs: number, hour: number): { days: Map<number, number>; covered: number };
}

const DAY_MS = 86_400_000;

/** Pure: the share of recorded days this frequency was NOT heard in this hour. */
export function rarityFrom(daysHeard: number, daysCovered: number): number | null {
  if (daysCovered <= 0) return null;
  return Math.round((1 - Math.min(1, daysHeard / daysCovered)) * 100) / 100;
}

export class RarityIndex {
  private key = "";
  private cache: { days: Map<number, number>; covered: number } = { days: new Map(), covered: 0 };

  constructor(private readonly source: HourPresenceSource, private readonly lookbackDays = 30) {}

  rarity(freq: number, now: number): number | null {
    const d = new Date(now);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}`;
    if (key !== this.key) {
      this.key = key;
      try {
        this.cache = this.source.hourPresence(now - this.lookbackDays * DAY_MS, now, d.getHours());
      } catch (e) {
        console.error(`[latch] rarity: ${(e as Error).message}`);
        this.cache = { days: new Map(), covered: 0 };
      }
    }
    return rarityFrom(this.cache.days.get(freq) ?? 0, this.cache.covered);
  }
}
