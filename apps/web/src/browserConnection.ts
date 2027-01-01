import type {
  ClientMessage,
  ServerEvent,
} from "@rb/protocol";
import { ApiError, apiRequest } from "./api";
import { StreamPlayer, type PlaybackState } from "./media/streamPlayer";

export type ConnectionStatus = "connecting" | "reconnecting" | "connected" | "error";

export interface JpegStats {
  framesReceived: number;
  bytesReceived: number;
  lastFrameAt: number | null;
  rttMs: number | null;
}

export interface ConnectionCallbacks {
  onEvent: (event: ServerEvent) => void;
  onFrame: (data: ArrayBuffer) => void;
  onPlayback: (state: PlaybackState) => void;
  onStatus: (status: ConnectionStatus, message: string | null) => void;
  onAuthExpired: () => void;
  onAuthRefresh: () => void;
}

interface PendingCopy {
  resolve: (text: string | null) => void;
  timer: number;
}

function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function websocketUrl(): string {
  const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${window.location.host}/ws`;
}

/**
 * Owns one WebSocket to the application. Tickets are requested with the
 * session cookie + CSRF token and sent as the first WebSocket message, never
 * in a URL, so access logs do not receive credentials.
 */
export class BrowserConnection {
  readonly player: StreamPlayer;
  private ws: WebSocket | null = null;
  private generation = 0;
  private running = false;
  private ready = false;
  private attempt = 0;
  private reconnectTimer: number | null = null;
  private connectTimer: number | null = null;
  private pendingCopies = new Map<string, PendingCopy>();
  private framesReceived = 0;
  private frameBytesReceived = 0;
  private lastFrameAt: number | null = null;
  private pingTimes = new Map<number, number>();
  private lastRttMs: number | null = null;
  private pingNonce = 0;
  private hidden = false;
  private viewport: Extract<ClientMessage, { type: "resize" }> | null = null;
  private readonly onVisibilityChange = (): void => {
    const hidden = document.hidden;
    if (!this.ready || hidden === this.hidden) return;
    if (!this.send({ type: "visibility", hidden })) return;
    this.hidden = hidden;
    if (hidden) this.player.suspend();
    else this.player.resume();
  };
  private readonly onOnline = (): void => {
    if (this.ready) this.player.online();
    else if (this.reconnectTimer !== null) this.reconnectNow();
  };

  constructor(
    private readonly callbacks: ConnectionCallbacks,
    private readonly options: { video: HTMLVideoElement; preparationSlotId?: string },
  ) {
    this.player = new StreamPlayer(options.video, (message) => this.send(message), callbacks.onPlayback);
  }

  get isReady(): boolean {
    return this.ready;
  }

  getJpegStats(): JpegStats {
    return {
      framesReceived: this.framesReceived,
      bytesReceived: this.frameBytesReceived,
      lastFrameAt: this.lastFrameAt,
      rttMs: this.lastRttMs,
    };
  }

  ping(): void {
    if (!this.ready) return;
    if (this.pingTimes.size > 10) this.pingTimes.clear();
    this.pingNonce += 1;
    const nonce = this.pingNonce;
    if (this.send({ type: "ping", nonce })) {
      this.pingTimes.set(nonce, performance.now());
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.attempt = 0;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    window.addEventListener("online", this.onOnline);
    void this.connect();
  }

  stop(): void {
    this.generation++;
    this.player.reset();
    this.running = false;
    this.ready = false;
    this.pingTimes.clear();
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    window.removeEventListener("online", this.onOnline);
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000, "client_closed");
      } catch {
        // ignore
      }
    }
    this.resolvePendingCopies(null);
  }

  reconnectNow(): void {
    if (!this.running) {
      this.start();
      return;
    }
    this.ready = false;
    this.pingTimes.clear();
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000, "manual_reconnect");
      } catch {
        // ignore
      }
    }
    this.resolvePendingCopies(null);
    void this.connect();
  }

  send(message: ClientMessage): boolean {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (message.type === "resize" && this.viewport?.width === message.width &&
        this.viewport.height === message.height) return true;
    try {
      this.ws.send(JSON.stringify(message));
      if (message.type === "resize") this.viewport = message;
      return true;
    } catch {
      return false;
    }
  }

  requestCopy(action: "copy" | "cut"): Promise<string | null> {
    if (!this.ready) return Promise.resolve(null);
    const requestId = newRequestId();
    return new Promise<string | null>((resolve) => {
      const timer = window.setTimeout(() => {
        this.pendingCopies.delete(requestId);
        resolve(null);
      }, 6000);
      this.pendingCopies.set(requestId, { resolve, timer });
      const sent = this.send({ type: action === "copy" ? "clipboard.copy" : "clipboard.cut", requestId });
      if (!sent) {
        window.clearTimeout(timer);
        this.pendingCopies.delete(requestId);
        resolve(null);
      }
    });
  }

  private setStatus(status: ConnectionStatus, message: string | null = null): void {
    if (status !== "connected") {
      this.player.reset();
      // The agent starts visible. Only an initially hidden page needs a command.
      this.hidden = false;
      this.viewport = null;
      this.framesReceived = 0;
      this.frameBytesReceived = 0;
      this.lastFrameAt = null;
      this.lastRttMs = null;
    }
    this.callbacks.onStatus(status, message);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    const generation = ++this.generation;
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");
    let ticket: string;
    try {
      const response = await apiRequest<{ ticket: string }>("/api/workspace/ws-ticket", {
        method: "POST",
        ...(this.options.preparationSlotId
          ? { body: { preparationSlotId: this.options.preparationSlotId } }
          : {}),
      });
      ticket = response.ticket;
    } catch (error) {
      if (!this.running || this.generation !== generation) return;
      if (error instanceof ApiError) {
        if (error.status === 401) {
          this.running = false;
          this.callbacks.onAuthExpired();
          return;
        }
        if (error.status === 403) {
          this.running = false;
          this.setStatus("error", error.message);
          this.callbacks.onAuthRefresh();
          return;
        }
        if (error.status === 503) {
          this.setStatus("reconnecting", error.message);
          this.scheduleReconnect(10_000);
          return;
        }
      }
      this.setStatus("error", error instanceof Error ? error.message : "Не удалось подключиться");
      this.scheduleReconnect(5_000);
      return;
    }
    if (!this.running || this.generation !== generation) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(websocketUrl());
      ws.binaryType = "arraybuffer";
    } catch {
      this.scheduleReconnect(3_000);
      return;
    }
    this.ws = ws;
    this.connectTimer = window.setTimeout(() => {
      if (this.ws === ws && !this.ready) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    }, 60_000);

    ws.onopen = () => {
      if (this.ws !== ws) return;
      try {
        ws.send(JSON.stringify({ type: "auth", ticket }));
      } catch {
        ws.close();
      }
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      if (typeof event.data === "string") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object") return;
        const message = parsed as ServerEvent;
        if (typeof message.type !== "string") return;
        if (message.type.startsWith("rtc.")) {
          if (this.ready) this.player.handle(message);
          return;
        }
        if (message.type === "ready") {
          this.ready = true;
          this.attempt = 0;
          if (this.connectTimer !== null) {
            window.clearTimeout(this.connectTimer);
            this.connectTimer = null;
          }
          this.setStatus("connected");
          this.onVisibilityChange();
        }
        if (message.type === "clipboardResult") {
          const pending = this.pendingCopies.get(message.requestId);
          if (pending) {
            window.clearTimeout(pending.timer);
            this.pendingCopies.delete(message.requestId);
            pending.resolve(message.text);
          }
          return;
        }
        if (message.type === "pong") {
          const sentAt = this.pingTimes.get(message.nonce);
          if (sentAt !== undefined) {
            this.lastRttMs = performance.now() - sentAt;
            this.pingTimes.delete(message.nonce);
          }
        }
        this.callbacks.onEvent(message);
        return;
      }
      if (this.ready && !document.hidden && this.player.acceptsJpeg && event.data instanceof ArrayBuffer) {
        this.framesReceived += 1;
        this.frameBytesReceived += event.data.byteLength;
        this.lastFrameAt = performance.now();
        this.callbacks.onFrame(event.data);
      }
    };
    ws.onerror = () => {
      // onclose handles retry and status changes.
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.ready = false;
      this.pingTimes.clear();
      if (this.connectTimer !== null) {
        window.clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this.resolvePendingCopies(null);
      if (!this.running) return;
      this.handleClose(event.code);
    };
  }

  private handleClose(code: number): void {
    if (code === 4001) {
      this.setStatus("error", "Рабочее пространство открыто в другом окне. Нажмите «Переподключиться», чтобы продолжить здесь.");
      return;
    }
    if (code === 4002 || code === 4003 || code === 4004) {
      this.running = false;
      this.setStatus("error", "Сеанс завершён. Войдите снова.");
      try {
        window.sessionStorage.setItem(
          "rb:loginNotice",
          "Доступ завершён или сессия отозвана. Войдите снова или получите новую персональную ссылку в Telegram-боте.",
        );
      } catch {
        // Storage can be unavailable in strict privacy modes.
      }
      this.callbacks.onAuthExpired();
      return;
    }
    if (code === 4005) {
      this.setStatus("error", "Нет свободных рабочих мест. Попробуйте позже.");
      return;
    }
    if (code === 4007) {
      this.running = false;
      this.setStatus("error", "Подготовка рабочего места завершена.");
      return;
    }
    const attempt = this.attempt + 1;
    this.attempt = Math.min(attempt, 6);
    const delay = Math.min(15_000, 1_000 * 2 ** (this.attempt - 1));
    this.setStatus("reconnecting");
    this.scheduleReconnect(delay);
  }

  private scheduleReconnect(delay: number): void {
    if (!this.running) return;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    const generation = this.generation;
    this.reconnectTimer = window.setTimeout(() => {
      if (this.generation !== generation) return;
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private resolvePendingCopies(value: string | null): void {
    for (const pending of this.pendingCopies.values()) {
      window.clearTimeout(pending.timer);
      pending.resolve(value);
    }
    this.pendingCopies.clear();
  }
}
