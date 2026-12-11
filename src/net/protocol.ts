// Messages between the page and the server. Both sides import this file.

import type { Action, ActResult } from '../sim/actions';
import type { HearthView } from '../sim/hearth';
import type { Market } from '../sim/market';
import type { Player, PlayerStats, Rig } from '../sim/player';
import type { Input, SimEvent } from '../sim/rig';
import type { WorldOptions } from '../sim/options';
import type { RoomSummary, WorldChoice } from './rooms';

/** Bump when old pages can't talk to a new server. They're told to refresh. */
export const PROTOCOL_VERSION = 7;

export const packInput = (i: Input): number => (i.left ? 1 : 0) | (i.right ? 2 : 0) | (i.up ? 4 : 0) | (i.down ? 8 : 0);
export const unpackInput = (b: number): Input => ({ left: (b & 1) > 0, right: (b & 2) > 0, up: (b & 4) > 0, down: (b & 8) > 0 });

export const PAINT_COUNT = 6;
export const NAME_MAX = 14;
export const CHAT_MAX = 90;

export interface PeerInfo {
  id: string;
  name: string;
  paint: number;
  /** Prestige stars: times this miner has broken the Hearth. */
  stars?: number;
}

export const RigMode = { Idle: 0, Moving: 1, DrillSide: 2, DrillDown: 3 } as const;
export const RIG_THRUST = 1;
export const RIG_WRECKED = 2;
/** Out of fuel underground, waiting for help. */
export const RIG_STALLED = 4;
/** Stalled, and the SOS has gone out. */
export const RIG_SOS = 8;

/** Another rig, as nearby players see it: [id, x, y, facing, mode, flags]. */
export type RigView = [string, number, number, number, number, number];

/** Every miner in the world, for the map, about once a second: [id, x, y, flags]. */
export type MapDot = [string, number, number, number];

export interface WorldInfo {
  id: string;
  seed: number;
  width: number;
  season: number;
  /**
   * When day 1 began, in ms on the server's clock. Days only pass while somebody is online, so
   * the server moves this forward over any time the world sat empty.
   */
  started?: number;
  /** When this season ends, in ms on the server's clock. The map, rigs, cash and upgrades reset then. */
  ends?: number;
  /** The ore market as it stands (see src/sim/market.ts). */
  market?: Market;
  /** Changed tiles, packed by encodeDiffs. */
  diffs: string;
  /** Hazard, refreeze and market. Absent from a server that predates rooms: the defaults. */
  opts?: WorldOptions;
  /** The code of the private room this is, or absent in the public world. Rooms have no seasons, so no `ends`. */
  room?: string;
}

/** 'hearth' is the fastest Hearth in seconds: the only board where a lower number is better. */
export const BOARD_KEYS = ['deepest', 'earned', 'relics', 'rescues', 'hearth'] as const;
export type BoardKey = (typeof BOARD_KEYS)[number];

export interface BoardRow {
  id: string;
  name: string;
  v: number;
}

/** The first miner to dig up a mineral this season. `depth` is in tiles, `at` in ms. */
export interface First {
  mineral: string;
  id: string;
  name: string;
  depth: number;
  at: number;
}

/** A season's leaderboards: the top miners on each board. */
export interface Standings {
  season: number;
  /** How many miners have a rig this season. */
  miners: number;
  boards: Record<BoardKey, BoardRow[]>;
  firsts: First[];
}

/** How a season ended, kept after the map resets. */
export interface SeasonRecord extends Standings {
  ended: number;
}

/** Shown once to a miner who played the season that just ended: the final boards and where they came. */
export interface Recap {
  record: SeasonRecord;
  /** Your final numbers and rank (1 is top) on each board. */
  you: Record<BoardKey, { v: number; rank: number }>;
}

export type ClientMsg =
  /** `world` says which world to join; without it, the public one. */
  | { t: 'hello'; v: number; token?: string; name?: string; paint?: number; world?: WorldChoice }
  /** Ask which rooms this account owns or has played in. Works before a hello; the answer is `rooms`. */
  | { t: 'myRooms'; token: string }
  /** Inputs for ticks s, s+1, ... (one per 1/60 s). */
  | { t: 'in'; s: number; i: number[] }
  | { t: 'act'; id: number; act: Action }
  | { t: 'chat'; text: string }
  | { t: 'profile'; name: string; paint: number }
  /** Ask everyone for fuel. Only works while stalled. The server also sends one out by itself when a rig stalls. */
  | { t: 'sos' }
  /** Give a Fuel Cell to the stalled miner `id` parked next to you. */
  | { t: 'aid'; id: string }
  /** Ask for the leaderboards. */
  | { t: 'boards' };

export type ServerMsg =
  /** `now` is the server's clock in ms, so weather and steam vents line up. */
  | { t: 'welcome'; v: number; token: string; you: PeerInfo; world: WorldInfo; player: Player; peers: PeerInfo[]; online: number; now: number; recap?: Recap }
  /** Your rig as the server has it after input `ack`. Items are here because an empty tank burns a Fuel Cell. */
  /** `h` is there while your rig is in the Hearth arena: the state of the fight. */
  | { t: 'snap'; ack: number; actAck?: number; rig: Rig; cargo: Record<string, number>; items: Player['items']; stats: PlayerStats; h?: HearthView }
  /** Your full state, after anything changes your cash, upgrades or items. */
  | { t: 'me'; player: Player }
  | { t: 'res'; id: number; res: ActResult }
  /** Tile changes as flat pairs: [index, tile, index, tile, ...]. With `h`, they are in your Hearth arena, not the dig site. */
  | { t: 'tiles'; d: number[]; h?: 1 }
  /** Your rig went into the Hearth arena ('in') or came back to the dig site ('out'). */
  | { t: 'hearth'; state: 'in' | 'out' }
  /** A miner broke the Hearth and reached the surface in `time` seconds. They now have `stars` prestige stars. */
  | { t: 'hearth-won'; id: string; name: string; time: number; stars: number }
  | { t: 'rigs'; r: RigView[]; online: number }
  | { t: 'peer'; p: PeerInfo }
  | { t: 'leave'; id: string }
  /** Something another player set off, like a blast, or the world did (by is ''), like a rockfall. */
  | { t: 'fx'; e: SimEvent; by: string }
  /** Events from your own action, like using a charge. */
  | { t: 'ev'; e: SimEvent[] }
  | { t: 'chat'; id: string; name: string; text: string }
  | { t: 'map'; p: MapDot[] }
  /** A miner is stalled and asking for help. `depth` is in tiles. */
  | { t: 'sos'; id: string; name: string; depth: number }
  /** `by` refuelled `to`, who paid `fee`. Everyone hears about it. */
  | { t: 'rescue'; by: string; byName: string; to: string; toName: string; fee: number }
  /** The ore market after a sale. */
  | { t: 'market'; m: Market }
  /** A miner dug up something worth telling everyone about. `first` means nobody had found one this season. `depth` is in tiles. */
  | { t: 'find'; id: string; name: string; mineral: string; first: boolean; depth: number }
  /** The leaderboards: this season so far, and the season before if there was one. */
  | { t: 'boards'; now: Standings; ends: number; last: SeasonRecord | null }
  /** The answer to `myRooms`. `max` is how many rooms one account may own. */
  | { t: 'rooms'; rooms: RoomSummary[]; max: number }
  | { t: 'error'; code: ErrorCode; msg: string };

/** 'noroom': no such code. 'roomfull': six miners are in it. 'roomlimit': too many rooms (owned, made lately or loaded). 'badroom': the request was malformed. */
export type ErrorCode = 'version' | 'token' | 'replaced' | 'full' | 'season' | 'noroom' | 'roomfull' | 'roomlimit' | 'badroom';

/** Pack [index, tile] pairs into base64: 4 bytes each, little-endian, index << 8 | tile. */
export function encodeDiffs(pairs: Iterable<[number, number]>): string {
  const list = [...pairs];
  const bytes = new Uint8Array(list.length * 4);
  const view = new DataView(bytes.buffer);
  list.forEach(([i, t], k) => view.setUint32(k * 4, ((i << 8) | (t & 255)) >>> 0, true));
  let bin = '';
  for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
  return btoa(bin);
}

export function decodeDiffs(s: string): [number, number][] {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
  const view = new DataView(bytes.buffer);
  const out: [number, number][] = [];
  for (let k = 0; k + 4 <= bytes.length; k += 4) {
    const v = view.getUint32(k, true);
    out.push([v >>> 8, v & 255]);
  }
  return out;
}

/** Keep names short and printable. Returns '' if nothing usable is left. */
export function cleanName(s: unknown): string {
  if (typeof s !== 'string') return '';
  return s
    .replace(/[^A-Za-z0-9 _.'-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
}

export function cleanChat(s: unknown): string {
  if (typeof s !== 'string') return '';
  return s
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, CHAT_MAX);
}
