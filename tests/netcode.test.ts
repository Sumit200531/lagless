import { describe, expect, it } from "vitest";
import { NetClient, type Controls } from "../src/client/netclient";
import { SimLink, type Conditions } from "../src/net/link";
import { GameServer } from "../src/server/game-server";
import { decodeClient, decodeServer, encodeInputs, encodeSnapshot } from "../src/shared/protocol";
import {
  TICK_RATE, mulberry32, newPlayer, radiansToAim, stepPlayer, type Input, type Player,
} from "../src/shared/sim";

const TICK_MS = 1000 / TICK_RATE;

/** A server and some clients wired through simulated links, driven by a virtual clock. */
function world(cond: Conditions, opts: { bots?: number; clients?: number; seed?: number } = {}) {
  const server = new GameServer({ bots: opts.bots ?? 0, seed: opts.seed ?? 1 });
  const rand = mulberry32(opts.seed ?? 1);
  let now = 0;
  const peers: { client: NetClient; id: number; up: SimLink; down: SimLink }[] = [];
  for (let k = 0; k < (opts.clients ?? 1); k++) {
    const peer: any = {};
    peer.down = new SimLink((b) => peer.client.receive(b, now), cond, rand);
    peer.id = server.connect((b) => peer.down.send(b, now), `p${k}`);
    peer.up = new SimLink((b) => server.receive(peer.id, b), cond, rand);
    peer.client = new NetClient((b) => peer.up.send(b, now), `p${k}`);
    peers.push(peer);
  }
  const tick = (controls: (i: number) => Controls) => {
    now += TICK_MS;
    peers.forEach((p) => p.up.pump(now));
    server.step();
    peers.forEach((p) => p.down.pump(now));
    peers.forEach((p, i) => p.client.update(now, controls(i)));
  };
  return { server, peers, tick, get now() { return now; } };
}

const idle: Controls = { mx: 0, my: 0, aim: 0, fire: false, dash: false };

function pattern(t: number): Controls {
  // circles, stops, dashes and shots: exercises every branch of the movement code
  const phase = Math.floor(t / 40) % 6;
  const dirs = [[1, 0], [1, 1], [0, 1], [-1, 0], [0, 0], [-1, -1]];
  return { mx: dirs[phase][0], my: dirs[phase][1], aim: t / 30, fire: t % 9 === 0, dash: t % 97 === 0 };
}

describe("shared simulation", () => {
  it("is deterministic", () => {
    const a = newPlayer(1, 3, 4), b = newPlayer(1, 3, 4);
    for (let t = 0; t < 2000; t++) {
      const c = pattern(t);
      const i: Input = { seq: t, mx: c.mx, my: c.my, aim: radiansToAim(c.aim), fire: c.fire, dash: c.dash, renderTick: 0 };
      stepPlayer(a, i);
      stepPlayer(b, { ...i });
    }
    expect(a).toEqual(b);
  });

  it("keeps players inside the arena and out of pillars", () => {
    const p = newPlayer(1, 0, 5);
    for (let t = 0; t < 3000; t++) {
      const c = pattern(t * 7);
      stepPlayer(p, { seq: t, mx: c.mx, my: c.my, aim: 0, fire: false, dash: c.dash, renderTick: 0 });
      expect(Math.hypot(p.x, p.y)).toBeLessThanOrEqual(22);
      expect(Math.hypot(p.x, p.y)).toBeGreaterThanOrEqual(2.6 + 0.7 - 1e-4);
    }
  });
});

describe("binary protocol", () => {
  it("round-trips inputs", () => {
    const inputs: Input[] = [{ seq: 41, mx: 1, my: -1, aim: 12345, fire: true, dash: false, renderTick: 98.5 }];
    const m = decodeClient(encodeInputs(inputs));
    expect(m).toEqual({ type: "inputs", inputs });
  });

  it("round-trips snapshots exactly (state is float32 already)", () => {
    const p = newPlayer(3, 1.1, -2.2);
    stepPlayer(p, { seq: 1, mx: 1, my: 0, aim: 7, fire: false, dash: false, renderTick: 0 });
    const shot = { shooter: 3, x1: 1, y1: 2, x2: 3, y2: 4, hit: -1, tick: 9 };
    const buf = encodeSnapshot({ tick: 500, ack: 77, players: [p], shots: [shot] });
    const m = decodeServer(buf);
    expect(m.type).toBe("snapshot");
    if (m.type === "snapshot") expect(m.data).toEqual({ tick: 500, ack: 77, players: [p], shots: [shot] });
    expect(buf.byteLength).toBe(10 + 33 + 1 + 22);
  });

  it("refuses movement vectors bigger than one (speed hack)", () => {
    const buf = encodeInputs([{ seq: 1, mx: 1, my: 1, aim: 0, fire: false, dash: false, renderTick: 0 }]);
    new DataView(buf).setInt8(2 + 4, 100);
    const m = decodeClient(buf);
    expect(m.type === "inputs" && m.inputs[0].mx).toBe(1);
  });
});

describe("client prediction + reconciliation", () => {
  it("ends exactly where the server says, with zero corrections, at 200 ms and jitter", () => {
    const w = world({ rtt: 200, jitter: 40, loss: 0 });
    for (let t = 0; t < 900; t++) w.tick(() => pattern(t));
    for (let t = 0; t < 60; t++) w.tick(() => idle);
    const { client, id } = w.peers[0];
    const truth = w.server.players.get(id)!;
    expect(client.me!.x).toBe(truth.x);
    expect(client.me!.y).toBe(truth.y);
    expect(client.stats.corrections).toBe(0);
  });

  it("still converges with 10% packet loss (inputs are sent redundantly)", () => {
    const w = world({ rtt: 150, jitter: 30, loss: 0.1 });
    for (let t = 0; t < 900; t++) w.tick(() => pattern(t));
    for (let t = 0; t < 90; t++) w.tick(() => idle);
    const { client, id } = w.peers[0];
    const truth = w.server.players.get(id)!;
    expect(Math.hypot(client.me!.x - truth.x, client.me!.y - truth.y)).toBeLessThan(1e-6);
  });

  it("moves on the same tick you press the key; without prediction it waits a round trip", () => {
    const delay = (prediction: boolean) => {
      const w = world({ rtt: 240, jitter: 0, loss: 0 });
      w.peers[0].client.settings.prediction = prediction;
      for (let t = 0; t < 60; t++) w.tick(() => idle);
      const start = w.peers[0].client.me!.x;
      for (let t = 1; t < 120; t++) {
        w.tick(() => ({ ...idle, mx: 1 }));
        if (w.peers[0].client.me!.x > start) return t;
      }
      return Infinity;
    };
    expect(delay(true)).toBe(1);
    const without = delay(false);
    if (process.env.REPORT) console.log("DELAY", without);
    expect(without).toBeGreaterThanOrEqual(240 / TICK_MS);  // at least one full round trip
    expect(without).toBeLessThan(240 / TICK_MS + 6);
  });

  it("rubber-bands without reconciliation, and never with it", () => {
    // Change direction every half second. Without reconciliation, every snapshot resets the
    // client to the server's (round-trip-old) position and discards the inputs the server
    // hasn't seen, so you are drawn ~200 ms behind where you are and jerk at every turn.
    const run = (reconcile: boolean) => {
      const w = world({ rtt: 200, jitter: 0, loss: 0 });
      w.peers[0].client.settings.reconciliation = reconcile;
      Object.assign(w.server.players.get(w.peers[0].id)!, { x: -4, y: 17 }); // open space, no pillars
      const xs: number[] = [];
      for (let t = 0; t < 600; t++) {
        w.tick(() => ({ ...idle, mx: t % 60 < 30 ? 1 : -1 }));
        xs.push(w.peers[0].client.me?.x ?? NaN);
      }
      return { stats: w.peers[0].client.stats, xs };
    };
    const bad = run(false), good = run(true);
    const lagBehind = Math.max(...bad.xs.slice(120).map((x, i) => Math.abs(x - good.xs[i + 120])));
    expect(lagBehind).toBeGreaterThan(1);           // over a metre away from where you really are
    expect(bad.stats.corrections).toBeGreaterThan(20);
    expect(good.stats.corrections).toBe(0);
  });
});

describe("lag compensation", () => {
  // Shooter A stands still and aims exactly at where B appears on A's screen.
  // B strafes left and right. At 300 ms that on-screen position is old news.
  function duel(lagComp: boolean) {
    const w = world({ rtt: 300, jitter: 0, loss: 0 }, { clients: 2 });
    w.server.lagCompensation = lagComp;
    const [A, B] = w.peers;
    Object.assign(w.server.players.get(A.id)!, { x: 0, y: 4 });
    Object.assign(w.server.players.get(B.id)!, { x: -7, y: 10 });
    let dir = 1, hits = 0, shots = 0;
    for (let t = 0; t < 900; t++) {
      const b = w.server.players.get(B.id)!;
      if (b.x > 7) dir = -1;
      if (b.x < -7) dir = 1;
      b.hp = 100; // keep B alive so the test measures registration only
      w.tick((i) => {
        if (i === 1) return { ...idle, mx: dir };
        const target = A.client.others(w.now).find((p) => p.id === B.id);
        const me = A.client.me;
        if (!target || !me || t < 120) return idle;
        return { ...idle, aim: Math.atan2(target.y - me.y, target.x - me.x), fire: true };
      });
      for (const s of w.server.recentShots.splice(0)) if (s.shooter === A.id) { shots++; if (s.hit === B.id) hits++; }
    }
    return { hits, shots };
  }

  it("registers shots the player actually landed", () => {
    const on = duel(true), off = duel(false);
    if (process.env.REPORT) console.log("LAGCOMP", JSON.stringify({ on, off }));
    expect(on.shots).toBeGreaterThan(30);
    expect(on.hits / on.shots).toBeGreaterThan(0.9);
    expect(off.hits / off.shots).toBeLessThan(0.5);
  });
});

describe("server", () => {
  it("never processes an input twice, even when packets duplicate", () => {
    const server = new GameServer();
    const id = server.connect(() => {});
    const i: Input = { seq: 1, mx: 1, my: 0, aim: 0, fire: false, dash: false, renderTick: 0 };
    const before: Player = { ...server.players.get(id)! };
    server.receive(id, encodeInputs([i]));
    server.receive(id, encodeInputs([i]));
    server.step();
    server.step();
    const expected = stepPlayer({ ...before }, i);
    expect(server.players.get(id)!.x).toBe(expected.x);
  });

  it("bots fight each other and score", () => {
    const server = new GameServer({ bots: 4, seed: 3 });
    for (let t = 0; t < 60 * 60; t++) server.step();
    const kills = [...server.players.values()].reduce((s, p) => s + p.score, 0);
    expect(kills).toBeGreaterThan(3);
  });
});
