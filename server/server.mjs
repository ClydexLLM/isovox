// isovox — authoritative game server.
// Serves the client statically (local dev: one process = whole game) and runs
// the WebSocket game on the same port. In production the client lives on
// GitHub Pages and this process is reached through the serveo tunnel.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import { World, BLOCK, BEACON_GOAL, idx } from './world.mjs';
import { stepPlayer, makeState, blockAt, SX, SY, SZ } from '../shared/physics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.ISOVOX_DATA || path.join(ROOT, 'data');
const PORT = +(process.env.PORT || 8710);

const TICK_MS = 50;          // 20 Hz authoritative sim
const REACH = 7.5;
const MAX_LUMEN = 220;
const START_LUMEN = 45;

const DENY = new Set(['server', 'keys', 'node_modules', '.git', 'data', '.runlogs']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// ---------------------------------------------------------------- persistence
const SAVE_PATH = path.join(DATA_DIR, 'world.json');
let saveTimer = null;

async function load() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  try {
    const raw = JSON.parse(await fsp.readFile(SAVE_PATH, 'utf8'));
    const w = new World(raw.seed ?? 1337);
    if (Array.isArray(raw.edits)) w.edits = new Map(raw.edits);
    if (typeof raw.beacon === 'number') w.beacon = raw.beacon;
    if (raw.lit) w.lit = true;
    w.applyEdits();
    w.chatLog = Array.isArray(raw.chat) ? raw.chat.slice(-60) : [];
    w.savedPlayers = (raw.players && typeof raw.players === 'object') ? raw.players : {};
    return w;
  } catch {
    const w = new World(process.env.ISOVOX_SEED ? +process.env.ISOVOX_SEED : 1337);
    w.chatLog = [];
    w.savedPlayers = {};
    return w;
  }
}

async function save() {
  const payload = JSON.stringify({
    seed: world.seed,
    edits: [...world.edits],
    beacon: world.beacon,
    lit: world.lit,
    chat: world.chatLog.slice(-60),
    players: Object.fromEntries([...players.values()].map(p => [
      p.name.toLowerCase(),
      { name: p.name, x: +p.st.x.toFixed(2), y: +p.st.y.toFixed(2), z: +p.st.z.toFixed(2), lum: Math.round(p.lumen) }
    ]))
  });
  await fsp.writeFile(SAVE_PATH + '.tmp', payload);
  await fsp.rename(SAVE_PATH + '.tmp', SAVE_PATH);
}

function queueSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    save().catch(e => console.error('[isovox] save failed', e));
  }, 4000);
}

// ---------------------------------------------------------------- game state
let world = await load();
const players = new Map();     // id -> player
let nextId = 1;

const NAMES = ['Wick', 'Ember', 'Cinder', 'Vell', 'Mote', 'Halo', 'Rune', 'Ash', 'Lume',
               'Sable', 'Fen', 'Orrin', 'Tallow', 'Gild', 'Vesper', 'Nox'];
const randomName = () => NAMES[Math.floor(Math.random() * NAMES.length)] + '-' + (100 + Math.floor(Math.random() * 900));

function spawnPoint() {
  const bp = world.beaconPos || { x: SX / 2, y: 34, z: SZ / 2 };
  for (let i = 0; i < 40; i++) {
    const a = Math.random() * Math.PI * 2, r = 6 + Math.random() * 16;
    const x = Math.round(bp.x + Math.cos(a) * r), z = Math.round(bp.z + Math.sin(a) * r);
    let y = SY - 2;
    while (y > 0 && !blockAt(world.data, x, y, z)) y--;
    if (y > 8) return { x: x + 0.5, y: y + 1.1, z: z + 0.5 };
  }
  return { x: bp.x + 0.5, y: 40, z: bp.z + 0.5 };
}

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const broadcast = (obj, except) => {
  const s = JSON.stringify(obj);
  for (const p of players.values()) {
    if (p.ws !== except && p.ws.readyState === 1) p.ws.send(s);
  }
};
const sysMsg = (m) => broadcast({ t: 'sys', m });

function chat(name, m, id) {
  const msg = { id, name, m: m.slice(0, 240), ts: Date.now() };
  world.chatLog.push(msg);
  if (world.chatLog.length > 60) world.chatLog.shift();
  broadcast({ t: 'chat', ...msg });
  queueSave();
}

function hud() {
  for (const p of players.values()) {
    send(p.ws, { t: 'hud', lum: Math.round(p.lumen), goal: BEACON_GOAL, beacon: world.beacon });
  }
}

const clampNum = (v, a, b) => (typeof v === 'number' && isFinite(v)) ? Math.max(a, Math.min(b, v)) : 0;
const dist2 = (a, x, y, z) => (a.x - x) ** 2 + (a.y + 0.8 - y) ** 2 + (a.z - z) ** 2;

function overlapsPlayer(x, y, z) {
  for (const p of players.values()) {
    const s = p.st;
    if (x + 1 > s.x - 0.31 && x < s.x + 0.31 &&
        y + 1 > s.y && y < s.y + 1.62 &&
        z + 1 > s.z - 0.31 && z < s.z + 0.31) return true;
  }
  return false;
}

// ---------------------------------------------------------------- http
async function handleHttp(req, res) {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  const rel = url === '/' ? '/index.html' : url;
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  const top = rel.split('/')[1];
  if (top && DENY.has(top)) { res.writeHead(404); return res.end('not found'); }
  try {
    const buf = await fsp.readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store'
    });
    res.end(buf);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
}

const server = http.createServer(handleHttp);
const wss = new WebSocketServer({ server, maxPayload: 1 << 22 });

// ---------------------------------------------------------------- websocket
wss.on('connection', (ws) => {
  ws.binaryType = 'nodebuffer';
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let player = null;

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'join') {
      if (player) return;
      const id = nextId++;
      const name = String(m.name || '').replace(/[^\w \-'.]/g, '').trim().slice(0, 16) || randomName();

      const saved = world.savedPlayers[name.toLowerCase()];
      const hasSave = saved && isFinite(saved.x) && isFinite(saved.y) && isFinite(saved.z);
      const sp = hasSave ? { x: saved.x, y: saved.y + 0.2, z: saved.z } : spawnPoint();
      const st = makeState(sp.x, sp.y, sp.z);

      player = {
        id, name, ws, st,
        lumen: (hasSave && isFinite(saved.lum)) ? saved.lum : START_LUMEN,
        inp: { mx: 0, mz: 0, jump: false, yaw: 0 }
      };
      players.set(id, player);

      ws.send(world.encode());
      send(ws, {
        t: 'welcome', id, name, seed: world.seed, goal: BEACON_GOAL,
        beacon: world.beacon, lit: world.lit,
        maxLumen: MAX_LUMEN, startLumen: player.lumen,
        roster: [...players.values()].map(p => ({ id: p.id, name: p.name }))
      });
      broadcast({ t: 'roster', id, name });
      sysMsg(`${name} kindled a wick.`);
      if (world.chatLog.length) send(ws, { t: 'log', messages: world.chatLog.slice(-25) });
      return;
    }

    if (!player) return;
    const p = player;

    switch (m.t) {
      case 'in': {
        p.inp.mx = clampNum(m.mx, -1, 1);
        p.inp.mz = clampNum(m.mz, -1, 1);
        p.inp.jump = !!m.j;
        p.inp.yaw = clampNum(m.yaw, -1e4, 1e4);
        break;
      }
      case 'mine': {
        const { x, y, z } = m;
        if (![x, y, z].every(Number.isInteger)) return;
        const b = world.get(x, y, z);
        if (!b) return;
        if (dist2(p.st, x + 0.5, y + 0.5, z + 0.5) > REACH * REACH) return;
        world.set(x, y, z, 0);
        const gain = BLOCK[b]?.lumen || 0;
        if (gain) { p.lumen = Math.min(MAX_LUMEN, p.lumen + gain); hud(); }
        broadcast({ t: 'set', x, y, z, b: 0, by: p.id });
        queueSave();
        break;
      }
      case 'place': {
        const { x, y, z } = m;
        const b = m.b | 0;
        if (![x, y, z].every(Number.isInteger)) return;
        if (!BLOCK[b] || b === 0) return;
        if (world.get(x, y, z)) return;
        if (dist2(p.st, x + 0.5, y + 0.5, z + 0.5) > REACH * REACH) return;
        const cost = (b === 9) ? 8 : 1;
        if (p.lumen < cost) { send(ws, { t: 'denied', m: 'No Lumen.' }); return; }
        if (overlapsPlayer(x, y, z)) return;
        p.lumen -= cost;
        world.set(x, y, z, b);
        hud();
        broadcast({ t: 'set', x, y, z, b, by: p.id });
        queueSave();
        break;
      }
      case 'dep': {
        if (!world.nearBeacon(p.st.x, p.st.y, p.st.z)) return;
        if (p.lumen < 1) return;
        const amount = Math.round(p.lumen);
        p.lumen -= amount;
        world.beacon = Math.min(BEACON_GOAL, world.beacon + amount);
        hud();
        broadcast({ t: 'beacon', v: world.beacon });
        sysMsg(`${p.name} offered ${amount} Lumen to the Beacon.`);
        if (world.beacon >= BEACON_GOAL && !world.lit) {
          world.lit = true;
          sysMsg('THE BEACON IS LIT. The dark recedes — for now.');
          broadcast({ t: 'lit' });
        }
        queueSave();
        break;
      }
      case 'chat': {
        const s = String(m.m || '').slice(0, 240).trim();
        if (s) chat(p.name, s, p.id);
        break;
      }
    }
  });

  ws.on('close', () => {
    if (!player) return;
    players.delete(player.id);
    broadcast({ t: 'leave', id: player.id });
    sysMsg(`${player.name} guttered out.`);
    queueSave();
  });
});

// heartbeat: drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 20000);

// ---------------------------------------------------------------- tick
let last = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (!players.size) return;

  const snap = [];
  for (const p of players.values()) {
    stepPlayer(world.data, p.st, p.inp, dt);

    // fell into the void
    if (p.st.y < -6 || p.st.x < -4 || p.st.z < -4 || p.st.x > SX + 4 || p.st.z > SZ + 4) {
      const sp = spawnPoint();
      p.st.x = sp.x; p.st.y = sp.y; p.st.z = sp.z;
      p.st.vx = p.st.vy = p.st.vz = 0;
      const lost = Math.round(p.lumen * 0.3);
      p.lumen = Math.max(0, p.lumen - lost);
      send(p.ws, { t: 'respawn', lost });
      hud();
      sysMsg(`${p.name} fell into the dark. Lost ${lost} Lumen.`);
    }

    snap.push([p.id,
      Math.round(p.st.x * 100), Math.round(p.st.y * 100), Math.round(p.st.z * 100),
      Math.round(p.st.yaw * 100), Math.round(p.lumen)]);
  }

  broadcast({ t: 'snap', p: snap, b: world.beacon });
}, TICK_MS);

// ---------------------------------------------------------------- boot
server.listen(PORT, () => {
  console.log(`[isovox] listening on :${PORT}  (data: ${DATA_DIR})`);
  console.log(`[isovox] world seed ${world.seed}, ${world.edits.size} persisted edits, beacon ${world.beacon}/${BEACON_GOAL}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { save().catch(() => {}).then(() => process.exit(0)); });
}
setInterval(() => { save().catch(() => {}); }, 60000);
