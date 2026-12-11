// Private rooms with a real server and two browsers: A creates a room, B joins with the link's
// code, both dig and see each other's tunnels. Also screenshots the room screens.
// Usage: npm run build && npm run build:server && node scripts/rooms-check.mjs
// Env: SHOTS (output dir), PORT (default 8893), CHROME.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = process.env.PORT ?? '8893';
const URL = `http://localhost:${PORT}/`;
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SHOTS = process.env.SHOTS ?? 'shots';
fs.mkdirSync(SHOTS, { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-rooms-'));
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist-server/index.mjs'], {
  env: { ...process.env, PORT, DB_FILE: path.join(dir, 'test.db'), STATIC_DIR: 'dist' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const fails = [];
const errors = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) fails.push(msg);
};
const ONLY = process.env.ONLY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;
try {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(URL + 'health')).ok) break;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const open = async (name, viewport, query = '') => {
    const ctx = await browser.newContext({ viewport, hasTouch: viewport.width < 700, isMobile: viewport.width < 700 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${name}: ${e}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`${name}: ${m.text()}`);
    });
    await page.goto(URL + query, { timeout: 90000 });
    await page.waitForTimeout(900);
    return page;
  };
  const btn = (page, re) => page.evaluateHandle((src) => [...document.querySelectorAll('.title .btn')].find((b) => new RegExp(src, 'i').test(b.textContent)), re.source);
  const click = async (page, re) => {
    const h = await btn(page, re);
    await h.asElement().click();
  };
  const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, `pf-rooms-${name}.png`) });
  const hold = async (page, key, ms) => {
    await page.keyboard.down(key);
    await page.waitForTimeout(ms);
    await page.keyboard.up(key);
  };
  const overflow = (page) =>
    page.evaluate(() => {
      const out = [];
      for (const e of document.querySelectorAll('.title button, .title input, .title h1, .title h2, .title .room-big')) {
        const r = e.getBoundingClientRect();
        if (r.width && (r.right > innerWidth + 1 || r.left < -1)) out.push(`${e.className || e.tagName}:${Math.round(r.left)}-${Math.round(r.right)}`);
      }
      return out;
    });
  // Software rendering runs at a few frames a second, so hold a key until something happens instead of for a set time.
  const holdUntil = async (page, key, pred, maxMs = 30000) => {
    await page.keyboard.down(key);
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs && !(await page.evaluate(pred))) await page.waitForTimeout(250);
    await page.keyboard.up(key);
  };
  const tilesHash = (p) =>
    p.evaluate(() => {
      const w = window.pf.session.world;
      let h = 0;
      for (let i = 0; i < w.tiles.length; i++) h = (h * 31 + w.tiles[i]) | 0;
      return [h, w.diffs.size];
    });

  for (const [tag, viewport] of [['desk', { width: 1280, height: 720 }], ['phone', { width: 360, height: 640 }], ['land', { width: 640, height: 360 }]].filter(([t]) => !ONLY || t === ONLY)) {
    const a = await open('A-' + tag, viewport);
    await shot(a, `${tag}-1-title`);
    check((await overflow(a)).length === 0, `${tag}: title fits across (${await overflow(a)})`);
    const has = async (re) => !!(await btn(a, re)).asElement();
    check((await has(/Public World/)) && (await has(/My Rooms/)) && (await has(/Join with code/)), `${tag}: title offers Public World, My Rooms, Join with code`);
    await click(a, /My Rooms/);
    await a.waitForTimeout(500);
    await shot(a, `${tag}-2-myrooms-empty`);
    await click(a, /Create room/);
    await a.waitForTimeout(300);
    await shot(a, `${tag}-3-create`);
    check((await overflow(a)).length === 0, `${tag}: create dialog fits across (${await overflow(a)})`);
    // Small map, high hazard, no refreeze, no market.
    const segs = await a.$$('.seg');
    await (await segs[0].$$('.btn'))[0].click();
    await (await segs[1].$$('.btn'))[2].click();
    await (await segs[2].$$('.btn'))[1].click();
    await (await segs[3].$$('.btn'))[1].click();
    await a.waitForTimeout(200);
    await shot(a, `${tag}-3b-create-set`);
    await click(a, /^Create room/);
    await a.waitForFunction(() => window.pf.session.online, null, { timeout: 8000 });
    await a.waitForSelector('.room-big');
    const code = await a.textContent('.room-big');
    await shot(a, `${tag}-4-code`);
    check(/^[A-Z]{6}$/.test(code), `${tag}: code screen shows ${code}`);
    check((await overflow(a)).length === 0, `${tag}: code screen fits across (${await overflow(a)})`);
    const opts = await a.evaluate(() => ({ ...window.pf.session.world.opts, w: window.pf.session.world.w, room: window.pf.session.room(), market: window.pf.session.world.market }));
    check(opts.w === 80 && opts.hazard === 'high' && opts.refreeze === false && opts.market === null && opts.room === code, `${tag}: room has the chosen settings ${JSON.stringify(opts)}`);

    if (tag === 'desk') {
      await click(a, /Start digging/);
      await a.waitForFunction(() => window.pf.cutscene, null, { timeout: 5000 }).catch(() => {});
      await a.evaluate(() => window.pf.skip());
      await a.waitForTimeout(500);
      await shot(a, 'desk-5-hud');
      const tag1 = await a.textContent('.room-tag');
      check(tag1.includes(code), `HUD shows ${tag1}`);
      // B opens the room link.
      const b = await open('B', viewport, `?room=${code}`);
      await shot(b, 'desk-6-join-link');
      const prefilled = await b.inputValue('.room-in');
      check(prefilled === code, `link opens Join with the code filled in (${prefilled})`);
      check(b.url().includes('?') === false, 'the link is used up');
      await b.fill('.name-in', 'Bo');
      await click(b, /^Join$/);
      await b.waitForFunction(() => window.pf.session.online, null, { timeout: 8000 });
      await b.waitForFunction(() => window.pf.cutscene, null, { timeout: 5000 }).catch(() => {});
      await b.evaluate(() => window.pf.skip());
      await b.waitForTimeout(300);
      const inB = await b.evaluate(() => ({ room: window.pf.session.room(), seed: window.pf.session.world.seed }));
      const inA = await a.evaluate(() => ({ seed: window.pf.session.world.seed }));
      check(inB.room === code && inB.seed === inA.seed, `B is in room ${inB.room} with the same map`);
      await a.waitForTimeout(800);
      check((await a.evaluate(() => window.pf.session.onlineCount())) === 2, 'A sees 2 online');
      // A digs down; B must see A's tunnel.
      await holdUntil(a, 'ArrowLeft', () => window.pf.session.player.rig.x < 30);
      await holdUntil(a, 'ArrowDown', () => window.pf.session.player.stats.dug >= 4);
      await a.waitForTimeout(900);
      const dug = await a.evaluate(() => window.pf.session.player.stats.dug);
      check(dug >= 3, `A dug ${dug} tiles`);
      const h1 = await Promise.all([a, b].map(tilesHash));
      check(h1[0][0] === h1[1][0] && h1[0][1] >= 3, `B sees A's tunnel (same world, ${h1[1][1]} changed tiles)`);
      // B digs too; A sees it.
      await holdUntil(b, 'ArrowRight', () => window.pf.session.player.rig.x > 63);
      await holdUntil(b, 'ArrowDown', () => window.pf.session.player.stats.dug >= 4);
      await b.waitForTimeout(900);
      const h2 = await Promise.all([a, b].map(tilesHash));
      const bs = await b.evaluate(() => ({ dug: window.pf.session.player.stats.dug, x: window.pf.session.player.rig.x, y: window.pf.session.player.rig.y, cine: window.pf.cutscene, paused: window.pf.session.paused }));
      check(h2[0][0] === h2[1][0] && h2[1][1] > h1[1][1], `A sees B's tunnel (${h2[0][1]} changed tiles; B ${JSON.stringify(bs)})`);
      await shot(b, 'desk-7-b-in-room');
      await b.context().close();
      // The public world is untouched.
      const c = await open('C', viewport);
      await click(c, /Public World/);
      await c.waitForFunction(() => window.pf.session.online, null, { timeout: 8000 });
      const pub = await c.evaluate(() => [window.pf.session.room(), window.pf.session.world.diffs.size, window.pf.session.world.w]);
      check(pub[0] === null && pub[1] === 0 && pub[2] === 240, `public world is separate (${pub})`);
      // A comes back later: the room is in My Rooms.
      await a.reload({ waitUntil: 'domcontentloaded', timeout: 90000 });
      await a.waitForTimeout(900);
      await click(a, /My Rooms/);
      await a.waitForSelector('.room-row');
      await shot(a, 'desk-8-myrooms-list');
      const rows = await a.$$eval('.room-row .room-code', (n) => n.map((e) => e.textContent));
      check(rows.some((r) => r.startsWith(code)), `My Rooms lists ${rows}`);
      await a.click('.room-row .btn.primary');
      await a.waitForFunction(() => window.pf.session.online, null, { timeout: 8000 });
      const back = await a.evaluate(() => [window.pf.session.room(), window.pf.session.player.stats.dug]);
      check(back[0] === code && back[1] >= 3, `Join from My Rooms returns to the same rig (${back})`);
    } else {
      // Phone sizes: a room list with one entry, and the join form.
      await click(a, /Start digging/);
      await a.waitForTimeout(400);
      await a.reload({ waitUntil: 'domcontentloaded', timeout: 90000 });
      await a.waitForTimeout(900);
      await click(a, /My Rooms/);
      await a.waitForSelector('.room-row').catch(() => {});
      await shot(a, `${tag}-5-myrooms-list`);
      check((await overflow(a)).length === 0, `${tag}: room list fits across (${await overflow(a)})`);
      await a.reload({ waitUntil: 'domcontentloaded', timeout: 90000 });
      await a.waitForTimeout(900);
      await click(a, /Join with code/);
      await shot(a, `${tag}-6-join`);
      check((await overflow(a)).length === 0, `${tag}: join screen fits across (${await overflow(a)})`);
    }
  }
} finally {
  await browser?.close();
  server.kill();
}
if (errors.length) console.log('\nPage errors:\n' + [...new Set(errors)].join('\n'));
if (fails.length || errors.length) process.exitCode = 1;
