// Browser entry. Two modes:
//   default            the real GameServer runs in this page behind a simulated network (works on GitHub Pages)
//   ?server=wss://...  connect to a real server (npm run server) and play with friends: &room=name

import { NetClient, type Controls } from "./client/netclient";
import { Renderer, palette, type View } from "./client/render";
import { SimLink, type Conditions } from "./net/link";
import { GameServer } from "./server/game-server";
import { RESPAWN_TICKS, TICK_RATE, aimToRadians, type Player } from "./shared/sim";

const TICK_MS = 1000 / TICK_RATE;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const params = new URLSearchParams(location.search);
const online = params.get("server");
const cond: Conditions = { rtt: 200, jitter: 20, loss: 0.02 };

let server: GameServer | null = null;
let client: NetClient;
let up: SimLink | null = null, down: SimLink | null = null;
let clock = performance.now();

if (online) {
  const url = new URL(online);
  url.searchParams.set("room", params.get("room") ?? "lobby");
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  client = new NetClient(() => {}, "You");
  ws.onopen = () => client.rebind((b) => { if (ws.readyState === WebSocket.OPEN) ws.send(b); });
  ws.onmessage = (e) => client.receive(e.data as ArrayBuffer, performance.now());
  ws.onclose = () => showOverlay("Disconnected from server");
  $("truthNote").textContent = "not visible when playing online";
  document.querySelectorAll<HTMLInputElement>(".net input").forEach((i) => (i.disabled = true));
  $("netNote").textContent = "· real network";
  $<HTMLInputElement>("tLag").disabled = true;
} else {
  server = new GameServer({ bots: 3, seed: (Math.random() * 1e6) | 0 });
  let id = -1;
  down = new SimLink((b) => client.receive(b, clock), cond);
  up = new SimLink((b) => server!.receive(id, b), cond);
  id = server.connect((b) => down!.send(b, clock), "You");
  client = new NetClient((b) => up!.send(b, clock), "You");
}

// ---------------------------------------------------------------- input
const keys = new Set<string>();
let mouse: { x: number; y: number } | null = null;
let firing = false, autopilot = matchMedia("(pointer: coarse)").matches;
const view = $<HTMLCanvasElement>("view");

addEventListener("keydown", (e) => {
  const k = e.key.toLowerCase();
  if (["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright", " ", "shift"].includes(k)) {
    if (document.activeElement === view || document.activeElement === document.body) e.preventDefault();
    keys.add(k);
    if (autopilot && k !== "shift") setAutopilot(false);
  }
});
addEventListener("keyup", (e) => keys.delete(e.key.toLowerCase()));
addEventListener("blur", () => { keys.clear(); firing = false; });
view.addEventListener("pointermove", (e) => {
  const r = view.getBoundingClientRect();
  mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
});
view.addEventListener("pointerleave", () => (mouse = null));
view.addEventListener("pointerdown", (e) => { view.focus(); if (e.button === 0) firing = true; });
addEventListener("pointerup", () => (firing = false));
view.addEventListener("contextmenu", (e) => e.preventDefault());

function setAutopilot(on: boolean) {
  autopilot = on;
  $("auto").textContent = `Autopilot: ${on ? "on" : "off"}`;
}
$("auto").addEventListener("click", () => setAutopilot(!autopilot));
setAutopilot(autopilot);

let autoT = 0;
function controls(me: Player | null, others: Player[]): Controls {
  if (autopilot && me) {
    // a little scripted driver for phones and screenshots: weave, dash, shoot the nearest player
    autoT++;
    const live = others.filter((p) => p.alive);
    const t = live.sort((a, b) => Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y))[0];
    const phase = Math.floor(autoT / 45) % 4;
    const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
    let [mx, my] = dirs[phase];
    if (Math.hypot(me.x, me.y) > 16) { mx = -Math.sign(me.x); my = -Math.sign(me.y); }
    return { mx, my, aim: t ? Math.atan2(t.y - me.y, t.x - me.x) : autoT / 20, fire: !!t && autoT % 4 === 0, dash: autoT % 130 === 0 };
  }
  const mx = (keys.has("d") || keys.has("arrowright") ? 1 : 0) - (keys.has("a") || keys.has("arrowleft") ? 1 : 0);
  const my = (keys.has("s") || keys.has("arrowdown") ? 1 : 0) - (keys.has("w") || keys.has("arrowup") ? 1 : 0);
  let aim = me ? aimToRadians(me.aim) : 0;
  if (me && mouse) {
    const w = rView.toWorld(mouse.x, mouse.y);
    aim = Math.atan2(w.y - me.y, w.x - me.x);
  }
  return { mx, my, aim, fire: firing || keys.has(" "), dash: keys.has("shift") };
}

// ---------------------------------------------------------------- settings UI
const bind = (id: string, fn: (on: boolean) => void) => {
  const el = $<HTMLInputElement>(id);
  el.addEventListener("change", () => fn(el.checked));
};
bind("tPred", (on) => { client.settings.prediction = on; $<HTMLInputElement>("tRec").disabled = !on; });
bind("tRec", (on) => (client.settings.reconciliation = on));
bind("tInt", (on) => (client.settings.interpolation = on));
bind("tLag", (on) => { if (server) server.lagCompensation = on; });
let showGhost = true;
bind("tGhost", (on) => (showGhost = on));

function syncSliders() {
  cond.rtt = +$<HTMLInputElement>("sRtt").value;
  cond.jitter = +$<HTMLInputElement>("sJit").value;
  cond.loss = +$<HTMLInputElement>("sLoss").value / 100;
  $("oRtt").textContent = `${cond.rtt} ms`;
  $("oJit").textContent = `${cond.jitter} ms`;
  $("oLoss").textContent = `${Math.round(cond.loss * 100)} %`;
  // interpolation buffer: two snapshot gaps, plus room for jitter
  client.interpDelay = 6 + Math.ceil(cond.jitter / TICK_MS);
}
for (const id of ["sRtt", "sJit", "sLoss"]) $(id).addEventListener("input", () => {
  syncSliders();
  document.querySelectorAll("#presets button").forEach((b) => b.classList.remove("on"));
});
$("presets").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (!b?.dataset.p || online) return;
  const [r, j, l] = b.dataset.p.split(",").map(Number);
  $<HTMLInputElement>("sRtt").value = String(r);
  $<HTMLInputElement>("sJit").value = String(j);
  $<HTMLInputElement>("sLoss").value = String(l);
  syncSliders();
  document.querySelectorAll("#presets button").forEach((x) => x.classList.toggle("on", x === b));
});
$("addBot").addEventListener("click", () => server && server.botCount < 7 && server.addBot());
$("rmBot").addEventListener("click", () => server?.removeBot());
if (online) { ($("addBot") as HTMLButtonElement).disabled = true; ($("rmBot") as HTMLButtonElement).disabled = true; }
syncSliders();

// ---------------------------------------------------------------- loop
const rView = new Renderer(view);
const truthCanvas = $<HTMLCanvasElement>("truth");
const rTruth = new Renderer(truthCanvas);
const resize = () => { rView.resize(); rTruth.resize(); };
addEventListener("resize", resize);
resize();
let pal = palette();

let acc = 0, lastFrame = performance.now();
let lastHitAt = -1e9, lastKillAt = -1e9;
const corrHistory: number[] = [];
let lastStats = { t: performance.now(), corr: 0, inB: 0, outB: 0, snaps: 0 };

function frame(now: number) {
  const dt = Math.min(250, now - lastFrame);
  lastFrame = now;
  acc += dt;
  while (acc >= TICK_MS) {
    clock += TICK_MS;
    up?.pump(clock);
    server?.step();
    down?.pump(clock);
    client.update(clock, controls(client.me, client.others(clock)));
    acc -= TICK_MS;
  }
  if (Math.abs(clock - now) > 500) clock = now; // tab was hidden; resync

  for (const h of client.hitMarkers.splice(0)) { lastHitAt = h.at; if (h.kill) lastKillAt = h.at; }
  const me = client.self(dt);
  const others = client.others(clock);
  client.fx = client.fx.filter((f) => clock - f.at < 260);
  const v: View = {
    players: me ? [...others, me] : others,
    meId: client.id,
    shots: client.fx.map((f) => ({ shot: f.shot, age: clock - f.at, mine: f.mine })),
    ghost: showGhost && client.latest ? client.latest.players.find((p) => p.id === client.id) ?? null : null,
    crosshair: mouse && !autopilot ? rView.toWorld(mouse.x, mouse.y) : null,
    names: client.names,
    hitFlash: clock - lastHitAt,
    killFlash: clock - lastKillAt,
    label: `render tick ${client.renderTick(clock).toFixed(1)} · interp ${client.interpDelay} ticks`,
  };
  rView.draw(v, pal);
  if (server) {
    rTruth.draw({
      players: [...server.players.values()], meId: client.id, names: client.names,
      shots: server.recentShots.map((s) => ({ shot: s, age: (server!.tick - s.tick) * TICK_MS, mine: s.shooter === client.id })),
      label: `server tick ${server.tick}`,
    }, pal);
  }
  if (me && !me.alive) {
    const secs = client.latest?.players.find((p) => p.id === client.id)?.respawn ?? RESPAWN_TICKS;
    showOverlay(`倒された — respawning in ${Math.max(0, secs / TICK_RATE).toFixed(1)}s`);
  } else hideOverlay();
  stats(now);
  requestAnimationFrame(frame);
}

function stats(now: number) {
  if (now - lastStats.t < 1000) return;
  const s = client.stats, secs = (now - lastStats.t) / 1000;
  const corr = (s.corrections - lastStats.corr) / secs;
  const kb = (b: number) => b >= 1000 ? `${(b / 1000).toFixed(1)} KB/s` : `${Math.round(b)} B/s`;
  $("stRtt").textContent = s.rtt ? `${Math.round(s.rtt)} ms` : "—";
  $("pingPill").textContent = `ping ${online ? Math.round(s.rtt) : cond.rtt} ms`;
  $("stCorr").textContent = corr.toFixed(1);
  $("stCorrBox").classList.toggle("warn", corr > 0.5);
  $("stDown").textContent = kb((s.bytesIn - lastStats.inB) / secs);
  $("stUp").textContent = kb((s.bytesOut - lastStats.outB) / secs);
  $("stPend").textContent = String(s.pending);
  $("stSnap").textContent = ((s.snapshots - lastStats.snaps) / secs).toFixed(0);
  lastStats = { t: now, corr: s.corrections, inB: s.bytesIn, outB: s.bytesOut, snaps: s.snapshots };
  corrHistory.push(corr);
  if (corrHistory.length > 30) corrHistory.shift();
  spark();
  board();
}

function spark() {
  const c = $<HTMLCanvasElement>("spark");
  const r = c.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1);
  c.width = r.width * dpr; c.height = r.height * dpr;
  const g = c.getContext("2d")!;
  g.scale(dpr, dpr);
  const max = Math.max(5, ...corrHistory);
  g.strokeStyle = pal.grid; g.beginPath(); g.moveTo(0, r.height - 1); g.lineTo(r.width, r.height - 1); g.stroke();
  g.strokeStyle = pal.hit; g.lineWidth = 2; g.beginPath();
  corrHistory.forEach((v, i) => {
    const x = (i / 29) * r.width, y = r.height - 2 - (v / max) * (r.height - 6);
    i ? g.lineTo(x, y) : g.moveTo(x, y);
  });
  g.stroke();
  g.fillStyle = pal.soft; g.font = `11px "IBM Plex Mono", monospace`; g.fillText("corrections / s, last 30 s", 2, 11);
}

function board() {
  const rows = (client.latest?.players ?? []).slice().sort((a, b) => b.score - a.score || a.deaths - b.deaths);
  $("board").innerHTML = rows.map((p) => {
    const name = (client.names.get(p.id) ?? `#${p.id}`).replace(/[<>&"]/g, "");
    return `<tr class="${p.id === client.id ? "me" : ""}"><td>${name}${p.bot ? " · bot" : ""}</td><td>${p.score}</td><td>${p.deaths}</td></tr>`;
  }).join("") || `<tr><td>connecting…</td><td></td><td></td></tr>`;
}

function showOverlay(t: string) { const o = $("overlay"); o.textContent = t; o.hidden = false; }
function hideOverlay() { $("overlay").hidden = true; }

matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => (pal = palette()));
requestAnimationFrame(frame);
