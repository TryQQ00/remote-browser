export interface FrameSender {
  isOpen(): boolean;
  bufferedAmount(): number;
  send(frame: Buffer): void;
}

export interface FramePumpOptions {
  targetQueueMs?: number;
  minBudgetBytes?: number;
  retryMs?: number;
  rateWindowMs?: number;
  /**
   * Optional capture rate limit. A frame that arrives inside the interval is
   * coalesced, but is not flushed at the interval boundary: that would raise
   * the sustained capture rate and starve input/rendering on a CPU-quota-bound
   * container. Instead the newest skipped frame is a trailing candidate only
   * after the stream has been quiet for `quietMs`, which preserves the last
   * paint of a static page without making continuous animation more expensive.
   * A function lets the caller follow live preset changes.
   */
  minIntervalMs?: number | (() => number);
  /** Quiet window for a trailing candidate after rate-limit coalescing. */
  quietMs?: number;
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
}

/** Latest-frame-wins for the agent's JPEG WebSocket stream. */
export class LatestFramePump {
  private pending: Buffer | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly samples: Array<{ at: number; bytes: number }> = [];
  private readonly targetQueueMs: number;
  private readonly minBudgetBytes: number;
  private readonly retryMs: number;
  private readonly rateWindowMs: number;
  private readonly minIntervalMs: number | (() => number);
  private readonly quietMs: number;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  private readonly clearTimer: (timer: NodeJS.Timeout) => void;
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
  };
  private timerDueAt: number | null = null;

  constructor(
    private readonly sender: FrameSender,
    options: FramePumpOptions = {},
  ) {
    this.targetQueueMs = options.targetQueueMs ?? 80;
    this.minBudgetBytes = options.minBudgetBytes ?? 64 * 1024;
    this.retryMs = options.retryMs ?? 10;
    this.rateWindowMs = options.rateWindowMs ?? 1000;
    this.minIntervalMs = options.minIntervalMs ?? 0;
    this.quietMs = options.quietMs ?? 200;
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
      this.pending = frame;
      this.stats.coalesced += 1;
      const rateWait = this.rateWaitMs();
      if (this.shouldQueue(frame)) {
        this.scheduleRetry();
        return;
      }
      if (rateWait <= 0) {
        this.cancelTimer();
        this.pending = null;
        this.send(frame);
        return;
      }
      this.scheduleQuiet();
      return;
    }
    const rateWait = this.rateWaitMs();
    if (rateWait > 0) {
      this.pending = frame;
      this.scheduleQuiet();
      return;
    }
    if (this.shouldQueue(frame)) {
      this.pending = frame;
      this.scheduleRetry();
      return;
    }
    this.send(frame);
  }

  /** Discard an unsent trailing frame, for example when the tab is hidden. */
  clearPending(): void {
    this.cancelTimer();
    if (this.pending) {
      this.pending = null;
      this.stats.dropped += 1;
    }
  }

  close(): void {
    this.clearPending();
  }

  getStats(): FramePumpStats {
    return { ...this.stats, bufferedBytes: this.sender.bufferedAmount() };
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

  private intervalMs(): number {
    const value = typeof this.minIntervalMs === "function" ? this.minIntervalMs() : this.minIntervalMs;
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  }

  private rateWaitMs(): number {
    const interval = this.intervalMs();
    if (interval <= 0 || this.stats.lastSentAt === null) return 0;
    return Math.max(0, this.stats.lastSentAt + interval - this.now());
  }

  private scheduleQuiet(): void {
    this.cancelTimer();
    const delay = Math.max(this.quietMs, this.intervalMs() + 50);
    this.setTimerAt(delay);
  }

  private scheduleRetry(): void {
    this.cancelTimer();
    this.setTimerAt(this.retryMs);
  }

  private setTimerAt(delayMs: number): void {
    const delay = Math.max(0, delayMs);
    this.timerDueAt = this.now() + delay;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.timerDueAt = null;
      this.flush();
    }, delay);
  }

  private cancelTimer(): void {
    if (this.timer) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    this.timerDueAt = null;
  }

  private flush(): void {
    const frame = this.pending;
    if (!frame) return;
    if (!this.sender.isOpen()) {
      this.pending = null;
      this.stats.dropped += 1;
      return;
    }
    const rateWait = this.rateWaitMs();
    if (rateWait > 0) {
      this.scheduleQuiet();
      return;
    }
    if (this.shouldQueue(frame)) {
      this.scheduleRetry();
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
