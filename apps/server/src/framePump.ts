export interface FrameSender {
  isOpen(): boolean;
  bufferedAmount(): number;
  send(frame: Buffer): void;
}

export interface FramePumpOptions {
  /** Target amount of queued video we are willing to tolerate in the socket. */
  targetQueueMs?: number;
  minBudgetBytes?: number;
  retryMs?: number;
  rateWindowMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
}

export interface FramePumpStats {
  received: number;
  sent: number;
  coalesced: number;
  dropped: number;
  bytesReceived: number;
  bytesSent: number;
  lastFrameBytes: number;
  lastSentAt: number | null;
  bufferedBytes: number;
  pendingFrames: number;
  pendingMs: number;
}

/**
 * Latest-frame-wins for a WebSocket carrying independent JPEG frames.
 *
 * A frame already handed to the kernel cannot be recalled. This pump therefore
 * keeps at most one unsent frame and only hands a frame to the socket when the
 * socket's own send buffer is below a budget derived from the observed frame
 * size and send rate. If the socket is congested, a newer frame replaces the
 * pending one instead of building a queue. A retry timer guarantees that the
 * newest frame is sent once the socket has drained.
 */
export class LatestFramePump {
  private pending: Buffer | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly samples: Array<{ at: number; bytes: number }> = [];
  private readonly targetQueueMs: number;
  private readonly minBudgetBytes: number;
  private readonly retryMs: number;
  private readonly rateWindowMs: number;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  private readonly clearTimer: (timer: NodeJS.Timeout) => void;
  private enqueuedAt = 0;
  private readonly stats: FramePumpStats = {
    received: 0,
    sent: 0,
    coalesced: 0,
    dropped: 0,
    bytesReceived: 0,
    bytesSent: 0,
    lastFrameBytes: 0,
    lastSentAt: null,
    bufferedBytes: 0,
    pendingFrames: 0,
    pendingMs: 0,
  };

  constructor(
    private readonly sender: FrameSender,
    options: FramePumpOptions = {},
  ) {
    this.targetQueueMs = options.targetQueueMs ?? 80;
    this.minBudgetBytes = options.minBudgetBytes ?? 64 * 1024;
    this.retryMs = options.retryMs ?? 10;
    this.rateWindowMs = options.rateWindowMs ?? 1000;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  push(frame: Buffer): void {
    this.stats.received += 1;
    this.stats.bytesReceived += frame.length;
    if (!this.sender.isOpen()) {
      this.stats.dropped += 1;
      return;
    }
    if (this.pending) {
      this.enqueuedAt = this.now();
      this.pending = frame;
      this.stats.coalesced += 1;
      this.schedule();
      return;
    }
    if (this.shouldQueue(frame)) {
      this.enqueuedAt = this.now();
      this.pending = frame;
      this.schedule();
      return;
    }
    this.send(frame);
  }

  close(): void {
    if (this.timer) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.pending) {
      this.pending = null;
      this.stats.dropped += 1;
    }
  }

  getStats(): FramePumpStats {
    return {
      ...this.stats, bufferedBytes: this.sender.bufferedAmount(),
      pendingFrames: this.pending ? 1 : 0,
      pendingMs: this.pending ? Math.max(0, this.now() - this.enqueuedAt) : 0,
    };
  }

  private budgetFor(frameBytes: number): number {
    const now = this.now();
    while (this.samples.length > 0 && now - (this.samples[0]?.at ?? now) > this.rateWindowMs) {
      this.samples.shift();
    }
    let rate = 0;
    if (this.samples.length >= 2) {
      const first = this.samples[0];
      const last = this.samples[this.samples.length - 1];
      if (first && last && last.at > first.at) {
        const bytes = this.samples.reduce((total, sample) => total + sample.bytes, 0);
        rate = (bytes * 1000) / (last.at - first.at);
      }
    }
    return Math.max(
      this.minBudgetBytes,
      frameBytes * 2,
      rate > 0 ? (rate * this.targetQueueMs) / 1000 : 0,
    );
  }

  private shouldQueue(frame: Buffer): boolean {
    const buffered = this.sender.bufferedAmount();
    if (buffered <= 0) return false;
    return buffered > this.budgetFor(frame.length);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.flush();
    }, this.retryMs);
  }

  private flush(): void {
    const frame = this.pending;
    if (!frame) return;
    if (!this.sender.isOpen()) {
      this.pending = null;
      this.stats.dropped += 1;
      return;
    }
    if (this.shouldQueue(frame)) {
      this.schedule();
      return;
    }
    this.pending = null;
    this.send(frame);
  }

  private send(frame: Buffer): void {
    try {
      this.sender.send(frame);
    } catch {
      this.stats.dropped += 1;
      return;
    }
    const now = this.now();
    this.stats.sent += 1;
    this.stats.bytesSent += frame.length;
    this.stats.lastFrameBytes = frame.length;
    this.stats.lastSentAt = now;
    this.samples.push({ at: now, bytes: frame.length });
    while (this.samples.length > 0 && now - (this.samples[0]?.at ?? now) > this.rateWindowMs) {
      this.samples.shift();
    }
  }
}
