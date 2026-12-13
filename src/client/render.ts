// Canvas renderer, shared by "your screen" and the "server truth" view.

import { ARENA_RADIUS, DASH_TICKS, MAX_HP, PILLARS, PLAYER_RADIUS, aimToRadians, type Player, type Shot } from "../shared/sim";

export interface Palette { bg: string; bg2: string; grid: string; edge: string; pillar: string; rim: string; ink: string; soft: string; me: string; hit: string }

export function palette(): Palette {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return { bg: v("--arena"), bg2: v("--arena2"), grid: v("--grid"), edge: v("--sakura"), pillar: v("--pillar"),
    rim: v("--cyan"), ink: v("--ink"), soft: v("--soft"), me: v("--sakura"), hit: v("--gold") };
}

const HUES = [190, 45, 140, 270, 20, 100, 320, 220];

export function colorOf(id: number, me: boolean, pal: Palette): string {
  return me ? pal.me : `hsl(${HUES[id % HUES.length]} 85% 62%)`;
}

export interface View {
  players: Player[];
  meId: number;
  shots: { shot: Shot; age: number; mine: boolean }[];   // age in ms
  ghost?: { x: number; y: number } | null;              // server's idea of my position
  crosshair?: { x: number; y: number } | null;          // in world units
  names: Map<number, string>;
  hitFlash?: number;                                    // ms since my last confirmed hit
  killFlash?: number;
  label?: string;
}

export class Renderer {
  private ctx: CanvasRenderingContext2D;
  scale = 1;
  cx = 0;
  cy = 0;
  private trails = new Map<number, { x: number; y: number }[]>();

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d")!;
  }

  resize(): void {
    const r = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.scale = Math.min(r.width, r.height) / (ARENA_RADIUS * 2 + 2);
    this.cx = r.width / 2;
    this.cy = r.height / 2;
  }

  toWorld(px: number, py: number): { x: number; y: number } {
    return { x: (px - this.cx) / this.scale, y: (py - this.cy) / this.scale };
  }

  private X(x: number) { return this.cx + x * this.scale; }
  private Y(y: number) { return this.cy + y * this.scale; }

  draw(v: View, pal: Palette): void {
    const c = this.ctx, s = this.scale;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    c.clearRect(0, 0, w, h);
    const g = c.createRadialGradient(this.cx, this.cy, 0, this.cx, this.cy, ARENA_RADIUS * s * 1.2);
    g.addColorStop(0, pal.bg2);
    g.addColorStop(1, pal.bg);
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);

    // floor grid (tatami lines)
    c.save();
    c.beginPath();
    c.arc(this.cx, this.cy, ARENA_RADIUS * s, 0, Math.PI * 2);
    c.clip();
    c.strokeStyle = pal.grid;
    c.lineWidth = 1;
    for (let k = -ARENA_RADIUS; k <= ARENA_RADIUS; k += 2) {
      c.beginPath(); c.moveTo(this.X(k), this.Y(-ARENA_RADIUS)); c.lineTo(this.X(k), this.Y(ARENA_RADIUS)); c.stroke();
      c.beginPath(); c.moveTo(this.X(-ARENA_RADIUS), this.Y(k)); c.lineTo(this.X(ARENA_RADIUS), this.Y(k)); c.stroke();
    }
    c.restore();

    c.save();
    c.shadowColor = pal.edge;
    c.shadowBlur = 18;
    c.strokeStyle = pal.edge;
    c.lineWidth = 3;
    c.beginPath(); c.arc(this.cx, this.cy, ARENA_RADIUS * s, 0, Math.PI * 2); c.stroke();
    c.restore();

    for (const p of PILLARS) {
      c.fillStyle = pal.pillar;
      c.beginPath(); c.arc(this.X(p.x), this.Y(p.y), p.r * s, 0, Math.PI * 2); c.fill();
      c.strokeStyle = pal.rim;
      c.globalAlpha = 0.55;
      c.lineWidth = 2;
      c.stroke();
      c.globalAlpha = 1;
    }

    // shots
    for (const { shot, age, mine } of v.shots) {
      const life = 1 - age / 220;
      if (life <= 0) continue;
      c.save();
      c.globalAlpha = life;
      c.strokeStyle = mine ? pal.me : colorOf(shot.shooter, false, pal);
      c.shadowColor = c.strokeStyle;
      c.shadowBlur = 12;
      c.lineWidth = 2.5 * life + 0.5;
      c.beginPath(); c.moveTo(this.X(shot.x1), this.Y(shot.y1)); c.lineTo(this.X(shot.x2), this.Y(shot.y2)); c.stroke();
      if (shot.hit >= 0) {
        c.fillStyle = pal.hit;
        c.beginPath(); c.arc(this.X(shot.x2), this.Y(shot.y2), (1 - life) * 14 + 3, 0, Math.PI * 2); c.globalAlpha = life * 0.6; c.fill();
      }
      c.restore();
    }

    if (v.ghost) {
      c.save();
      c.setLineDash([4, 4]);
      c.strokeStyle = pal.soft;
      c.lineWidth = 1.5;
      c.beginPath(); c.arc(this.X(v.ghost.x), this.Y(v.ghost.y), PLAYER_RADIUS * s, 0, Math.PI * 2); c.stroke();
      c.restore();
    }

    for (const p of v.players) this.player(p, p.id === v.meId, v.names.get(p.id) ?? "", pal);

    if (v.crosshair) {
      const x = this.X(v.crosshair.x), y = this.Y(v.crosshair.y);
      const hit = (v.hitFlash ?? 1e9) < 160;
      c.strokeStyle = hit ? pal.hit : pal.ink;
      c.lineWidth = hit ? 2.5 : 1.5;
      const r = hit ? 10 : 7;
      c.beginPath();
      if (hit) { c.moveTo(x - r, y - r); c.lineTo(x - 3, y - 3); c.moveTo(x + r, y + r); c.lineTo(x + 3, y + 3); c.moveTo(x + r, y - r); c.lineTo(x + 3, y - 3); c.moveTo(x - r, y + r); c.lineTo(x - 3, y + 3); }
      else { c.moveTo(x - r, y); c.lineTo(x - 3, y); c.moveTo(x + 3, y); c.lineTo(x + r, y); c.moveTo(x, y - r); c.lineTo(x, y - 3); c.moveTo(x, y + 3); c.lineTo(x, y + r); }
      c.stroke();
    }
    if ((v.killFlash ?? 1e9) < 900) {
      const t = v.killFlash! / 900;
      c.save();
      c.globalAlpha = 1 - t;
      c.fillStyle = pal.hit;
      c.font = `${Math.round(28 + 10 * (1 - t))}px "Dela Gothic One", system-ui, sans-serif`;
      c.textAlign = "center";
      c.fillText("撃破  KILL", this.cx, this.cy - ARENA_RADIUS * s * 0.55 - t * 20);
      c.restore();
    }
    if (v.label) {
      c.fillStyle = pal.soft;
      c.font = `500 11px "IBM Plex Mono", ui-monospace, monospace`;
      c.textAlign = "left";
      c.fillText(v.label, 10, h - 10);
    }
  }

  private player(p: Player, me: boolean, name: string, pal: Palette): void {
    const c = this.ctx, s = this.scale, x = this.X(p.x), y = this.Y(p.y), r = PLAYER_RADIUS * s;
    const col = colorOf(p.id, me, pal);
    const trail = this.trails.get(p.id) ?? [];
    trail.push({ x: p.x, y: p.y });
    if (trail.length > 6) trail.shift();
    this.trails.set(p.id, trail);
    if (!p.alive) {
      c.strokeStyle = pal.soft;
      c.globalAlpha = 0.5;
      c.lineWidth = 2;
      c.beginPath(); c.moveTo(x - r, y - r); c.lineTo(x + r, y + r); c.moveTo(x + r, y - r); c.lineTo(x - r, y + r); c.stroke();
      c.globalAlpha = 1;
      return;
    }
    if (p.dashT > 0 || Math.hypot(p.vx, p.vy) > 12) { // dash afterimages
      trail.forEach((t, i) => {
        c.globalAlpha = (i / trail.length) * 0.35;
        c.fillStyle = col;
        c.beginPath(); c.arc(this.X(t.x), this.Y(t.y), r * (0.6 + i / trail.length * 0.4), 0, Math.PI * 2); c.fill();
      });
      c.globalAlpha = 1;
    }
    const a = aimToRadians(p.aim);
    c.save();
    c.shadowColor = col;
    c.shadowBlur = me ? 16 : 10;
    c.fillStyle = col;
    c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
    c.restore();
    c.strokeStyle = pal.ink;
    c.lineWidth = 3;
    c.lineCap = "round";
    c.beginPath(); c.moveTo(x + Math.cos(a) * r * 0.4, y + Math.sin(a) * r * 0.4); c.lineTo(x + Math.cos(a) * r * 1.9, y + Math.sin(a) * r * 1.9); c.stroke();
    // health ring
    c.strokeStyle = p.hp > 40 ? pal.ink : pal.hit;
    c.globalAlpha = 0.85;
    c.lineWidth = 2;
    c.beginPath(); c.arc(x, y, r + 4, -Math.PI / 2, -Math.PI / 2 + (p.hp / MAX_HP) * Math.PI * 2); c.stroke();
    c.globalAlpha = 1;
    if (p.dashT > DASH_TICKS - 3) {
      c.strokeStyle = col;
      c.lineWidth = 2;
      c.beginPath(); c.arc(x, y, r + 10, 0, Math.PI * 2); c.stroke();
    }
    if (name) {
      c.fillStyle = me ? pal.me : pal.ink;
      c.font = `${me ? 700 : 500} 12px "Zen Kaku Gothic New", system-ui, sans-serif`;
      c.textAlign = "center";
      c.fillText(name, x, y - r - 10);
    }
  }
}
