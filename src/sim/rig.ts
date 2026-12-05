// Rig physics and digging, one fixed step at a time. Pure logic: the client runs it now,
// and the server will run the same code to stay authoritative.

import { ITEMS, type ItemKey } from './items';
import { RIG_H, RIG_W, cargoCount, placeRig, statsOf, type DrillDir, type HurtCause, type Player, type Rig } from './player';
import { MINERALS, T, isBlastable, isDiggable, isSolid, tileDef } from './tiles';
import { BLIZZARD, STEAM, ambientTemp, blizzardAt, steamAt, windDir } from './weather';
import { SKY, type World } from './world';

export const STEP = 1 / 60;

export const PHYS = {
  gravity: 20,
  terminal: 22,
  accelX: 28,
  maxVX: 4.5,
  frictionGround: 30,
  frictionAir: 5,
  thrust: 34,
  maxUp: 5.5,
  /** Impact speed (tiles/s) that does no damage: about three tiles of free fall. */
  fallSafe: 11,
  fallDamage: 2.6,
  /** Seconds per unit of hardness with the stock drill. */
  digTime: 0.42,
  minDigTime: 0.1,
  /** Fastest a stalled rig sinks under its parachute. Slow enough to land unhurt. */
  chute: 3,
};

/** Fuel burn in litres per second. */
export const BURN = { idle: 0.03, move: 0.08, thrust: 0.22, drill: 0.18 };

/** Share of the tank a meltwater pocket refills, and the least it gives. */
export const MELT_FUEL = { share: 0.4, min: 4 };

export const HAZARD = {
  /** Extra fuel burn per °C below the heater's range. */
  coldBurn: 0.03,
  /** Drill slowdown per °C below the heater's range. */
  coldDrill: 0.015,
  /** Hull damage per second per °C above the radiator's range. */
  heat: 0.05,
  magma: 15,
  gasBase: 6,
  gasPerDepth: 0.06,
};

export interface Input {
  left: boolean;
  right: boolean;
  up: boolean;
  down: boolean;
}

export const noInput = (): Input => ({ left: false, right: false, up: false, down: false });

export type { HurtCause };

export type SimEvent =
  | { t: 'dig-start'; x: number; y: number; tile: number }
  | { t: 'dug'; x: number; y: number; tile: number }
  | { t: 'pickup'; mineral: number }
  /** Drilled a meltwater pocket and cracked it into this many litres of fuel. */
  | { t: 'refill'; litres: number }
  | { t: 'cargo-full'; mineral: number }
  | { t: 'hurt'; amount: number; cause: HurtCause }
  | { t: 'land'; speed: number }
  | { t: 'blast'; x: number; y: number; r: number; cause: 'gas' | 'charge' }
  /** A loose boulder or slab shakes: it drops in a moment. */
  | { t: 'loose'; x: number; y: number }
  /** It drops. */
  | { t: 'fall'; x: number; y: number; tile: number }
  /** A falling tile broke apart on a rig, or had nowhere to land. */
  | { t: 'crash'; x: number; y: number; tile: number }
  /** A falling tile landed hard. */
  | { t: 'thump'; x: number; y: number }
  /** Magma started to pour into a tunnel. */
  | { t: 'pour'; x: number; y: number }
  | { t: 'flare'; x: number; y: number }
  | { t: 'item'; item: ItemKey }
  /** The tank ran dry and the rig burned a Fuel Cell by itself. `left` is how many remain. */
  | { t: 'reserve'; left: number }
  | { t: 'stalled' }
  /** Touched a Halvorsen recorder for the first time. `id` is an index into LOGS. */
  | { t: 'log'; id: number }
  /** The Hearth is drawing breath: a freezing pulse lands in `inSeconds`. */
  | { t: 'hearth-charge'; inSeconds: number }
  /** The pulse. `hit` is whether the rig was on the ground for it. */
  | { t: 'hearth-pulse'; hit: boolean }
  /** A vent broke. `left` is how many remain. */
  | { t: 'hearth-vent'; left: number }
  /** All four vents are gone and the heart is exposed. */
  | { t: 'hearth-open' }
  /** The heart is broken. The Hollow is coming down: climb. */
  | { t: 'hearth-broken' }
  | { t: 'wrecked'; cause: HurtCause };

const EPS = 1e-6;

/** Depth in tiles of the rig's underside below the surface. */
export const rigDepth = (r: Rig) => r.y + RIG_H / 2 - SKY;

export function hurt(p: Player, amount: number, cause: HurtCause, ev: SimEvent[], announce: boolean): void {
  const r = p.rig;
  if (r.wrecked || amount <= 0) return;
  r.hull = Math.max(0, r.hull - amount);
  if (announce) ev.push({ t: 'hurt', amount, cause });
  if (r.hull <= 0) wreck(r, cause, ev);
}

function wreck(r: Rig, cause: HurtCause, ev: SimEvent[]): void {
  r.wrecked = true;
  r.wreckedBy = cause;
  r.stalled = false;
  r.thrusting = false;
  r.drill = null;
  r.vx = 0;
  r.vy = 0;
  ev.push({ t: 'wrecked', cause });
}

/**
 * Roughly the fuel it takes to fly straight up to the surface from here, with a margin for
 * the climb not being a straight line. The HUD marks it on the fuel gauge.
 */
export function fuelToSurface(p: Player, world: World): number {
  const d = rigDepth(p.rig);
  if (d <= 0) return 0;
  const s = statsOf(p);
  const cold = Math.max(0, s.minTemp - ambientTemp(world, d));
  const seconds = d / (PHYS.maxUp * s.engine);
  return seconds * (BURN.idle + BURN.move + BURN.thrust) * (1 + cold * HAZARD.coldBurn) * 1.2;
}

function overlapsSolid(world: World, x: number, y: number): { x0: number; x1: number; y0: number; y1: number; hit: boolean } {
  const x0 = Math.floor(x - RIG_W / 2 + EPS);
  const x1 = Math.floor(x + RIG_W / 2 - EPS);
  const y0 = Math.floor(y - RIG_H / 2 + EPS);
  const y1 = Math.floor(y + RIG_H / 2 - EPS);
  let hit = false;
  for (let ty = y0; ty <= y1 && !hit; ty++) for (let tx = x0; tx <= x1; tx++) if (isSolid(world.get(tx, ty))) { hit = true; break; }
  return { x0, x1, y0, y1, hit };
}

/** True if a rig centred at (x, y) would overlap solid ground. */
export function rigBlocked(world: World, x: number, y: number): boolean {
  return overlapsSolid(world, x, y).hit;
}

function moveX(r: Rig, world: World, dx: number): void {
  if (dx === 0) return;
  r.x += dx;
  const o = overlapsSolid(world, r.x, r.y);
  if (!o.hit) return;
  r.x = dx > 0 ? o.x1 - RIG_W / 2 : o.x0 + 1 + RIG_W / 2;
  r.vx = 0;
}

/** Returns the impact speed when the rig lands this step, else 0. */
function moveY(r: Rig, world: World, dy: number, ev: SimEvent[]): number {
  let impact = 0;
  if (dy !== 0) {
    r.y += dy;
    if (r.y < RIG_H / 2) {
      r.y = RIG_H / 2;
      r.vy = Math.max(0, r.vy);
    }
    const o = overlapsSolid(world, r.x, r.y);
    if (o.hit) {
      if (dy > 0) {
        r.y = o.y1 - RIG_H / 2;
        impact = r.vy;
      } else {
        r.y = o.y0 + 1 + RIG_H / 2;
        // Rime is thin: thrusting into it from below cracks it open, so a refrozen shaft never traps you.
        if (r.thrusting) {
          for (let tx = o.x0; tx <= o.x1; tx++) {
            if (world.get(tx, o.y0) !== T.RIME) continue;
            world.set(tx, o.y0, T.AIR);
            ev.push({ t: 'dug', x: tx, y: o.y0, tile: T.RIME });
          }
        }
      }
      r.vy = 0;
    }
  }
  r.grounded = r.vy >= 0 && solidUnder(world, r);
  return impact;
}

function solidUnder(world: World, r: Rig): boolean {
  const ty = Math.floor(r.y + RIG_H / 2 + 0.02);
  const x0 = Math.floor(r.x - RIG_W / 2 + EPS);
  const x1 = Math.floor(r.x + RIG_W / 2 - EPS);
  for (let tx = x0; tx <= x1; tx++) if (isSolid(world.get(tx, ty))) return true;
  return false;
}

function inWater(world: World, r: Rig): boolean {
  return world.get(Math.floor(r.x), Math.floor(r.y)) === T.WATER;
}

function touching(world: World, r: Rig, tile: number): boolean {
  const pad = 0.06;
  const x0 = Math.floor(r.x - RIG_W / 2 - pad);
  const x1 = Math.floor(r.x + RIG_W / 2 + pad);
  const y0 = Math.floor(r.y - RIG_H / 2 - pad);
  const y1 = Math.floor(r.y + RIG_H / 2 + pad);
  for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) if (world.get(tx, ty) === tile) return true;
  return false;
}

/** A rig that touches a recorder has its log. The recorder stays where it is for the next miner. */
function collectLogs(p: Player, world: World, ev: SimEvent[]): void {
  const r = p.rig;
  // A little reach, so a rig parked in the tile next door has it without having to nudge in.
  const pad = 0.2;
  const x0 = Math.floor(r.x - RIG_W / 2 - pad);
  const x1 = Math.floor(r.x + RIG_W / 2 + pad);
  const y0 = Math.floor(r.y - RIG_H / 2 - pad);
  const y1 = Math.floor(r.y + RIG_H / 2 + pad);
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      if (world.get(tx, ty) !== T.LOG) continue;
      const id = world.logIdAt(tx, ty);
      if (id < 0 || p.logs.includes(id)) continue;
      p.logs.push(id);
      ev.push({ t: 'log', id });
    }
  }
}

export function digDuration(p: Player, tile: number, coldDeg = 0): number {
  const s = statsOf(p);
  const slow = 1 + coldDeg * HAZARD.coldDrill;
  return Math.max(PHYS.minDigTime, (PHYS.digTime * tileDef(tile).hardness * slow) / s.drill);
}

function startDrill(p: Player, world: World, tx: number, ty: number, dir: DrillDir, cold: number, ev: SimEvent[]): void {
  const r = p.rig;
  const tile = world.get(tx, ty);
  r.drill = {
    tx, ty, dir, t: 0,
    dur: digDuration(p, tile, cold),
    sx: r.x, sy: r.y,
    ex: tx + 0.5,
    ey: ty + 1 - RIG_H / 2,
  };
  r.vx = 0;
  r.vy = 0;
  if (dir !== 'down') r.facing = dir === 'right' ? 1 : -1;
  ev.push({ t: 'dig-start', x: tx, y: ty, tile });
}

/** Clear tiles around a point. Ore caught in the blast is destroyed. */
export function blast(world: World, cx: number, cy: number, radius: number, ev: SimEvent[], cause: 'gas' | 'charge'): void {
  for (let y = cy - radius; y <= cy + radius; y++) {
    for (let x = cx - radius; x <= cx + radius; x++) {
      if (radius > 1 && (x - cx) ** 2 + (y - cy) ** 2 > radius * radius + 0.5) continue;
      if (y < SKY) continue;
      if (isBlastable(world.get(x, y))) world.set(x, y, T.AIR);
    }
  }
  ev.push({ t: 'blast', x: cx, y: cy, r: radius, cause });
}

function finishDrill(p: Player, world: World, ev: SimEvent[]): void {
  const r = p.rig;
  const d = r.drill!;
  r.drill = null;
  const tile = world.get(d.tx, d.ty);
  if (!isDiggable(tile)) {
    // Someone else dug it (now open) or it became undiggable solid: never end up embedded in solid ground.
    if (isSolid(tile)) {
      r.x = d.sx;
      r.y = d.sy;
    } else {
      r.x = d.ex;
      r.y = d.ey;
    }
    return;
  }
  r.x = d.ex;
  r.y = d.ey;
  world.set(d.tx, d.ty, T.AIR);
  p.stats.dug++;
  ev.push({ t: 'dug', x: d.tx, y: d.ty, tile });
  const m = tileDef(tile).mineral;
  if (m >= 0) {
    if (cargoCount(p) < statsOf(p).cargo) {
      const key = MINERALS[m].key;
      p.cargo[key] = (p.cargo[key] ?? 0) + 1;
      if (!p.seen.includes(key)) p.seen.push(key);
      if (MINERALS[m].kind === 'relic') p.stats.relics++;
      ev.push({ t: 'pickup', mineral: m });
    } else {
      ev.push({ t: 'cargo-full', mineral: m });
    }
  }
  if (tile === T.MELT) {
    const tank = statsOf(p).tank;
    const got = Math.min(tank - r.fuel, Math.max(MELT_FUEL.min, tank * MELT_FUEL.share));
    if (got > 0) {
      r.fuel += got;
      ev.push({ t: 'refill', litres: got });
    }
  }
  if (tile === T.GAS) {
    blast(world, d.tx, d.ty, 1, ev, 'gas');
    hurt(p, HAZARD.gasBase + (d.ty - SKY) * HAZARD.gasPerDepth, 'gas', ev, true);
  }
}

/** Advance one player by dt seconds. Events are appended to `ev`. */
export function step(p: Player, world: World, input: Input, dt: number, ev: SimEvent[]): void {
  const r = p.rig;
  if (r.wrecked) return;
  if (world.logs.length) collectLogs(p, world, ev);
  const s = statsOf(p);
  const depth = rigDepth(r);
  const underground = depth > 0.05;
  if (depth > p.stats.deepest) p.stats.deepest = depth;

  const temp = ambientTemp(world, depth);
  const cold = Math.max(0, s.minTemp - temp);
  const hot = Math.max(0, temp - s.maxTemp);
  r.cold = cold > 0;
  r.hot = hot > 0;
  const burnMul = 1 + cold * HAZARD.coldBurn;
  if (hot > 0) hurt(p, hot * HAZARD.heat * dt, 'heat', ev, false);
  if (touching(world, r, T.MAGMA)) hurt(p, HAZARD.magma * dt, 'magma', ev, false);
  r.scald = steamAt(world, Math.floor(r.x), Math.floor(r.y));
  if (r.scald) hurt(p, STEAM.burn * dt, 'steam', ev, false);
  if (r.wrecked) return;

  if (r.drill) {
    const d = r.drill;
    d.t += dt;
    const k = Math.min(1, d.t / d.dur);
    r.x = d.sx + (d.ex - d.sx) * k;
    r.y = d.sy + (d.ey - d.sy) * k;
    r.fuel = Math.max(0, r.fuel - BURN.drill * burnMul * dt);
    if (k >= 1) finishDrill(p, world, ev);
    return;
  }

  if (r.fuel <= 0 && underground) {
    if ((p.items.fuelcell ?? 0) > 0) {
      // A carried Fuel Cell is the reserve tank: it cuts in by itself.
      p.items.fuelcell--;
      r.fuel = s.tank * 0.5;
      ev.push({ t: 'reserve', left: p.items.fuelcell });
    } else if (!world.rescue) {
      // Nobody out there to bring fuel: the cold takes the rig.
      wreck(r, 'fuel', ev);
      return;
    } else if (!r.stalled) {
      r.stalled = true;
      ev.push({ t: 'stalled' });
    }
  }
  const hasFuel = r.fuel > 0;
  if (hasFuel || !underground) r.stalled = false;
  // With an empty tank the rig can still crawl along the surface, but not underground.
  const power = hasFuel ? 1 : underground ? 0 : 0.35;
  const dir = (input.right ? 1 : 0) - (input.left ? 1 : 0);

  // Start digging when pushing into diggable ground while standing on something.
  let align = 0;
  if (r.grounded && hasFuel && !input.up) {
    const col = Math.floor(r.x);
    const row = Math.floor(r.y);
    if (input.down && dir === 0) {
      const ty = Math.floor(r.y + RIG_H / 2 + 0.05);
      if (isDiggable(world.get(col, ty))) {
        const off = col + 0.5 - r.x;
        if (Math.abs(off) < 0.3) {
          startDrill(p, world, col, ty, 'down', cold, ev);
          return;
        }
        align = off; // slide over the column first
      }
    } else if (dir !== 0) {
      const tx = Math.floor(r.x + dir * (RIG_W / 2 + 0.05));
      if (tx !== col && isDiggable(world.get(tx, row))) {
        startDrill(p, world, tx, row, dir > 0 ? 'right' : 'left', cold, ev);
        return;
      }
    }
  }

  const eng = s.engine;
  if (align !== 0) {
    r.vx = Math.sign(align) * Math.min(3, Math.abs(align) * 14);
  } else if (dir !== 0 && power > 0) {
    r.vx += dir * PHYS.accelX * eng * power * dt;
    r.facing = dir > 0 ? 1 : -1;
  } else {
    const f = (r.grounded ? PHYS.frictionGround : PHYS.frictionAir) * dt;
    r.vx = Math.abs(r.vx) <= f ? 0 : r.vx - Math.sign(r.vx) * f;
  }
  const maxVX = PHYS.maxVX * eng * Math.max(power, 0.35);
  r.vx = Math.max(-maxVX, Math.min(maxVX, r.vx));

  r.thrusting = input.up && hasFuel;
  r.vy += PHYS.gravity * dt;
  if (r.thrusting) {
    r.vy -= PHYS.thrust * eng * dt;
    r.vy = Math.max(r.vy, -PHYS.maxUp * eng);
  }
  r.vy = Math.min(r.vy, r.stalled ? PHYS.chute : PHYS.terminal);

  if (r.scald) r.vy -= STEAM.lift * dt;
  const above = !underground && r.y + RIG_H / 2 < SKY - 0.05;
  const storm = above ? blizzardAt(world.seed, world.time) : 0;
  if (storm > 0 && !r.grounded) r.vx += windDir(world.seed, world.time) * BLIZZARD.wind * storm * dt;
  if (inWater(world, r)) {
    // Meltwater drags at the rig and breaks a fall.
    const drag = Math.exp(-4 * dt);
    r.vx *= drag;
    if (r.vy > 2.5) r.vy = Math.max(2.5, r.vy * drag);
  }

  moveX(r, world, r.vx * dt);
  const impact = moveY(r, world, r.vy * dt, ev);
  if (impact > 4) ev.push({ t: 'land', speed: impact });
  if (impact > PHYS.fallSafe) hurt(p, (impact - PHYS.fallSafe) * PHYS.fallDamage, 'fall', ev, true);

  if (underground || r.thrusting) {
    let burn = underground ? BURN.idle : 0;
    if (Math.abs(r.vx) > 0.2 || !r.grounded) burn += BURN.move;
    if (r.thrusting) burn += BURN.thrust * (1 + storm * BLIZZARD.flyBurn);
    r.fuel = Math.max(0, r.fuel - burn * burnMul * dt);
  }
}

/** Use a consumable. Returns false if it can't be used right now. */
export function useItem(p: Player, world: World, key: ItemKey, ev: SimEvent[]): boolean {
  const r = p.rig;
  if (r.wrecked || (p.items[key] ?? 0) <= 0) return false;
  const s = statsOf(p);
  switch (key) {
    case 'fuelcell':
      if (r.fuel >= s.tank - 0.01) return false;
      r.fuel = Math.min(s.tank, r.fuel + s.tank * 0.5);
      r.stalled = false;
      break;
    case 'repairkit':
      if (r.hull >= s.maxHull - 0.01) return false;
      r.hull = Math.min(s.maxHull, r.hull + s.maxHull * 0.4);
      break;
    case 'charge':
    case 'megacharge':
      if (r.drill || rigDepth(r) < 0.5) return false;
      blast(world, Math.floor(r.x), Math.floor(r.y), key === 'charge' ? 1 : 2, ev, 'charge');
      break;
    case 'flare':
      ev.push({ t: 'flare', x: r.x, y: r.y });
      break;
    case 'beacon': {
      if (rigDepth(r) < 0.5) return false;
      const sp = world.spawn();
      placeRig(r, sp.x, sp.y);
      r.stalled = false;
      break;
    }
  }
  p.items[key]--;
  ev.push({ t: 'item', item: key });
  return true;
}

export { ITEMS };
