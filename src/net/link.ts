// A fake network you can control: latency, jitter and packet loss, like a UDP or WebRTC
// data channel. With jitter, packets can arrive out of order, so the client and server
// must cope with that too.
//
// The browser demo uses it so the whole game, server included, runs on GitHub Pages with
// no backend. The tests use it with a virtual clock to check the netcode deterministically.

export interface Conditions {
  rtt: number;    // round trip in ms (each direction gets half)
  jitter: number; // extra random delay per packet, 0..jitter ms
  loss: number;   // probability a packet is dropped, 0..1
}

export class SimLink {
  private queue: { at: number; buf: ArrayBuffer }[] = [];
  bytes = 0;
  packets = 0;
  dropped = 0;

  constructor(
    private deliver: (buf: ArrayBuffer) => void,
    private cond: Conditions,
    private rand: () => number = Math.random,
  ) {}

  send(buf: ArrayBuffer, now: number): void {
    this.bytes += buf.byteLength + 28; // + UDP/IP header, so the bandwidth numbers are honest
    this.packets++;
    if (this.rand() < this.cond.loss) { this.dropped++; return; }
    this.queue.push({ at: now + this.cond.rtt / 2 + this.rand() * this.cond.jitter, buf });
  }

  pump(now: number): void {
    if (!this.queue.length) return;
    this.queue.sort((a, b) => a.at - b.at);
    while (this.queue.length && this.queue[0].at <= now) this.deliver(this.queue.shift()!.buf);
  }

  get inFlight(): number { return this.queue.length; }
}
