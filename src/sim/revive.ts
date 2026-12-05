// Turn stored or received player data back into a valid Player, filling in anything added
// since it was written and never leaving the rig inside rock.

import { ITEM_ORDER, newItems } from './items';
import { newPlayer, placeRig, statsOf, type HurtCause, type Player } from './player';
import { rigBlocked } from './rig';
import { LOGS } from './story';
import { MINERAL_INDEX } from './tiles';
import { UPGRADES, UPGRADE_ORDER, newUpgrades } from './upgrades';
import type { World } from './world';

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const CAUSES = new Set<HurtCause>(['fall', 'gas', 'magma', 'heat', 'rock', 'steam', 'fuel', 'frost']);

export function revivePlayer(world: World, raw: unknown): Player {
  const src = (obj(raw) ?? {}) as Partial<Player>;
  const base = newPlayer(world, typeof src.name === 'string' ? src.name : 'Miner');

  const upgrades = newUpgrades();
  const rawUp = obj(src.upgrades);
  if (rawUp) {
    for (const k of UPGRADE_ORDER) upgrades[k] = Math.max(0, Math.min(UPGRADES[k].tiers.length - 1, Math.floor(num(rawUp[k], 0))));
  }

  const items = newItems();
  const rawItems = obj(src.items);
  if (rawItems) {
    for (const k of ITEM_ORDER) items[k] = Math.max(0, Math.floor(num(rawItems[k], 0)));
  } else {
    Object.assign(items, base.items);
  }

  const cargo: Record<string, number> = {};
  const rawCargo = obj(src.cargo);
  if (rawCargo) {
    for (const [k, v] of Object.entries(rawCargo)) {
      if (!Object.hasOwn(MINERAL_INDEX, k)) continue;
      const n = Math.floor(num(v, 0));
      if (n > 0) cargo[k] = n;
    }
  }

  const rawStats = obj(src.stats);
  const stats = {
    deepest: Math.max(0, num(rawStats?.deepest, 0)),
    earned: Math.max(0, num(rawStats?.earned, 0)),
    trips: Math.max(0, Math.floor(num(rawStats?.trips, 0))),
    dug: Math.max(0, Math.floor(num(rawStats?.dug, 0))),
    rescues: Math.max(0, Math.floor(num(rawStats?.rescues, 0))),
    deaths: Math.max(0, Math.floor(num(rawStats?.deaths, 0))),
    relics: Math.max(0, Math.floor(num(rawStats?.relics, 0))),
    hearths: Math.max(0, Math.floor(num(rawStats?.hearths, 0))),
    hearthBest: Math.max(0, num(rawStats?.hearthBest, 0)),
  };

  const p: Player = {
    ...base,
    cash: Math.max(0, num(src.cash, 0)),
    upgrades,
    items,
    cargo,
    rig: { ...base.rig },
    stats,
    seen: Array.isArray(src.seen) ? src.seen.filter((k): k is string => typeof k === 'string') : [],
    logs: Array.isArray(src.logs) ? [...new Set(src.logs.filter((k): k is number => Number.isInteger(k) && k >= 0 && k < LOGS.length))] : [],
    prestige: Math.max(0, Math.floor(num(src.prestige, 0))),
  };

  const st = statsOf(p);
  const r = p.rig;
  const rawRig = obj(src.rig);
  if (rawRig) {
    const rawDrill = obj(rawRig.drill);
    const rawX = rawDrill ? rawDrill.sx : rawRig.x;
    const rawY = rawDrill ? rawDrill.sy : rawRig.y;
    r.x = typeof rawX === 'number' ? rawX : NaN;
    r.y = typeof rawY === 'number' ? rawY : NaN;
    r.vx = num(rawRig.vx, 0);
    r.vy = num(rawRig.vy, 0);
    r.facing = rawRig.facing === -1 ? -1 : 1;
    r.grounded = typeof rawRig.grounded === 'boolean' ? rawRig.grounded : base.rig.grounded;
    r.thrusting = Boolean(rawRig.thrusting);
    r.drill = null;
    r.fuel = Math.max(0, Math.min(st.tank, num(rawRig.fuel, st.tank)));
    r.hull = Math.max(0, Math.min(st.maxHull, num(rawRig.hull, st.maxHull)));
    r.stalled = Boolean(rawRig.stalled);
    r.wrecked = Boolean(rawRig.wrecked);
    r.wreckedBy = typeof rawRig.wreckedBy === 'string' && CAUSES.has(rawRig.wreckedBy as HurtCause) ? (rawRig.wreckedBy as HurtCause) : null;
    r.cold = Boolean(rawRig.cold);
    r.hot = Boolean(rawRig.hot);
    r.scald = Boolean(rawRig.scald);
  } else {
    r.fuel = st.tank;
    r.hull = st.maxHull;
  }

  if (!Number.isFinite(r.x) || !Number.isFinite(r.y) || r.x < 1 || r.x > world.w - 1 || r.y < 0 || r.y > world.h - 1 || rigBlocked(world, r.x, r.y)) {
    const sp = world.spawn();
    placeRig(r, sp.x, sp.y);
  }
  return p;
}
