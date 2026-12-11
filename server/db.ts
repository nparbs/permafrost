// Accounts, worlds and players in one SQLite file.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

export interface Account {
  id: string;
  name: string;
  paint: number;
  /** Prestige stars. They belong to the account, so they outlast a season. */
  prestige: number;
}

export interface WorldRow {
  id: string;
  seed: number;
  width: number;
  season: number;
  started: number;
  /** Milliseconds this world has had somebody online. The day counter runs on it. */
  played: number;
  diffs: [number, number][];
  /** The market and the season's first finds, as the game saved them. */
  extra: unknown;
}

export interface RoomRow {
  code: string;
  owner: string;
  /** As stored: validate with cleanSettings before use. */
  settings: unknown;
  created: number;
  lastActive: number;
}

type RawRoom = { code: string; owner: string; settings: string; created: number; last_active: number };

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** 16 characters from a 32-letter alphabet: 80 bits, easy to type on a phone. */
export function newToken(): string {
  const b = randomBytes(16);
  let s = '';
  for (let i = 0; i < 16; i++) s += ALPHABET[b[i] % 32];
  return s;
}

export const normalizeToken = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, '');
const hash = (token: string) => createHash('sha256').update(normalizeToken(token)).digest('hex');

export function packDiffs(pairs: Iterable<[number, number]>): Uint8Array {
  const list = [...pairs];
  const out = new Uint8Array(list.length * 4);
  const view = new DataView(out.buffer);
  list.forEach(([i, t], k) => view.setUint32(k * 4, ((i << 8) | (t & 255)) >>> 0, true));
  return out;
}

export function unpackDiffs(b: Uint8Array | null | undefined): [number, number][] {
  if (!b) return [];
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: [number, number][] = [];
  for (let k = 0; k + 4 <= b.byteLength; k += 4) {
    const v = view.getUint32(k, true);
    out.push([v >>> 8, v & 255]);
  }
  return out;
}

function parse(s: string | null | undefined): unknown {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export class Store {
  private db: DatabaseSync;
  private stmts: {
    create: StatementSync;
    byToken: StatementSync;
    seen: StatementSync;
    setPrestige: StatementSync;
    profile: StatementSync;
    world: StatementSync;
    createWorld: StatementSync;
    rollWorld: StatementSync;
    saveExtra: StatementSync;
    seasonPlayers: StatementSync;
    playerSeason: StatementSync;
    saveSeason: StatementSync;
    seasonRecord: StatementSync;
    savePlayed: StatementSync;
    saveWorld: StatementSync;
    loadPlayer: StatementSync;
    savePlayer: StatementSync;
    count: StatementSync;
    createRoom: StatementSync;
    room: StatementSync;
    touchRoom: StatementSync;
    ownedRooms: StatementSync;
    myRooms: StatementSync;
    idleRooms: StatementSync;
    delRoom: StatementSync;
    delRoomWorld: StatementSync;
    delRoomPlayers: StatementSync;
    delRoomSeasons: StatementSync;
  };

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        paint INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL,
        seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worlds (
        id TEXT PRIMARY KEY,
        seed INTEGER NOT NULL,
        width INTEGER NOT NULL,
        season INTEGER NOT NULL,
        started INTEGER NOT NULL,
        diffs BLOB
      );
      CREATE TABLE IF NOT EXISTS players (
        account TEXT NOT NULL,
        world TEXT NOT NULL,
        season INTEGER NOT NULL,
        state TEXT NOT NULL,
        updated INTEGER NOT NULL,
        PRIMARY KEY (account, world)
      );
      CREATE INDEX IF NOT EXISTS idx_players_world_season ON players(world, season);
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        settings TEXT NOT NULL,
        created INTEGER NOT NULL,
        last_active INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rooms_owner ON rooms(owner);
      CREATE TABLE IF NOT EXISTS seasons (
        world TEXT NOT NULL,
        season INTEGER NOT NULL,
        ended INTEGER NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (world, season)
      );
    `);
    // Added in v0.3.4. A world from before starts its day count at zero.
    const cols = this.db.prepare('PRAGMA table_info(worlds)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'played')) this.db.exec('ALTER TABLE worlds ADD COLUMN played INTEGER NOT NULL DEFAULT 0');
    // Added in v0.5.
    const acols = this.db.prepare('PRAGMA table_info(accounts)').all() as { name: string }[];
    if (!acols.some((c) => c.name === 'prestige')) this.db.exec('ALTER TABLE accounts ADD COLUMN prestige INTEGER NOT NULL DEFAULT 0');
    // Added in v0.4.
    if (!cols.some((c) => c.name === 'extra')) this.db.exec('ALTER TABLE worlds ADD COLUMN extra TEXT');

    this.stmts = {
      create: this.db.prepare('INSERT INTO accounts (id, token_hash, name, paint, created, seen) VALUES (?, ?, ?, ?, ?, ?)'),
      byToken: this.db.prepare('SELECT id, name, paint, prestige FROM accounts WHERE token_hash = ?'),
      seen: this.db.prepare('UPDATE accounts SET seen = ? WHERE id = ?'),
      setPrestige: this.db.prepare('UPDATE accounts SET prestige = ? WHERE id = ?'),
      profile: this.db.prepare('UPDATE accounts SET name = ?, paint = ? WHERE id = ?'),
      world: this.db.prepare('SELECT id, seed, width, season, started, played, diffs, extra FROM worlds WHERE id = ?'),
      createWorld: this.db.prepare('INSERT INTO worlds (id, seed, width, season, started, diffs) VALUES (?, ?, ?, ?, ?, NULL)'),
      rollWorld: this.db.prepare('UPDATE worlds SET seed = ?, season = ?, started = ?, played = 0, diffs = NULL, extra = NULL WHERE id = ?'),
      saveExtra: this.db.prepare('UPDATE worlds SET extra = ? WHERE id = ?'),
      seasonPlayers: this.db.prepare('SELECT p.account AS id, a.name AS name, p.state AS state FROM players p JOIN accounts a ON a.id = p.account WHERE p.world = ? AND p.season = ?'),
      playerSeason: this.db.prepare('SELECT season FROM players WHERE account = ? AND world = ?'),
      saveSeason: this.db.prepare('INSERT INTO seasons (world, season, ended, record) VALUES (?, ?, ?, ?) ON CONFLICT(world, season) DO UPDATE SET ended = excluded.ended, record = excluded.record'),
      seasonRecord: this.db.prepare('SELECT record FROM seasons WHERE world = ? AND season = ?'),
      savePlayed: this.db.prepare('UPDATE worlds SET played = ? WHERE id = ?'),
      saveWorld: this.db.prepare('UPDATE worlds SET diffs = ? WHERE id = ?'),
      loadPlayer: this.db.prepare('SELECT state, season FROM players WHERE account = ? AND world = ?'),
      savePlayer: this.db.prepare('INSERT INTO players (account, world, season, state, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account, world) DO UPDATE SET season = excluded.season, state = excluded.state, updated = excluded.updated'),
      count: this.db.prepare('SELECT COUNT(*) AS n FROM accounts'),
      createRoom: this.db.prepare('INSERT INTO rooms (code, owner, settings, created, last_active) VALUES (?, ?, ?, ?, ?)'),
      room: this.db.prepare('SELECT code, owner, settings, created, last_active FROM rooms WHERE code = ?'),
      touchRoom: this.db.prepare('UPDATE rooms SET last_active = ? WHERE code = ?'),
      ownedRooms: this.db.prepare('SELECT COUNT(*) AS n FROM rooms WHERE owner = ?'),
      myRooms: this.db.prepare(
        "SELECT code, owner, settings, created, last_active FROM rooms WHERE owner = ? OR EXISTS (SELECT 1 FROM players p WHERE p.account = ? AND p.world = 'room:' || rooms.code) ORDER BY last_active DESC LIMIT 50",
      ),
      idleRooms: this.db.prepare('SELECT code FROM rooms WHERE last_active < ?'),
      delRoom: this.db.prepare('DELETE FROM rooms WHERE code = ?'),
      delRoomWorld: this.db.prepare('DELETE FROM worlds WHERE id = ?'),
      delRoomPlayers: this.db.prepare('DELETE FROM players WHERE world = ?'),
      delRoomSeasons: this.db.prepare('DELETE FROM seasons WHERE world = ?'),
    };
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw e;
    }
  }

  create(name: string, paint: number): { account: Account; token: string } {
    const token = newToken();
    const id = randomBytes(5).toString('hex');
    const now = Date.now();
    this.stmts.create.run(id, hash(token), name, paint, now, now);
    return { account: { id, name, paint, prestige: 0 }, token };
  }

  byToken(token: string): Account | null {
    const row = this.stmts.byToken.get(hash(token)) as Account | undefined;
    if (!row) return null;
    this.stmts.seen.run(Date.now(), row.id);
    return { ...row };
  }

  setPrestige(id: string, prestige: number): void {
    this.stmts.setPrestige.run(prestige, id);
  }

  profile(id: string, name: string, paint: number): void {
    this.stmts.profile.run(name, paint, id);
  }

  world(id: string): WorldRow | null {
    const row = this.stmts.world.get(id) as
      | { id: string; seed: number; width: number; season: number; started: number; played: number; diffs: Uint8Array | null; extra: string | null }
      | undefined;
    if (!row) return null;
    return { id: row.id, seed: row.seed, width: row.width, season: row.season, started: row.started, played: row.played, diffs: unpackDiffs(row.diffs), extra: parse(row.extra) };
  }

  createWorld(id: string, seed: number, width: number, season = 1): WorldRow {
    const started = Date.now();
    this.stmts.createWorld.run(id, seed, width, season, started);
    return { id, seed, width, season, started, played: 0, diffs: [], extra: null };
  }

  /** Start the next season: a new seed and an untouched map. Players' rows keep the old season number, so they start over. */
  rollWorld(id: string, seed: number, season: number, started: number): void {
    this.stmts.rollWorld.run(seed, season, started, id);
  }

  saveExtra(id: string, extra: unknown): void {
    this.stmts.saveExtra.run(JSON.stringify(extra), id);
  }

  /** Everyone with a rig in this world and season: account id, name and saved state. */
  seasonPlayers(world: string, season: number): { id: string; name: string; state: unknown }[] {
    const rows = this.stmts.seasonPlayers.all(world, season) as { id: string; name: string; state: string }[];
    return rows.map((r) => ({ id: r.id, name: r.name, state: parse(r.state) }));
  }

  /** The season an account last played in this world, if any. */
  playerSeason(account: string, world: string): number | null {
    const row = this.stmts.playerSeason.get(account, world) as { season: number } | undefined;
    return row ? row.season : null;
  }

  saveSeason(world: string, season: number, ended: number, record: unknown): void {
    this.stmts.saveSeason.run(world, season, ended, JSON.stringify(record));
  }

  seasonRecord(world: string, season: number): unknown | null {
    const row = this.stmts.seasonRecord.get(world, season) as { record: string } | undefined;
    return row ? parse(row.record) : null;
  }

  savePlayed(id: string, played: number): void {
    this.stmts.savePlayed.run(Math.round(played), id);
  }

  saveWorld(id: string, pairs: Iterable<[number, number]>): void {
    this.stmts.saveWorld.run(packDiffs(pairs), id);
  }

  loadPlayer(account: string, world: string, season: number): unknown | null {
    const row = this.stmts.loadPlayer.get(account, world) as
      | { state: string; season: number }
      | undefined;
    if (!row || row.season !== season) return null;
    try {
      return JSON.parse(row.state);
    } catch {
      return null;
    }
  }

  savePlayer(account: string, world: string, season: number, state: unknown): void {
    this.stmts.savePlayer.run(account, world, season, JSON.stringify(state), Date.now());
  }

  count(): number {
    return (this.stmts.count.get() as { n: number }).n;
  }

  // ---------------------------------------------------------------- private rooms

  createRoom(code: string, owner: string, settings: unknown): RoomRow {
    const now = Date.now();
    this.stmts.createRoom.run(code, owner, JSON.stringify(settings), now, now);
    return { code, owner, settings, created: now, lastActive: now };
  }

  private roomRow(r: RawRoom): RoomRow {
    return { code: r.code, owner: r.owner, settings: parse(r.settings), created: r.created, lastActive: r.last_active };
  }

  room(code: string): RoomRow | null {
    const r = this.stmts.room.get(code) as RawRoom | undefined;
    return r ? this.roomRow(r) : null;
  }

  touchRoom(code: string, at = Date.now()): void {
    this.stmts.touchRoom.run(at, code);
  }

  /** How many rooms this account made. */
  roomsOwned(owner: string): number {
    return (this.stmts.ownedRooms.get(owner) as { n: number }).n;
  }

  /** Rooms this account made or has a rig in, most recently used first. */
  roomsOf(account: string): RoomRow[] {
    return (this.stmts.myRooms.all(account, account) as RawRoom[]).map((r) => this.roomRow(r));
  }

  /** Delete every room nobody has used since `before` (ms), with its map, rigs and boards. Returns the codes. */
  deleteIdleRooms(before: number, keep: (code: string) => boolean = () => false): string[] {
    const codes = (this.stmts.idleRooms.all(before) as { code: string }[]).map((r) => r.code).filter((c) => !keep(c));
    this.transaction(() => {
      for (const c of codes) {
        const id = 'room:' + c;
        this.stmts.delRoomPlayers.run(id);
        this.stmts.delRoomSeasons.run(id);
        this.stmts.delRoomWorld.run(id);
        this.stmts.delRoom.run(c);
      }
    });
    return codes;
  }

  close(): void {
    this.db.close();
  }
}
