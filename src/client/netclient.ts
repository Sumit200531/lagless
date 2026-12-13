// The client side of the netcode. Four techniques, each switchable so you can feel what it does:
//
//  prediction      apply my own inputs immediately instead of waiting a round trip for the server
//  reconciliation  when the server's answer arrives, rewind to it and replay the inputs it hasn't
//                  seen yet, so prediction never fights the server (no rubber-banding)
//  interpolation   draw other players slightly in the past, smoothly between two snapshots,
//                  instead of jumping at 20 updates a second
//  (lag compensation lives on the server: it rewinds other players to what I saw when I fired)

import { decodeServer, encodeHello, encodeInputs, type Snapshot } from "../shared/protocol";
import {
  SNAPSHOT_EVERY, TICK_RATE, clonePlayer, hitscan, radiansToAim, stepPlayer, tryFire,
  type Input, type Player, type Shot,
} from "../shared/sim";

export interface Controls { mx: number; my: number; aim: number; fire: boolean; dash: boolean }
export interface Settings { prediction: boolean; reconciliation: boolean; interpolation: boolean }
export interface Fx { shot: Shot; at: number; mine: boolean; predicted: boolean }

const TICK_MS = 1000 / TICK_RATE;
const REDUNDANCY = 4;

export class NetClient {
  id = -1;
  settings: Settings = { prediction: true, reconciliation: true, interpolation: true };
  /** How far in the past (ticks) other players are drawn. Must cover the snapshot gap plus jitter. */
  interpDelay = SNAPSHOT_EVERY * 2;
  me: Player | null = null;
  names = new Map<number, string>();
  latest: Snapshot | null = null;
  fx: Fx[] = [];
  hitMarkers: { at: number; kill: boolean }[] = [];
  stats = { corrections: 0, correctionDist: 0, rtt: 0, bytesIn: 0, bytesOut: 0, snapshots: 0, pending: 0 };

  private pending: { input: Input; sentAt: number }[] = [];
  private buffer: Snapshot[] = [];
  private seq = 0;
  private offset: number | null = null;
  private renderOffset = { x: 0, y: 0 };

  constructor(private send: (buf: ArrayBuffer) => void, private name = "You") {
    this.send(encodeHello(name));
  }

  /** Swap the transport (e.g. once a WebSocket opens) and introduce ourselves again. */
  rebind(send: (buf: ArrayBuffer) => void): void {
    this.send = send;
    this.send(encodeHello(this.name));
  }

  // ---- incoming ----------------------------------------------------------
  receive(buf: ArrayBuffer, now: number): void {
    this.stats.bytesIn += buf.byteLength + 28;
    const m = decodeServer(buf);
    if (m.type === "welcome") {
      this.id = m.data.id;
      this.offset = m.data.tick - now / TICK_MS;
    } else if (m.type === "roster") {
      this.names = new Map(m.data.map((e) => [e.id, e.name]));
    } else {
      this.onSnapshot(m.data, now);
    }
  }

  private onSnapshot(s: Snapshot, now: number): void {
    if (this.latest && s.tick <= this.latest.tick) return; // late or duplicate: newer info already applied
    this.stats.snapshots++;
    this.latest = s;
    this.buffer.push(s);
    while (this.buffer.length > 40) this.buffer.shift();

    // keep a smoothed estimate of "the newest server tick I could have heard about by now"
    const target = s.tick - now / TICK_MS;
    if (this.offset === null) this.offset = target;
    else this.offset += (target - this.offset) * (target > this.offset ? 0.25 : 0.05);

    for (const sh of s.shots) {
      const mine = sh.shooter === this.id;
      if (mine && sh.hit >= 0) {
        const v = s.players.find((p) => p.id === sh.hit);
        this.hitMarkers.push({ at: now, kill: !!v && !v.alive });
      }
      if (!(mine && this.settings.prediction)) this.fx.push({ shot: sh, at: now, mine, predicted: false });
    }

    const acked = this.pending.find((p) => p.input.seq === s.ack);
    if (acked) this.stats.rtt += (now - acked.sentAt - this.stats.rtt) * 0.2;
    this.pending = this.pending.filter((p) => p.input.seq > s.ack);
    this.stats.pending = this.pending.length;

    const auth = s.players.find((p) => p.id === this.id);
    if (!auth) return;

    if (this.settings.prediction && this.settings.reconciliation) {
      // Reconciliation: start from the server's truth and replay what it hasn't processed yet.
      const fresh = clonePlayer(auth);
      for (const p of this.pending) { stepPlayer(fresh, p.input); tryFire(fresh, p.input); }
      this.correct(fresh);
    } else if (this.settings.prediction) {
      // Prediction without reconciliation: accept the (old) server position as-is.
      // Your inputs since then get thrown away, so you snap backwards: rubber-banding.
      this.correct(clonePlayer(auth));
    } else {
      this.me = clonePlayer(auth);
    }
  }

  private correct(next: Player): void {
    if (this.me && this.me.alive && next.alive) {
      const dx = this.me.x - next.x, dy = this.me.y - next.y, d = Math.hypot(dx, dy);
      if (d > 1e-4) {
        this.stats.corrections++;
        this.stats.correctionDist += d;
        // small errors are blended away over a few frames instead of snapping
        if (d < 2.5) { this.renderOffset.x += dx; this.renderOffset.y += dy; }
      }
    }
    this.me = next;
  }

  // ---- outgoing (once per client tick) -----------------------------------
  update(now: number, c: Controls): void {
    if (this.id < 0) return;
    const input: Input = {
      seq: ++this.seq, mx: c.mx, my: c.my, aim: radiansToAim(c.aim), fire: c.fire, dash: c.dash,
      renderTick: this.settings.interpolation ? this.renderTick(now) : (this.latest?.tick ?? 0),
    };
    if (this.settings.prediction && this.me) {
      stepPlayer(this.me, input);
      if (tryFire(this.me, input)) {
        // show my shot instantly; the server decides whether it actually hit
        const shot = hitscan(this.me, this.others(now).filter((p) => p.alive), 0);
        this.fx.push({ shot, at: now, mine: true, predicted: true });
      }
    }
    this.pending.push({ input, sentAt: now });
    if (this.pending.length > 180) this.pending.shift();
    const buf = encodeInputs(this.pending.slice(-REDUNDANCY).map((p) => p.input));
    this.stats.bytesOut += buf.byteLength + 28;
    this.send(buf);
  }

  // ---- what to draw ------------------------------------------------------
  serverTick(now: number): number {
    return this.offset === null ? 0 : now / TICK_MS + this.offset;
  }

  renderTick(now: number): number {
    return this.serverTick(now) - this.interpDelay;
  }

  self(dtMs: number): Player | null {
    if (!this.me) return null;
    const k = Math.exp(-dtMs / 60);
    this.renderOffset.x *= k;
    this.renderOffset.y *= k;
    return { ...this.me, x: this.me.x + this.renderOffset.x, y: this.me.y + this.renderOffset.y };
  }

  others(now: number): Player[] {
    if (!this.latest) return [];
    const rest = (s: Snapshot) => s.players.filter((p) => p.id !== this.id);
    if (!this.settings.interpolation) return rest(this.latest);
    const t = this.renderTick(now);
    let a: Snapshot | null = null, b: Snapshot | null = null;
    for (let i = this.buffer.length - 1; i >= 0; i--) {
      if (this.buffer[i].tick <= t) { a = this.buffer[i]; b = this.buffer[i + 1] ?? null; break; }
    }
    if (!a) return rest(this.buffer[0]);
    if (!b) return rest(a); // ran out of snapshots (lag spike): hold the last known positions
    const k = (t - a.tick) / (b.tick - a.tick);
    return rest(b).map((pb) => {
      const pa = a!.players.find((p) => p.id === pb.id);
      if (!pa || !pa.alive || !pb.alive || Math.hypot(pb.x - pa.x, pb.y - pa.y) > 4) return pb;
      return { ...pb, x: pa.x + (pb.x - pa.x) * k, y: pa.y + (pb.y - pa.y) * k, aim: k < 0.5 ? pa.aim : pb.aim };
    });
  }
}
