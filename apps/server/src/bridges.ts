import { createHmac, randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import WebSocket, { type RawData } from "ws";
import {
  agentEventSchema,
  BINARY_FRAME_JPEG,
  clientMessageSchema,
  type AgentCommand,
  type AgentEvent,
  type ClientMessage,
  type FileInfo,
  WS_CLOSE_INTERNAL_ERROR,
  WS_CLOSE_REPLACED,
  WS_CLOSE_SESSION_REVOKED,
} from "@rb/protocol";
import type { AppConfig, SlotConfig } from "./config.js";
import type { AgentClient } from "./agents.js";
import type { AuthContext, Store, WorkspaceRecord } from "./store.js";
import type { FileService } from "./files.js";
import type { TrafficCounter } from "./traffic.js";
import type { ErrorReporter } from "./errorReporter.js";
import type { EnsuredWorkspace } from "./workspaces.js";
import { deriveAgentInternalSecret } from "./agentSecrets.js";
import { LatestFramePump, type FramePumpStats } from "./framePump.js";
import { WorkspaceCapacity } from "./capacity.js";
import { MediaPort, mediaConfig, mediaSettings } from "./media.js";

type MediaStats = Extract<AgentEvent, { type: "rtc.stats" }> & ReturnType<MediaPort["sample"]>;
interface Bridge {
  generation: number;
  mediaStats: MediaStats | null;
  mediaStatsAt: number | null;
  retryTimer: NodeJS.Timeout | null;
  retries: number[];
  failures: Record<string, number>;
  retryable: boolean;
  id: string;
  userId: string;
  username: string;
  displayName: string;
  authSessionId: string;
  workspace: WorkspaceRecord;
  slot: SlotConfig;
  clientSocket: WebSocket;
  agentSocket: WebSocket | null;
  agentReady: boolean;
  pending: AgentCommand[];
  connectedAt: number;
  lastActivityAt: number;
  remoteAddress: string;
  closed: boolean;
  errorQueued: boolean;
  framePump: LatestFramePump | null;
  pendingMove: AgentCommand | null;
  moveTimer: NodeJS.Timeout | null;
  auditClosed: boolean;
  heartbeat: NodeJS.Timeout | null;
  media: MediaPort | null;
  credentialsTimer: NodeJS.Timeout | null;
  admin: boolean;
  signals: number;
  signalWindow: number;
}

export interface ConnectionInfo {
  id: string;
  userId: string;
  username: string;
  displayName: string;
  authSessionId: string;
  workspaceId: string;
  slotId: string;
  connectedAt: number;
  lastActivityAt: number;
  remoteAddress: string;
  agentReady: boolean;
  frameStats: FramePumpStats | null;
  mediaStats: MediaStats | null;
  mediaStatsAt: number | null;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function isOpen(socket: WebSocket | null): boolean {
  return socket?.readyState === WebSocket.OPEN;
}

function isMoveCommand(command: AgentCommand): boolean {
  return (
    (command.type === "mouse" || command.type === "touch") && command.action === "move"
  );
}

export class ConnectionManager {
  readonly capacity: WorkspaceCapacity;
  private readonly bridges = new Map<string, Bridge>();
  private readonly lastPersistedActivity = new Map<string, number>();
  private readonly lastPersistedWorkspace = new Map<string, number>();

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly agents: AgentClient,
    private readonly files: FileService,
    private readonly traffic: TrafficCounter,
    private readonly errors: ErrorReporter,
    private readonly logger: FastifyBaseLogger,
  ) {
    this.capacity = new WorkspaceCapacity(
      Math.min(config.maxActiveWorkspaces, config.slots.length),
      config.workspaceReconnectGraceMs,
    );
  }

  start(clientSocket: WebSocket, auth: AuthContext, ensured: EnsuredWorkspace, remoteAddress: string): void {
    // Always check again at the real admission point, even with a valid ticket.
    this.capacity.connect(auth.user.id, auth.session.id, ensured.workspace.id);
    // Only one controlling connection per employee. A new connection supersedes
    // the previous one, which also makes reconnects after a network drop clean.
    const existing = this.bridges.get(auth.user.id);
    if (existing) {
      this.closeBridge(existing, WS_CLOSE_REPLACED, "Заменено новым подключением", false);
    }

    const now = Date.now();
    const bridge: Bridge = {
      id: randomUUID(),
      userId: auth.user.id,
      username: auth.user.username,
      displayName: auth.user.display_name,
      authSessionId: auth.session.id,
      workspace: ensured.workspace,
      slot: ensured.slot,
      clientSocket,
      agentSocket: null,
      agentReady: false,
      pending: [],
      connectedAt: now,
      lastActivityAt: now,
      remoteAddress,
      closed: false,
      errorQueued: false,
      framePump: null,
      pendingMove: null,
      moveTimer: null,
      auditClosed: false,
      heartbeat: null,
      media: null,
      generation: 1,
      mediaStats: null,
      mediaStatsAt: null,
      retryTimer: null,
      retries: [],
      retryable: false,
      failures: {},
      credentialsTimer: null,
      admin: auth.user.role === "admin",
      signals: 0,
      signalWindow: now,
    };
    bridge.framePump = new LatestFramePump({
      isOpen: () => isOpen(bridge.clientSocket),
      bufferedAmount: () => bridge.clientSocket.bufferedAmount,
      send: (frame) => {
        bridge.clientSocket.send(frame, { binary: true });
        this.traffic.addOut(frame.length);
      },
    });
    this.bridges.set(bridge.userId, bridge);
    this.store.audit({
      actorUserId: auth.user.id,
      actorUsername: auth.user.username,
      action: "workspace_connected",
      targetUserId: auth.user.id,
      targetUsername: auth.user.username,
      ip: remoteAddress,
      details: { slotId: bridge.slot.id, bridgeId: bridge.id },
    });
    this.persistActivity(bridge, true);
    this.attachClient(bridge);
    this.connectAgent(bridge, ensured.wipeProfile);
  }

  private connectAgent(bridge: Bridge, wipeProfile: boolean): void {
    const agentSocket = this.agents.connect(bridge.slot);
    bridge.agentSocket = agentSocket;

    agentSocket.on("open", () => {
      if (bridge.closed) {
        agentSocket.close(1000);
        return;
      }
      agentSocket.send(
        JSON.stringify({
          type: "init",
          workspaceId: bridge.workspace.id,
          userId: bridge.userId,
          workspaceToken: this.tokenForWorkspace(bridge.workspace.id, bridge.slot.id),
          wipeProfile,
          startUrl: this.config.startUrl,
          generation: bridge.generation,
          webrtc: mediaSettings(bridge.slot).enabled,
          fallback: mediaSettings(bridge.slot).fallback,
        } satisfies AgentCommand),
      );
    });

    agentSocket.on("message", (data, isBinary) => {
      if (bridge.closed) return;
      if (isBinary) {
        const buffer = rawDataToBuffer(data);
        if (buffer.length < 3 || buffer[0] !== BINARY_FRAME_JPEG) return;
        if (buffer[1] !== 0xff || buffer[2] !== 0xd8) return;
        bridge.framePump?.push(buffer);
        return;
      }
      const text = data.toString();
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text);
      } catch {
        return;
      }
      const parsed = agentEventSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      const event = parsed.data;
      if (event.type === "rtc.stats" || event.type === "rtc.offer" ||
          event.type === "rtc.candidate" || event.type === "rtc.fallback") {
        if (!bridge.media || (event.generation ?? 1) !== bridge.generation) return;
        event.generation = bridge.generation;
        if (event.type === "rtc.stats") {
          bridge.mediaStats = { ...event, ...bridge.media.sample() };
          bridge.mediaStatsAt = Date.now();
          if (!bridge.admin) return;
        }
        if (event.type === "rtc.offer") bridge.media.offer(event.sdp);
        if (event.type === "rtc.fallback") {
          this.fallback(bridge, event.reason, false);
          return;
        }
      }
      if (event.type === "ready" && bridge.agentReady) return;
      if (event.type === "ready") {
        bridge.agentReady = true;
        // The first successful browser start initializes the profile. This
        // moves a self-service workspace out of "not configured" without
        // requiring reconfiguration on every later Telegram login.
        this.store.markWorkspaceReadyIfNotConfigured(bridge.workspace.id);
      }
      if (event.type === "error") {
        this.errors.report({
          source: "browser-agent",
          code: event.code,
          message: event.message,
          severity: "warning",
          userId: bridge.userId,
          username: bridge.username,
        });
      }
      this.sendClientJson(bridge, event);
      if (event.type === "ready") {
        if (mediaSettings(bridge.slot).enabled) this.startMedia(bridge);
        this.flushPending(bridge);
      }
    });

    agentSocket.on("close", (code) => {
      if (bridge.closed) return;
      if (this.bridges.get(bridge.userId) !== bridge) return;
      this.logger.warn({ code, slot: bridge.slot.id }, "browser agent connection closed");
      bridge.closed = true;
      this.bridges.delete(bridge.userId);
      this.capacity.disconnect(bridge.userId);
      this.auditBridgeEnd(bridge, "agent_disconnected", code);
      this.clearBridgeStream(bridge);
      if (isOpen(bridge.clientSocket) && !bridge.errorQueued) {
        bridge.errorQueued = true;
        this.sendClientJson(bridge, {
          type: "error",
          code: "browser_disconnected",
          message: "Соединение с браузером потеряно, выполняется переподключение",
        });
        bridge.clientSocket.close(WS_CLOSE_INTERNAL_ERROR, "browser_disconnected");
      }
    });

    agentSocket.on("error", () => {
      // The close event performs cleanup. Error details are deliberately not
      // logged here: they can contain URLs from the remote session.
    });
  }

  private attachClient(bridge: Bridge): void {
    const socket = bridge.clientSocket;
    // Detect half-open TCP connections independently of page activity or input.
    let lastPong = Date.now();
    socket.on("pong", () => { lastPong = Date.now(); });
    bridge.heartbeat = setInterval(() => {
      if (bridge.closed) return;
      if (Date.now() - lastPong > 45_000) {
        this.removeBridge(bridge);
        socket.terminate();
        return;
      }
      try {
        if (!this.authorized(bridge)) {
          this.closeBridge(bridge, WS_CLOSE_SESSION_REVOKED, "session_expired", true);
          return;
        }
        if (isOpen(socket)) socket.ping();
      } catch {
        // Never allow a failed authorization check to keep the media alive.
        this.closeBridge(bridge, WS_CLOSE_INTERNAL_ERROR, "heartbeat_failed", true);
      }
    }, 15_000);
    bridge.heartbeat.unref();
    socket.on("message", (data, isBinary) => {
      if (bridge.closed) return;
      if (isBinary) {
        bridge.clientSocket.close(1003, "binary_not_supported");
        return;
      }
      const text = data.toString();
      this.traffic.addIn(text.length);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text);
      } catch {
        this.sendClientJson(bridge, {
          type: "error",
          code: "invalid_message",
          message: "Некорректное сообщение",
        });
        return;
      }
      const parsed = clientMessageSchema.safeParse(parsedJson);
      if (!parsed.success) {
        this.sendClientJson(bridge, {
          type: "error",
          code: "invalid_message",
          message: "Некорректное сообщение",
        });
        return;
      }
      const command = this.normalizeClientMessage(bridge, parsed.data);
      if (!command) return;
      if (command.type.startsWith("rtc.")) {
        if (!bridge.agentReady || !isOpen(bridge.agentSocket) ||
            ("generation" in command ? command.generation ?? 1 : 1) !== bridge.generation) return;
        const now = Date.now();
        if (now - bridge.signalWindow > 10_000) {
          bridge.signals = 0;
          bridge.signalWindow = now;
        }
        if (++bridge.signals > 100) return;
        if (command.type === "rtc.retry") {
          if (!bridge.media && bridge.retryable) this.retryMedia(bridge, now);
          return;
        }
        if (!bridge.media) return;
        if (command.type === "rtc.playing") {
          if (!bridge.retryTimer) return;
          clearTimeout(bridge.retryTimer);
          bridge.retryTimer = null;
          bridge.framePump?.close(); // discard any trailing JPEG
        }
        if (command.type === "rtc.fallback") {
          if (mediaSettings(bridge.slot).fallback) this.fallback(bridge, command.reason, true);
          return;
        }
        this.sendToAgentNow(bridge, command);
        return;
      }
      bridge.lastActivityAt = Date.now();
      this.persistActivity(bridge, false);
      if (!bridge.agentReady) {
        if (bridge.pending.length >= 200) {
          this.sendClientJson(bridge, {
            type: "error",
            code: "browser_not_ready",
            message: "Браузер ещё запускается",
          });
          return;
        }
        this.pushPendingCommand(bridge, command);
        return;
      }
      this.dispatchAgentCommand(bridge, command);
    });

    socket.on("close", () => {
      this.removeBridge(bridge);
    });

    socket.on("error", () => {
      this.removeBridge(bridge);
    });
  }

  private normalizeClientMessage(bridge: Bridge, message: ClientMessage): AgentCommand | null {
    if (message.type === "filechooser.select") {
      if (message.fileId === null) {
        return { type: "filechooser.select", chooserId: message.chooserId, fileId: null };
      }
      try {
        const file = this.files.getOwnedFile(message.fileId, bridge.userId);
        if (file.expires_at <= new Date().toISOString()) {
          throw new Error("expired");
        }
        return {
          type: "filechooser.select",
          chooserId: message.chooserId,
          fileId: file.id,
          fileName: file.name,
        };
      } catch {
        this.sendClientJson(bridge, {
          type: "error",
          code: "file_unavailable",
          message: "Выбранный файл недоступен",
        });
        return { type: "filechooser.select", chooserId: message.chooserId, fileId: null };
      }
    }
    return message;
  }

  private pushPendingCommand(bridge: Bridge, command: AgentCommand): void {
    const last = bridge.pending[bridge.pending.length - 1];
    if (last && isMoveCommand(command) && isMoveCommand(last)) {
      bridge.pending[bridge.pending.length - 1] = command;
      return;
    }
    bridge.pending.push(command);
  }

  private dispatchAgentCommand(bridge: Bridge, command: AgentCommand): void {
    if (isMoveCommand(command)) {
      bridge.pendingMove = command;
      if (!bridge.moveTimer) {
        bridge.moveTimer = setTimeout(() => {
          bridge.moveTimer = null;
          const pending = bridge.pendingMove;
          bridge.pendingMove = null;
          if (pending) this.sendToAgentNow(bridge, pending);
        }, 4);
      }
      return;
    }
    this.flushPendingMove(bridge);
    this.sendToAgentNow(bridge, command);
  }

  private flushPendingMove(bridge: Bridge): void {
    if (bridge.moveTimer) {
      clearTimeout(bridge.moveTimer);
      bridge.moveTimer = null;
    }
    const pending = bridge.pendingMove;
    bridge.pendingMove = null;
    if (pending) this.sendToAgentNow(bridge, pending);
  }

  private sendToAgentNow(bridge: Bridge, command: AgentCommand): void {
    if (!isOpen(bridge.agentSocket)) return;
    const encoded = JSON.stringify(command);
    try {
      bridge.agentSocket?.send(encoded);
    } catch {
      // The close handler will report the disconnect.
    }
  }

  private flushPending(bridge: Bridge): void {
    if (!isOpen(bridge.agentSocket)) return;
    const pending = bridge.pending;
    bridge.pending = [];
    for (const command of pending) {
      this.sendToAgentNow(bridge, command);
    }
  }

  // Read the original grant only. A media retry must neither redeem a
  // second ticket nor touch activity, extend expiry or reserve a new seat.
  private authorized(bridge: Bridge): boolean {
    const session = this.store.findAuthSessionById(bridge.authSessionId);
    const workspace = this.store.getWorkspaceBySlot(bridge.slot.id);
    return !bridge.closed && this.bridges.get(bridge.userId) === bridge &&
      !!session && session.user_id === bridge.userId && !session.revoked_at &&
      session.user.disabled === 0 && Date.parse(session.expires_at) > Date.now() &&
      !(session.user.must_change_password === 1 && session.auth_method === "password") &&
      (session.user.role === "admin") === bridge.admin &&
      workspace?.id === bridge.workspace.id && workspace.user_id === bridge.userId &&
      workspace.kind === bridge.workspace.kind &&
      (workspace.kind !== "preparation" || (bridge.admin && !!workspace.prepared_for_user_id &&
        workspace.prepared_for_user_id === bridge.workspace.prepared_for_user_id));
  }

  private retryMedia(bridge: Bridge, now: number): void {
    try {
      if (!this.authorized(bridge)) {
        this.closeBridge(bridge, WS_CLOSE_SESSION_REVOKED, "session_expired", true);
        return;
      }
    } catch {
      this.closeBridge(bridge, WS_CLOSE_INTERNAL_ERROR, "authorization_failed", true);
      return;
    }
    const settings = mediaSettings(bridge.slot);
    if (!isOpen(bridge.clientSocket) || !settings.enabled || !settings.fallback) return;
    // The client backs off after four attempts. Also cap repeated online
    // notifications and misbehaving callers on a sliding server-side window.
    bridge.retries = bridge.retries.filter(t => now - t < 60_000);
    if (bridge.retries.length >= 8 || now - (bridge.retries.at(-1) ?? 0) < 500) {
      this.sendClientJson(bridge, { type:"rtc.fallback", generation:bridge.generation, reason:"retry_denied" });
      return;
    }
    bridge.retries.push(now);
    bridge.generation++;
    this.startMedia(bridge);
  }

  private startMedia(bridge: Bridge): void {
    const { generation, slot } = bridge;
    bridge.retryable = false;
    try {
      const port = new MediaPort(mediaSettings(slot).port, new URL(slot.wsUrl).hostname, () => {
        if (bridge.media === port) this.fallback(bridge, "port_unavailable", true);
      });
      bridge.media = port;
      const configure = () => {
        if (bridge.media === port && !bridge.closed) {
          this.sendClientJson(bridge, { ...mediaConfig(bridge.id + "-" + generation, slot), generation });
        }
      };
      configure();
      bridge.credentialsTimer = setInterval(configure, 30 * 60_000);
      bridge.credentialsTimer.unref();
      if (generation > 1) {
        this.sendToAgentNow(bridge, { type: "rtc.retry", generation });
        bridge.retryTimer = setTimeout(() => {
          if (bridge.media === port) this.fallback(bridge, "retry_timeout", true);
        }, 12_000);
        bridge.retryTimer.unref();
      }
    } catch {
      this.fallback(bridge, "port_unavailable", true);
    }
  }

  private fallback(bridge: Bridge, reason: string, notifyAgent: boolean): void {
    this.stopMedia(bridge);
    bridge.failures[reason] = (bridge.failures[reason] ?? 0) + 1;
    bridge.retryable = !["unsupported", "h264_unsupported", "video_rejected", "playback_blocked", "headed_required"].includes(reason);
    const event = { type: "rtc.fallback", reason, generation: bridge.generation } as const;
    if (notifyAgent) this.sendToAgentNow(bridge, event);
    this.sendClientJson(bridge, event);
  }

  private stopMedia(bridge: Bridge): void {
    if (bridge.retryTimer) clearTimeout(bridge.retryTimer);
    bridge.retryTimer = null;
    bridge.mediaStats = null;
    bridge.mediaStatsAt = null;
    bridge.media?.close();
    bridge.media = null;
    if (bridge.credentialsTimer) clearInterval(bridge.credentialsTimer);
    bridge.credentialsTimer = null;
  }

  private clearBridgeStream(bridge: Bridge): void {
    this.stopMedia(bridge);
    if (bridge.heartbeat) {
      clearInterval(bridge.heartbeat);
      bridge.heartbeat = null;
    }
    if (bridge.moveTimer) {
      clearTimeout(bridge.moveTimer);
      bridge.moveTimer = null;
    }
    bridge.pendingMove = null;
    bridge.framePump?.close();
    bridge.framePump = null;
  }

  private auditBridgeEnd(bridge: Bridge, reason: string, code: number | null): void {
    if (bridge.auditClosed) return;
    bridge.auditClosed = true;
    try {
      this.store.audit({
        actorUserId: bridge.userId,
        actorUsername: bridge.username,
        action: "workspace_disconnected",
        targetUserId: bridge.userId,
        targetUsername: bridge.username,
        ip: bridge.remoteAddress,
        details: { slotId: bridge.slot.id, bridgeId: bridge.id, reason, code,
          mediaRetries: bridge.generation - 1, mediaFailures: bridge.failures },
      });
    } catch {
      // Audit failure must not prevent cleanup of sockets and timers.
    }
  }

  private sendClientJson(bridge: Bridge, event: object): void {
    if (!isOpen(bridge.clientSocket)) return;
    const encoded = JSON.stringify(event);
    try {
      bridge.clientSocket.send(encoded);
      this.traffic.addOut(encoded.length);
    } catch {
      // The close handler will clean up.
    }
  }

  notifyFileAdded(userId: string, file: FileInfo): void {
    const bridge = this.bridges.get(userId);
    if (!bridge) return;
    this.sendClientJson(bridge, { type: "fileAdded", file });
  }

  notifySharedFileAdded(file: FileInfo): void {
    for (const bridge of this.bridges.values()) {
      this.sendClientJson(bridge, { type: "fileAdded", file });
    }
  }

  listConnections(): ConnectionInfo[] {
    return Array.from(this.bridges.values()).map((bridge) => ({
      id: bridge.id,
      userId: bridge.userId,
      username: bridge.username,
      displayName: bridge.displayName,
      authSessionId: bridge.authSessionId,
      workspaceId: bridge.workspace.id,
      slotId: bridge.slot.id,
      connectedAt: bridge.connectedAt,
      lastActivityAt: bridge.lastActivityAt,
      remoteAddress: bridge.remoteAddress,
      agentReady: bridge.agentReady,
      frameStats: bridge.framePump?.getStats() ?? null,
      mediaStats: bridge.mediaStats, mediaStatsAt: bridge.mediaStatsAt,
    }));
  }

  terminateConnection(connectionId: string, code: number, reason: string): boolean {
    const bridge = Array.from(this.bridges.values()).find((entry) => entry.id === connectionId);
    if (!bridge) return false;
    this.closeBridge(bridge, code, reason, true);
    return true;
  }

  terminateUserConnections(userId: string, code: number, reason: string): void {
    this.capacity.releaseUser(userId);
    const bridge = this.bridges.get(userId);
    if (bridge) this.closeBridge(bridge, code, reason, true);
  }

  terminateWorkspaceConnections(workspaceId: string, code: number, reason: string): void {
    this.capacity.releaseWorkspace(workspaceId);
    for (const bridge of Array.from(this.bridges.values())) {
      if (bridge.workspace.id === workspaceId) {
        this.closeBridge(bridge, code, reason, true);
      }
    }
  }

  terminateAuthSessionConnections(authSessionId: string, code: number, reason: string): void {
    this.capacity.releaseSession(authSessionId);
    for (const bridge of Array.from(this.bridges.values())) {
      if (bridge.authSessionId === authSessionId) {
        this.closeBridge(bridge, code, reason, true);
      }
    }
  }

  terminateOtherSessionConnections(userId: string, keepAuthSessionId: string, code: number, reason: string): void {
    this.capacity.releaseUser(userId, keepAuthSessionId);
    const bridge = this.bridges.get(userId);
    if (bridge && bridge.authSessionId !== keepAuthSessionId) {
      this.closeBridge(bridge, code, reason, true);
    }
  }

  hasConnections(userId: string): boolean {
    return this.bridges.has(userId);
  }

  hasWorkspaceConnections(workspaceId: string): boolean {
    return Array.from(this.bridges.values()).some((bridge) => bridge.workspace.id === workspaceId);
  }

  private closeBridge(bridge: Bridge, clientCode: number, reason: string, remove: boolean): void {
    if (bridge.closed) return;
    bridge.closed = true;
    this.auditBridgeEnd(bridge, reason, clientCode);
    if (remove && this.bridges.get(bridge.userId) === bridge) {
      this.bridges.delete(bridge.userId);
      this.capacity.releaseUser(bridge.userId);
    }
    try {
      if (isOpen(bridge.clientSocket)) {
        bridge.clientSocket.close(clientCode, reason);
      }
    } catch {
      // ignore
    }
    try {
      bridge.agentSocket?.close(1000, "client_closed");
    } catch {
      // ignore
    }
    bridge.pending = [];
    this.clearBridgeStream(bridge);
  }

  private removeBridge(bridge: Bridge): void {
    if (this.bridges.get(bridge.userId) === bridge) {
      this.bridges.delete(bridge.userId);
      this.capacity.disconnect(bridge.userId);
    }
    if (bridge.closed) return;
    bridge.closed = true;
    this.auditBridgeEnd(bridge, "client_closed", null);
    bridge.pending = [];
    this.clearBridgeStream(bridge);
    try {
      bridge.agentSocket?.close(1000, "client_closed");
    } catch {
      // ignore
    }
  }

  private persistActivity(bridge: Bridge, force: boolean): void {
    const now = Date.now();
    const last = this.lastPersistedActivity.get(bridge.userId) ?? 0;
    if (force || now - last > 30_000) {
      this.lastPersistedActivity.set(bridge.userId, now);
      try {
        this.store.touchUserActivity(bridge.userId);
      } catch {
        // Activity timestamps are informational; do not break the session.
      }
    }
    const lastWorkspace = this.lastPersistedWorkspace.get(bridge.workspace.id) ?? 0;
    if (force || now - lastWorkspace > 30_000) {
      this.lastPersistedWorkspace.set(bridge.workspace.id, now);
      try {
        this.store.touchWorkspace(bridge.workspace.id);
      } catch {
        // ignore
      }
    }
  }

  private tokenForWorkspace(workspaceId: string, slotId: string): string {
    // WorkspaceService derives the same capability token from this server-side
    // secret, so it never needs to be stored in the database.
    return createHmac("sha256", deriveAgentInternalSecret(this.config.internalApiSecret, slotId))
      .update(`workspace:${workspaceId}`)
      .digest("base64url");
  }

  closeAll(code = 1001, reason = "server_shutdown"): void {
    for (const bridge of Array.from(this.bridges.values())) {
      this.closeBridge(bridge, code, reason, true);
    }
    this.bridges.clear();
  }
}
