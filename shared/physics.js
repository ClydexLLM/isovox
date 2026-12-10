// Shared AABB voxel physics. Imported by BOTH the server (authoritative) and
// the client (prediction) — behaviour must stay identical on both sides.

export const SX = 128, SY = 64, SZ = 128;
export const STRIDE_Y = SX * SZ;
export const PW = 0.62, PH = 1.62;

export const SPEED = 4.4, ACC_GROUND = 44, ACC_AIR = 15;
export const GRAV = 26, JUMP = 8.2, TERMINAL = -44;

export const vidx = (x, y, z) => x + z * SX + y * STRIDE_Y;

export function makeState(x, y, z) {
  return { x, y, z, vx: 0, vy: 0, vz: 0, yaw: 0, onGround: false };
}

export function blockAt(world, x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  if (xi < 0 || yi < 0 || zi < 0 || xi >= SX || yi >= SY || zi >= SZ) return 0;
  return world[vidx(xi, yi, zi)];
}

function collides(world, x, y, z) {
  const hw = PW / 2, e = 1e-4;
  const x0 = Math.floor(x - hw + e), x1 = Math.floor(x + hw - e);
  const y0 = Math.floor(y + e),     y1 = Math.floor(y + PH - e);
  const z0 = Math.floor(z - hw + e), z1 = Math.floor(z + hw - e);
  for (let yi = y0; yi <= y1; yi++) {
    if (yi < 0 || yi >= SY) continue;
    for (let zi = z0; zi <= z1; zi++) {
      if (zi < 0 || zi >= SZ) continue;
      for (let xi = x0; xi <= x1; xi++) {
        if (xi < 0 || xi >= SX) continue;
        if (world[xi + zi * SX + yi * STRIDE_Y]) return true;
      }
    }
  }
  return false;
}

function approach(v, target, delta) {
  if (v < target) return Math.min(v + delta, target);
  return Math.max(v - delta, target);
}

function moveAxis(world, s, ax, d) {
  if (!d) return false;
  const steps = Math.max(1, Math.ceil(Math.abs(d) / 0.2));
  const inc = d / steps;
  for (let i = 0; i < steps; i++) {
    const p = s[ax];
    s[ax] = p + inc;
    if (collides(world, s.x, s.y, s.z)) { s[ax] = p; return true; }
  }
  return false;
}

/** Advance one player state. `inp = { mx, mz, jump, yaw }` in world space. */
export function stepPlayer(world, s, inp, dt) {
  dt = Math.min(Math.max(dt, 0.001), 0.05);
  if (typeof inp.yaw === 'number' && isFinite(inp.yaw)) s.yaw = inp.yaw;

  let dx = inp.mx || 0, dz = inp.mz || 0;
  const l = Math.hypot(dx, dz);
  if (l > 1) { dx /= l; dz /= l; }

  const acc = (s.onGround ? ACC_GROUND : ACC_AIR) * dt;
  s.vx = approach(s.vx, dx * SPEED, acc);
  s.vz = approach(s.vz, dz * SPEED, acc);

  if (inp.jump && s.onGround) { s.vy = JUMP; s.onGround = false; }

  s.vy -= GRAV * dt;
  if (s.vy < TERMINAL) s.vy = TERMINAL;

  const mag = Math.max(Math.abs(s.vx), Math.abs(s.vy), Math.abs(s.vz)) * dt;
  const n = Math.max(1, Math.ceil(mag / 0.18));
  const h = dt / n;

  for (let i = 0; i < n; i++) {
    moveAxis(world, s, 'x', s.vx * h);
    moveAxis(world, s, 'z', s.vz * h);
    const wasVy = s.vy;
    s.onGround = false;
    if (moveAxis(world, s, 'y', s.vy * h) && wasVy < 0) s.onGround = true;
  }
}
