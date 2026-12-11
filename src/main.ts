import '@fontsource/silkscreen/400.css';
import '@fontsource/silkscreen/700.css';
import './ui/style.css';
import Phaser from 'phaser';
import { Sfx } from './game/audio';
import { GameScene, type Cue, type SceneData } from './game/GameScene';
import { setQuality } from './game/gfx';
import { clearSave, hasSave, loadSession, prefs, saveSession } from './game/save';
import { LocalSession, type GameSession, type SessionEvent } from './game/session';
import { connect, listRooms } from './net/connect';
import { cleanRoomCode, type WorldChoice } from './net/rooms';
import { NetSession } from './net/netSession';
import { PAINT_COUNT } from './net/protocol';
import { dayNumber } from './sim/daytime';
import { ITEMS, ITEM_ORDER } from './sim/items';
import { CREDITS, LOGS, RADIO_DEPTH, RADIO_LOGS, type RadioLine } from './sim/story';
import { STAR_MAX, STAR_SHARE } from './sim/market';
import { BOUNTY_BONUS, bountyOf, priceOf } from './sim/market';
import { cargoCount, cargoValue, statsOf, type HurtCause } from './sim/player';
import { fuelToSurface, rigDepth, type Input } from './sim/rig';
import { MINERALS, MINERAL_INDEX, T, tileDef } from './sim/tiles';
import { blizzardAt, ventActive } from './sim/weather';
import { UI, clock, esc, layerForDepth, money, stars, timeLeft, whyText, type TitleInfo } from './ui/ui';
import { METERS_PER_TILE, SKY } from './sim/world';

const sfx = new Sfx();
const paintPref = () => {
  const n = Number(prefs.get('paint'));
  return Number.isInteger(n) && n >= 0 && n < PAINT_COUNT ? n : 0;
};

let session: GameSession = loadSession() ?? LocalSession.fresh();
session.paint = paintPref();

const ui = new UI(sfx, {
  save: () => {
    if (session instanceof LocalSession) saveSession(session);
  },
  newOffline: () => {
    clearSave();
    const s = LocalSession.fresh();
    use(s);
    saveSession(s);
    play();
  },
  continueOffline: () => {
    const s = loadSession();
    if (!s) return;
    use(s);
    play();
  },
  goOnline: (o) => void goOnline(o),
  listRooms: () => listRooms(prefs.get('token') ?? ''),
  leave: () => {
    if (session instanceof LocalSession) saveSession(session);
    session.close();
    session.paused = true;
    ui.showTitle(titleInfo());
    ui.closePanel(false);
  },
  setPaint: (i) => {
    prefs.set('paint', String(i));
    session.paint = i;
    scene()?.setPaint(i);
  },
  setName: (n) => prefs.set('name', n),
  float: (text, color) => scene()?.floatAtRig(text, color),
  giveUp: () => die('fuel'),
  setQuality: (q) => {
    setQuality(q);
    // The scene rebuilds itself with the other art. The session carries on untouched.
    scene()?.scene.restart({ session, onFrame, onCue } satisfies SceneData);
    ui.toast(q === 'high' ? 'Graphics: high' : 'Graphics: low. Lighter on phones and older computers.', '', 2200);
  },
});

function titleInfo(error?: string): TitleInfo {
  return { hasSave: hasSave(), name: prefs.get('name') ?? '', paint: paintPref(), token: prefs.get('token'), error };
}

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: 'game',
  backgroundColor: '#04060f',
  pixelArt: true,
  roundPixels: true,
  scale: { mode: Phaser.Scale.RESIZE, width: window.innerWidth, height: window.innerHeight },
  input: { keyboard: false, mouse: false, touch: false },
  banner: false,
});
const scene = () => game.scene.getScene('Game') as GameScene | null;
game.scene.add('Game', GameScene, true, { session, onFrame, onCue } satisfies SceneData);
session.on(onEvent);
ui.bind(session);
// A room link (?room=CODE) opens straight into Join. The link is used up, so a reload shows the title.
const linkedRoom = cleanRoomCode(new URLSearchParams(location.search).get('room'));
if (new URLSearchParams(location.search).has('room')) history.replaceState(null, '', location.pathname);
if (linkedRoom) ui.showJoin(titleInfo(), linkedRoom);
else ui.showTitle(titleInfo());

/** Switch the game over to a new session. */
function use(s: GameSession): void {
  if (s !== session) session.close();
  if (!s.online) s.paint = paintPref();
  session = s;
  s.on(onEvent);
  ui.bind(s);
  // Any cutscene belonged to the old session.
  cine = false;
  dyingCause = null;
  queued = null;
  homeWarned = false;
  lastDay = 0;
  lastBounty = '';
  radioDeep = -1;
  ui.setBusy(false);
  ui.hideDeath();
  scene()?.scene.restart({ session: s, onFrame, onCue } satisfies SceneData);
}

function play(): void {
  sfx.unlock();
  ui.hideTitle();
  session.paused = false;
  const p = session.player;
  const r = p.rig;
  const sp = session.world.spawn();
  if (r.wrecked) {
    // Left the game with a wrecked rig: start again from the station.
    session.act({ a: 'respawn' });
    arrive('respawn');
  } else if (p.stats.dug === 0 && Math.abs(r.x - sp.x) < 0.01 && rigDepth(r) <= 0.01) {
    arrive('new');
  } else if (r.stalled) {
    ui.showStalled();
  }
}

// ------------------------------------------------------------ cutscenes

/** The season summary has been shown on this page. */
let recapShown = false;
/** The day's bounty ore last announced, so a new one gets a note. */
let lastBounty = '';

/** The deepest the miner had been as of the last frame, to say the radio lines for new depths. -1 until a session's first frame. */
let radioDeep = -1;

/** A line from the station crew over the radio. */
function radio(line: RadioLine, delay = 0): void {
  const s = session;
  setTimeout(() => {
    if (session !== s) return;
    ui.toast(`<b>${line.who}:</b> "${esc(line.text)}"`, 'radio', 9000);
    sfx.click();
  }, delay);
}

/** Show the world the session's rig is in now (the dig site or the Hearth arena). */
function reshow(): void {
  scene()?.scene.restart({ session, onFrame, onCue } satisfies SceneData);
}

/** A death or arrival scene is playing: the rig is out of the player's hands. */
let cine = false;
/** Cause of an in-progress death cutscene, so a rescue can cancel a 'fuel' give-up. */
let dyingCause: HurtCause | null = null;
/** A scene to start on the next frame, once the game scene is showing this session. */
let queued: (() => void) | null = null;

/** The sky crane sets the rig down on the pad: at the start of a game, and after every death. */
function arrive(kind: 'new' | 'respawn' | 'prestige'): void {
  const s = session;
  cine = true;
  ui.setBusy(true);
  s.releaseInput();
  s.paused = true;
  if (kind === 'new') ui.showBanner('Rime Station', 'Boreal Combine dig site');
  queued = () => {
    scene()!.playArrival(() => {
      if (session !== s) return;
      cine = false;
      ui.setBusy(false);
      s.paused = false;
      if (s instanceof LocalSession) saveSession(s);
      if (kind === 'new') ui.toast('Depot: "Tank\'s full. Sell what you dig at the Assay Office, and watch that gauge."', '', 5000);
      else if (kind === 'prestige') {
        const n = s.player.prestige;
        ui.toast(`Prestige ${stars(n)}. A new rig, and ore now sells for <b>${Math.round(STAR_SHARE * Math.min(STAR_MAX, n) * 100)}% more</b>.`, 'good', 7000);
      } else ui.toast('A fresh rig on the pad: full tank, full hull.', 'good', 3200);
      // Back for a new season: show how the last one ended, once.
      if (kind === 'new' && s.recap && !recapShown) {
        recapShown = true;
        ui.showRecap(s.recap);
      }
    });
  };
}

/** Play the rig's end, then put a new one on the pad. The ore on board is the only thing lost. */
function die(cause: HurtCause): void {
  if (cine) return;
  const s = session;
  const p = s.player;
  cine = true;
  dyingCause = cause;
  ui.closePanel(false);
  ui.closeChat();
  ui.setBusy(true);
  s.releaseInput();
  s.paused = true;
  ui.showDeath(cause, rigDepth(p.rig), cargoCount(p), cargoValue(p, s.world));
  scene()!.playDeath(cause, () => {
    if (session !== s || !cine) return;
    dyingCause = null;
    ui.hideDeath();
    const res = s.act({ a: 'respawn' });
    if (!res.ok) {
      cine = false;
      ui.setBusy(false);
      s.paused = false;
      return;
    }
    arrive('respawn');
  });
}

/** The Hearth is broken and the rig is out: the credits, then a new rig on the pad with a star on it. */
function won(time: number): void {
  const s = session;
  cine = true;
  ui.closePanel(false);
  ui.closeChat();
  ui.setBusy(true);
  s.releaseInput();
  s.paused = true;
  reshow();
  sfx.sell();
  if (s instanceof LocalSession) saveSession(s);
  ui.showCredits(CREDITS, `Hearth broken in ${clock(time)}. Prestige ${stars(s.player.prestige)}`, () => {
    if (session !== s) return;
    cine = false;
    arrive('prestige');
  });
}

function onCue(cue: Cue): void {
  switch (cue) {
    case 'sputter':
      sfx.sputter();
      break;
    case 'freeze':
      sfx.freeze();
      break;
    case 'crash':
      sfx.boom();
      sfx.thud(1);
      break;
    case 'boom':
      sfx.boom();
      break;
    case 'hiss':
      sfx.hiss();
      break;
    case 'rotor':
      sfx.rotor();
      break;
    case 'land':
      sfx.thud(0.4);
      break;
  }
}

/** The room this page is in, so a dropped connection comes back to the same world. Undefined for the public one. */
let currentWorld: WorldChoice | undefined;

async function join(o: { name?: string; paint: number; token?: string; world?: WorldChoice }): Promise<NetSession> {
  const token = o.token ?? prefs.get('token') ?? undefined;
  const { transport, welcome } = await connect({ token, name: o.name || undefined, paint: o.paint, world: o.world });
  prefs.set('token', welcome.token);
  prefs.set('name', welcome.you.name);
  prefs.set('paint', String(welcome.you.paint));
  ui.code = welcome.token;
  return new NetSession(transport, welcome);
}

async function goOnline(o: { name: string; paint: number; token?: string; world?: WorldChoice }): Promise<void> {
  sfx.unlock();
  ui.showConnecting();
  try {
    const s = await join(o);
    const room = s.room();
    currentWorld = room ? { join: room } : undefined;
    use(s);
    if (o.world && 'create' in o.world) {
      // A new room: show the code first. The rig waits on the pad until the miner starts.
      s.paused = true;
      ui.showRoomCode(room!, o.world.create, () => {
        play();
        ui.toast(`Room <b>${room}</b>. Friends can join with the code or the link in the menu.`, 'good', 4000);
      });
      return;
    }
    play();
    if (room) {
      ui.toast(`Room <b>${room}</b>, ${esc(s.me.name)}. ${s.onlineCount()} online.`, 'good', 3000);
      return;
    }
    ui.toast(`Welcome to Rime Station, ${esc(s.me.name)}. ${s.onlineCount()} online.`, 'good', 3000);
    const se = s.season();
    const left = se ? se.ends - s.world.time * 1000 : Infinity;
    if (se && left < 3 * 86_400_000) ui.toast(`Season ${se.n} ends in ${timeLeft(left)}. The map, rigs, cash and upgrades reset then.`, 'warn', 6000);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (o.world && 'join' in o.world) ui.showJoin(titleInfo(), o.world.join, msg);
    else if (o.world) ui.showRooms(titleInfo(), msg);
    else ui.showTitle(titleInfo(msg));
  }
}

let retrying = false;
async function reconnect(reason: string): Promise<void> {
  if (retrying) return;
  retrying = true;
  const old = session;
  for (const wait of [800, 2000, 4000]) {
    ui.toast('Reconnecting…', 'warn', wait);
    await new Promise((r) => setTimeout(r, wait));
    if (session !== old || ui.titleOpen) break; // the player went somewhere else meanwhile
    try {
      const s = await join({ paint: paintPref(), world: currentWorld });
      if (session !== old || ui.titleOpen) {
        s.close();
        retrying = false;
        return;
      }
      use(s);
      play();
      ui.toast('Reconnected.', 'good');
      retrying = false;
      return;
    } catch {
      /* try again */
    }
  }
  retrying = false;
  if (session === old && !ui.titleOpen) {
    ui.showDisconnected(reason, () => {
      ui.closePanel(false);
      void reconnect(reason);
    });
  }
}

let lastSave = 0;
let lastAlarm = 0;
let lastFull = 0;
let wasCold = false;
let wasHot = false;
let wasScald = false;
let wasStorm = false;
/** The "just enough fuel to get home" warning went out on this trip down. */
let homeWarned = false;
/** The day the last frame was in, to announce sunrise. 0 until the first frame of a session. */
let lastDay = 0;

function onFrame(game: GameScene): void {
  const r = session.player.rig;
  ui.frame();
  if (game.session === session && !ui.titleOpen) {
    if (queued) {
      const start = queued;
      queued = null;
      start();
    } else if (r.wrecked && !cine) {
      die(r.wreckedBy ?? 'fall');
    }
  }
  const idle = ui.titleOpen || cine || (session.paused && !session.online);
  sfx.musicFrame(layerForDepth(rigDepth(r)), !ui.titleOpen);
  const tile = r.drill ? session.world.get(r.drill.tx, r.drill.ty) : 0;
  sfx.drill(!!r.drill && !idle, tileDef(tile).hardness);
  sfx.thrust(r.thrusting && !idle);
  if (idle) return;

  // The Combine's bounty changes at midnight UTC. Say so once, and again when it changes.
  const bounty = bountyOf(session.world.seed, session.world.time);
  if (bounty.key !== lastBounty) {
    lastBounty = bounty.key;
    const known = session.player.seen.includes(bounty.key);
    ui.toast(`Assayer: "Today's bounty is on <b style="color:${known ? bounty.light : '#fff'}">${known ? bounty.name : 'something you haven\'t dug up yet'}</b>. It pays ${Math.round((BOUNTY_BONUS - 1) * 100)}% extra."`, '', 5200);
  }
  // The station crew have something to say the first time a miner passes each depth.
  const deep = session.player.stats.deepest;
  if (radioDeep >= 0) for (const l of RADIO_DEPTH) if (radioDeep < l.depth && deep >= l.depth) radio(l);
  radioDeep = deep;
  const today = dayNumber(session.world);
  if (lastDay && today > lastDay) ui.toast(`Sunrise. <b>Day ${today}</b> at Rime Station.`, '', 2600);
  lastDay = today;
  const now = performance.now();
  const st = statsOf(session.player);
  if (rigDepth(r) > 0.5 && r.fuel / st.tank < 0.15 && r.fuel > 0 && now - lastAlarm > 2500) {
    lastAlarm = now;
    sfx.alarm();
  }
  // One warning per trip, while there's still (just) enough in the tank to fly home.
  const depth = rigDepth(r);
  if (depth < 1) homeWarned = false;
  else if (!homeWarned && depth > 6 && r.fuel < fuelToSurface(session.player, session.world) * 1.15 + 0.3) {
    homeWarned = true;
    sfx.alarm();
    const cells = session.player.items.fuelcell ?? 0;
    ui.toast(`Fuel check: just enough left to fly home. Head up now.${cells ? ` (${cells} Fuel Cell${cells > 1 ? 's' : ''} in reserve.)` : ''}`, 'warn', 4500);
  }
  if (r.cold && !wasCold) ui.toast(`Too cold for your heater (${st.minTemp}°C). The engine is burning extra fuel.`, 'warn', 3200);
  if (r.hot && !wasHot) ui.toast(`Overheating! Your radiator is rated to ${st.maxTemp}°C. The hull is taking damage.`, 'bad', 3200);
  if (r.scald && !wasScald) ui.toast('Steam vent! It scalds the hull and shoves you upward.', 'bad', 2600);
  wasCold = r.cold;
  wasHot = r.hot;
  wasScald = r.scald;
  const w = session.world;
  const storm = blizzardAt(w.seed, w.time) > 0.05;
  if (storm && !wasStorm && rigDepth(r) < 15) {
    ui.toast('Blizzard rolling in. Colder at the surface, and flying burns more fuel.', 'warn', 4200);
    sfx.rumble();
  }
  wasStorm = storm;
  if (session instanceof LocalSession && now - lastSave > 10000) {
    lastSave = now;
    saveSession(session);
  }
}

function near(x: number, y: number, dist: number): boolean {
  const r = session.player.rig;
  return Math.abs(x + 0.5 - r.x) < dist && Math.abs(y + 0.5 - r.y) < dist;
}

/** Explain a new hazard the first time it shows up in a session. */
const hintsShown = new Map<string, number>();
function hint(key: string, text: string): void {
  const n = hintsShown.get(key) ?? 0;
  if (n >= 1) return;
  hintsShown.set(key, n + 1);
  ui.toast(text, 'warn', 4200);
}

const LOST_TO: Record<HurtCause, string> = {
  fuel: 'out of fuel',
  fall: 'hard landing',
  rock: 'rockfall',
  gas: 'gas pocket',
  magma: 'magma',
  heat: 'overheated',
  steam: 'steam vent',
  frost: 'frozen by the Hearth',
};

function onEvent(e: SessionEvent): void {
  switch (e.t) {
    case 'pickup': {
      const m = MINERALS[e.mineral];
      sfx.pickup(e.mineral / (MINERALS.length - 1));
      if (m.value >= 500) ui.toast(`<b style="color:${m.light}">${m.name}</b> · ${money(priceOf(session.world, m))}`, 'good');
      break;
    }
    case 'cargo-full':
      if (performance.now() - lastFull > 1500) {
        lastFull = performance.now();
        ui.toast(`Cargo bay full. That ${MINERALS[e.mineral].name} is lost.`, 'warn');
        sfx.error();
      }
      break;
    case 'dug':
      if (e.tile === T.RIME) sfx.crunch();
      else sfx.dug();
      break;
    case 'hurt':
      if (e.cause === 'gas') ui.toast(`Gas pocket! −${Math.ceil(e.amount)} hull`, 'bad');
      else if (e.cause === 'frost') ui.toast(`Freezing pulse! −${Math.ceil(e.amount)} hull. Be in the air when it lands.`, 'bad', 3000);
      else if (e.cause === 'rock') ui.toast(`Rockfall! −${Math.ceil(e.amount)} hull`, 'bad');
      else if (e.amount >= 1) ui.toast(`Hard landing: −${Math.ceil(e.amount)} hull`, 'bad');
      sfx.thud(Math.min(1, e.amount / 20));
      break;
    case 'land':
      if (e.speed > 7) sfx.thud(0.15);
      break;
    case 'blast':
      sfx.boom();
      break;
    case 'peer-wrecked': {
      if (near(e.x - 0.5, e.y - 0.5, 14)) {
        if (e.cause === 'gas') sfx.boom();
        else if (e.cause === 'fuel') sfx.freeze();
        else if (e.cause === 'fall' || e.cause === 'rock') sfx.thud(0.9);
        else sfx.hiss();
      }
      const depth = Math.max(0, Math.floor(e.y - SKY)) * METERS_PER_TILE;
      ui.toast(`${esc(e.name)} lost a rig at ${depth} m: ${LOST_TO[e.cause]}.`, '', 2800);
      break;
    }
    case 'peer-blast': {
      const r = session.player.rig;
      if (Math.hypot(e.x - r.x, e.y - r.y) < 16) sfx.boom();
      break;
    }
    case 'loose':
      if (near(e.x, e.y, 10)) sfx.creak();
      break;
    case 'fall':
      if (near(e.x, e.y, 12)) sfx.rumble();
      break;
    case 'crash':
    case 'thump':
      if (near(e.x, e.y, 12)) sfx.thud(e.t === 'crash' ? 0.6 : 0.3);
      break;
    case 'refill':
      sfx.splash();
      ui.toast(`Meltwater cracked into fuel: <b>+${e.litres.toFixed(1)} L</b>`, 'good', 1800);
      hint('refill', 'Meltwater pockets are free fuel. Look for the blue glints in the glacier.');
      break;
    case 'pour':
      if (near(e.x, e.y, 10)) {
        sfx.hiss();
        hint('pour', "Magma's pouring in. It cools to slag in half a minute, and slag can be dug.");
      }
      break;
    case 'flare':
      if (near(e.x, e.y, 14)) sfx.fizz();
      break;
    case 'item':
      if (e.item === 'flare') break;
      sfx.buy();
      ui.toast(`Used ${ITEMS[e.item].name}`, '', 1400);
      break;
    case 'reserve':
      sfx.alarm();
      ui.toast(`Tank ran dry: the rig burned a Fuel Cell. <b>${e.left} left.</b>`, 'warn', 3600);
      break;
    case 'stalled':
      // Only happens online with someone else around. The server sends the SOS.
      sfx.error();
      ui.showStalled();
      break;
    case 'refused':
      sfx.error();
      if (e.act.a === 'use') ui.toast(`Can't use a ${ITEMS[e.act.k].name} right now.`, 'warn');
      else ui.toast(`The station says no: ${whyText(e.res)}`, 'warn');
      break;
    case 'peer-sos':
      if (!e.mine) {
        sfx.alarm();
        ui.toast(`${esc(e.name)} is out of fuel at ${e.depth * METERS_PER_TILE} m. Follow the red arrow with a Fuel Cell and earn a rescue fee.`, 'bad', 5000);
      }
      break;
    case 'rescue':
      if (e.role === 'helper') {
        sfx.sell();
        ui.toast(`You refuelled ${esc(e.toName)}. They paid you <b>${money(e.fee)}</b>.`, 'good', 3600);
      } else if (e.role === 'helped') {
        sfx.buy();
        ui.closeIf('stall');
        if (cine && dyingCause === 'fuel') {
          cine = false;
          dyingCause = null;
          scene()?.cancelCutscene();
          ui.hideDeath();
          ui.setBusy(false);
          session.paused = false;
        }
        ui.toast(`${esc(e.byName)} refuelled you for ${money(e.fee)}. Your ore is still on board.`, 'good', 3600);
      } else {
        ui.toast(`${esc(e.byName)} refuelled ${esc(e.toName)}.`, '', 2200);
      }
      break;
    case 'find': {
      const m = MINERALS[MINERAL_INDEX[e.mineral]];
      if (!m) break;
      // Only name a mineral to miners who have dug one up themselves, so the deep finds stay a mystery.
      const known = e.mine || session.player.seen.includes(m.key);
      const what = `<b style="color:${known ? m.light : '#fff'}">${known ? m.name : 'something new'}</b>`;
      const depth = `${e.depth * METERS_PER_TILE} m`;
      if (e.first) ui.toast(e.mine ? `First ${what} of the season. It's on the board under your name.` : `${esc(e.name)} dug up the season's first ${what} at ${depth}.`, 'good', 4600);
      else if (!e.mine) ui.toast(`${esc(e.name)} found ${known ? (m.kind === 'relic' ? 'a ' : '') : ''}${what} at ${depth}.`, '', 3600);
      if (!e.mine || e.first) sfx.find();
      break;
    }
    case 'market':
      ui.refreshIf('assay');
      break;
    case 'log': {
      const log = LOGS[e.id];
      if (!log) break;
      const n = session.player.logs.length;
      sfx.find();
      ui.noteLog(e.id);
      ui.toast(`Recorder found: <b>${esc(log.title)}</b> (${n} of ${LOGS.length}). Play it back at the Comms Tower.`, 'good', 5200);
      const line = RADIO_LOGS.find((l) => l.count === n);
      if (line) radio(line, 2600);
      break;
    }
    case 'hearth-enter':
      reshow();
      ui.showBanner('The Hearth', 'Break the four vents');
      sfx.rumble();
      break;
    case 'hearth-leave':
      reshow();
      break;
    case 'hearth-charge':
      sfx.alarm();
      hint('pulse', 'The Hearth is drawing breath. Be off the ground when the pulse lands.');
      break;
    case 'hearth-pulse':
      sfx.freeze();
      break;
    case 'hearth-vent':
      sfx.boom();
      ui.toast(e.left ? `Vent down. <b>${e.left}</b> to go.` : 'The last vent is down.', 'good', 2600);
      break;
    case 'hearth-open':
      sfx.rumble();
      ui.toast('The heart is exposed. One more charge, from on top of the machine.', 'warn', 6000);
      break;
    case 'hearth-broken':
      sfx.boom();
      sfx.rumble();
      ui.showBanner('The Hollow is coming down', 'Climb');
      radio({ who: 'Mechanic', text: 'Every needle up here just hit the stop. Whatever you did, go up. Now.' }, 1500);
      break;
    case 'hearth-won':
      if (!e.mine) {
        sfx.find();
        ui.toast(`${esc(e.name)} broke the Hearth in ${clock(e.time)}. ${stars(e.stars)}`, 'good', 6000);
        break;
      }
      won(e.time);
      break;
    case 'boards':
      ui.refreshIf('boards');
      break;
    case 'chat':
      ui.addChat(e.name, e.text, e.mine);
      if (!e.mine) sfx.click();
      break;
    case 'peer-join':
      ui.toast(`${esc(e.name)} arrived at Rime Station`, '', 1800);
      break;
    case 'peer-leave':
      ui.toast(`${esc(e.name)} headed home`, '', 1800);
      break;
    case 'disconnected':
      if (!session.online || ui.titleOpen) break;
      if (/^Season \d+ is over/.test(e.reason)) ui.toast(`${esc(e.reason)} Flying you in.`, 'good', 5000);
      if (/another screen|new version|code/i.test(e.reason)) {
        ui.showDisconnected(e.reason, () => {
          ui.closePanel(false);
          void reconnect(e.reason);
        });
      } else void reconnect(e.reason);
      break;
    default:
      break;
  }
}

const KEYS: Record<string, keyof Input> = {
  ArrowLeft: 'left',
  KeyA: 'left',
  ArrowRight: 'right',
  KeyD: 'right',
  ArrowUp: 'up',
  KeyW: 'up',
  Space: 'up',
  ArrowDown: 'down',
  KeyS: 'down',
};

/** Keys pressed for a panel or a cutscene. They don't drive the rig until they're let go. */
const eaten = new Set<string>();
const SKIP_KEYS = new Set(['Space', 'Enter', 'KeyE', 'Escape']);

window.addEventListener('keydown', (e) => {
  sfx.unlock();
  if (e.code === 'KeyM' && !e.repeat && !ui.titleOpen && !ui.chatOpen) {
    sfx.setMuted(!sfx.muted);
    ui.toast(sfx.muted ? 'Sound off' : 'Sound on', '', 1000);
    return;
  }
  if (ui.creditsOpen) {
    // The credits take Space, Enter and Esc themselves.
    eaten.add(e.code);
    ui.handleKey(e);
    return;
  }
  if (cine && !ui.titleOpen) {
    eaten.add(e.code);
    if (SKIP_KEYS.has(e.code)) {
      if (!e.repeat) scene()?.skipCutscene();
      e.preventDefault();
    }
    return;
  }
  if (ui.handleKey(e)) {
    eaten.add(e.code);
    return;
  }
  const k = KEYS[e.code];
  if (k) {
    if (!eaten.has(e.code)) session.input[k] = true;
    e.preventDefault();
    return;
  }
  if (e.repeat) return;
  if (e.code === 'KeyE' || e.code === 'Enter') ui.interact();
  const digit = /^Digit([1-6])$/.exec(e.code);
  if (digit) ui.useItem(ITEM_ORDER[Number(digit[1]) - 1]);
});
window.addEventListener('keyup', (e) => {
  eaten.delete(e.code);
  const k = KEYS[e.code];
  if (k) session.input[k] = false;
});
// A tap or click skips a cutscene too.
window.addEventListener('pointerdown', () => {
  if (cine && !ui.titleOpen) scene()?.skipCutscene();
});
window.addEventListener('blur', () => session.releaseInput());
document.addEventListener('visibilitychange', () => {
  if (document.hidden && session instanceof LocalSession) saveSession(session);
});
window.addEventListener('pagehide', () => {
  if (session instanceof LocalSession) saveSession(session);
});

// Handles for headless checks in scripts/.
(window as unknown as Record<string, unknown>).pf = {
  game,
  ui,
  get session() {
    return session;
  },
  /** Shift the clock that weather and vents run on, in seconds (headless checks only). */
  shiftClock(seconds: number) {
    const real = Date.now.bind(Date);
    Date.now = () => real() + seconds * 1000;
  },
  blizzardAt,
  ventActive,
  /** Skip the cutscene that's playing, if any (headless checks). */
  skip() {
    scene()?.skipCutscene();
  },
  get cutscene() {
    return cine;
  },
};
