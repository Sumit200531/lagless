// Real multiplayer: the same GameServer behind WebSockets.
//
//   npm run server                    (PORT=8080 by default)
//   open the game with  ?server=ws://localhost:8080&room=friends
//
// Each room is its own match, topped up with bots so there is always someone to fight.

import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { WebSocketServer, type WebSocket } from "ws";
import { DT } from "../shared/sim";
import { GameServer } from "./game-server";

const PORT = Number(process.env.PORT ?? 8080);
const ROOM_SIZE = 4;
const rooms = new Map<string, GameServer>();

const http = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  const list = [...rooms].map(([name, g]) => ({ name, humans: g.humanCount, bots: g.botCount }));
  res.end(JSON.stringify({ ok: true, rooms: list }));
});

const wss = new WebSocketServer({ server: http, maxPayload: 1024 });

wss.on("connection", (ws: WebSocket, req) => {
  const url = new URL(req.url ?? "/", "http://x");
  const roomName = (url.searchParams.get("room") ?? "lobby").slice(0, 32);
  let game = rooms.get(roomName);
  if (!game) {
    game = new GameServer({ seed: Date.now() & 0xffff, bots: ROOM_SIZE - 1 });
    rooms.set(roomName, game);
  }
  if (game.humanCount >= 12) { ws.close(1013, "room full"); return; }
  const id = game.connect((buf) => { if (ws.readyState === ws.OPEN) ws.send(buf); });
  if (game.botCount > 0 && game.humanCount + game.botCount > ROOM_SIZE) game.removeBot();

  ws.binaryType = "arraybuffer";
  ws.on("message", (data) => {
    if (data instanceof ArrayBuffer) game!.receive(id, data);
  });
  ws.on("close", () => {
    game!.disconnect(id);
    if (game!.humanCount === 0) rooms.delete(roomName);
    else if (game!.humanCount + game!.botCount < ROOM_SIZE) game!.addBot();
  });
});

// fixed 60 Hz simulation with catch-up, independent of timer drift
let last = performance.now(), acc = 0;
setInterval(() => {
  const now = performance.now();
  acc = Math.min(acc + (now - last) / 1000, 0.25);
  last = now;
  while (acc >= DT) {
    for (const g of rooms.values()) g.step();
    acc -= DT;
  }
}, 4);

http.listen(PORT, () => console.log(`lagless server on :${PORT}`));
