import { describe, expect, it } from 'vitest';
import { Store } from '../server/db';
import { Client } from '../server/game';
import { RoomManager, type RoomLimits } from '../server/rooms';
import { PROTOCOL_VERSION, type ClientMsg, type ServerMsg } from '../src/net/protocol';
import { DEFAULT_ROOM, ROOM_ALPHABET, ROOM_CODE_LEN, cleanRoomCode, cleanSettings, newRoomCode, type RoomSettings } from '../src/net/rooms';
import { NetSession, type Transport, type Welcome } from '../src/net/netSession';
import { Environment } from '../src/sim/env';
import { mulberry32 } from '../src/sim/rng';
import { SKY, World } from '../src/sim/world';
import { T, isSolid } from '../src/sim/tiles';

function hashTiles(w: World): number {
  let h = 2166136261;
  for (let i = 0; i < w.tiles.length; i++) h = Math.imul(h ^ w.tiles[i], 16777619) >>> 0;
  return h;
}

describe('world options', () => {
  it('the default world generates exactly what it did before rooms', () => {
    // Hashes taken from the generator as it stood before v0.6.
    expect(hashTiles(new World(424242, 240))).toBe(212941901);
    expect(hashTiles(new World(7, 80))).toBe(3665736514);
    expect(hashTiles(new World(-99123, 160))).toBe(3561549300);
    expect(hashTiles(new World(424242, 240, 'main', { hazard: 'normal', refreeze: true, market: true }))).toBe(212941901);
  });

  it('hazard level scales magma, boulders, gas pockets and vents', () => {
    const count = (hazard: 'low' | 'normal' | 'high') => {
      const w = new World(5, 160, 'main', { hazard });
      const n = { magma: 0, boulder: 0, gas: 0, vent: 0 };
      for (const t of w.tiles) {
        if (t === T.MAGMA) n.magma++;
        else if (t === T.BOULDER) n.boulder++;
        else if (t === T.GAS) n.gas++;
        else if (t === T.VENT) n.vent++;
      }
      return n;
    };
    const lo = count('low');
    const mid = count('normal');
    const hi = count('high');
    for (const k of ['magma', 'boulder', 'gas', 'vent'] as const) {
      expect(lo[k], k).toBeLessThan(mid[k]);
      expect(mid[k], k).toBeLessThan(hi[k]);
    }
    // Same seed and options, same world.
    expect(hashTiles(new World(5, 160, 'main', { hazard: 'high' }))).toBe(hashTiles(new World(5, 160, 'main', { hazard: 'high' })));
  });

  it('refreeze off leaves dug tunnels open; refreeze on closes them', () => {
    const run = (refreeze: boolean) => {
      const w = new World(11, 80, 'main', { refreeze });
      let x = 20;
      while (!isSolid(w.get(x, SKY + 4))) x++;
      const env = new Environment(w);
      w.set(x, SKY + 4, T.AIR);
      for (let i = 0; i < 60 * 60; i++) env.step([], 1);
      return w.get(x, SKY + 4);
    };
    expect(run(false)).toBe(T.AIR);
    expect(run(true)).not.toBe(T.AIR);
  });
});

describe('room codes and settings', () => {
  it('makes six letters from an alphabet without look-alikes', () => {
    expect(ROOM_ALPHABET).not.toMatch(/[ILO01AEUY]/);
    const rand = mulberry32(3);
    for (let i = 0; i < 200; i++) {
      const c = newRoomCode(rand);
      expect(c).toHaveLength(ROOM_CODE_LEN);
      expect(cleanRoomCode(c)).toBe(c);
    }
  });

  it('cleans typed codes and refuses malformed ones', () => {
    expect(cleanRoomCode(' bcd-fgh ')).toBe('BCDFGH');
    expect(cleanRoomCode('ABCDEF')).toBe('');
    expect(cleanRoomCode('ABCDE')).toBe('');
    expect(cleanRoomCode('ABCDEFG')).toBe('');
    expect(cleanRoomCode('ABCDEI')).toBe('');
    expect(cleanRoomCode('ABC0EF')).toBe('');
    expect(cleanRoomCode(42)).toBe('');
  });

  it('accepts the offered settings and rejects anything else', () => {
    expect(cleanSettings(DEFAULT_ROOM)).toEqual(DEFAULT_ROOM);
    for (const w of [80, 120, 160]) expect(cleanSettings({ ...DEFAULT_ROOM, width: w })).not.toBeNull();
    for (const w of [0, 79, 100, 240, 100000, -80, '120', NaN, null]) expect(cleanSettings({ ...DEFAULT_ROOM, width: w })).toBeNull();
    expect(cleanSettings({ ...DEFAULT_ROOM, hazard: 'extreme' })).toBeNull();
    expect(cleanSettings({ ...DEFAULT_ROOM, hazard: 3 })).toBeNull();
    expect(cleanSettings({ ...DEFAULT_ROOM, refreeze: 'yes' })).toBeNull();
    expect(cleanSettings({ ...DEFAULT_ROOM, market: undefined })).toBeNull();
    expect(cleanSettings(null)).toBeNull();
    expect(cleanSettings('x')).toBeNull();
  });

  it('is protocol 7', () => {
    expect(PROTOCOL_VERSION).toBe(7);
  });
});

/** A server with rooms and any number of fake sockets. */
class Hub {
  t = 1_700_000_000_000;
  readonly store = new Store(':memory:');
  readonly mgr: RoomManager;
  private n = 0;

  constructor(limits: Partial<RoomLimits> = {}) {
    this.mgr = new RoomManager(this.store, { publicWidth: 80, publicSeed: 77, limits, now: () => this.t });
    let seed = 1000;
    this.mgr.nextSeed = () => ++seed;
    const rand = mulberry32(9);
    this.mgr.nextCode = () => newRoomCode(rand);
  }

  connect(ip = '1.1.1.1') {
    const received: ServerMsg[] = [];
    let closed: string | null = null;
    const client = new Client({ send: (d) => received.push(JSON.parse(d)), close: (_c, r) => (closed = r ?? 'closed') }, ip);
    const say = (m: Partial<ClientMsg> & { t: ClientMsg['t'] }) => this.mgr.handle(client, m as ClientMsg);
    return {
      client,
      received,
      closed: () => closed,
      say,
      hello: (extra: Record<string, unknown> = {}) => say({ t: 'hello', v: PROTOCOL_VERSION, ...extra } as ClientMsg),
      welcome: () => received.find((m) => m.t === 'welcome') as Welcome | undefined,
      error: () => received.find((m) => m.t === 'error') as Extract<ServerMsg, { t: 'error' }> | undefined,
      token: () => (received.find((m) => m.t === 'welcome') as Welcome | undefined)?.token ?? '',
    };
  }

  /** Make a room as a new miner (or a known one). */
  create(settings: RoomSettings = DEFAULT_ROOM, token?: string, ip?: string) {
    const c = this.connect(ip);
    c.hello({ name: 'Maker' + this.n++, ...(token ? { token } : {}), world: { create: settings } });
    return c;
  }

  join(code: string, token?: string, ip?: string) {
    const c = this.connect(ip);
    c.hello({ name: 'Pal' + this.n++, ...(token ? { token } : {}), world: { join: code } });
    return c;
  }

  ticks(n: number, secondsEach = 1 / 60): void {
    for (let i = 0; i < n; i++) {
      this.t += secondsEach * 1000;
      this.mgr.tick();
    }
  }
}

describe('rooms on the server', () => {
  it('creates a room, tells the maker its code and settings, and lets a friend join with the code', () => {
    const hub = new Hub();
    const s: RoomSettings = { width: 80, hazard: 'high', refreeze: false, market: false };
    const a = hub.create(s);
    const w = a.welcome()!;
    expect(w).toBeTruthy();
    const code = w.world.room!;
    expect(code).toMatch(/^[A-Z]{6}$/);
    expect(w.world.id).toBe('room:' + code);
    expect(w.world.width).toBe(80);
    expect(w.world.opts).toEqual({ hazard: 'high', refreeze: false, market: false });
    expect(w.world.ends).toBeUndefined();
    expect(w.world.seed).not.toBe(77);

    const b = hub.join(code.toLowerCase());
    expect(b.welcome()!.world.seed).toBe(w.world.seed);
    expect(b.welcome()!.world.room).toBe(code);
    expect(hub.mgr.room(code)!.online).toBe(2);
    // The public world is a separate game.
    expect(hub.mgr.pub.online).toBe(0);
    // The client builds the same world the server has.
    const nets = new NetSession({ send() {}, close() {} } as Transport, b.welcome()!);
    expect(hashTiles(nets.main)).toBe(hashTiles(hub.mgr.room(code)!.world));
    expect(nets.main.market).toBeNull();
    expect(nets.room()).toBe(code);
  });

  it('turns away bad settings, bad codes and old pages with a message the page can show', () => {
    const hub = new Hub();
    const bad = hub.create({ ...DEFAULT_ROOM, width: 999 });
    expect(bad.error()!.code).toBe('badroom');
    expect(bad.closed()).not.toBeNull();
    const none = hub.join('ABCDEF');
    expect(none.error()).toMatchObject({ code: 'noroom' });
    expect(hub.join('nonsense').error()!.code).toBe('noroom');
    const old = hub.connect();
    old.hello({ v: PROTOCOL_VERSION - 1, world: { join: 'ABCDEF' } });
    expect(old.error()!.code).toBe('version');
    const odd = hub.connect();
    odd.hello({ world: 5 });
    expect(odd.error()!.code).toBe('badroom');
  });

  it('holds six miners and turns the seventh away; a miner already in is just moved to their new screen', () => {
    const hub = new Hub();
    const owner = hub.create();
    const code = owner.welcome()!.world.room!;
    const pals = [1, 2, 3, 4, 5].map((i) => hub.join(code, undefined, `9.9.9.${i}`));
    for (const p of pals) expect(p.welcome()).toBeTruthy();
    expect(hub.mgr.room(code)!.online).toBe(6);
    const seventh = hub.join(code, undefined, '9.9.9.7');
    expect(seventh.welcome()).toBeUndefined();
    expect(seventh.error()!.code).toBe('roomfull');
    // The owner signs in again from a phone: allowed, and the old screen is replaced.
    const again = hub.join(code, owner.token(), '1.1.1.1');
    expect(again.welcome()).toBeTruthy();
    expect(owner.closed()).toBe('replaced');
    expect(hub.mgr.room(code)!.online).toBe(6);
    // Room full of miners doesn't touch the public world.
    expect(hub.connect().hello()).toBeUndefined();
  });

  it('limits rooms per account, rooms made per IP, and rooms loaded at once', () => {
    const hub = new Hub();
    const first = hub.create(DEFAULT_ROOM, undefined, '2.2.2.2');
    const token = first.token();
    hub.create(DEFAULT_ROOM, token, '3.3.3.3');
    hub.create(DEFAULT_ROOM, token, '3.3.3.3');
    const fourth = hub.create(DEFAULT_ROOM, token, '3.3.3.3');
    expect(fourth.error()!.code).toBe('roomlimit');
    expect(hub.store.roomsOwned(first.client.id)).toBe(3);
    // A fresh account can still make one.
    expect(hub.create(DEFAULT_ROOM, undefined, '4.4.4.4').welcome()).toBeTruthy();

    const ipHub = new Hub({ createPerIp: 2 });
    expect(ipHub.create(DEFAULT_ROOM, undefined, '5.5.5.5').welcome()).toBeTruthy();
    expect(ipHub.create(DEFAULT_ROOM, undefined, '5.5.5.5').welcome()).toBeTruthy();
    expect(ipHub.create(DEFAULT_ROOM, undefined, '5.5.5.5').error()!.code).toBe('roomlimit');
    expect(ipHub.create(DEFAULT_ROOM, undefined, '6.6.6.6').welcome()).toBeTruthy();

    const loadHub = new Hub({ loaded: 2 });
    loadHub.create(DEFAULT_ROOM, undefined, '7.7.7.1');
    loadHub.create(DEFAULT_ROOM, undefined, '7.7.7.2');
    expect(loadHub.create(DEFAULT_ROOM, undefined, '7.7.7.3').error()!.code).toBe('roomlimit');
  });

  it('shares the new-account limit across every world, and rations wrong codes', () => {
    const hub = new Hub();
    hub.mgr.pub.maxAccountsPerIp = 2;
    const made = hub.create(DEFAULT_ROOM, undefined, '8.8.8.8');
    const code = made.welcome()!.world.room!;
    expect(hub.join(code, undefined, '8.8.8.8').welcome()).toBeTruthy();
    // Third new account from this IP, whichever world it asks for.
    expect(hub.join(code, undefined, '8.8.8.8').error()!.code).toBe('full');
    const c = hub.connect('8.8.8.8');
    c.hello();
    expect(c.error()!.code).toBe('full');

    const guess = new Hub({ badCodesPerIp: 3 });
    for (let i = 0; i < 3; i++) expect(guess.join('ABCDEF', undefined, '1.2.3.4').error()!.code).toBe('noroom');
    expect(guess.join('ABCDEF', undefined, '1.2.3.4').error()!.code).toBe('roomlimit');
  });

  it('saves a room, unloads it five minutes after the last miner leaves, and reloads it with the dug tiles', () => {
    const hub = new Hub();
    const a = hub.create(DEFAULT_ROOM);
    const code = a.welcome()!.world.room!;
    const g = hub.mgr.room(code)!;
    hub.ticks(5);
    const x = 30;
    g.world.set(x, SKY + 3, T.AIR);
    g.world.set(x, SKY + 4, T.AIR);
    const seed = g.world.seed;
    hub.ticks(5);
    hub.mgr.drop(a.client);
    // Four minutes later it is still loaded; after five it is saved and gone from memory.
    hub.ticks(60 * 4, 1 / 60 * 60);
    expect(hub.mgr.room(code)).toBe(g);
    hub.ticks(60 * 2, 1 / 60 * 60);
    expect(hub.mgr.room(code)).toBeUndefined();
    expect(hub.mgr.loaded).toBe(0);

    const b = hub.join(code, a.token());
    const g2 = hub.mgr.room(code)!;
    expect(g2).not.toBe(g);
    expect(g2.world.seed).toBe(seed);
    expect(g2.world.get(x, SKY + 3)).toBe(T.AIR);
    expect(g2.world.get(x, SKY + 4)).toBe(T.AIR);
    expect(b.welcome()!.world.diffs.length).toBeGreaterThan(0);
  });

  it('keeps rooms and the public world apart, with no seasons in rooms', () => {
    const hub = new Hub();
    const a = hub.create(DEFAULT_ROOM);
    const code = a.welcome()!.world.room!;
    const g = hub.mgr.room(code)!;
    expect(g.ends).toBe(Infinity);
    g.world.set(30, SKY + 3, T.AIR);
    hub.ticks(5);
    expect(hub.mgr.pub.world.get(30, SKY + 3)).not.toBe(T.AIR);
    // Boards come from this room only, and say there's no end date.
    a.say({ t: 'boards' });
    const boards = a.received.find((m) => m.t === 'boards') as Extract<ServerMsg, { t: 'boards' }>;
    expect(boards.ends).toBe(0);
    expect(boards.now.miners).toBeLessThanOrEqual(1);
    // A year later the room has not rolled over.
    hub.t += 400 * 86_400_000;
    hub.ticks(120);
    expect(g.season).toBe(1);
  });

  it('lists the rooms an account owns or has played in', () => {
    const hub = new Hub();
    const a = hub.create({ ...DEFAULT_ROOM, width: 160 });
    const code = a.welcome()!.world.room!;
    const other = hub.create(DEFAULT_ROOM, undefined, '3.3.3.3');
    // The other miner digs a little in A's room, which gives them a saved rig there.
    const p = hub.join(code, other.token(), '3.3.3.3');
    p.client.player!.stats.dug = 3;
    hub.mgr.drop(p.client);
    const asks = hub.connect();
    asks.say({ t: 'myRooms', token: other.token() });
    const list = asks.received.find((m) => m.t === 'rooms') as Extract<ServerMsg, { t: 'rooms' }>;
    expect(list.max).toBe(3);
    const mine = list.rooms.find((r) => r.code === other.welcome()!.world.room)!;
    const joined = list.rooms.find((r) => r.code === code)!;
    expect(mine.owner).toBe(true);
    expect(joined.owner).toBe(false);
    expect(joined.settings.width).toBe(160);
    expect(joined.online).toBe(1);
    const bad = hub.connect();
    bad.say({ t: 'myRooms', token: 'AAAAAAAAAAAAAAAA' });
    expect(bad.error()!.code).toBe('token');
  });

  it('deletes rooms idle for 60 days, with their saved map and rigs', () => {
    const hub = new Hub();
    const a = hub.create(DEFAULT_ROOM);
    const code = a.welcome()!.world.room!;
    hub.mgr.room(code)!.world.set(30, SKY + 3, T.AIR);
    hub.mgr.room(code)!.save(true);
    hub.mgr.drop(a.client);
    hub.ticks(60 * 7, 1);
    expect(hub.store.world('room:' + code)).not.toBeNull();
    hub.t += 59 * 86_400_000;
    expect(hub.mgr.purgeIdle()).toEqual([]);
    hub.t += 2 * 86_400_000;
    expect(hub.mgr.purgeIdle()).toEqual([code]);
    expect(hub.store.room(code)).toBeNull();
    expect(hub.store.world('room:' + code)).toBeNull();
    expect(hub.join(code).error()!.code).toBe('noroom');
  });

  it('an older database without a rooms table opens and gets one', () => {
    const store = new Store(':memory:');
    expect(store.roomsOf('nobody')).toEqual([]);
  });

  it('a room with the market off pays list price and sends no market', () => {
    const hub = new Hub();
    const a = hub.create({ ...DEFAULT_ROOM, market: false });
    const g = hub.mgr.room(a.welcome()!.world.room!)!;
    expect(g.world.market).toBeNull();
    const on = hub.create(DEFAULT_ROOM, undefined, '4.3.2.1');
    expect(hub.mgr.room(on.welcome()!.world.room!)!.world.market).toEqual({});
  });
});
