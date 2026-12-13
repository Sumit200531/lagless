// The game rules, shared byte-for-byte by the server and every client.
//
// Everything here is deterministic: the same player state and the same input always
// produce the same next state. That is what makes client-side prediction possible: the
// client runs this exact function on its own inputs and lands where the server will.
//
// Positions and velocities are rounded to float32 after every step, because that is the
// precision the network carries. If the server kept float64 internally, a client that
// rewinds to a received snapshot and replays its inputs would drift by tiny amounts
// and we would see constant micro-corrections.

export const TICK_RATE = 60;
export const DT = 1 / TICK_RATE;
export const SNAPSHOT_EVERY = 3; // 20 snapshots a second
export const ARENA_RADIUS = 22;
export const PLAYER_RADIUS = 0.7;
export const MAX_SPEED = 8;
export const ACCEL = 70;
export const FRICTION = 12;
export const DASH_SPEED = 26;
export const DASH_TICKS = 7;
export const DASH_COOLDOWN = 54;
export const FIRE_COOLDOWN = 14;
export const RANGE = 34;
export const DAMAGE = 34;
export const MAX_HP = 100;
export const RESPAWN_TICKS = 120;
export const MAX_REWIND_TICKS = 36; // lag compensation looks back at most 600 ms (anti-abuse cap)

export interface Pillar { x: number; y: number; r: number }

export const PILLARS: Pillar[] = [
  { x: 0, y: 0, r: 2.6 },
  { x: -9, y: -6, r: 1.6 }, { x: 9, y: 6, r: 1.6 },
  { x: 9, y: -7, r: 1.3 }, { x: -9, y: 7, r: 1.3 },
  { x: 0, y: -13, r: 1.4 }, { x: 0, y: 13, r: 1.4 },
  { x: -15, y: 0, r: 1.2 }, { x: 15, y: 0, r: 1.2 },
];

export interface Input {
  seq: number;        // increases by one every client tick
  mx: number;         // -1, 0, 1
  my: number;
  aim: number;        // quantised angle, 0..65535
  fire: boolean;
  dash: boolean;
  renderTick: number; // server tick the client was showing other players at (for lag compensation)
}

export interface Player {
  id: number;
  x: number; y: number;
  vx: number; vy: number;
  aim: number;
  hp: number;
  alive: boolean;
  respawn: number;
  fireCd: number;
  dashCd: number;
  dashT: number;
  score: number;
  deaths: number;
  bot: boolean;
}

export const f = Math.fround;

export function aimToRadians(q: number): number {
  return (q / 65536) * Math.PI * 2;
}

export function radiansToAim(a: number): number {
  const t = ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  return Math.round((t / (Math.PI * 2)) * 65536) & 0xffff;
}

export function newPlayer(id: number, x: number, y: number, bot = false): Player {
  return { id, x: f(x), y: f(y), vx: 0, vy: 0, aim: 0, hp: MAX_HP, alive: true, respawn: 0,
    fireCd: 0, dashCd: 0, dashT: 0, score: 0, deaths: 0, bot };
}

export function clonePlayer(p: Player): Player {
  return { ...p };
}

/** Advance one player by one tick of input. Pure movement and cooldowns; shooting is the
 *  server's job (see hitscan) because it involves other players. Mutates and returns p. */
export function stepPlayer(p: Player, input: Input): Player {
  p.aim = input.aim;
  if (p.fireCd > 0) p.fireCd--;
  if (p.dashCd > 0) p.dashCd--;
  if (!p.alive) return p;

  let dx = input.mx, dy = input.my;
  const len = Math.hypot(dx, dy);
  if (len > 0) { dx /= len; dy /= len; }

  if (input.dash && p.dashCd === 0 && len > 0) {
    p.vx = dx * DASH_SPEED;
    p.vy = dy * DASH_SPEED;
    p.dashT = DASH_TICKS;
    p.dashCd = DASH_COOLDOWN;
  }

  if (p.dashT > 0) {
    p.dashT--;
  } else {
    if (len > 0) {
      p.vx += dx * ACCEL * DT;
      p.vy += dy * ACCEL * DT;
    }
    const damp = Math.max(0, 1 - FRICTION * DT * (len > 0 ? 0.35 : 1));
    p.vx *= damp;
    p.vy *= damp;
    const sp = Math.hypot(p.vx, p.vy);
    if (sp > MAX_SPEED) {
      p.vx *= MAX_SPEED / sp;
      p.vy *= MAX_SPEED / sp;
    }
    if (sp < 0.01 && len === 0) { p.vx = 0; p.vy = 0; }
  }

  p.x += p.vx * DT;
  p.y += p.vy * DT;
  collide(p);
  p.x = f(p.x); p.y = f(p.y); p.vx = f(p.vx); p.vy = f(p.vy);
  return p;
}

function collide(p: Player): void {
  for (const c of PILLARS) {
    const dx = p.x - c.x, dy = p.y - c.y;
    const d = Math.hypot(dx, dy), min = c.r + PLAYER_RADIUS;
    if (d < min && d > 1e-9) {
      const nx = dx / d, ny = dy / d;
      p.x = c.x + nx * min;
      p.y = c.y + ny * min;
      const vn = p.vx * nx + p.vy * ny;
      if (vn < 0) { p.vx -= vn * nx; p.vy -= vn * ny; }
    }
  }
  const d = Math.hypot(p.x, p.y), max = ARENA_RADIUS - PLAYER_RADIUS;
  if (d > max) {
    const nx = p.x / d, ny = p.y / d;
    p.x = nx * max;
    p.y = ny * max;
    const vn = p.vx * nx + p.vy * ny;
    if (vn > 0) { p.vx -= vn * nx; p.vy -= vn * ny; }
  }
}

/** Shared fire rule: both server and client predict the cooldown the same way. */
export function tryFire(p: Player, input: Input): boolean {
  if (!input.fire || !p.alive || p.fireCd > 0) return false;
  p.fireCd = FIRE_COOLDOWN;
  return true;
}

/** Distance along the ray (ox,oy)+t(dx,dy) to a circle, or Infinity. (dx,dy) must be unit length. */
export function rayCircle(ox: number, oy: number, dx: number, dy: number, cx: number, cy: number, r: number): number {
  const fx = ox - cx, fy = oy - cy;
  const b = fx * dx + fy * dy;
  const c = fx * fx + fy * fy - r * r;
  const disc = b * b - c;
  if (disc < 0) return Infinity;
  const s = Math.sqrt(disc);
  const t = -b - s;
  if (t >= 0) return t;
  return -b + s >= 0 && c < 0 ? 0 : Infinity; // starting inside counts as an immediate hit
}

export interface Shot { shooter: number; x1: number; y1: number; x2: number; y2: number; hit: number; tick: number }

/** Instant-hit shot from `shooter` against `targets` (already rewound if lag compensation is on).
 *  Pillars block shots; the arena wall ends them. */
export function hitscan(shooter: Player, targets: { id: number; x: number; y: number }[], tick: number): Shot {
  const a = aimToRadians(shooter.aim);
  const dx = Math.cos(a), dy = Math.sin(a);
  const ox = shooter.x + dx * PLAYER_RADIUS, oy = shooter.y + dy * PLAYER_RADIUS;
  let best = RANGE, hit = -1;
  // the arena edge, from inside: far root of |o + t d| = R
  const b = ox * dx + oy * dy, c = ox * ox + oy * oy - ARENA_RADIUS * ARENA_RADIUS;
  best = Math.min(best, -b + Math.sqrt(Math.max(0, b * b - c)));
  for (const p of PILLARS) best = Math.min(best, rayCircle(ox, oy, dx, dy, p.x, p.y, p.r));
  for (const t of targets) {
    if (t.id === shooter.id) continue;
    const d = rayCircle(ox, oy, dx, dy, t.x, t.y, PLAYER_RADIUS);
    if (d < best) { best = d; hit = t.id; }
  }
  return { shooter: shooter.id, x1: ox, y1: oy, x2: ox + dx * best, y2: oy + dy * best, hit, tick };
}

/** Small seeded PRNG so spawn points are reproducible in tests. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function spawnPoint(rand: () => number): { x: number; y: number } {
  for (;;) {
    const a = rand() * Math.PI * 2, r = 6 + rand() * (ARENA_RADIUS - 9);
    const x = Math.cos(a) * r, y = Math.sin(a) * r;
    if (PILLARS.every((p) => Math.hypot(x - p.x, y - p.y) > p.r + PLAYER_RADIUS + 1)) return { x, y };
  }
}
