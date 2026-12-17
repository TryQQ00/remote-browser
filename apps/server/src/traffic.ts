import type { Store } from "./store.js";

/**
 * Buffers traffic counters in memory and persists them at a low frequency.
 * The figures are an application-level estimate (WebSocket payloads and file
 * transfers handled by the app); they are not a replacement for vnstat.
 */
export class TrafficCounter {
  private pendingOut = 0;
  private pendingIn = 0;
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly store: Store) {
    this.timer = setInterval(() => this.flush(), 10_000);
    this.timer.unref();
  }

  addOut(bytes: number): void {
    if (Number.isFinite(bytes) && bytes > 0) this.pendingOut += bytes;
  }

  addIn(bytes: number): void {
    if (Number.isFinite(bytes) && bytes > 0) this.pendingIn += bytes;
  }

  flush(): void {
    const out = this.pendingOut;
    const incoming = this.pendingIn;
    if (out === 0 && incoming === 0) return;
    this.pendingOut = 0;
    this.pendingIn = 0;
    const day = new Date().toISOString().slice(0, 10);
    try {
      if (out > 0) this.store.addTraffic(day, "out", out);
      if (incoming > 0) this.store.addTraffic(day, "in", incoming);
    } catch {
      this.pendingOut += out;
      this.pendingIn += incoming;
    }
  }

  snapshot(monthPrefix: string): { monthOut: number; monthIn: number; pendingOut: number; pendingIn: number } {
    const month = this.store.getTrafficForMonth(monthPrefix);
    return {
      monthOut: month.bytes_out + this.pendingOut,
      monthIn: month.bytes_in + this.pendingIn,
      pendingOut: this.pendingOut,
      pendingIn: this.pendingIn,
    };
  }

  close(): void {
    clearInterval(this.timer);
    this.flush();
  }
}
