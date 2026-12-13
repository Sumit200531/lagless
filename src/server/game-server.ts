// The authoritative server. It never trusts a client's position: clients send only
// inputs (keys held, aim, fire), the server simulates them, and its result is the truth.
//
// It knows nothing about sockets. A connection is just a `send` function, so the same
// class runs inside Node behind WebSockets and inside the browser demo behind a
// simulated network link.

import {
  decodeClient, encodeRoster, encodeSnapshot, encodeWelcome, type Snapshot,
} from "../shared/protocol";
import {
  DAMAGE, MAX_HP, MAX_REWIND_TICKS, RESPAWN_TICKS, SNAPSHOT_EVERY, hitscan, mulberry32, newPlayer,
  spawnPoint, stepPlayer, tryFire, type Input, type Player, type Shot,
} from "../shared/sim";
import { Bot } from "./bot";

const MAX_INPUTS_PER_TICK = 3; // lets a client catch up after jitter, but caps speed hacks
const HISTORY_TICKS = 48;

interface Client {
  id: number;
  name: string;
  send: (buf: ArrayBuffer) => void;
  queue: Map<number, Input>;
  lastSeq: number;
  bytesOut: number;
}

interface Frame { tick: number; pos: Map<number, { x: number; y: number; alive: boolean }> }

export interface ServerOptions { seed?: number; bots?: number; lagCompensation?: boolean }

export class GameServer {
  tick = 0;
  players = new Map<number, Player>();
  lagCompensation: boolean;
  /** Shots fired since the last snapshot, plus a short log for debugging views. */
  private shots: Shot[] = [];
  recentShots: Shot[] = [];
  private clients = new Map<number, Client>();
  private bots = new Map<number, Bot>();
  private names = new Map<number, string>();
  private history: Frame[] = [];
  private rand: () => number;
  private nextId = 1;

  constructor(opts: ServerOptions = {}) {
    this.rand = mulberry32(opts.seed ?? 7);
    this.lagCompensation = opts.lagCompensation ?? true;
    for (let i = 0; i < (opts.bots ?? 0); i++) this.addBot();
  }

  // ---- connections -------------------------------------------------------
  connect(send: (buf: ArrayBuffer) => void, name = "player"): number {
    const id = this.nextId++;
    const s = spawnPoint(this.rand);
    this.players.set(id, newPlayer(id, s.x, s.y));
    this.clients.set(id, { id, name, send, queue: new Map(), lastSeq: 0, bytesOut: 0 });
    this.names.set(id, name);
    send(encodeWelcome({ id, tick: this.tick }));
    this.broadcastRoster();
    return id;
  }

  disconnect(id: number): void {
    this.clients.delete(id);
    this.players.delete(id);
    this.names.delete(id);
    this.broadcastRoster();
  }

  addBot(): number {
    const id = this.nextId++;
    const s = spawnPoint(this.rand);
    this.players.set(id, newPlayer(id, s.x, s.y, true));
    this.bots.set(id, new Bot(id, mulberry32(id * 977)));
    this.names.set(id, BOT_NAMES[(id - 1) % BOT_NAMES.length]);
    this.broadcastRoster();
    return id;
  }

  removeBot(): void {
    const id = [...this.bots.keys()].pop();
    if (id === undefined) return;
    this.bots.delete(id);
    this.players.delete(id);
    this.names.delete(id);
    this.broadcastRoster();
  }

  get humanCount(): number { return this.clients.size; }
  get botCount(): number { return this.bots.size; }

  receive(id: number, buf: ArrayBuffer): void {
    const c = this.clients.get(id);
    if (!c) return;
    let msg;
    try { msg = decodeClient(buf); } catch { return; }
    if (msg.type === "hello") {
      c.name = msg.name.trim() || c.name;
      this.names.set(id, c.name);
      this.broadcastRoster();
    } else {
      // inputs arrive redundantly and possibly out of order; keep each sequence number once
      for (const i of msg.inputs) if (i.seq > c.lastSeq && !c.queue.has(i.seq)) c.queue.set(i.seq, i);
    }
  }

  // ---- simulation --------------------------------------------------------
  step(): void {
    this.tick++;
    for (const c of this.clients.values()) {
      const p = this.players.get(c.id)!;
      const ready = [...c.queue.keys()].sort((a, b) => a - b);
      let done = 0;
      for (const seq of ready) {
        // process strictly in order; a gap means a packet is still in flight. If the gap
        // never fills (every redundant copy was lost), skip it once the queue backs up.
        if (seq !== c.lastSeq + 1 && c.queue.size < 12) break;
        if (done >= MAX_INPUTS_PER_TICK) break;
        const input = c.queue.get(seq)!;
        c.queue.delete(seq);
        c.lastSeq = seq;
        this.apply(p, input);
        done++;
      }
    }
    for (const [id, bot] of this.bots) {
      const p = this.players.get(id)!;
      this.apply(p, bot.think(p, this.players, this.tick));
    }
    for (const p of this.players.values()) {
      if (!p.alive && --p.respawn <= 0) {
        const s = spawnPoint(this.rand);
        Object.assign(p, { x: Math.fround(s.x), y: Math.fround(s.y), vx: 0, vy: 0, hp: MAX_HP, alive: true, respawn: 0, dashT: 0 });
      }
    }
    this.record();
    if (this.tick % SNAPSHOT_EVERY === 0) this.broadcastSnapshot();
  }

  private apply(p: Player, input: Input): void {
    stepPlayer(p, input);
    if (!tryFire(p, input)) return;
    const targets = this.lagCompensation ? this.rewound(input.renderTick) : this.current();
    const shot = hitscan(p, targets, this.tick);
    this.shots.push(shot);
    this.recentShots.push(shot);
    if (this.recentShots.length > 40) this.recentShots.shift();
    if (shot.hit < 0) return;
    const victim = this.players.get(shot.hit);
    if (!victim || !victim.alive) return;
    victim.hp = Math.max(0, victim.hp - DAMAGE);
    if (victim.hp === 0) {
      victim.alive = false;
      victim.respawn = RESPAWN_TICKS;
      victim.deaths++;
      p.score++;
    }
  }

  private current() {
    return [...this.players.values()].filter((p) => p.alive).map((p) => ({ id: p.id, x: p.x, y: p.y }));
  }

  /** Where everyone was at `renderTick` (fractional), i.e. what the shooter actually saw.
   *  This is lag compensation: the server rewinds time to judge the shot fairly. */
  rewound(renderTick: number) {
    const t = Math.max(this.tick - MAX_REWIND_TICKS, Math.min(this.tick, renderTick));
    const lo = Math.floor(t), frac = t - lo;
    const a = this.history.find((h) => h.tick === lo);
    const b = this.history.find((h) => h.tick === lo + 1) ?? a;
    if (!a || !b) return this.current();
    const out: { id: number; x: number; y: number }[] = [];
    for (const [id, pa] of a.pos) {
      const pb = b.pos.get(id) ?? pa;
      const live = this.players.get(id);
      if (!live || !live.alive || !pa.alive) continue; // can't hit someone who is dead now or was then
      out.push({ id, x: pa.x + (pb.x - pa.x) * frac, y: pa.y + (pb.y - pa.y) * frac });
    }
    return out;
  }

  private record(): void {
    const pos = new Map<number, { x: number; y: number; alive: boolean }>();
    for (const p of this.players.values()) pos.set(p.id, { x: p.x, y: p.y, alive: p.alive });
    this.history.push({ tick: this.tick, pos });
    if (this.history.length > HISTORY_TICKS) this.history.shift();
  }

  private broadcastSnapshot(): void {
    const players = [...this.players.values()];
    for (const c of this.clients.values()) {
      const snap: Snapshot = { tick: this.tick, ack: c.lastSeq, players, shots: this.shots };
      const buf = encodeSnapshot(snap);
      c.bytesOut += buf.byteLength;
      c.send(buf);
    }
    this.shots = [];
  }

  private broadcastRoster(): void {
    const roster = [...this.names].map(([id, name]) => ({ id, name }));
    const buf = encodeRoster(roster);
    for (const c of this.clients.values()) c.send(buf);
  }

  nameOf(id: number): string { return this.names.get(id) ?? `#${id}`; }
}

const BOT_NAMES = ["Kaze", "Hoshi", "Raiden", "Yuki", "Sora", "Akira", "Ren", "Mio"];
