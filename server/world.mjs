// World generation + block registry + wire encoding. Server-side only.
// The world is a floating voxel island: dark carved stone with inlaid
// emissive "glow veins", crystal clusters, ruins, and a central Beacon.

import { makeRng, fbm2, fbm3, smoothstep } from './noise.mjs';
import { SX, SY, SZ, STRIDE_Y } from '../shared/physics.js';

export const AIR = 0, STONE = 1, MOSS = 2, SOIL = 3, BONE = 4, RUNE = 5,
             AMBER = 6, VERD = 7, CRYSTAL = 8, LAMP = 9;

export const BLOCK = {
  [AIR]:     { name: 'Air',              emit: 0, hard: 0    },
  [STONE]:   { name: 'Slate',            emit: 0, hard: 0.45 },
  [MOSS]:    { name: 'Verdigris crust',  emit: 0, hard: 0.35 },
  [SOIL]:    { name: 'Ash',              emit: 0, hard: 0.22 },
  [BONE]:    { name: 'Ossuary stone',    emit: 0, hard: 0.5  },
  [RUNE]:    { name: 'Rune slate',       emit: 0, hard: 0.9  },
  [AMBER]:   { name: 'Ember inlay',      emit: 1, hard: 0.4, lumen: 7  },
  [VERD]:    { name: 'Verdigris inlay',  emit: 1, hard: 0.4, lumen: 9  },
  [CRYSTAL]: { name: 'Wick crystal',     emit: 1, hard: 0.7, lumen: 14 },
  [LAMP]:    { name: 'Bound lamp',       emit: 1, hard: 0.25, lumen: 4 },
};

export const GLOWING = new Set([AMBER, VERD, CRYSTAL, LAMP]);
export const BEACON_GOAL = 2500;

export const idx = (x, y, z) => x + z * SX + y * STRIDE_Y;

export class World {
  constructor(seed) {
    this.seed = seed >>> 0;
    this.data = new Uint8Array(SX * SY * SZ);
    this.edits = new Map();      // index -> type (player changes, persisted)
    this.lamps = new Set();      // indices of emissive voxels
    this.beacon = 0;
    this.lit = false;
    this.generate();
  }

  inB(x, y, z) { return x >= 0 && y >= 0 && z >= 0 && x < SX && y < SY && z < SZ; }
  get(x, y, z) { return this.inB(x, y, z) ? this.data[idx(x, y, z)] : AIR; }

  set(x, y, z, t, record = true) {
    if (!this.inB(x, y, z)) return false;
    const i = idx(x, y, z);
    if (this.data[i] === t) return false;
    if (GLOWING.has(this.data[i])) this.lamps.delete(i);
    this.data[i] = t;
    if (GLOWING.has(t)) this.lamps.add(i);
    if (record) this.edits.set(i, t);
    return true;
  }

  generate() {
    const s = this.seed;
    const w = this.data;
    const rng = makeRng(s ^ 0x5bf03635);
    const CX = SX / 2, CZ = SZ / 2, R = 52;

    const H = new Int16Array(SX * SZ).fill(-1);
    const B = new Int16Array(SX * SZ).fill(0);

    // ---- island silhouette -------------------------------------------------
    for (let z = 0; z < SZ; z++) for (let x = 0; x < SX; x++) {
      const nx = (x - CX) / R, nz = (z - CZ) / R;
      const warp = (fbm2(x * 0.013, z * 0.013, s + 91) - 0.5) * 0.6;
      const d = Math.hypot(nx + warp, nz + warp * 0.7);
      const edge = 1 - smoothstep(0.70, 1.02, d);
      if (edge <= 0.002) continue;

      const h1 = fbm2(x * 0.021, z * 0.021, s + 7);
      const h2 = fbm2(x * 0.075, z * 0.075, s + 31);
      const plateau = Math.round(30 + (h1 - 0.5) * 24 + (h2 - 0.5) * 5);
      let top = Math.round(6 + plateau * (0.5 + 0.5 * edge));
      top = Math.max(14, Math.min(52, top));

      const keel = Math.floor(Math.pow(edge, 1.5) * (14 + fbm2(x * 0.05, z * 0.05, s + 57) * 24));
      let bot = top - 8 - keel;
      bot = Math.max(1, bot);

      H[x + z * SX] = top;
      B[x + z * SX] = bot;
    }

    // ---- flatten the beacon plaza ------------------------------------------
    const flatY = 30;
    for (let z = 0; z < SZ; z++) for (let x = 0; x < SX; x++) {
      const i = x + z * SX;
      if (H[i] < 0) continue;
      const d = Math.hypot(x - CX, z - CZ);
      if (d < 17) {
        const t = smoothstep(17, 11, d);
        H[i] = Math.round(H[i] * (1 - t) + flatY * t);
        if (B[i] > H[i] - 6) B[i] = H[i] - 6;
      }
    }

    // ---- fill ----------------------------------------------------------------
    for (let z = 0; z < SZ; z++) for (let x = 0; x < SX; x++) {
      const i = x + z * SX;
      const top = H[i]; if (top < 0) continue;
      const bot = B[i];
      for (let y = bot; y <= top; y++) {
        let t = STONE;
        if (y === top) t = fbm2(x * 0.05, z * 0.05, s + 101) > 0.575 ? MOSS : STONE;
        else if (y <= bot + 1) t = STONE;
        w[idx(x, y, z)] = t;
      }
    }

    // ---- inlaid glow veins ----------------------------------------------------
    for (let y = 0; y < SY; y++) for (let z = 0; z < SZ; z++) for (let x = 0; x < SX; x++) {
      const i = idx(x, y, z);
      const t = w[i];
      if (t !== STONE && t !== MOSS) continue;
      const v1 = fbm3(x * 0.085, y * 0.085, z * 0.085, s + 211, 3);
      if (Math.abs(v1 - 0.5) < 0.010) { w[i] = AMBER; continue; }
      const v2 = fbm3(x * 0.062 + 19, y * 0.062, z * 0.062 + 11, s + 307, 3);
      if (Math.abs(v2 - 0.5) < 0.010) w[i] = VERD;
    }

    // ---- crystal clusters ------------------------------------------------------
    const surfY = (x, z) => {
      for (let y = SY - 1; y >= 0; y--) if (w[idx(x, y, z)]) return y;
      return -1;
    };
    for (let n = 0; n < 70; n++) {
      const a = rng() * Math.PI * 2, r = 8 + rng() * 42;
      const x = Math.round(CX + Math.cos(a) * r), z = Math.round(CZ + Math.sin(a) * r);
      if (!this.inB(x, 0, z)) continue;
      const y = surfY(x, z); if (y < 12 || y > 54) continue;
      const size = 2 + Math.floor(rng() * 4);
      for (let k = 0; k < size; k++) {
        const ox = x + Math.round((rng() - 0.5) * 3);
        const oy = y + 1 + Math.round(rng() * 2);
        const oz = z + Math.round((rng() - 0.5) * 3);
        this.set(ox, oy, oz, CRYSTAL, false);
      }
    }

    this.buildRuins(rng);
    this.buildBeacon(flatY);

    // recompute the lamp set after non-recorded writes
    this.lamps.clear();
    for (let i = 0; i < w.length; i++) if (GLOWING.has(w[i])) this.lamps.add(i);
    this.beaconY = flatY;
  }

  surfaceAt(x, z) {
    for (let y = SY - 1; y >= 0; y--) {
      const t = this.get(x, y, z);
      if (t && !GLOWING.has(t)) return y;
    }
    for (let y = SY - 1; y >= 0; y--) if (this.get(x, y, z)) return y;
    return -1;
  }

  buildRuins(rng) {
    const CX = SX / 2, CZ = SZ / 2;
    const sites = 8;
    for (let n = 0; n < sites; n++) {
      const a = (n / sites) * Math.PI * 2 + rng() * 0.6;
      const r = 20 + rng() * 24;
      const cx = Math.round(CX + Math.cos(a) * r);
      const cz = Math.round(CZ + Math.sin(a) * r);
      const top = this.surfaceAt(cx, cz);
      if (top < 0) continue;
      const kind = n % 4;
      if (kind === 0) this.pillarRing(cx, cz, 3 + Math.floor(rng() * 2), 6 + Math.floor(rng() * 3), top);
      else if (kind === 1) this.arch(cx, cz, Math.floor(rng() * 4), top);
      else if (kind === 2) this.runeCircle(cx, cz, 4 + Math.floor(rng() * 3), top);
      else this.stair(cx, cz, Math.floor(rng() * 4), top);
    }
  }

  pillarRing(cx, cz, r, count, top) {
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(a) * r), z = Math.round(cz + Math.sin(a) * r);
      const h = 4 + (((i * 2654435761) >>> 0) % 4);
      for (let y = top + 1; y <= top + h; y++) this.set(x, y, z, BONE, false);
      this.set(x, top + h + 1, z, (i % 3 === 0) ? AMBER : RUNE, false);
    }
  }

  arch(cx, cz, dir, top) {
    const dx = dir % 2 ? 1 : 0, dz = dir % 2 ? 0 : 1;
    for (let i = -4; i <= 4; i++) {
      const x = cx + dx * i, z = cz + dz * i;
      const h = 7 - Math.floor(Math.abs(i) * 0.8);
      for (let y = top + 1; y <= top + h; y++) this.set(x, y, z, BONE, false);
      if (Math.abs(i) === 4) this.set(x, top + h + 1, z, VERD, false);
    }
  }

  runeCircle(cx, cz, r, top) {
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(a) * r), z = Math.round(cz + Math.sin(a) * r);
      const sy = this.surfaceAt(x, z);
      if (sy < 0) continue;
      this.set(x, sy + 1, z, i % 5 === 0 ? VERD : RUNE, false);
    }
    for (let y = top + 1; y <= top + 3; y++) this.set(cx, y, cz, CRYSTAL, false);
  }

  stair(cx, cz, dir, top) {
    const dx = dir % 2 ? 1 : 0, dz = dir % 2 ? 0 : 1;
    for (let i = 0; i < 10; i++) {
      const x = cx + dx * i, z = cz + dz * i;
      for (let y = top + 1; y <= top + 10 - i; y++) this.set(x, y, z, BONE, false);
    }
    const ex = cx + dx * 10, ez = cz + dz * 10;
    for (let y = top + 1; y <= top + 6; y++) this.set(ex, y, ez, RUNE, false);
    this.set(ex, top + 7, ez, AMBER, false);
  }

  buildBeacon(flatY) {
    const CX = Math.round(SX / 2), CZ = Math.round(SZ / 2);
    // stepped dais
    for (let step = 0; step < 3; step++) {
      const r = 9 - step * 2;
      for (let z = -r; z <= r; z++) for (let x = -r; x <= r; x++) {
        if (Math.hypot(x, z) > r) continue;
        for (let y = flatY - 3; y <= flatY + step; y++) {
          this.set(CX + x, y, CZ + z, (step === 1 && (x + z) % 7 === 0) ? RUNE : BONE, false);
        }
      }
    }
    // tower
    const base = flatY + 3;
    for (let y = base; y <= base + 15; y++) {
      for (let z = -1; z <= 1; z++) for (let x = -1; x <= 1; x++) {
        const shell = Math.abs(x) === 1 || Math.abs(z) === 1;
        this.set(CX + x, y, CZ + z, shell ? RUNE : STONE, false);
      }
      if ((y - base) % 4 === 2) {
        this.set(CX + 2, y, CZ, AMBER, false);
        this.set(CX - 2, y, CZ, AMBER, false);
        this.set(CX, y, CZ + 2, AMBER, false);
        this.set(CX, y, CZ - 2, AMBER, false);
      }
    }
    // crystal crown
    for (let y = base + 16; y <= base + 19; y++) {
      const r = (base + 19 - y) * 0.7;
      for (let z = -2; z <= 2; z++) for (let x = -2; x <= 2; x++) {
        if (Math.hypot(x, z) <= r + 0.6) this.set(CX + x, y, CZ + z, CRYSTAL, false);
      }
    }
    // spawn pads with a bound lamp each
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const sx = Math.round(CX + Math.cos(a) * 13), sz = Math.round(CZ + Math.sin(a) * 13);
      const sy = this.surfaceAt(sx, sz);
      if (sy < 0) continue;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        this.set(sx + dx, sy + 1, sz + dz, BONE, false);
        this.set(sx + dx, sy + 2, sz + dz, AIR, false);
        this.set(sx + dx, sy + 3, sz + dz, AIR, false);
      }
      this.set(sx, sy + 2, sz, LAMP, false);
    }
    this.beaconPos = { x: CX, y: base, z: CZ };
  }

  nearBeacon(x, y, z) {
    if (!this.beaconPos) return false;
    const { x: bx, y: by, z: bz } = this.beaconPos;
    return Math.hypot(x - bx, y - by, z - bz) < 15;
  }

  // ---- wire format: header + run-length records (x, y, z, type, len) --------
  encode() {
    const runs = [];
    let cur = -1, sx = 0, sy = 0, sz = 0;
    for (let y = 0; y < SY; y++) for (let z = 0; z < SZ; z++) for (let x = 0; x < SX; x++) {
      const v = this.data[x + z * SX + y * STRIDE_Y];
      if (v !== cur) {
        if (cur >= 0) runs.push(sx, sy, sz, cur, x - sx);
        cur = v; sx = x; sy = y; sz = z;
      }
    }
    if (cur >= 0) runs.push(sx, sy, sz, cur, SX - sx);

    const buf = new Uint8Array(16 + runs.length * 6);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, SX, true); dv.setUint32(4, SY, true); dv.setUint32(8, SZ, true);
    dv.setUint32(12, runs.length / 5, true);
    let o = 16;
    for (let i = 0; i < runs.length; i += 5) {
      buf[o++] = runs[i]; buf[o++] = runs[i + 1]; buf[o++] = runs[i + 2]; buf[o++] = runs[i + 3];
      const len = runs[i + 4];
      buf[o++] = len & 255; buf[o++] = (len >> 8) & 255;
    }
    return Buffer.from(buf);
  }

  applyEdits() {
    for (const [i, t] of this.edits) this.data[i] = t;
    this.lamps.clear();
    for (let i = 0; i < this.data.length; i++) if (GLOWING.has(this.data[i])) this.lamps.add(i);
  }
}
