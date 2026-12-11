// One shared world: runs every connected rig from its inputs at 60 ticks a second, owns the
// tiles, cash and cargo, and tells each player what they need to see.

import {
  BOARD_KEYS, PAINT_COUNT, PROTOCOL_VERSION, RIG_SOS, RIG_STALLED, RIG_THRUST, RIG_WRECKED, RigMode, cleanChat, cleanName, encodeDiffs, unpackInput,
  type BoardKey, type ClientMsg, type First, type MapDot, type PeerInfo, type Recap, type RigView, type SeasonRecord, type ServerMsg,
} from '../src/net/protocol';
import { applyAction, isAction, type ActResult, type Action } from '../src/sim/actions';
import { Environment } from '../src/sim/env';
import { atExit, atGate, enterHearth, hearthStep, leaveHearth, viewOf, winHearth, type HearthRun } from '../src/sim/hearth';
import { pruneMarket, reviveMarket } from '../src/sim/market';
import { RIG_H, cargoCount, newPlayer, type Player, type Rig } from '../src/sim/player';
import { revivePlayer } from '../src/sim/revive';
import { STEP, noInput, rigDepth, step, type SimEvent } from '../src/sim/rig';
import { aid } from '../src/sim/station';
import { MINERALS, MINERAL_INDEX } from '../src/sim/tiles';
import { World } from '../src/sim/world';
import { allRanks, standings, type Entry } from './boards';
import { ROOM_MAX_PLAYERS, type RoomSettings } from '../src/net/rooms';
import type { Account, Store, WorldRow } from './db';
import { RateWindow } from './limits';

export const PUBLIC_WIDTH = 240;

/** What makes a Game a private room, or lets games share a limit. */
export interface GameExtra {
  /** The room's code. Without it, this is the public world (with seasons). */
  room?: string;
  settings?: RoomSettings;
  maxPlayers?: number;
  accountLimit?: RateWindow;
  now?: () => number;
}
/** How far away (in tiles) other rigs are sent to you. */
const VIEW_X = 40;
const VIEW_Y = 28;
/** Inputs held per player before old ones are dropped (1.5 s). */
const MAX_QUEUE = 90;
/** Steps a player may bank, so a lag spike can catch up but a sped-up client can't run ahead. */
const MAX_BUDGET = 20;
const IDLE_AFTER_MS = 300;
const SAVE_EVERY_MS = 30_000;
/** A season lasts four weeks unless the server is told otherwise. */
export const SEASON_MS = 28 * 86_400_000;
/** The leaderboards are worked out at most this often. */
const BOARDS_EVERY_MS = 3000;
/** Profile updates are rate-limited to prevent synchronous DB write + broadcast spam. */
const PROFILE_EVERY_MS = 2000;
/** Per-IP sliding window for new account creation. */
const ACCOUNT_WINDOW_MS = 3_600_000;
const ACCOUNT_MAX_PER_IP = 12;

const isCritical = (m: ServerMsg): boolean => m.t !== 'snap' && m.t !== 'rigs' && m.t !== 'map' && m.t !== 'fx';

/** What's kept about a finished season: the final boards, and every miner's numbers and ranks in BOARD_KEYS order. */
interface SeasonFile {
  record: SeasonRecord;
  ranks: Record<string, { v: number; rank: number }[]>;
}

function reviveFirsts(raw: unknown): First[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((f): f is First => !!f && typeof f.mineral === 'string' && Object.hasOwn(MINERAL_INDEX, f.mineral) && typeof f.id === 'string' && typeof f.name === 'string' && typeof f.depth === 'number' && typeof f.at === 'number');
}

export interface Sock {
  send(data: string, critical?: boolean): void;
  close(code?: number, reason?: string): void;
}

export class Client {
  id = '';
  name = '';
  paint = 0;
  player: Player | null = null;
  queue: [number, number][] = [];
  ack = 0;
  /** Last processed client action id. */
  actAck = 0;
  /** Simulation steps run for this player, for tests and stats. */
  steps = 0;
  budget = 0;
  /** The world this client is in, once it has said hello. */
  game: Game | null = null;
  lastInputAt = 0;
  chatAt = 0;
  profileAt = -Infinity;
  meDirty = false;
  /** True once this account has a persisted player row for the current season. */
  hadSave = false;
  /** Stalled, and everyone has been told. Cleared once the rig has fuel again. */
  sos = false;
  sosAt = -Infinity;
  boardsAt = -Infinity;
  /** The Hearth fight, while this miner's rig is in their own arena. */
  hearth: HearthRun | null = null;

  constructor(
    readonly sock: Sock,
    readonly ip: string,
  ) {}

  send(m: ServerMsg): void {
    try {
      this.sock.send(JSON.stringify(m), isCritical(m));
    } catch {
      /* socket already gone */
    }
  }

  info(): PeerInfo {
    return { id: this.id, name: this.name, paint: this.paint, stars: this.player?.prestige ?? 0 };
  }
}

const clampPaint = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < PAINT_COUNT ? v : 0);

export class Game {
  world!: World;
  season!: number;
  /** When this season began, in ms. */
  private started!: number;
  /** The first miner to dig up each mineral this season. */
  private firsts: First[] = [];
  /** The market or the firsts changed since the last save. */
  private extraDirty = false;
  private boardsMsg: { at: number; msg: Extract<ServerMsg, { t: 'boards' }> } | null = null;
  /** The season before this one, read once. Undefined until it's been looked up. */
  private lastSeason: SeasonFile | null | undefined;
  /** Picks the seed of the next season's map. */
  nextSeed: () => number = () => (Math.random() * 2 ** 31) | 0;
  /** Milliseconds the world has had somebody online, up to the last time it emptied. Days run on this. */
  private played!: number;
  /** When the world last went from empty to occupied, or null while it's empty. */
  private occupiedAt: number | null = null;
  private clients = new Set<Client>();
  private byAccount = new Map<string, Client>();
  private tickNo = 0;
  private worldDirty = false;
  private lastSave = Date.now();
  private env!: Environment;
  /** New accounts per IP per hour. Rooms share the public world's, so a second world is no way round it. */
  readonly accountLimit: RateWindow;
  /** Maximum new accounts allowed per IP per hour (configurable for tests). */
  get maxAccountsPerIp(): number {
    return this.accountLimit.max;
  }
  set maxAccountsPerIp(n: number) {
    this.accountLimit.max = n;
  }
  now: () => number = Date.now;
  /** The private room this is (its six-letter code), or null for the public world. */
  readonly room: string | null;
  /** Most miners at once, or Infinity. */
  readonly maxPlayers: number;
  /** When this world last had nobody in it, or null while somebody is. For the room manager. */
  emptySince: number | null = null;

  constructor(
    private store: Store,
    readonly worldId = 'public',
    width = PUBLIC_WIDTH,
    seed = (Math.random() * 2 ** 31) | 0,
    readonly seasonMs = SEASON_MS,
    extra: GameExtra = {},
  ) {
    if (extra.now) this.now = extra.now;
    this.room = extra.room ?? null;
    this.maxPlayers = extra.room ? (extra.maxPlayers ?? ROOM_MAX_PLAYERS) : (extra.maxPlayers ?? Infinity);
    this.accountLimit = extra.accountLimit ?? new RateWindow(ACCOUNT_MAX_PER_IP, ACCOUNT_WINDOW_MS);
    this.settings = extra.settings ?? null;
    this.open(store.world(worldId) ?? store.createWorld(worldId, seed, width));
  }

  /** Room settings, or null for the public world, which uses the defaults. */
  readonly settings: RoomSettings | null;

  /** Load a world as stored: at start-up, and again when a new season begins. */
  private open(row: WorldRow): void {
    this.env?.detach();
    this.world = new World(row.seed, row.width, 'main', this.settings);
    this.world.applyDiffs(row.diffs);
    this.world.dirty.length = 0;
    this.season = row.season;
    this.started = row.started;
    this.world.time = this.now() / 1000;
    this.played = row.played;
    this.world.dayStart = (this.now() - this.played) / 1000;
    const extra = (row.extra && typeof row.extra === 'object' ? row.extra : {}) as { market?: unknown; firsts?: unknown };
    // A room with the market off keeps no market at all: ore sells at list price, as it does offline.
    this.world.market = this.world.opts.market ? reviveMarket(extra.market) : null;
    this.firsts = reviveFirsts(extra.firsts);
    this.extraDirty = false;
    this.worldDirty = false;
    this.boardsMsg = null;
    this.lastSeason = undefined;
    this.env = new Environment(this.world);
  }

  /** When this season ends, in ms. A room has no seasons: Infinity. */
  get ends(): number {
    return this.room ? Infinity : this.started + this.seasonMs;
  }

  /** Milliseconds of days gone by. The clock only runs while somebody is online. */
  dayClock(): number {
    return this.played + (this.occupiedAt === null ? 0 : this.now() - this.occupiedAt);
  }

  get online(): number {
    return this.clients.size;
  }

  handle(c: Client, m: ClientMsg): void {
    if (m.t === 'hello') {
      this.hello(c, m);
      return;
    }
    if (!c.player || !this.clients.has(c)) return;
    switch (m.t) {
      case 'in':
        this.inputs(c, m);
        break;
      case 'act':
        this.act(c, m);
        break;
      case 'chat':
        this.chat(c, m.text);
        break;
      case 'profile':
        this.profile(c, m.name, m.paint);
        break;
      case 'sos':
        this.sos(c);
        break;
      case 'aid':
        this.aid(c, m.id);
        break;
      case 'boards':
        this.boards(c);
        break;
      default:
        break;
    }
  }

  private allowAccountCreate(ip: string): boolean {
    return this.accountLimit.allow(ip, this.now());
  }

  /** Check the code (or make an account) for a hello, telling the page and closing if it can't. Null means it did. */
  authenticate(c: Client, m: Extract<ClientMsg, { t: 'hello' }>): { acc: Account; token: string } | null {
    if (m.v !== PROTOCOL_VERSION) {
      c.send({ t: 'error', code: 'version', msg: 'A new version of Permafrost is out. Refresh the page.' });
      c.sock.close(4000, 'version');
      return null;
    }
    let token = typeof m.token === 'string' ? m.token : '';
    let acc = token ? this.store.byToken(token) : null;
    if (token && !acc) {
      c.send({ t: 'error', code: 'token', msg: "That code doesn't match any miner." });
      c.sock.close(4002, 'token');
      return null;
    }
    // A seventh miner is turned away, but a miner already in is only replaced by their own second screen.
    if (this.clients.size >= this.maxPlayers && !(acc && this.byAccount.has(acc.id))) {
      c.send({ t: 'error', code: 'roomfull', msg: 'That room is full.' });
      c.sock.close(4006, 'roomfull');
      return null;
    }
    if (!acc) {
      if (!this.allowAccountCreate(c.ip)) {
        c.send({ t: 'error', code: 'full', msg: 'Too many new miners from your network. Try again later or use your code.' });
        c.sock.close(4004, 'rate');
        return null;
      }
      const created = this.store.create(cleanName(m.name) || `Miner ${100 + Math.floor(Math.random() * 900)}`, clampPaint(m.paint));
      acc = created.account;
      token = created.token;
    } else {
      const name = cleanName(m.name);
      const paint = m.paint === undefined ? acc.paint : clampPaint(m.paint);
      if ((name && name !== acc.name) || paint !== acc.paint) {
        acc.name = name || acc.name;
        acc.paint = paint;
        this.store.profile(acc.id, acc.name, acc.paint);
      }
    }
    return { acc, token };
  }

  private hello(c: Client, m: Extract<ClientMsg, { t: 'hello' }>): void {
    if (c.player) return;
    const auth = this.authenticate(c, m);
    if (!auth) return;
    const { acc, token } = auth;
    const old = this.byAccount.get(acc.id);
    if (old) {
      old.send({ t: 'error', code: 'replaced', msg: 'You signed in on another screen.' });
      this.drop(old);
      old.sock.close(4001, 'replaced');
    }
    c.id = acc.id;
    c.name = acc.name;
    c.paint = acc.paint;
    const prevSeason = this.store.playerSeason(acc.id, this.worldId);
    const recap = prevSeason === this.season - 1 ? this.recapFor(acc.id) : null;
    const saved = prevSeason === this.season ? this.store.loadPlayer(acc.id, this.worldId, this.season) : null;
    c.hadSave = prevSeason !== null;
    const p = saved ? revivePlayer(this.world, saved) : newPlayer(this.world, c.name);
    p.name = c.name;
    // Stars belong to the account, so they come through a season reset.
    p.prestige = acc.prestige;
    c.player = p;
    c.lastInputAt = this.now();
    const peers = [...this.clients].map((o) => o.info());
    if (!this.clients.size) {
      // First one in: the day clock picks up where it stopped.
      this.occupiedAt = this.now();
      this.world.dayStart = (this.occupiedAt - this.played) / 1000;
    }
    this.clients.add(c);
    this.byAccount.set(c.id, c);
    this.emptySince = null;
    c.game = this;
    c.send({
      t: 'welcome',
      v: PROTOCOL_VERSION,
      token,
      you: c.info(),
      world: {
        id: this.worldId,
        seed: this.world.seed,
        width: this.world.w,
        season: this.season,
        started: this.now() - this.dayClock(),
        ...(this.room ? { room: this.room } : { ends: this.ends }),
        market: this.world.market ?? {},
        diffs: encodeDiffs(this.world.diffs),
        opts: this.world.opts,
      },
      player: p,
      peers,
      online: this.clients.size,
      now: this.now(),
      ...(recap ? { recap } : {}),
    });
    this.broadcast({ t: 'peer', p: c.info() }, c);
  }

  private inputs(c: Client, m: Extract<ClientMsg, { t: 'in' }>): void {
    if (!Number.isInteger(m.s) || m.s < 1 || !Array.isArray(m.i) || m.i.length > 30) return;
    let last = c.queue.length ? c.queue[c.queue.length - 1][0] : c.ack;
    for (let k = 0; k < m.i.length; k++) {
      const seq = m.s + k;
      if (seq <= last) continue;
      c.queue.push([seq, (m.i[k] | 0) & 15]);
      last = seq;
    }
    if (c.queue.length > MAX_QUEUE) c.queue.splice(0, c.queue.length - MAX_QUEUE);
    c.lastInputAt = this.now();
  }

  private act(c: Client, m: Extract<ClientMsg, { t: 'act' }>): void {
    if (!Number.isInteger(m.id) || !isAction(m.act)) return;
    const p = c.player!;
    const ev: SimEvent[] = [];
    const res = this.apply(c, m.act, ev);
    c.actAck = m.id;
    c.send({ t: 'res', id: m.id, res });
    if (ev.length) {
      c.send({ t: 'ev', e: ev });
      for (const e of ev) this.shareEvent(c, e);
    }
    c.send({ t: 'me', player: p });
    c.meDirty = false;
    if (res.ok) this.savePlayer(c);
    if (res.ok && m.act.a === 'sell' && this.world.market) {
      // The sale moved prices for everyone.
      this.extraDirty = true;
      this.broadcast({ t: 'market', m: this.world.market ?? {} });
    }
  }

  /** Run an action for a miner. The Hearth's gate, and anything that takes a rig out of the arena, is handled here. */
  private apply(c: Client, act: Action, ev: SimEvent[]): ActResult {
    const p = c.player!;
    const run = c.hearth;
    if (act.a === 'enter') {
      if (run || !atGate(this.world, p)) return { ok: false, why: 'where' };
      c.hearth = enterHearth(p, this.world);
      c.hearth.world.dirty.length = 0;
      c.send({ t: 'hearth', state: 'in' });
      return { ok: true };
    }
    if (act.a === 'leave') {
      if (!run || !atExit(run, p)) return { ok: false, why: 'where' };
      leaveHearth(run.back, p);
      this.endHearth(c);
      return { ok: true };
    }
    if (run && (act.a === 'respawn' || (act.a === 'use' && act.k === 'beacon'))) {
      // A new rig, or a recall, comes out in the dig site. There's no recalling out of the collapse.
      if (act.a === 'use' && (run.phase !== 'fight' || (p.items.beacon ?? 0) <= 0 || p.rig.wrecked)) return { ok: false, why: 'state' };
      if (act.a === 'respawn' && !p.rig.wrecked && !p.rig.stalled) return { ok: false, why: 'state' };
      if (act.a === 'use') leaveHearth(run.back, p);
      this.endHearth(c);
    }
    return applyAction(p, c.hearth?.world ?? this.world, act, ev);
  }

  /** The miner's rig is back in the dig site. */
  private endHearth(c: Client): void {
    if (!c.hearth) return;
    c.hearth.env.detach();
    c.hearth = null;
    c.send({ t: 'hearth', state: 'out' });
  }

  /** A miner broke the Hearth and reached the surface: a star, a new rig on the pad, and everyone hears about it. */
  private won(c: Client): void {
    const p = c.player!;
    const time = winHearth(c.hearth!, p, this.world);
    c.hearth!.env.detach();
    c.hearth = null;
    this.store.setPrestige(c.id, p.prestige);
    this.boardsMsg = null;
    this.broadcast({ t: 'hearth-won', id: c.id, name: c.name, time, stars: p.prestige });
    this.broadcast({ t: 'peer', p: c.info() }, c);
    c.send({ t: 'me', player: p });
    c.meDirty = false;
    this.savePlayer(c);
  }

  /** A miner picked something up: note the season's first of each mineral, and tell everyone about firsts and big finds. */
  private found(c: Client, mineral: number): void {
    const m = MINERALS[mineral];
    if (!m) return;
    const depth = Math.max(0, Math.floor(rigDepth(c.player!.rig)));
    const first = !this.firsts.some((f) => f.mineral === m.key);
    if (first) {
      this.firsts.push({ mineral: m.key, id: c.id, name: c.name, depth, at: this.now() });
      this.extraDirty = true;
      this.boardsMsg = null;
    }
    if (first || m.kind === 'relic' || m.key === 'heartshard') this.broadcast({ t: 'find', id: c.id, name: c.name, mineral: m.key, first, depth });
  }

  /** Everyone with a rig this season, with the numbers of those online taken live. */
  private entries(): Entry[] {
    const all = new Map<string, Entry>();
    for (const r of this.store.seasonPlayers(this.worldId, this.season)) {
      const stats = (r.state && typeof r.state === 'object' ? (r.state as { stats?: Entry['stats'] }).stats : undefined) ?? {};
      all.set(r.id, { id: r.id, name: r.name, stats });
    }
    for (const c of this.clients) all.set(c.id, { id: c.id, name: c.name, stats: c.player!.stats });
    return [...all.values()];
  }

  private lastFile(): SeasonFile | null {
    if (this.lastSeason === undefined) {
      const f = this.store.seasonRecord(this.worldId, this.season - 1) as SeasonFile | null;
      this.lastSeason = f && f.record && f.ranks ? f : null;
    }
    return this.lastSeason;
  }

  /** The season summary for a miner whose last rig here was in the season that just ended. */
  private recapFor(account: string): Recap | null {
    const ranks = this.lastFile()?.ranks[account];
    if (!ranks) return null;
    const you = {} as Record<BoardKey, { v: number; rank: number }>;
    BOARD_KEYS.forEach((k, i) => (you[k] = ranks[i] ?? { v: 0, rank: 0 }));
    return { record: this.lastFile()!.record, you };
  }

  private boards(c: Client): void {
    const now = this.now();
    if (now - c.boardsAt < 1000) return;
    c.boardsAt = now;
    if (!this.boardsMsg || now - this.boardsMsg.at > BOARDS_EVERY_MS) {
      this.boardsMsg = { at: now, msg: { t: 'boards', now: standings(this.season, this.entries(), this.firsts), ends: this.room ? 0 : this.ends, last: this.lastFile()?.record ?? null } };
    }
    c.send(this.boardsMsg.msg);
  }

  /**
   * The season is over: keep the final boards, send everyone back to the title for a moment, and
   * open a new map. Players' saved rigs carry the old season number, so they all start over.
   */
  private rollover(): void {
    const ended = this.now();
    // Everyone online gets a row for this season, even a rig that never moved, so they get the season summary.
    this.save(true);
    const entries = this.entries();
    const record: SeasonRecord = { ...standings(this.season, entries, this.firsts), ended };
    const msg = `Season ${this.season} is over. A new map is ready.`;
    for (const c of [...this.clients]) {
      c.send({ t: 'error', code: 'season', msg });
      this.drop(c);
      c.sock.close(4003, 'season');
    }
    this.occupiedAt = null;
    this.store.transaction(() => {
      this.store.saveSeason(this.worldId, this.season, ended, { record, ranks: allRanks(entries) } satisfies SeasonFile);
      this.store.rollWorld(this.worldId, this.nextSeed(), this.season + 1, ended);
    });
    this.open(this.store.world(this.worldId)!);
    console.log(`Season ${this.season} of ${this.worldId} began with seed ${this.world.seed}`);
  }

  private chat(c: Client, text: unknown): void {
    const now = this.now();
    const clean = cleanChat(text);
    if (!clean || now - c.chatAt < 1000) return;
    c.chatAt = now;
    this.broadcast({ t: 'chat', id: c.id, name: c.name, text: clean });
  }

  private profile(c: Client, name: unknown, paint: unknown): void {
    const now = this.now();
    if (now - c.profileAt < PROFILE_EVERY_MS) return;
    const n = cleanName(name) || c.name;
    const pt = clampPaint(paint);
    if (n === c.name && pt === c.paint) return;
    c.profileAt = now;
    c.name = n;
    c.paint = pt;
    c.player!.name = n;
    this.store.profile(c.id, n, pt);
    this.broadcast({ t: 'peer', p: c.info() });
  }

  private sos(c: Client): void {
    const r = c.player!.rig;
    const now = this.now();
    if (!r.stalled || r.wrecked || c.sos || now - c.sosAt < 5000) return;
    c.sos = true;
    c.sosAt = now;
    this.broadcast({ t: 'sos', id: c.id, name: c.name, depth: Math.max(0, Math.floor(rigDepth(r))) });
  }

  private aid(c: Client, id: unknown): void {
    if (typeof id !== 'string') return;
    const other = this.byAccount.get(id);
    // Each Hearth arena is its own world, so a rig in one can't reach (or be reached from) anywhere else.
    if (!other?.player || other === c || c.hearth || other.hearth) return;
    // The page checks the same rules before asking, so a refusal here is a race: say nothing.
    const r = aid(c.player!, other.player);
    if (!r.ok) return;
    other.sos = false;
    for (const x of [c, other]) {
      x.send({ t: 'me', player: x.player! });
      x.meDirty = false;
      this.savePlayer(x);
    }
    this.broadcast({ t: 'rescue', by: c.id, byName: c.name, to: other.id, toName: other.name, fee: r.fee });
  }

  /** Effects other players should see, like blasts and a rig's end. */
  private shareEvent(c: Client, e: SimEvent): void {
    // What happens in a miner's Hearth arena is theirs alone.
    if (c.hearth) return;
    if (e.t === 'blast' || e.t === 'flare' || e.t === 'wrecked') this.broadcast({ t: 'fx', e, by: c.id }, c);
  }

  tick(): void {
    this.tickNo++;
    const now = this.now();
    if (this.tickNo % 60 === 0 && now >= this.ends) this.rollover();
    this.world.time = now / 1000;
    // An empty tank only strands a rig while somebody else is around to bring fuel.
    this.world.rescue = this.clients.size > 1;
    for (const c of this.clients) {
      const p = c.player!;
      // A rig in the Hearth runs in its own arena.
      const world = c.hearth?.world ?? this.world;
      if (c.hearth) world.time = this.world.time;
      c.budget = Math.min(c.budget + 1.05, MAX_BUDGET);
      const ev: SimEvent[] = [];
      let n = 0;
      while (c.budget >= 1 && c.queue.length) {
        const [seq, bits] = c.queue.shift()!;
        step(p, world, unpackInput(bits), STEP, ev);
        c.ack = seq;
        c.budget--;
        c.steps++;
        n++;
      }
      // A player who stops sending (a hidden tab, a dropped connection) still falls.
      if (n === 0 && c.budget >= 1 && now - c.lastInputAt > IDLE_AFTER_MS) {
        step(p, world, noInput(), STEP, ev);
        c.budget--;
        c.steps++;
      }
      for (const e of ev) {
        this.shareEvent(c, e);
        if (e.t === 'pickup' || e.t === 'reserve' || e.t === 'log') c.meDirty = true;
        if (e.t === 'pickup') this.found(c, e.mineral);
      }
      if (c.hearth) this.tickHearth(c);
      // A stalled rig calls for help by itself. (The page can't be trusted to time it: its
      // prediction stalls a few ticks before the rig does here.)
      if (p.rig.stalled && !c.sos) this.sos(c);
      else if (c.sos && !p.rig.stalled) c.sos = false;
    }

    const out = this.env.step([...this.clients].filter((c) => !c.hearth).map((c) => c.player!), STEP);
    for (const e of out.fx) this.broadcast({ t: 'fx', e, by: '' });
    for (const [p, e] of out.personal) {
      for (const c of this.clients) {
        if (c.player !== p) continue;
        c.send({ t: 'ev', e: [e] });
        if (e.t === 'wrecked') this.shareEvent(c, e);
      }
    }

    const w = this.world;
    if (w.dirty.length) {
      const d: number[] = [];
      const seen = new Set<number>();
      for (const i of w.dirty) {
        if (seen.has(i)) continue;
        seen.add(i);
        d.push(i, w.tiles[i]);
      }
      w.dirty.length = 0;
      this.worldDirty = true;
      this.broadcast({ t: 'tiles', d });
    }

    if (this.tickNo % 3 === 0) {
      for (const c of this.clients) c.send({ t: 'snap', ack: c.ack, actAck: c.actAck, rig: c.player!.rig, cargo: c.player!.cargo, items: c.player!.items, stats: c.player!.stats, ...(c.hearth ? { h: viewOf(c.hearth) } : {}) });
    }
    if (this.tickNo % 6 === 0) this.sendRigs();
    if (this.tickNo % 60 === 0) this.sendMap();
    if (this.tickNo % 300 === 0) {
      for (const c of this.clients) {
        if (!c.meDirty) continue;
        c.meDirty = false;
        c.send({ t: 'me', player: c.player! });
      }
    }
    if (now - this.lastSave > SAVE_EVERY_MS) this.save();
  }

  /** One tick of a miner's Hearth fight: the pulses, the ice, the heat front. Only they are told. */
  private tickHearth(c: Client): void {
    const run = c.hearth!;
    const ev: SimEvent[] = [];
    const won = hearthStep(run, c.player!, STEP, ev);
    const w = run.world;
    if (w.dirty.length) {
      const d: number[] = [];
      const seen = new Set<number>();
      for (const i of w.dirty) {
        if (seen.has(i)) continue;
        seen.add(i);
        d.push(i, w.tiles[i]);
      }
      w.dirty.length = 0;
      c.send({ t: 'tiles', d, h: 1 });
    }
    if (ev.length) c.send({ t: 'ev', e: ev });
    if (won) this.won(c);
  }

  private flags(c: Client): number {
    const r: Rig = c.player!.rig;
    return (r.thrusting ? RIG_THRUST : 0) | (r.wrecked ? RIG_WRECKED : 0) | (r.stalled ? RIG_STALLED : 0) | (c.sos ? RIG_SOS : 0);
  }

  /** Everyone's position for the map, about once a second. Only worth sending when there's someone to find. */
  private sendMap(): void {
    if (this.clients.size < 2) return;
    const p: MapDot[] = [...this.clients].filter((c) => !c.hearth).map((c) => [c.id, Math.round(c.player!.rig.x * 10) / 10, Math.round(c.player!.rig.y * 10) / 10, this.flags(c)]);
    this.broadcast({ t: 'map', p });
  }

  private sendRigs(): void {
    const views: { c: Client; v: RigView }[] = [];
    for (const c of this.clients) {
      // A rig in the Hearth isn't anywhere the others can see.
      if (c.hearth) continue;
      const r = c.player!.rig;
      const mode = r.drill ? (r.drill.dir === 'down' ? RigMode.DrillDown : RigMode.DrillSide) : r.grounded && Math.abs(r.vx) > 0.3 ? RigMode.Moving : RigMode.Idle;
      const flags = this.flags(c);
      views.push({ c, v: [c.id, Math.round(r.x * 100) / 100, Math.round(r.y * 100) / 100, r.facing, mode, flags] });
    }
    for (const c of this.clients) {
      const me = c.player!.rig;
      const r = c.hearth ? [] : views.filter((o) => o.c !== c && Math.abs(o.v[1] - me.x) < VIEW_X && Math.abs(o.v[2] - me.y) < VIEW_Y).map((o) => o.v);
      c.send({ t: 'rigs', r, online: this.clients.size });
    }
  }

  private broadcast(m: ServerMsg, except?: Client): void {
    const data = JSON.stringify(m);
    const critical = isCritical(m);
    for (const c of this.clients) {
      if (c === except) continue;
      try {
        c.sock.send(data, critical);
      } catch {
        /* gone */
      }
    }
  }

  drop(c: Client): void {
    if (!this.clients.has(c)) return;
    this.savePlayer(c);
    c.hearth?.env.detach();
    c.hearth = null;
    this.clients.delete(c);
    if (!this.clients.size) this.emptySince = this.now();
    if (!this.clients.size && this.occupiedAt !== null) {
      // Last one out: the day clock stops until somebody comes back.
      this.played = this.dayClock();
      this.occupiedAt = null;
      this.store.savePlayed(this.worldId, this.played);
    }
    if (this.byAccount.get(c.id) === c) this.byAccount.delete(c.id);
    this.broadcast({ t: 'leave', id: c.id });
  }

  /** True for a brand-new rig with no saved row and no progress yet, so quick connect/disconnect churn doesn't bloat the players table. */
  private isUntouched(c: Client): boolean {
    if (c.hadSave || !c.player || c.hearth) return false;
    const p = c.player;
    const s = p.stats;
    if (s.dug || s.earned || s.trips || s.deepest || s.rescues || s.deaths || s.relics || s.hearths) return false;
    if (p.cash || p.prestige || p.logs.length || p.seen.length || cargoCount(p)) return false;
    for (const v of Object.values(p.upgrades)) if (v > 0) return false;
    const sp = this.world.spawn();
    return Math.abs(p.rig.x - sp.x) < 0.05 && Math.abs(p.rig.y - (sp.y - RIG_H / 2)) < 0.05;
  }

  private savePlayer(c: Client, force = false): void {
    if (!c.player || (!force && this.isUntouched(c))) return;
    const p = c.player;
    // A rig in the Hearth is saved back at the gate: the fight isn't kept.
    const back = c.hearth?.back;
    // Save where the dig started, so a reload never lands half inside rock.
    const state = back ? { ...p, rig: { ...p.rig, x: back.x, y: back.y, vx: 0, vy: 0, drill: null } } : p.rig.drill ? { ...p, rig: { ...p.rig, x: p.rig.drill.sx, y: p.rig.drill.sy, drill: null } } : p;
    this.store.savePlayer(c.id, this.worldId, this.season, state);
    c.hadSave = true;
  }

  /** Let go of the world's listeners before it is dropped from memory. */
  close(): void {
    this.env.detach();
  }

  save(force = false): void {
    this.lastSave = this.now();
    this.store.transaction(() => {
      if (this.occupiedAt !== null) this.store.savePlayed(this.worldId, this.dayClock());
      if (this.worldDirty) {
        this.store.saveWorld(this.worldId, this.world.diffs);
        this.worldDirty = false;
      }
      if (this.extraDirty) {
        if (this.world.market) pruneMarket(this.world.market, this.world.time);
        this.store.saveExtra(this.worldId, { market: this.world.market, firsts: this.firsts });
        this.extraDirty = false;
      }
      for (const c of this.clients) this.savePlayer(c, force);
    });
  }
}
