// The worlds a server runs: the public one, always loaded, and the private rooms, each loaded
// when someone joins and put away five minutes after the last miner leaves. It also routes
// every socket's messages to the world that socket joined.

import { randomInt } from 'node:crypto';
import { PROTOCOL_VERSION, type ClientMsg, type ServerMsg } from '../src/net/protocol';
import { ROOM_MAX_PLAYERS, cleanRoomCode, cleanSettings, newRoomCode, roomWorldId, type RoomSummary } from '../src/net/rooms';
import type { Store, RoomRow } from './db';
import { Client, Game, PUBLIC_WIDTH, SEASON_MS } from './game';
import { RateWindow } from './limits';

export interface RoomLimits {
  /** Miners in one room at once. */
  maxPlayers: number;
  /** Rooms one account may own. */
  ownedPerAccount: number;
  /** Rooms in memory at once. */
  loaded: number;
  /** New rooms per IP per hour. */
  createPerIp: number;
  /** Wrong room codes per IP per hour, so codes can't be guessed. */
  badCodesPerIp: number;
  /** A room with nobody in it is saved and unloaded after this long. */
  unloadAfterMs: number;
  /** A room nobody has used for this many days may be deleted at start-up. */
  idleDays: number;
}

export const ROOM_LIMITS: Readonly<RoomLimits> = {
  maxPlayers: ROOM_MAX_PLAYERS,
  ownedPerAccount: 3,
  loaded: 40,
  createPerIp: 5,
  badCodesPerIp: 30,
  unloadAfterMs: 5 * 60_000,
  idleDays: 60,
};

const HOUR = 3_600_000;
const DAY = 86_400_000;
type Hello = Extract<ClientMsg, { t: 'hello' }>;

export interface ManagerOptions {
  seasonMs?: number;
  publicWidth?: number;
  publicSeed?: number;
  limits?: Partial<RoomLimits>;
  now?: () => number;
}

export class RoomManager {
  readonly limits: RoomLimits;
  readonly pub: Game;
  now: () => number;
  /** Picks the seed of a new room's map. */
  nextSeed: () => number = () => (Math.random() * 2 ** 31) | 0;
  /** Picks a room code. Tests replace it. */
  nextCode: () => string = () => newRoomCode(() => randomInt(2 ** 30) / 2 ** 30);
  private rooms = new Map<string, Game>();
  private accountLimit = new RateWindow(12, HOUR);
  private creates = new RateWindow(5, HOUR);
  private badCodes = new RateWindow(30, HOUR);
  private tickNo = 0;

  constructor(
    private store: Store,
    o: ManagerOptions = {},
  ) {
    this.limits = { ...ROOM_LIMITS, ...o.limits };
    this.now = o.now ?? Date.now;
    this.pub = new Game(store, 'public', o.publicWidth ?? PUBLIC_WIDTH, o.publicSeed, o.seasonMs ?? SEASON_MS, { accountLimit: this.accountLimit, now: this.now });
  }

  /** Miners online, in every world. */
  get online(): number {
    let n = this.pub.online;
    for (const g of this.rooms.values()) n += g.online;
    return n;
  }

  get loaded(): number {
    return this.rooms.size;
  }

  /** A loaded room, for tests and the health page. */
  room(code: string): Game | undefined {
    return this.rooms.get(code);
  }

  // ---------------------------------------------------------------- messages

  handle(c: Client, m: ClientMsg): void {
    if (m.t === 'hello') this.hello(c, m);
    else if (m.t === 'myRooms') this.myRooms(c, m);
    else c.game?.handle(c, m);
  }

  drop(c: Client): void {
    const g = c.game;
    if (!g) return;
    g.drop(c);
    if (g.room) this.store.touchRoom(g.room, this.now());
  }

  private fail(c: Client, code: Extract<ServerMsg, { t: 'error' }>['code'], msg: string, close = 4006): void {
    c.send({ t: 'error', code, msg });
    c.sock.close(close, code);
  }

  private hello(c: Client, m: Hello): void {
    if (c.game || c.player) return;
    // Old pages are told to refresh by the same code for every world.
    const w = m.world;
    if (w === undefined || m.v !== PROTOCOL_VERSION) {
      this.pub.handle(c, m);
      return;
    }
    if (w && typeof w === 'object' && 'join' in w) this.joinRoom(c, m, w.join);
    else if (w && typeof w === 'object' && 'create' in w) this.createRoom(c, m, w.create);
    else this.fail(c, 'badroom', "That isn't a room request.");
  }

  private joinRoom(c: Client, m: Hello, raw: unknown): void {
    const now = this.now();
    this.badCodes.max = this.limits.badCodesPerIp;
    if (this.badCodes.count(c.ip, now) >= this.limits.badCodesPerIp) {
      this.fail(c, 'roomlimit', 'Too many wrong room codes from your network. Try again later.');
      return;
    }
    const code = cleanRoomCode(raw);
    const row = code ? this.store.room(code) : null;
    if (!row) {
      this.badCodes.hit(c.ip, now);
      this.fail(c, 'noroom', code ? 'No room has that code.' : 'A room code is six letters.');
      return;
    }
    const g = this.load(row);
    if (!g) {
      this.fail(c, 'roomlimit', 'Too many rooms are open right now. Try again in a few minutes.');
      return;
    }
    this.enter(g, c, m);
  }

  private createRoom(c: Client, m: Hello, raw: unknown): void {
    const settings = cleanSettings(raw);
    if (!settings) {
      this.fail(c, 'badroom', 'Those room settings are not allowed.');
      return;
    }
    const auth = this.pub.authenticate(c, m);
    if (!auth) return;
    const now = this.now();
    this.creates.max = this.limits.createPerIp;
    if (this.store.roomsOwned(auth.acc.id) >= this.limits.ownedPerAccount) {
      this.fail(c, 'roomlimit', `You already have ${this.limits.ownedPerAccount} rooms. Leave one idle for 60 days and it goes away.`);
      return;
    }
    if (this.rooms.size >= this.limits.loaded) {
      this.fail(c, 'roomlimit', 'Too many rooms are open right now. Try again in a few minutes.');
      return;
    }
    if (!this.creates.allow(c.ip, now)) {
      this.fail(c, 'roomlimit', 'You have made a lot of rooms from this network. Try again later.');
      return;
    }
    let code = '';
    for (let i = 0; i < 40 && !code; i++) {
      const t = this.nextCode();
      if (!this.store.room(t)) code = t;
    }
    if (!code) {
      this.fail(c, 'roomlimit', "Couldn't find a free room code. Try again.");
      return;
    }
    const row = this.store.createRoom(code, auth.acc.id, settings);
    const g = this.load(row, this.nextSeed());
    if (!g) return;
    // The page keeps the account code from the welcome, so a brand-new miner is signed in now.
    this.enter(g, c, { ...m, token: auth.token });
  }

  private enter(g: Game, c: Client, m: Hello): void {
    g.handle(c, { ...m, world: undefined });
    if (c.game === g) this.store.touchRoom(g.room!, this.now());
  }

  private myRooms(c: Client, m: Extract<ClientMsg, { t: 'myRooms' }>): void {
    const acc = typeof m.token === 'string' && m.token ? this.store.byToken(m.token) : null;
    if (!acc) {
      c.send({ t: 'error', code: 'token', msg: "That code doesn't match any miner." });
      return;
    }
    const rooms: RoomSummary[] = [];
    for (const r of this.store.roomsOf(acc.id)) {
      const settings = cleanSettings(r.settings);
      if (settings) rooms.push({ code: r.code, owner: r.owner === acc.id, settings, last: r.lastActive, online: this.rooms.get(r.code)?.online ?? 0 });
    }
    c.send({ t: 'rooms', rooms, max: this.limits.ownedPerAccount });
  }

  // ---------------------------------------------------------------- loading

  /** The room's game, loading it from the database if it isn't in memory. Null if the server has too many open. */
  private load(row: RoomRow, seed = 0): Game | null {
    const had = this.rooms.get(row.code);
    if (had) return had;
    const settings = cleanSettings(row.settings);
    if (!settings || this.rooms.size >= this.limits.loaded) return null;
    const g = new Game(this.store, roomWorldId(row.code), settings.width, seed || this.nextSeed(), SEASON_MS, {
      room: row.code,
      settings,
      maxPlayers: this.limits.maxPlayers,
      accountLimit: this.accountLimit,
      now: this.now,
    });
    g.emptySince = this.now();
    this.rooms.set(row.code, g);
    return g;
  }

  private unload(code: string): void {
    const g = this.rooms.get(code);
    if (!g) return;
    g.save();
    g.close();
    this.rooms.delete(code);
    this.store.touchRoom(code, this.now());
  }

  // ---------------------------------------------------------------- the clock

  tick(): void {
    this.pub.tick();
    for (const g of this.rooms.values()) {
      try {
        g.tick();
      } catch (e) {
        console.error('room tick error', g.room, e);
      }
    }
    if (++this.tickNo % 60 !== 0) return;
    const now = this.now();
    for (const [code, g] of [...this.rooms]) {
      if (g.online === 0 && g.emptySince !== null && now - g.emptySince >= this.limits.unloadAfterMs) this.unload(code);
    }
  }

  save(): void {
    this.pub.save();
    for (const g of this.rooms.values()) g.save();
  }

  /** Delete rooms nobody has used for `idleDays`, and everything saved in them. Run at start-up. */
  purgeIdle(): string[] {
    return this.store.deleteIdleRooms(this.now() - this.limits.idleDays * DAY, (c) => this.rooms.has(c));
  }
}
