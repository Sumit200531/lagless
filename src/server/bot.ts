// Simple opponents so a solo visitor has someone to fight. Bots run on the server and
// produce ordinary inputs, so they obey exactly the same rules as humans.
//
// They aim at where their target was a few ticks ago (a human-like reaction delay),
// which is what makes dodging and dashing worthwhile.

import { PILLARS, RANGE, radiansToAim, type Input, type Player } from "../shared/sim";

const REACTION = 9;   // ticks of aim delay
const KEEP = 9;       // preferred distance

export class Bot {
  private seq = 0;
  private strafe = 1;
  private aimNoise = 0;
  private trail = new Map<number, { x: number; y: number }[]>();

  constructor(readonly id: number, private rand: () => number) {}

  think(me: Player, players: Map<number, Player>, tick: number): Input {
    this.seq++;
    const input: Input = { seq: this.seq, mx: 0, my: 0, aim: me.aim, fire: false, dash: false, renderTick: tick };
    for (const p of players.values()) {
      const t = this.trail.get(p.id) ?? [];
      t.push({ x: p.x, y: p.y });
      if (t.length > REACTION) t.shift();
      this.trail.set(p.id, t);
    }
    if (!me.alive) return input;

    let target: Player | null = null, best = Infinity;
    for (const p of players.values()) {
      if (p.id === me.id || !p.alive) continue;
      const d = Math.hypot(p.x - me.x, p.y - me.y) * (p.bot ? 1.35 : 1); // prefer humans a little
      if (d < best) { best = d; target = p; }
    }
    if (tick % 70 === this.id % 70 || this.rand() < 0.006) this.strafe = -this.strafe;
    if (tick % 20 === 0) this.aimNoise = (this.rand() - 0.5) * 0.22;

    let mx = 0, my = 0;
    if (target) {
      const dx = target.x - me.x, dy = target.y - me.y, d = Math.hypot(dx, dy) || 1;
      const ux = dx / d, uy = dy / d;
      const closer = d > KEEP + 2 ? 1 : d < KEEP - 2 ? -1 : 0;
      mx = ux * closer + -uy * this.strafe * 0.9;
      my = uy * closer + ux * this.strafe * 0.9;
      const seen = this.trail.get(target.id)?.[0] ?? target;
      input.aim = radiansToAim(Math.atan2(seen.y - me.y, seen.x - me.x) + this.aimNoise);
      input.fire = d < RANGE * 0.75 && this.rand() < 0.35;
      input.dash = d < 4.5 && this.rand() < 0.08;
    } else {
      mx = Math.cos(tick / 60 + this.id);
      my = Math.sin(tick / 60 + this.id);
    }
    for (const c of PILLARS) { // steer around pillars
      const dx = me.x - c.x, dy = me.y - c.y, d = Math.hypot(dx, dy);
      if (d < c.r + 2.2) { mx += dx / d * 1.5; my += dy / d * 1.5; }
    }
    const r = Math.hypot(me.x, me.y);
    if (r > 17) { mx -= me.x / r; my -= me.y / r; }
    input.mx = Math.abs(mx) > 0.35 ? Math.sign(mx) : 0;
    input.my = Math.abs(my) > 0.35 ? Math.sign(my) : 0;
    return input;
  }
}
