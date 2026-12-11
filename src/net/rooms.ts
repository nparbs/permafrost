// Private rooms: the code, the settings a room is made with, and how both are checked. The page
// and the server both import this file.

import { HAZARDS, type Hazard, type WorldOptions } from '../sim/options';

/** Consonants with no look-alikes: no L, no vowels (so a code can't spell a word) and no digits. 19^6 is about 47 million codes. */
export const ROOM_ALPHABET = 'BCDFGHJKMNPQRSTVWXZ';
export const ROOM_CODE_LEN = 6;
export const ROOM_WIDTHS = [80, 120, 160] as const;
/** The most miners in one room at a time. */
export const ROOM_MAX_PLAYERS = 6;
export const ROOM_WORLD_PREFIX = 'room:';

export interface RoomSettings extends WorldOptions {
  width: number;
}

export const DEFAULT_ROOM: Readonly<RoomSettings> = { width: 120, hazard: 'normal', refreeze: true, market: true };

/** What a page asks for in its hello. No `world` means the public world. */
export type WorldChoice = { join: string } | { create: RoomSettings };

/** One of my rooms, for the My Rooms list. */
export interface RoomSummary {
  code: string;
  /** I made it. */
  owner: boolean;
  settings: RoomSettings;
  /** When somebody last left it (or it was made), in ms. */
  last: number;
  online: number;
}

/** Make a code from a source of random numbers in [0, 1). */
export function newRoomCode(rand: () => number = Math.random): string {
  let s = '';
  for (let i = 0; i < ROOM_CODE_LEN; i++) s += ROOM_ALPHABET[Math.floor(rand() * ROOM_ALPHABET.length) % ROOM_ALPHABET.length];
  return s;
}

/** Upper case, letters only. Returns '' unless what's left is a well-formed code. */
export function cleanRoomCode(s: unknown): string {
  if (typeof s !== 'string') return '';
  const t = s.toUpperCase().replace(/[^A-Z]/g, '');
  if (t.length !== ROOM_CODE_LEN) return '';
  for (const ch of t) if (!ROOM_ALPHABET.includes(ch)) return '';
  return t;
}

/** Settings from a stranger's message or a stored row. Null if anything is off: no quiet repairs. */
export function cleanSettings(x: unknown): RoomSettings | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  if (typeof o.width !== 'number' || !(ROOM_WIDTHS as readonly number[]).includes(o.width)) return null;
  if (typeof o.hazard !== 'string' || !HAZARDS.includes(o.hazard as Hazard)) return null;
  if (typeof o.refreeze !== 'boolean' || typeof o.market !== 'boolean') return null;
  return { width: o.width, hazard: o.hazard as Hazard, refreeze: o.refreeze, market: o.market };
}

export const roomWorldId = (code: string) => ROOM_WORLD_PREFIX + code;
