// How a world is set up beyond its seed and width. The public world and offline games use the
// defaults, which generate exactly what they always have. Private rooms (v0.6) can change them.

export type Hazard = 'low' | 'normal' | 'high';
export const HAZARDS: readonly Hazard[] = ['low', 'normal', 'high'];

export interface WorldOptions {
  /** How many gas pockets, boulders, vents and magma seams generation puts in. */
  hazard: Hazard;
  /** Dug tunnels near the surface freeze shut again. */
  refreeze: boolean;
  /** Ore prices move with sales. Off: ore always sells at list price. */
  market: boolean;
}

export const DEFAULT_OPTIONS: Readonly<WorldOptions> = { hazard: 'normal', refreeze: true, market: true };

/** Multipliers on the chance per tile of each hazard, and a shift on the magma noise threshold (higher = less magma). */
export const HAZARD_SCALE: Record<Hazard, { chance: number; magma: number }> = {
  low: { chance: 0.5, magma: 0.04 },
  normal: { chance: 1, magma: 0 },
  high: { chance: 1.75, magma: -0.04 },
};

export function withDefaults(o?: Partial<WorldOptions> | null): WorldOptions {
  return {
    hazard: o?.hazard && HAZARDS.includes(o.hazard) ? o.hazard : DEFAULT_OPTIONS.hazard,
    refreeze: typeof o?.refreeze === 'boolean' ? o.refreeze : DEFAULT_OPTIONS.refreeze,
    market: typeof o?.market === 'boolean' ? o.market : DEFAULT_OPTIONS.market,
  };
}
