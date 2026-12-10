// Chunk mesher: turns the voxel array into merged BufferGeometry.
// Two meshes per chunk — a Lambert "solid" mesh (baked AO + baked glow-field
// light in vertex colours) and a Basic "emissive" mesh for inlay/lamp voxels
// (bright vertex colours, picked up by the bloom pass).

import { SX, SY, SZ, STRIDE_Y } from '../shared/physics.js';

export const CH = 16;
export const CX_COUNT = SX / CH;
export const CZ_COUNT = SZ / CH;

// Face table. u x v === d for every face => consistent CCW winding, no flips.
const FACES = [
  { d: [ 1, 0, 0], u: [0, 1,  0], v: [0, 0,  1], shade: 0.80 },
  { d: [-1, 0, 0], u: [0, 1,  0], v: [0, 0, -1], shade: 0.74 },
  { d: [ 0, 1, 0], u: [0, 0,  1], v: [1, 0,  0], shade: 1.00 },
  { d: [ 0,-1, 0], u: [0, 0,  1], v: [-1, 0, 0], shade: 0.48 },
  { d: [ 0, 0, 1], u: [1, 0,  0], v: [0, 1,  0], shade: 0.88 },
  { d: [ 0, 0,-1], u: [-1,0,  0], v: [0, 1,  0], shade: 0.84 },
];

const AO_LEVEL = [0.36, 0.60, 0.81, 1.0];

function hashJitter(x, y, z) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function pack(T) {
  if (!T.p.length) return null;
  return {
    position: new Float32Array(T.p),
    normal: new Float32Array(T.n),
    color: new Float32Array(T.c),
    index: new Uint32Array(T.i)
  };
}

export function buildChunk(world, cx, cz, cfg) {
  const { cat, colors, glowAt, useAO, emissiveScale } = cfg;

  const P = { p: [], n: [], c: [], i: [], v: 0 };
  const E = { p: [], n: [], c: [], i: [], v: 0 };

  const x0 = cx * CH, z0 = cz * CH;
  const x1 = Math.min(x0 + CH, SX), z1 = Math.min(z0 + CH, SZ);

  const solid = (x, y, z) => {
    if (x < 0 || y < 0 || z < 0 || x >= SX || y >= SY || z >= SZ) return 0;
    return world[x + z * SX + y * STRIDE_Y];
  };

  for (let y = 0; y < SY; y++) {
    for (let z = z0; z < z1; z++) {
      for (let x = x0; x < x1; x++) {
        const t = solid(x, y, z);
        if (!t) continue;

        const isEmissive = !!cat[t];
        const T = isEmissive ? E : P;
        const base = colors[t];

        // per-voxel tonal variation — kills the flat plastic look
        const jit = isEmissive ? 0 : (hashJitter(x, y, z) - 0.5) * 0.16;

        for (let f = 0; f < 6; f++) {
          const F = FACES[f];
          const nx = x + F.d[0], ny = y + F.d[1], nz = z + F.d[2];
          if (solid(nx, ny, nz)) continue;              // hidden face

          const ox = x + (F.d[0] > 0 ? 1 : 0);
          const oy = y + (F.d[1] > 0 ? 1 : 0);
          const oz = z + (F.d[2] > 0 ? 1 : 0);

          const g = isEmissive ? null : glowAt(nx + F.d[0] * 0.5, ny + F.d[1] * 0.5, nz + F.d[2] * 0.5);

          for (let k = 0; k < 4; k++) {
            const a = (k === 1 || k === 2) ? 1 : 0;
            const b = (k === 2 || k === 3) ? 1 : 0;

            let bright = 1;
            if (useAO && !isEmissive) {
              const s1 = a ? 1 : -1, s2 = b ? 1 : -1;
              const o1 = solid(nx + F.u[0] * s1, ny + F.u[1] * s1, nz + F.u[2] * s1) ? 1 : 0;
              const o2 = solid(nx + F.v[0] * s2, ny + F.v[1] * s2, nz + F.v[2] * s2) ? 1 : 0;
              const oc = solid(nx + F.u[0] * s1 + F.v[0] * s2,
                               ny + F.u[1] * s1 + F.v[1] * s2,
                               nz + F.u[2] * s1 + F.v[2] * s2) ? 1 : 0;
              bright = AO_LEVEL[(o1 && o2) ? 0 : 3 - (o1 + o2 + oc)];
            }

            const shade = F.shade * bright + jit;
            let r, gg, bl;
            if (isEmissive) {
              r = base[0] * emissiveScale; gg = base[1] * emissiveScale; bl = base[2] * emissiveScale;
            } else {
              r = base[0] * shade + (g ? g[0] * 0.32 : 0);
              gg = base[1] * shade + (g ? g[1] * 0.32 : 0);
              bl = base[2] * shade + (g ? g[2] * 0.32 : 0);
            }

            T.p.push(ox + a * F.u[0] + b * F.v[0],
                     oy + a * F.u[1] + b * F.v[1],
                     oz + a * F.u[2] + b * F.v[2]);
            T.n.push(F.d[0], F.d[1], F.d[2]);
            T.c.push(r, gg, bl);
          }

          T.i.push(T.v, T.v + 1, T.v + 2, T.v, T.v + 2, T.v + 3);
          T.v += 4;
        }
      }
    }
  }

  return { solid: pack(P), emissive: pack(E) };
}
