// A sliding-window counter per key (usually an IP), shared wherever the same limit has to hold
// across every world: new accounts, new rooms, bad room codes.

export class RateWindow {
  private hits = new Map<string, number[]>();

  constructor(
    public max: number,
    private windowMs: number,
    private mapMax = 4096,
  ) {}

  private recent(key: string, now: number): number[] {
    const prev = this.hits.get(key);
    return prev ? prev.filter((t) => t > now - this.windowMs) : [];
  }

  /** How many hits this key has in the window. */
  count(key: string, now: number): number {
    return this.recent(key, now).length;
  }

  /** Record a hit unconditionally. */
  hit(key: string, now: number): void {
    const list = this.recent(key, now);
    list.push(now);
    // Refresh insertion order so eviction drops the stalest keys first.
    this.hits.delete(key);
    this.hits.set(key, list);
    if (this.hits.size > this.mapMax) {
      const cutoff = now - this.windowMs;
      for (const [k, ts] of this.hits) {
        if (ts.every((t) => t <= cutoff)) this.hits.delete(k);
        if (this.hits.size <= this.mapMax) break;
      }
      while (this.hits.size > this.mapMax) {
        const oldest = this.hits.keys().next().value;
        if (oldest === undefined) break;
        this.hits.delete(oldest);
      }
    }
  }

  /** True and recorded if the key is under the limit; false (and not recorded) if it is not. */
  allow(key: string, now: number): boolean {
    if (this.count(key, now) >= this.max) {
      // Keep the pruned list so the map doesn't hold stale entries.
      this.hits.set(key, this.recent(key, now));
      return false;
    }
    this.hit(key, now);
    return true;
  }
}
