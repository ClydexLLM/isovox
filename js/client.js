import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { SX, SY, SZ, STRIDE_Y, stepPlayer, makeState } from '../shared/physics.js';
import { buildChunk, CH, CX_COUNT, CZ_COUNT } from './mesher.js';

// ---------------------------------------------------------------- config
const CAT = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 1, 7: 1, 8: 1, 9: 1 }; // 0 stone-ish, 1 emissive
const EMISSIVE_TYPES = new Set([6, 7, 8, 9]);
const HARDNESS = { 1: .45, 2: .35, 3: .22, 4: .5, 5: .9, 6: .4, 7: .4, 8: .7, 9: .25 };
const HOTBAR = [1, 4, 5, 6, 9];
const BLOCK_NAMES = { 1: 'Slate', 4: 'Ossuary stone', 5: 'Rune slate', 6: 'Ember inlay', 9: 'Bound lamp' };

const PALETTES = {
  ember: {
    label: 'Ember',
    colors: {
      1: [.150, .163, .188], 2: [.150, .205, .176], 3: [.115, .112, .118], 4: [.560, .545, .505],
      5: [.245, .255, .285], 6: [1.00, .450, .100], 7: [.150, .800, .520], 8: [.520, .760, 1.00],
      9: [1.00, .600, .220]
    },
    fog: 0x05070a, ambient: 0x22303c, ambInt: .55, hemi: [0x35485a, 0x090b0e, .38],
    sun: 0x8fa8bd, sunInt: .26, lampCol: [1.0, .72, .42], sky: 0x04060a
  },
  verdigris: {
    label: 'Verdigris',
    colors: {
      1: [.140, .170, .170], 2: [.155, .245, .205], 3: [.100, .120, .118], 4: [.520, .580, .550],
      5: [.215, .275, .265], 6: [.280, .950, .760], 7: [.520, .900, .420], 8: [.480, 1.00, .880],
      9: [.620, 1.00, .840]
    },
    fog: 0x040807, ambient: 0x1e3230, ambInt: .5, hemi: [0x2c4a45, 0x070b0a, .36],
    sun: 0x7fb8a8, sunInt: .24, lampCol: [.62, 1.0, .84], sky: 0x030706
  },
  ossuary: {
    label: 'Ossuary',
    colors: {
      1: [.205, .195, .215], 2: [.235, .215, .245], 3: [.150, .140, .160], 4: [.680, .655, .610],
      5: [.330, .310, .360], 6: [.760, .520, 1.00], 7: [.520, .640, 1.00], 8: [.920, .820, 1.00],
      9: [.860, .660, 1.00]
    },
    fog: 0x07060b, ambient: 0x2a2740, ambInt: .6, hemi: [0x4a4468, 0x0a0910, .4],
    sun: 0xa9a2c8, sunInt: .3, lampCol: [.84, .66, 1.0], sky: 0x06050a
  }
};

// ---------------------------------------------------------------- globals
let renderer, scene, camera, composer, bloomPass, sun, hemi, ambient;
const lightPool = [];
const chunkMeshes = new Array(CX_COUNT * CZ_COUNT).fill(null);
const chunkDirty = new Set();
let world = new Uint8Array(SX * SY * SZ);
let worldReceived = false;
let glow = null;
const lampSet = new Set();
let paletteKey = 'ember';

let net = null, myId = 0, maxLumen = 220;
let lumen = 45, beacon = 0, goal = 2500, litBeacon = false;
const localState = makeState(SX / 2, 40, SZ / 2);
const remote = new Map();          // id -> { group, cur, tgt, yaw, tgtYaw, lumen, name }
const names = {};

let yawTarget = Math.PI * 0.25, yawCur = Math.PI * 0.25;
let zoom = 34, zoomTarget = 34;
const camTarget = new THREE.Vector3(SX / 2, 32, SZ / 2);
const keys = new Set();

let mineProgress = 0, mouseDown = 0, slot = 0;
let lastPlace = null, lastPlaceAt = 0;
let bloomOn = true, aoOn = true;
let ready = false;
let netSeed = 0;

const $ = (s) => document.querySelector(s);

// ---------------------------------------------------------------- audio
const Audio = (() => {
  let ctx = null;
  const ensure = () => (ctx ||= new (window.AudioContext || window.webkitAudioContext)());
  function blip(freq, dur, type = 'sine', gain = 0.06) {
    try {
      const c = ensure();
      const o = c.createOscillator(), g = c.createGain();
      o.type = type; o.frequency.value = freq;
      g.gain.setValueAtTime(gain, c.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + dur);
      o.connect(g).connect(c.destination);
      o.start(); o.stop(c.currentTime + dur);
    } catch { /* audio is optional */ }
  }
  return {
    unlock: () => { try { ensure().resume(); } catch { /* noop */ } },
    dig: () => blip(120 + Math.random() * 40, .09, 'triangle', .05),
    place: () => blip(320 + Math.random() * 60, .07, 'square', .025),
    chime: () => { blip(660, .5, 'sine', .05); setTimeout(() => blip(990, .7, 'sine', .035), 90); },
    denied: () => blip(90, .12, 'sawtooth', .03)
  };
})();

// ---------------------------------------------------------------- glow field
// Coarse 3D grid of accumulated emissive light, baked into vertex colours at
// mesh time. Cheap, stable, and it makes the inlay read as *light* on stone.
const GCELL = 4;
const GX = Math.ceil(SX / GCELL) + 1, GY = Math.ceil(SY / GCELL) + 1, GZ = Math.ceil(SZ / GCELL) + 1;
const glowIdx = (x, y, z) => x + z * GX + y * GX * GZ;

function rebuildGlow() {
  if (!glow) glow = new Float32Array(GX * GY * GZ * 3);
  glow.fill(0);
  const pal = PALETTES[paletteKey].colors;
  const R = 10, RC = Math.ceil(R / GCELL);

  for (let y = 0; y < SY; y++) for (let z = 0; z < SZ; z++) for (let x = 0; x < SX; x++) {
    const t = world[x + z * SX + y * STRIDE_Y];
    if (!EMISSIVE_TYPES.has(t)) continue;
    let exposed = false;
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      if (!blockSolid(x + dx, y + dy, z + dz)) { exposed = true; break; }
    }
    if (!exposed) continue;

    const c = pal[t] || [1, 1, 1];
    const power = (t === 8 || t === 9) ? 0.9 : 0.5;
    const gx = Math.floor(x / GCELL), gy = Math.floor(y / GCELL), gz = Math.floor(z / GCELL);
    for (let a = -RC; a <= RC; a++) for (let b = -RC; b <= RC; b++) for (let d = -RC; d <= RC; d++) {
      const ix = gx + a, iy = gy + b, iz = gz + d;
      if (ix < 0 || iy < 0 || iz < 0 || ix >= GX || iy >= GY || iz >= GZ) continue;
      const dx = ix * GCELL - x, dy = iy * GCELL - y, dz = iz * GCELL - z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist > R) continue;
      const fall = Math.pow(1 - dist / R, 2.2) * power;
      const k = glowIdx(ix, iy, iz) * 3;
      glow[k] += c[0] * fall; glow[k + 1] += c[1] * fall; glow[k + 2] += c[2] * fall;
    }
  }
}

function blockSolid(x, y, z) {
  if (x < 0 || y < 0 || z < 0 || x >= SX || y >= SY || z >= SZ) return 0;
  return world[x + z * SX + y * STRIDE_Y];
}

function glowAt(x, y, z) {
  if (!glow) return null;
  const gx = Math.min(GX - 1.001, Math.max(0, x / GCELL));
  const gy = Math.min(GY - 1.001, Math.max(0, y / GCELL));
  const gz = Math.min(GZ - 1.001, Math.max(0, z / GCELL));
  const x0 = Math.floor(gx), y0 = Math.floor(gy), z0 = Math.floor(gz);
  const tx = gx - x0, ty = gy - y0, tz = gz - z0;
  let r = 0, g = 0, b = 0;
  for (let dy = 0; dy <= 1; dy++) for (let dz = 0; dz <= 1; dz++) for (let dx = 0; dx <= 1; dx++) {
    const w = (dx ? tx : 1 - tx) * (dy ? ty : 1 - ty) * (dz ? tz : 1 - tz);
    if (w <= 0) continue;
    const k = glowIdx(x0 + dx, y0 + dy, z0 + dz) * 3;
    r += glow[k] * w; g += glow[k + 1] * w; b += glow[k + 2] * w;
  }
  return (r + g + b < 0.004) ? null : [r, g, b];
}

// ---------------------------------------------------------------- three setup
function initThree() {
  renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.25));
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  $('#viewport').appendChild(renderer.domElement);

  scene = new THREE.Scene();
  const pal = PALETTES[paletteKey];
  scene.background = new THREE.Color(pal.sky);
  scene.fog = new THREE.FogExp2(pal.fog, 0.0025);

  camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 500);

  ambient = new THREE.AmbientLight(pal.ambient, pal.ambInt); scene.add(ambient);
  hemi = new THREE.HemisphereLight(pal.hemi[0], pal.hemi[1], pal.hemi[2]); scene.add(hemi);
  sun = new THREE.DirectionalLight(pal.sun, pal.sunInt);
  sun.position.set(40, 90, 25); scene.add(sun);

  for (let i = 0; i < 10; i++) {
    const l = new THREE.PointLight(0xffffff, 0, 20, 2);
    scene.add(l); lightPool.push(l);
  }

  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  bloomPass = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.42, 0.45, 0.5);
  composer.addPass(bloomPass);
  composer.addPass(new OutputPass());

  for (let cz = 0; cz < CZ_COUNT; cz++) for (let cx = 0; cx < CX_COUNT; cx++) chunkDirty.add(cx + ',' + cz);

  addEventListener('resize', resize);
  resize();
}

function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h);
  composer.setSize(w, h);
  updateProjection();
}

function updateProjection() {
  const a = innerWidth / innerHeight;
  camera.left = -zoom * a; camera.right = zoom * a;
  camera.top = zoom; camera.bottom = -zoom;
  camera.updateProjectionMatrix();
}

const PITCH = Math.atan(Math.SQRT1_2);
function updateCamera(dt) {
  yawCur += (yawTarget - yawCur) * Math.min(1, dt * 9);
  zoom += (zoomTarget - zoom) * Math.min(1, dt * 10);
  updateProjection();

  const D = 160;
  camera.position.set(
    camTarget.x + Math.cos(yawCur) * Math.cos(PITCH) * D,
    camTarget.y + Math.sin(PITCH) * D,
    camTarget.z + Math.sin(yawCur) * Math.cos(PITCH) * D
  );
  camera.lookAt(camTarget);
}

// ---------------------------------------------------------------- chunk meshes
const matSolid = new THREE.MeshLambertMaterial({ vertexColors: true });
const matEmit = new THREE.MeshBasicMaterial({ vertexColors: true });

function toGeometry(t) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(t.position, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(t.normal, 3));
  g.setAttribute('color', new THREE.BufferAttribute(t.color, 3));
  g.setIndex(new THREE.BufferAttribute(t.index, 1));
  g.computeBoundingSphere();
  return g;
}

function rebuildChunk(key) {
  const [cx, cz] = key.split(',').map(Number);
  const slotI = cx + cz * CX_COUNT;
  const prev = chunkMeshes[slotI];
  if (prev) {
    for (const m of [prev.solid, prev.emit]) {
      if (m) { scene.remove(m); m.geometry.dispose(); }
    }
  }
  const pal = PALETTES[paletteKey];
  const data = buildChunk(world, cx, cz, {
    cat: CAT, colors: pal.colors, glowAt, useAO: aoOn, emissiveScale: 1.15
  });

  const rec = { solid: null, emit: null };
  if (data.solid) {
    const m = new THREE.Mesh(toGeometry(data.solid), matSolid);
    scene.add(m); rec.solid = m;
  }
  if (data.emissive) {
    const m = new THREE.Mesh(toGeometry(data.emissive), matEmit);
    scene.add(m); rec.emit = m;
  }
  chunkMeshes[slotI] = rec;
}

function markDirty(x, z) {
  for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const cx = Math.floor((x + dx) / CH), cz = Math.floor((z + dz) / CH);
    if (cx >= 0 && cz >= 0 && cx < CX_COUNT && cz < CZ_COUNT) chunkDirty.add(cx + ',' + cz);
  }
}

function processDirty(budget) {
  let n = 0;
  for (const key of chunkDirty) {
    chunkDirty.delete(key);
    rebuildChunk(key);
    if (++n >= budget) break;
  }
}

function rebuildAllChunks() {
  chunkDirty.clear();
  for (let cz = 0; cz < CZ_COUNT; cz++) for (let cx = 0; cx < CX_COUNT; cx++) chunkDirty.add(cx + ',' + cz);
}

// ---------------------------------------------------------------- avatars
function makeAvatar(name) {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.62, 0.28),
    new THREE.MeshLambertMaterial({ color: 0x1b1f26 }));
  body.position.y = 0.72; g.add(body);

  const head = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.32, 0.32),
    new THREE.MeshLambertMaterial({ color: 0x2a303a }));
  head.position.y = 1.22; g.add(head);

  const cloak = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.34),
    new THREE.MeshLambertMaterial({ color: 0x12151a }));
  cloak.position.set(0, 0.6, -0.06); g.add(cloak);

  const wick = new THREE.Mesh(new THREE.OctahedronGeometry(0.13, 0),
    new THREE.MeshBasicMaterial({ color: 0xffb066 }));
  wick.position.set(0.34, 1.0, 0.16); g.add(wick);
  g.userData.wick = wick;

  const cv = document.createElement('canvas'); cv.width = 256; cv.height = 64;
  const c = cv.getContext('2d');
  c.fillStyle = 'rgba(8,10,13,0.55)'; c.fillRect(0, 18, 256, 28);
  c.font = '600 22px "IBM Plex Mono", monospace';
  c.fillStyle = '#e8e2d4'; c.textAlign = 'center'; c.textBaseline = 'middle';
  c.fillText(name, 128, 33);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sprite.scale.set(2.4, 0.6, 1); sprite.position.y = 2.05; sprite.renderOrder = 10;
  g.add(sprite);
  g.userData.sprite = sprite;

  return g;
}

function disposeGroup(g) {
  g.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      if (o.material.map) o.material.map.dispose();
      o.material.dispose();
    }
  });
}

function ensureRemote(id) {
  let r = remote.get(id);
  if (r) return r;
  const name = names[id] || ('Wick-' + id);
  const group = makeAvatar(name);
  scene.add(group);
  r = { group, cur: new THREE.Vector3(), tgt: new THREE.Vector3(), yaw: 0, tgtYaw: 0, lumen: 0, name };
  remote.set(id, r);
  return r;
}

function reconcile(tx, ty, tz) {
  const dx = tx - localState.x, dy = ty - localState.y, dz = tz - localState.z;
  const d2 = dx * dx + dy * dy + dz * dz;
  if (d2 > 6.25) {                       // far drift (teleport, wall clip): snap
    localState.x = tx; localState.y = ty; localState.z = tz;
    localState.vx = localState.vy = localState.vz = 0;
  } else if (d2 > 0.36) {                // gentle pull toward authority
    localState.x += dx * 0.12; localState.y += dy * 0.12; localState.z += dz * 0.12;
  }
}

function syncRemote(snap) {
  const seen = new Set();
  for (const entry of snap) {
    const [id, x, y, z, yaw, lum] = entry;
    seen.add(id);
    if (id === myId) { reconcile(x / 100, y / 100, z / 100); continue; }
    const r = ensureRemote(id);
    r.tgt.set(x / 100, y / 100, z / 100);
    r.tgtYaw = yaw / 100;
    r.lumen = lum;
    if (r.cur.lengthSq() === 0) r.cur.copy(r.tgt);
  }
  for (const [id, r] of [...remote]) {
    if (!seen.has(id)) {
      scene.remove(r.group);
      disposeGroup(r.group);
      remote.delete(id);
    }
  }
}

// ---------------------------------------------------------------- highlight
let highlight;
function initHighlight() {
  highlight = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(1.004, 1.004, 1.004)),
    new THREE.LineBasicMaterial({ color: 0xe8e2d4, transparent: true, opacity: 0.85 })
  );
  highlight.visible = false;
  scene.add(highlight);
}

// ---------------------------------------------------------------- input
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2(0, 0);

function camForwardRight() {
  const f = new THREE.Vector3(-Math.cos(yawCur), 0, -Math.sin(yawCur));
  const r = new THREE.Vector3(Math.sin(yawCur), 0, -Math.cos(yawCur));
  return { f, r };
}

const chatEl = () => $('#chatInput');

addEventListener('keydown', (e) => {
  if (e.repeat) return;
  if (document.activeElement === chatEl()) return;   // chat handles its own keys

  const k = e.key.toLowerCase();
  if (k === 'enter') { e.preventDefault(); openChat(); return; }
  if (k === 'escape') { $('#chatBox').classList.remove('active'); return; }

  keys.add(k);
  if (k >= '1' && k <= '5') selectSlot(+k - 1);
  if (k === 'q') yawTarget -= Math.PI / 2;
  if (k === 'e') yawTarget += Math.PI / 2;
  if (k === 'f') tryDeposit();
  if (k === 'b') { bloomOn = !bloomOn; bloomPass.enabled = bloomOn; toast('Bloom ' + (bloomOn ? 'on' : 'off')); }
  if (k === 'n') { aoOn = !aoOn; rebuildAllChunks(); toast('Ambient occlusion ' + (aoOn ? 'on' : 'off')); }
  if (k === 'F4' || (e.key === 'F4')) { e.preventDefault(); cyclePalette(); }
});
addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));

addEventListener('wheel', (e) => {
  zoomTarget = Math.max(10, Math.min(52, zoomTarget + Math.sign(e.deltaY) * 2.4));
}, { passive: true });

addEventListener('pointermove', (e) => {
  pointer.x = (e.clientX / innerWidth) * 2 - 1;
  pointer.y = -(e.clientY / innerHeight) * 2 + 1;
});
addEventListener('pointerdown', (e) => {
  Audio.unlock();
  if (!ready) return;
  if (e.target.closest && e.target.closest('.ui')) return;
  mouseDown = e.button === 2 ? 2 : 1;
});
addEventListener('pointerup', () => { mouseDown = 0; mineProgress = 0; });
addEventListener('contextmenu', (e) => e.preventDefault());

function selectSlot(i) {
  slot = i;
  [...document.querySelectorAll('.slot')].forEach((el, j) => el.classList.toggle('sel', j === i));
  $('#slotName').textContent = BLOCK_NAMES[HOTBAR[slot]] || '';
}

// ---------------------------------------------------------------- actions
function castRay() {
  raycaster.setFromCamera(pointer, camera);
  const targets = [];
  for (const rec of chunkMeshes) {
    if (!rec) continue;
    if (rec.solid) targets.push(rec.solid);
    if (rec.emit) targets.push(rec.emit);
  }
  const hits = raycaster.intersectObjects(targets, false);
  return hits.length ? hits[0] : null;
}

function canReach(x, y, z) {
  const dx = x + .5 - localState.x, dy = y + .5 - (localState.y + .8), dz = z + .5 - localState.z;
  return dx * dx + dy * dy + dz * dz < 7.5 * 7.5;
}

function updateMining(dt, now) {
  const hit = castRay();
  if (hit && hit.face) {
    const n = hit.face.normal;
    const p = hit.point;
    const bx = Math.floor(p.x - n.x * 0.5), by = Math.floor(p.y - n.y * 0.5), bz = Math.floor(p.z - n.z * 0.5);
    const px = Math.floor(p.x + n.x * 0.5), py = Math.floor(p.y + n.y * 0.5), pz = Math.floor(p.z + n.z * 0.5);

    highlight.visible = true;
    highlight.position.set(bx + .5, by + .5, bz + .5);

    if (mouseDown === 1) {
      const t = blockSolid(bx, by, bz);
      const hard = HARDNESS[t] || 0.4;
      mineProgress += dt / hard;
      $('#digRing').style.width = Math.min(100, mineProgress * 100) + '%';
      $('#digWrap').style.opacity = 1;
      if (mineProgress >= 1) {
        mineProgress = 0;
        net.send({ t: 'mine', x: bx, y: by, z: bz });
        Audio.dig();
      }
    } else if (mouseDown === 2) {
      const changed = !lastPlace || lastPlace[0] !== px || lastPlace[1] !== py || lastPlace[2] !== pz;
      if (changed && now - lastPlaceAt > 180) {
        if (canReach(px, py, pz)) {
          net.send({ t: 'place', x: px, y: py, z: pz, b: HOTBAR[slot] });
          lastPlace = [px, py, pz];
          lastPlaceAt = now;
          Audio.place();
        }
      }
    }
  } else {
    highlight.visible = false;
    $('#digWrap').style.opacity = 0;
    mineProgress = 0;
  }
}

function tryDeposit() {
  if (!net || !ready) return;
  net.send({ t: 'dep' });
}

// ---------------------------------------------------------------- chat
function openChat() {
  const el = chatEl();
  el.style.display = 'block';
  el.value = '';
  el.focus();
  $('#chatBox').classList.add('active');
}

function closeChat(doSend) {
  const el = chatEl();
  const v = el.value.trim();
  el.style.display = 'none';
  el.blur();
  $('#chatBox').classList.remove('active');
  if (doSend && v && net) net.send({ t: 'chat', m: v });
}

chatEl().addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') { e.preventDefault(); closeChat(true); }
  else if (e.key === 'Escape') { e.preventDefault(); closeChat(false); }
});

const esc = (s) => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

function pushChat(m) {
  const box = $('#chatLog');
  const d = document.createElement('div');
  d.className = 'chatline';
  d.innerHTML = m.name ? `<span class="cn">${esc(m.name)}</span>${esc(m.m)}` : `<span class="cs">${esc(m.m)}</span>`;
  box.appendChild(d);
  while (box.children.length > 40) box.removeChild(box.firstChild);
  $('#chatBox').classList.add('active');
  clearTimeout(pushChat._t);
  pushChat._t = setTimeout(() => $('#chatBox').classList.remove('active'), 9000);
}

function toast(msg) {
  const d = document.createElement('div');
  d.className = 'toast'; d.textContent = msg;
  $('#toasts').appendChild(d);
  setTimeout(() => d.remove(), 2600);
}

// ---------------------------------------------------------------- palette
function applyPalette() {
  const p = PALETTES[paletteKey];
  scene.background = new THREE.Color(p.sky);
  scene.fog.color = new THREE.Color(p.fog);
  ambient.color = new THREE.Color(p.ambient); ambient.intensity = p.ambInt;
  hemi.color = new THREE.Color(p.hemi[0]); hemi.groundColor = new THREE.Color(p.hemi[1]); hemi.intensity = p.hemi[2];
  sun.color = new THREE.Color(p.sun); sun.intensity = p.sunInt * (litBeacon ? 2.2 : 1);
  for (const l of lightPool) l.color.setRGB(...p.lampCol);
  rebuildGlow();
  rebuildAllChunks();
  $('#palName').textContent = p.label;
}

function cyclePalette() {
  const ks = Object.keys(PALETTES);
  paletteKey = ks[(ks.indexOf(paletteKey) + 1) % ks.length];
  applyPalette();
  toast('Palette: ' + PALETTES[paletteKey].label);
}

// ---------------------------------------------------------------- light pool
function updateLights() {
  const c = camTarget;
  const sources = [];
  const lumScale = Math.max(0, Math.min(1, lumen / maxLumen));

  sources.push({
    x: localState.x, y: localState.y + 1.1, z: localState.z,
    i: 16 + 30 * lumScale, d: 15 + 10 * lumScale
  });

  for (const [, r] of remote) {
    const s = 0.4 + (r.lumen / maxLumen) * 0.9;
    sources.push({ x: r.tgt.x, y: r.tgt.y + 1.1, z: r.tgt.z, i: 12 + 24 * s, d: 13 + 8 * s });
  }

  let added = 0;
  for (const i of lampSet) {
    const x = i % SX, z = ((i / SX) | 0) % SZ, y = (i / STRIDE_Y) | 0;
    const dx = x - c.x, dy = y - c.y, dz = z - c.z;
    if (dx * dx + dy * dy + dz * dz > 1600) continue;      // 40^2
    sources.push({ x: x + .5, y: y + .5, z: z + .5, i: 34, d: 14 });
    if (++added >= 60) break;
  }

  sources.sort((a, b) => {
    const da = (a.x - c.x) ** 2 + (a.y - c.y) ** 2 + (a.z - c.z) ** 2;
    const db = (b.x - c.x) ** 2 + (b.y - c.y) ** 2 + (b.z - c.z) ** 2;
    return da - db;
  });

  for (let i = 0; i < lightPool.length; i++) {
    const L = lightPool[i], s = sources[i];
    if (!s) { L.intensity = 0; continue; }
    L.position.set(s.x, s.y, s.z);
    L.distance = s.d;
    L.intensity = s.i;
  }
}

// ---------------------------------------------------------------- net
async function getServerUrl() {
  const q = new URLSearchParams(location.search).get('server');
  if (q) return q;
  const host = location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') {
    return (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host;
  }
  try {
    const r = await fetch('./server-config.json', { cache: 'no-store' });
    const j = await r.json();
    if (j && j.url) return j.url;
  } catch { /* fall through */ }
  return (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host;
}

let reconnectTimer = null;

async function connect(name) {
  const url = await getServerUrl();
  let ws;
  try { ws = new WebSocket(url); } catch { overlayError('Bad server URL'); return; }
  ws.binaryType = 'arraybuffer';

  net = {
    ws,
    send: (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); }
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') { decodeWorld(ev.data); return; }
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    handle(m);
  };
  ws.onopen = () => ws.send(JSON.stringify({ t: 'join', name }));
  ws.onclose = () => {
    if (ready) {
      $('#overlay').style.display = 'grid';
      overlayError('Connection lost — rekindling…');
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => location.reload(), 2500);
    }
  };
}

function overlayError(msg) { $('#overlayMsg').textContent = msg; }

function applyLit() {
  document.body.classList.add('lit');
  $('#beaconLabel').textContent = 'BEACON LIT';
  if (sun) sun.intensity = PALETTES[paletteKey].sunInt * 2.2;
}

function handle(m) {
  switch (m.t) {
    case 'welcome':
      myId = m.id; maxLumen = m.maxLumen; lumen = m.startLumen;
      beacon = m.beacon; goal = m.goal; litBeacon = m.lit; netSeed = m.seed;
      names[myId] = m.name;
      for (const r of (m.roster || [])) names[r.id] = r.name;
      ready = true;
      $('#overlay').style.display = 'none';
      setLumen(lumen); setBeacon(beacon, goal);
      $('#seedTag').textContent = 'SEED ' + netSeed;
      if (litBeacon) applyLit();
      break;
    case 'snap':
      syncRemote(m.p);
      setBeacon(m.b, goal);
      break;
    case 'set': {
      if (!Number.isInteger(m.x) || !Number.isInteger(m.y) || !Number.isInteger(m.z)) return;
      const i = m.x + m.z * SX + m.y * STRIDE_Y;
      world[i] = m.b;
      if (m.b === 0) lampSet.delete(i);
      else if (EMISSIVE_TYPES.has(m.b)) lampSet.add(i);
      markDirty(m.x, m.z);
      scheduleGlow();
      break;
    }
    case 'roster': names[m.id] = m.name; break;
    case 'leave': {
      const r = remote.get(m.id);
      if (r) { scene.remove(r.group); disposeGroup(r.group); remote.delete(m.id); }
      delete names[m.id];
      break;
    }
    case 'hud':
      lumen = m.lum; beacon = m.beacon; goal = m.goal;
      setLumen(lumen); setBeacon(beacon, goal);
      break;
    case 'beacon': setBeacon(m.v, goal); break;
    case 'lit':
      litBeacon = true; Audio.chime(); applyLit();
      toast('The Beacon is lit.');
      break;
    case 'chat': pushChat(m); break;
    case 'log': (m.messages || []).forEach(pushChat); break;
    case 'sys': pushChat({ name: '', m: m.m }); break;
    case 'respawn': toast('You fell. −' + m.lost + ' Lumen'); Audio.denied(); break;
    case 'denied': Audio.denied(); toast(m.m); break;
  }
}

let glowTimer = null;
function scheduleGlow() {
  if (glowTimer) return;
  glowTimer = setTimeout(() => { glowTimer = null; rebuildGlow(); }, 220);
}

function decodeWorld(buf) {
  const u8 = (buf instanceof Uint8Array) ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const sx = dv.getUint32(0, true), sy = dv.getUint32(4, true), sz = dv.getUint32(8, true), n = dv.getUint32(12, true);
  if (sx !== SX || sy !== SY || sz !== SZ) { console.warn('world size mismatch', sx, sy, sz); }
  world = new Uint8Array(sx * sy * sz);
  let o = 16;
  for (let i = 0; i < n; i++) {
    const x = u8[o], y = u8[o + 1], z = u8[o + 2], t = u8[o + 3];
    const len = u8[o + 4] | (u8[o + 5] << 8);
    o += 6;
    for (let k = 0; k < len; k++) {
      const xx = x + k;
      if (xx < sx) world[xx + z * sx + y * sx * sz] = t;
    }
  }

  lampSet.clear();
  for (let i = 0; i < world.length; i++) if (EMISSIVE_TYPES.has(world[i])) lampSet.add(i);

  worldReceived = true;
  rebuildGlow();
  rebuildAllChunks();
  camTarget.set(SX / 2, 32, SZ / 2);
}

// ---------------------------------------------------------------- HUD
function setLumen(v) {
  const pct = Math.max(0, Math.min(1, v / maxLumen));
  $('#lumenFill').style.width = (pct * 100) + '%';
  $('#lumenVal').textContent = String(Math.round(v)).padStart(3, '0');
  document.body.style.setProperty('--wick', (0.35 + pct * 0.9).toFixed(2));
}

function setBeacon(b, g) {
  const pct = Math.max(0, Math.min(1, b / g));
  $('#beaconFill').style.height = (pct * 100) + '%';
  $('#beaconVal').textContent = Math.round(b) + ' / ' + g;
}

// ---------------------------------------------------------------- main loop
let lastT = performance.now(), sendAcc = 0, fpsAcc = 0, fpsN = 0;

function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - lastT) / 1000);
  lastT = now;

  fpsAcc += 1 / Math.max(dt, 1e-4); fpsN++;
  if (fpsN >= 30) {
    $('#fps').textContent = Math.round(fpsAcc / fpsN);
    fpsAcc = 0; fpsN = 0;
  }

  if (ready) {
    const { f, r } = camForwardRight();
    let mx = 0, mz = 0;
    if (keys.has('w')) { mx += f.x; mz += f.z; }
    if (keys.has('s')) { mx -= f.x; mz -= f.z; }
    if (keys.has('a')) { mx -= r.x; mz -= r.z; }
    if (keys.has('d')) { mx += r.x; mz += r.z; }
    const l = Math.hypot(mx, mz);
    if (l > 1) { mx /= l; mz /= l; }

    const yaw = Math.atan2(f.z, f.x);
    localState.yaw = yaw;

    stepPlayer(world, localState, { mx, mz, jump: keys.has(' '), yaw }, dt);

    sendAcc += dt;
    if (sendAcc > 0.05) {
      sendAcc = 0;
      net.send({ t: 'in', mx, mz, j: keys.has(' '), yaw });
    }

    camTarget.lerp(_tmpV.set(localState.x, localState.y + 0.9, localState.z), Math.min(1, dt * 7));
    updateCamera(dt);

    for (const [id, r2] of remote) {
      r2.cur.lerp(r2.tgt, Math.min(1, dt * 12));
      let dy = r2.tgtYaw - r2.yaw;
      while (dy > Math.PI) dy -= Math.PI * 2;
      while (dy < -Math.PI) dy += Math.PI * 2;
      r2.yaw += dy * Math.min(1, dt * 10);
      r2.group.position.copy(r2.cur);
      r2.group.rotation.y = -r2.yaw + Math.PI / 2;
      const w = r2.group.userData.wick;
      w.position.y = 1.0 + Math.sin(now * 0.003 + id) * 0.05;
      w.scale.setScalar(0.7 + (r2.lumen / maxLumen) * 0.6);
    }

    updateLights();
    updateMining(dt, now);

    $('#coords').textContent = `${Math.floor(localState.x)} ${Math.floor(localState.y)} ${Math.floor(localState.z)}`;
  }

  if (worldReceived && chunkDirty.size) processDirty(ready ? 2 : 6);

  if (bloomOn) composer.render();
  else renderer.render(scene, camera);
}

const _tmpV = new THREE.Vector3();

// ---------------------------------------------------------------- boot
function boot() {
  initThree();
  initHighlight();
  applyPalette();
  selectSlot(0);

  const savedName = localStorage.getItem('isovox.name') || '';
  $('#nameInput').value = savedName;

  $('#joinBtn').onclick = () => {
    const n = $('#nameInput').value.trim();
    localStorage.setItem('isovox.name', n);
    $('#joinBtn').disabled = true;
    Audio.unlock();
    connect(n);
  };
  $('#nameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#joinBtn').click();
  });

  $('#hotbar').addEventListener('click', (e) => {
    const s = e.target.closest('.slot');
    if (s) selectSlot(+s.dataset.i);
  });

  $('#btnPal').onclick = cyclePalette;
  $('#btnBloom').onclick = () => { bloomOn = !bloomOn; bloomPass.enabled = bloomOn; };
  $('#btnAO').onclick = () => { aoOn = !aoOn; rebuildAllChunks(); };
  $('#btnZoomIn').onclick = () => { zoomTarget = Math.max(10, zoomTarget - 3); };
  $('#btnZoomOut').onclick = () => { zoomTarget = Math.min(52, zoomTarget + 3); };

  requestAnimationFrame(frame);
}

boot();

// debug/inspection hook (used by smoke tests; harmless in production)
window.__isovox = {
  get scene() { return scene; },
  get camera() { return camera; },
  get renderer() { return renderer; },
  chunkMeshes,
  get worldReceived() { return worldReceived; },
  get chunkDirtySize() { return chunkDirty.size; },
  get ready() { return ready; },
  get world() { return world; },
  buildChunk,
  glowAt,
  CAT,
  PALETTES,
  get paletteKey() { return paletteKey; }
};
