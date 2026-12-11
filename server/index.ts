// Permafrost server: serves the game page and runs the shared world over WebSocket.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import type { ClientMsg } from '../src/net/protocol';
import { Store } from './db';
import { Client } from './game';
import { RoomManager } from './rooms';

declare const __APP_VERSION__: string;

const PORT = Number(process.env.PORT ?? 8791);
const STATIC_DIR = path.resolve(process.env.STATIC_DIR ?? 'dist');
const DB_FILE = process.env.DB_FILE ?? 'data/permafrost.db';
const ALLOWED = (process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const IP_HEADER = (process.env.CLIENT_IP_HEADER ?? '').toLowerCase();
const MAX_PER_IP = 6;
const MAX_ONLINE = Number(process.env.MAX_ONLINE ?? 60);
const WS_SOFT_BUF = 128 * 1024;
const WS_HARD_BUF = 512 * 1024;
const HELLO_TIMEOUT_MS = 10_000;
// Cloudflare Web Analytics injects its beacon at the edge: allow it to load and report.
const CSP = "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss: https://cloudflareinsights.com; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

const store = new Store(DB_FILE);
const SEASON_DAYS = Number(process.env.SEASON_DAYS) > 0 ? Number(process.env.SEASON_DAYS) : 28;
const rooms = new RoomManager(store, { seasonMs: SEASON_DAYS * 86_400_000 });
const game = rooms.pub;
const purged = rooms.purgeIdle();
if (purged.length) console.log(`Removed ${purged.length} idle rooms`);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
  let rel: string;
  try {
    rel = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  } catch {
    // A request target that is not a URL (//) or has a bad escape (/%E0) would otherwise throw out of the request handler and stop the server.
    res.writeHead(400).end();
    return;
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(STATIC_DIR, '.' + rel);
  if (!file.startsWith(STATIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    const hashed = rel.startsWith('/assets/');
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'content-length': st.size,
      'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
      'content-security-policy': CSP,
    });
    if (req.method === 'HEAD') res.end();
    else {
      const stream = fs.createReadStream(file);
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500).end();
        else res.destroy();
      });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    }
  });
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, version: __APP_VERSION__, online: rooms.online, rooms: rooms.loaded, season: game.season, seasonEnds: new Date(game.ends).toISOString() }));
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  serveStatic(req, res);
});

const perIp = new Map<string, number>();
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

function clientIp(req: http.IncomingMessage): string {
  const h = IP_HEADER ? req.headers[IP_HEADER] : undefined;
  const v = Array.isArray(h) ? h[0] : h;
  return (v?.split(',')[0].trim() || req.socket.remoteAddress) ?? '?';
}

server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try {
    pathname = new URL(req.url ?? '/', 'http://x').pathname;
  } catch {
    // A request target like // is not a URL. Left empty, it is refused below; uncaught, the throw would stop the server.
  }
  const origin = req.headers.origin ?? '';
  const ip = clientIp(req);
  if (pathname !== '/ws' || (ALLOWED.length && !ALLOWED.includes(origin)) || (perIp.get(ip) ?? 0) >= MAX_PER_IP || wss.clients.size >= MAX_ONLINE || rooms.online >= MAX_ONLINE) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    const c = new Client(
      {
        send: (d, critical = true) => {
          if (ws.readyState !== ws.OPEN) return;
          if (ws.bufferedAmount > WS_HARD_BUF) {
            ws.terminate();
            return;
          }
          if (!critical && ws.bufferedAmount > WS_SOFT_BUF) return;
          ws.send(d);
        },
        close: (code, reason) => ws.close(code, reason),
      },
      ip,
    );
    // Token bucket: inputs arrive about 30 times a second; floods get cut off.
    let tokens = 120;
    let last = Date.now();
    let alive = true;
    ws.on('pong', () => (alive = true));
    // Without a listener, a protocol error (oversized or malformed frame) is thrown and stops the server.
    ws.on('error', (e) => console.warn('ws error', ip, e.message));
    let helloTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (!c.player) ws.close(4005, 'timeout');
    }, HELLO_TIMEOUT_MS);
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30_000);
    ws.on('message', (data) => {
      const now = Date.now();
      tokens = Math.min(120, tokens + ((now - last) / 1000) * 60);
      last = now;
      if (--tokens < 0) {
        ws.close(1008, 'Too many messages');
        return;
      }
      let m: ClientMsg;
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!m || typeof m !== 'object' || typeof (m as { t?: unknown }).t !== 'string') return;
      try {
        rooms.handle(c, m);
      } catch (e) {
        console.error('handler error', e);
      }
      if (helloTimer && c.player) {
        clearTimeout(helloTimer);
        helloTimer = null;
      }
    });
    ws.on('close', () => {
      if (helloTimer) {
        clearTimeout(helloTimer);
        helloTimer = null;
      }
      clearInterval(ping);
      const n = (perIp.get(ip) ?? 1) - 1;
      if (n > 0) perIp.set(ip, n);
      else perIp.delete(ip);
      rooms.drop(c);
    });
  });
});

// Fixed 60 Hz simulation, catching up after a slow moment but never spiralling.
const TICK = 1000 / 60;
let last = performance.now();
let acc = 0;
setInterval(() => {
  const now = performance.now();
  acc += now - last;
  last = now;
  let n = 0;
  while (acc >= TICK && n < 8) {
    try {
      rooms.tick();
    } catch (e) {
      console.error('tick error', e);
    }
    acc -= TICK;
    n++;
  }
  if (acc > 250) acc = 0;
}, 4);

server.listen(PORT, () => {
  console.log(`Permafrost v${__APP_VERSION__} on :${PORT}, static from ${STATIC_DIR}, season ${game.season}, ${store.count()} accounts`);
});

const shutdown = () => {
  rooms.save();
  server.close();
  store.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
