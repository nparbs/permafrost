// Local saves for offline play. The world is stored as its seed plus the tiles that changed.

import { revivePlayer } from '../sim/revive';
import { World } from '../sim/world';
import { LocalSession } from './session';

const KEY = 'permafrost.save.v1';

interface SaveData {
  v: 1;
  seed: number;
  width: number;
  player: unknown;
  diffs: [number, number][];
  at: number;
  /** When day 1 began, in wall-clock seconds. Saves from before v0.3.4 don't have it. */
  dayStart?: number;
}

export function hasSave(): boolean {
  try {
    return !!localStorage.getItem(KEY);
  } catch {
    return false;
  }
}

export function saveSession(s: LocalSession): void {
  const p = s.player;
  const r = p.rig;
  const site = s.sitePos();
  // Don't save half a dig: put the rig back where the dig started. A rig in the Hearth is saved at the gate.
  const player = site ? { ...p, rig: { ...r, x: site.x, y: site.y, vx: 0, vy: 0, drill: null } } : r.drill ? { ...p, rig: { ...r, x: r.drill.sx, y: r.drill.sy, drill: null } } : p;
  const data: SaveData = { v: 1, seed: s.main.seed, width: s.main.w, player, diffs: [...s.main.diffs], at: Date.now(), dayStart: s.main.dayStart };
  try {
    localStorage.setItem(KEY, JSON.stringify(data));
  } catch {
    /* storage full or blocked: the game still runs */
  }
}

export function loadSession(): LocalSession | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as SaveData;
    if (!data || typeof data !== 'object' || data.v !== 1) return null;
    if (typeof data.seed !== 'number' || !Number.isFinite(data.seed)) return null;
    if (!Number.isInteger(data.width) || data.width < 40 || data.width > 512) return null;
    if (!Array.isArray(data.diffs)) return null;
    const diffs = data.diffs.filter((d): d is [number, number] => Array.isArray(d) && d.length === 2 && Number.isInteger(d[0]) && Number.isInteger(d[1]) && d[1] >= 0 && d[1] <= 255);
    const world = new World(data.seed, data.width);
    world.applyDiffs(diffs);
    world.dirty.length = 0;
    // Offline, days only pass while the game is open: skip the time since the last save.
    const now = Date.now() / 1000;
    const at = typeof data.at === 'number' && Number.isFinite(data.at) ? data.at : Date.now();
    world.dayStart = typeof data.dayStart === 'number' && Number.isFinite(data.dayStart) ? Math.min(now, data.dayStart + Math.max(0, now - at / 1000)) : now;
    return new LocalSession(world, revivePlayer(world, data.player));
  } catch {
    return null;
  }
}

export function clearSave(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

/** Small preferences that live outside any one game. */
export const prefs = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(`permafrost.${key}`);
    } catch {
      return null;
    }
  },
  set(key: string, value: string | null): void {
    try {
      if (value === null) localStorage.removeItem(`permafrost.${key}`);
      else localStorage.setItem(`permafrost.${key}`, value);
    } catch {
      /* ignore */
    }
  },
};
