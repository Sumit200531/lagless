# LAGLESS ラグなし

**A multiplayer arena that feels instant at 250 ms ping.**
Client-side prediction, server reconciliation, entity interpolation and lag compensation, the netcode ideas behind games like Counter-Strike and Valorant, built from scratch in TypeScript. Every technique has an on/off switch, so you can *feel* what it does.

**▶ Play: https://sumit200531.github.io/lagless/** (desktop: WASD, mouse, click, Shift · phone: autopilot)

![LAGLESS: your screen on the left, the authoritative server on the right](media/screenshot.png)

The demo needs no backend. The page runs the real server code and connects to it through a simulated network whose ping, jitter and packet loss you control. For real multiplayer, the same server runs in Node behind WebSockets (see [Play with friends](#play-with-friends)).

## The problem

In a fair online game the **server is the only source of truth**. Clients send key presses, never positions, or cheating would be trivial. But then every action waits a full round trip: press W at 200 ms ping and nothing happens for 200 ms. LAGLESS hides that delay without giving up server authority.

| Technique | Without it | What LAGLESS does |
|---|---|---|
| **Client prediction** | Your own character responds a round trip late | Runs your input through the same deterministic simulation as the server, immediately |
| **Server reconciliation** | Prediction fights the server: you're drawn behind and jerk on every turn | Each snapshot says the last input the server processed; the client resets to that state and replays the rest |
| **Interpolation** | Other players teleport 20 times a second | Draws them 100 ms in the past, blending between two snapshots |
| **Lag compensation** | At high ping you must aim ahead of moving targets | Every input says which moment you were looking at; the server rewinds other players to that moment to judge the shot |

## Measured, not claimed

`npm test` runs these against the real client and server through a simulated network with a virtual clock:

| Test | Result |
|---|---|
| 900 ticks of moving, dashing and shooting at **200 ms ping + 40 ms jitter** | client ends exactly where the server says, with **0 corrections** |
| Same at **10% packet loss** | converges exactly (inputs are sent 4× redundantly) |
| Time from key press to movement on screen, 240 ms ping | **1 tick** with prediction vs **17 ticks (283 ms)** without |
| Prediction without reconciliation | drawn over a metre from where you really are; with reconciliation, 0 corrections |
| Shooting what you see at a strafing target, **300 ms ping** | **55/55 hits** with lag compensation vs **3/55** without |
| Duplicate packets | an input is never applied twice |
| Malicious input (movement vector of 100) | clamped to 1, so no speed hack |

Zero corrections is possible because the simulation is fully deterministic. Client and server share `src/shared/sim.ts`, and all state is rounded to float32 every tick, which is exactly what the wire carries. If the server kept float64 internally, every replay would drift a little and you'd see constant micro-corrections.

## Architecture

```
src/
  shared/sim.ts         the game rules: movement, dash, collisions, hitscan. Pure and deterministic.
  shared/protocol.ts    binary wire format (DataView), ~5-10x smaller than JSON
  server/game-server.ts authoritative 60 Hz server: input queues, lag-compensation history, snapshots
  server/bot.ts         bots that send ordinary inputs (with a human-like reaction delay)
  server/node.ts        WebSocket rooms for real multiplayer
  client/netclient.ts   prediction, reconciliation, interpolation, stats
  client/render.ts      Canvas 2D renderer (your screen + server truth)
  net/link.ts           simulated UDP-like link: latency, jitter (so reordering), loss
  main.ts               browser wiring, controls, UI
tests/netcode.test.ts   12 tests, ~1 s
```

The server has no idea what a socket is. A connection is just a `send(buf)` function, which is why the identical class runs in Node, in the browser demo, and in the tests.

**Timing.** The simulation runs at 60 Hz and snapshots go out at 20 Hz. Other players are drawn 6 ticks in the past, plus enough extra to cover jitter.

**Bandwidth.** About 3.6 KB/s down and 4.9 KB/s up per player with four players, including 28 bytes of UDP/IP header per packet.
- A snapshot is 10 bytes + 33 per player + 22 per shot.
- An input is 13 bytes and is resent in the next 3 packets, so a lost packet costs nothing.

**Anti-abuse.**
- The server applies at most 3 queued inputs per tick, which stops speed hacks.
- Lag compensation rewinds at most 600 ms.
- Movement vectors are clamped, and the client never sends positions.

## Run it

```bash
npm install
npm run dev        # the demo at http://localhost:5173
npm test           # 12 netcode tests
npm run build      # static site into docs/ (served by GitHub Pages)
```

### Play with friends

```bash
npm run server                     # WebSocket server on :8080 (PORT to change)
# then open:  http://localhost:5173/?server=ws://localhost:8080&room=friends
```

Each room is topped up with bots to 4 players. To host it publicly, deploy the included `Dockerfile` to any Node host that supports WebSockets (Render, Railway, Fly.io), then share `https://sumit200531.github.io/lagless/?server=wss://your-host&room=friends`.

## Limitations, honestly

- **WebSockets run over TCP**, so a lost packet stalls everything behind it (head-of-line blocking). The simulated link behaves like UDP. A production game would use WebRTC data channels or WebTransport, where the redundant inputs and out-of-order handling here really pay off.
- **No delta compression.** Snapshots send every player's full state. Sending only changes against the last acknowledged snapshot would cut download by roughly half or more.
- **Inputs go out every tick (60 Hz).** Batching two ticks per packet would halve upload at the cost of 16 ms.
- **Clients choose their own render time** for lag compensation. It is capped, but a cheater could still claim up to 600 ms of rewind.
- **Players pass through each other.** Player-player collisions are hard to predict, because you don't know where others really are. Many shooters skip them for the same reason.

## Next

- Delta-compressed snapshots and interest management (only send nearby players)
- WebTransport or WebRTC transport
- Rollback netcode for melee, fighting-game style, as a comparison mode

## References

- Gabriel Gambetta, *Fast-Paced Multiplayer* (client prediction, reconciliation, interpolation, lag compensation)
- Valve Developer Community, *Source Multiplayer Networking* and *Lag Compensation*
- Glenn Fiedler, *Networked Physics* and *Snapshot Compression*

## License

MIT
