// Binary wire format. JSON would be 5-10x bigger; at 20 snapshots a second for every
// player that difference is the bandwidth bill.
//
// client -> server   HELLO     u8 type, utf8 name
//                    INPUTS    u8 type, u8 count, count x [u32 seq, i8 mx, i8 my, u16 aim, u8 flags, u32 renderTick*16]
//                              (the last few inputs are resent in every packet, so one lost packet loses nothing)
// server -> client   WELCOME   u8 type, u8 yourId, u32 tick
//                    SNAPSHOT  u8 type, u32 tick, u32 ackSeq, u8 n, n x player(33 B), u8 shots, shots x shot(22 B)
//                    ROSTER    u8 type, u8 n, n x [u8 id, u8 len, utf8 name]

import type { Input, Player, Shot } from "./sim";

export const MSG = { HELLO: 1, INPUTS: 2, WELCOME: 10, SNAPSHOT: 11, ROSTER: 12 } as const;

export interface Snapshot { tick: number; ack: number; players: Player[]; shots: Shot[] }
export interface Welcome { id: number; tick: number }
export type ServerMessage =
  | { type: "welcome"; data: Welcome }
  | { type: "snapshot"; data: Snapshot }
  | { type: "roster"; data: { id: number; name: string }[] };
export type ClientMessage = { type: "hello"; name: string } | { type: "inputs"; inputs: Input[] };

const enc = new TextEncoder();
const dec = new TextDecoder();

export function encodeHello(name: string): ArrayBuffer {
  const b = enc.encode(name.slice(0, 24));
  const out = new Uint8Array(1 + b.length);
  out[0] = MSG.HELLO;
  out.set(b, 1);
  return out.buffer;
}

export function encodeInputs(inputs: Input[]): ArrayBuffer {
  const v = new DataView(new ArrayBuffer(2 + inputs.length * 13));
  v.setUint8(0, MSG.INPUTS);
  v.setUint8(1, inputs.length);
  let o = 2;
  for (const i of inputs) {
    v.setUint32(o, i.seq); v.setInt8(o + 4, i.mx); v.setInt8(o + 5, i.my);
    v.setUint16(o + 6, i.aim); v.setUint8(o + 8, (i.fire ? 1 : 0) | (i.dash ? 2 : 0));
    v.setUint32(o + 9, Math.max(0, Math.round(i.renderTick * 16)) >>> 0); // ticks, 1/16 precision
    o += 13;
  }
  return v.buffer;
}

export function decodeClient(buf: ArrayBuffer): ClientMessage {
  const v = new DataView(buf);
  const t = v.getUint8(0);
  if (t === MSG.HELLO) return { type: "hello", name: dec.decode(new Uint8Array(buf, 1)) };
  if (t === MSG.INPUTS) {
    const n = v.getUint8(1), inputs: Input[] = [];
    for (let k = 0, o = 2; k < n; k++, o += 13) {
      const flags = v.getUint8(o + 8);
      inputs.push({ seq: v.getUint32(o), mx: clamp1(v.getInt8(o + 4)), my: clamp1(v.getInt8(o + 5)),
        aim: v.getUint16(o + 6), fire: !!(flags & 1), dash: !!(flags & 2), renderTick: v.getUint32(o + 9) / 16 });
    }
    return { type: "inputs", inputs };
  }
  throw new Error(`unknown client message ${t}`);
}

function clamp1(x: number): number {
  return x > 0 ? 1 : x < 0 ? -1 : 0; // never trust the client to send a bigger vector
}

const PLAYER_BYTES = 33, SHOT_BYTES = 22;

export function encodeWelcome(w: Welcome): ArrayBuffer {
  const v = new DataView(new ArrayBuffer(6));
  v.setUint8(0, MSG.WELCOME); v.setUint8(1, w.id); v.setUint32(2, w.tick);
  return v.buffer;
}

export function encodeSnapshot(s: Snapshot): ArrayBuffer {
  const v = new DataView(new ArrayBuffer(10 + s.players.length * PLAYER_BYTES + 1 + s.shots.length * SHOT_BYTES));
  v.setUint8(0, MSG.SNAPSHOT); v.setUint32(1, s.tick); v.setUint32(5, s.ack >>> 0); v.setUint8(9, s.players.length);
  let o = 10;
  for (const p of s.players) {
    v.setUint8(o, p.id);
    v.setFloat32(o + 1, p.x); v.setFloat32(o + 5, p.y); v.setFloat32(o + 9, p.vx); v.setFloat32(o + 13, p.vy);
    v.setUint16(o + 17, p.aim); v.setUint8(o + 19, p.hp);
    v.setUint8(o + 20, (p.alive ? 1 : 0) | (p.bot ? 2 : 0));
    v.setUint8(o + 21, p.dashCd); v.setUint8(o + 22, p.fireCd); v.setUint8(o + 23, p.dashT);
    v.setUint8(o + 24, p.respawn); v.setUint16(o + 25, p.score); v.setUint16(o + 27, p.deaths);
    v.setUint32(o + 29, 0); // reserved
    o += PLAYER_BYTES;
  }
  v.setUint8(o, s.shots.length);
  o += 1;
  for (const sh of s.shots) {
    v.setUint8(o, sh.shooter);
    v.setFloat32(o + 1, sh.x1); v.setFloat32(o + 5, sh.y1); v.setFloat32(o + 9, sh.x2); v.setFloat32(o + 13, sh.y2);
    v.setUint8(o + 17, sh.hit < 0 ? 255 : sh.hit); v.setUint32(o + 18, sh.tick);
    o += SHOT_BYTES;
  }
  return v.buffer;
}

export function encodeRoster(r: { id: number; name: string }[]): ArrayBuffer {
  const parts = r.map((e) => ({ id: e.id, b: enc.encode(e.name.slice(0, 24)) }));
  const out = new Uint8Array(2 + parts.reduce((s, p) => s + 2 + p.b.length, 0));
  out[0] = MSG.ROSTER; out[1] = parts.length;
  let o = 2;
  for (const p of parts) { out[o] = p.id; out[o + 1] = p.b.length; out.set(p.b, o + 2); o += 2 + p.b.length; }
  return out.buffer;
}

export function decodeServer(buf: ArrayBuffer): ServerMessage {
  const v = new DataView(buf);
  const t = v.getUint8(0);
  if (t === MSG.WELCOME) return { type: "welcome", data: { id: v.getUint8(1), tick: v.getUint32(2) } };
  if (t === MSG.ROSTER) {
    const n = v.getUint8(1), out: { id: number; name: string }[] = [];
    let o = 2;
    for (let k = 0; k < n; k++) {
      const len = v.getUint8(o + 1);
      out.push({ id: v.getUint8(o), name: dec.decode(new Uint8Array(buf, o + 2, len)) });
      o += 2 + len;
    }
    return { type: "roster", data: out };
  }
  if (t === MSG.SNAPSHOT) {
    const n = v.getUint8(9), players: Player[] = [];
    let o = 10;
    for (let k = 0; k < n; k++, o += PLAYER_BYTES) {
      const flags = v.getUint8(o + 20);
      players.push({ id: v.getUint8(o), x: v.getFloat32(o + 1), y: v.getFloat32(o + 5), vx: v.getFloat32(o + 9),
        vy: v.getFloat32(o + 13), aim: v.getUint16(o + 17), hp: v.getUint8(o + 19), alive: !!(flags & 1),
        bot: !!(flags & 2), dashCd: v.getUint8(o + 21), fireCd: v.getUint8(o + 22), dashT: v.getUint8(o + 23),
        respawn: v.getUint8(o + 24), score: v.getUint16(o + 25), deaths: v.getUint16(o + 27) });
    }
    const ns = v.getUint8(o), shots: Shot[] = [];
    o += 1;
    for (let k = 0; k < ns; k++, o += SHOT_BYTES) {
      const hit = v.getUint8(o + 17);
      shots.push({ shooter: v.getUint8(o), x1: v.getFloat32(o + 1), y1: v.getFloat32(o + 5), x2: v.getFloat32(o + 9),
        y2: v.getFloat32(o + 13), hit: hit === 255 ? -1 : hit, tick: v.getUint32(o + 18) });
    }
    return { type: "snapshot", data: { tick: v.getUint32(1), ack: v.getUint32(5), players, shots } };
  }
  throw new Error(`unknown server message ${t}`);
}
