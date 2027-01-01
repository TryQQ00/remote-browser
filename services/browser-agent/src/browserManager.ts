import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket, { type RawData } from "ws";
import {
  chromium,
  type BrowserContext,
  type CDPSession,
  type Download,
  type FileChooser,
  type Page,
} from "playwright";
import {
  agentInitMessageSchema,
  clientMessageSchema,
  BINARY_FRAME_JPEG,
  MAX_VIEWPORT_HEIGHT,
  MAX_VIEWPORT_WIDTH,
  MIN_VIEWPORT_HEIGHT,
  MIN_VIEWPORT_WIDTH,
  STREAM_PRESETS,
  type AgentEvent,
  type AgentInitMessage,
  type ClientMessage,
  type FocusStateEvent,
  type StreamQuality,
  type TabInfo,
} from "@rb/protocol";
import type { AgentConfig } from "./config.js";
import type { AgentLogger } from "./logger.js";
import { clearLegacyCloudflareCookies } from "./cloudflareCookies.js";
import {
  buildExternalChromeArgs,
  launchExternalChrome,
  stopExternalChrome,
  type ExternalChromeHandle,
} from "./externalChrome.js";
import { findBrowserPid, ResourceSampler } from "./metrics.js";
import {
  buildTabSession,
  isRestorableTabUrl,
  normalizeStartupTabUrl,
  readTabSession,
  writeTabSession,
} from "./tabSession.js";
import {
  FOCUS_BINDING_NAME,
  FOCUS_TRACKER_SCRIPT,
  focusStateKey,
  inspectFocusState,
  type FocusMetadata,
} from "./focusTracker.js";
import { LatestFramePump } from "./framePump.js";
import { VideoSender } from "./media.js";
import { normalizeNavigationUrl, UrlRejectedError } from "./urlGuard.js";

const CLIPBOARD_INIT_SCRIPT = `
(() => {
  if (window.__rbClipboardInit) return;
  window.__rbClipboardInit = true;
  const notify = (text) => {
    try {
      if (typeof text !== 'string' || !text) return;
      if (text.length > 2000000) return;
      if (typeof window.__rbClipboardWrite === 'function') window.__rbClipboardWrite(text);
    } catch {}
  };
  const mark = (text) => {
    try { if (typeof text === 'string' && text) window.__rbLastCopy = text; } catch {}
  };
  try {
    window.__rbLastCopy = '';
    const clipboard = navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === 'function') {
      const original = clipboard.writeText.bind(clipboard);
      const wrapped = async function (text) {
        const result = await original(text);
        const value = String(text);
        mark(value);
        notify(value);
        return result;
      };
      try {
        Object.defineProperty(clipboard, 'writeText', { value: wrapped, configurable: true });
      } catch {
        clipboard.writeText = wrapped;
      }
    }
  } catch {}
  const capture = (event) => {
    try {
      let text = '';
      if (event.clipboardData && typeof event.clipboardData.getData === 'function') {
        text = event.clipboardData.getData('text/plain');
      }
      if (!text) {
        const selection = window.getSelection ? window.getSelection() : null;
        if (selection) text = selection.toString();
      }
      if (!text) {
        const el = document.activeElement;
        if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
          const start = el.selectionStart;
          const end = el.selectionEnd;
          if (typeof start === 'number' && typeof end === 'number' && end > start) {
            text = String(el.value).slice(start, end);
          }
        }
      }
      if (text) {
        mark(text);
        notify(text);
      }
    } catch {}
  };
  document.addEventListener('copy', capture, true);
  document.addEventListener('cut', capture, true);
})();
`;

/** Wait this long for new frames before flushing a rate-skipped final frame. */
const FRAME_QUIET_MS = 200;

const CODE_TO_VK: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  ShiftLeft: 16,
  ShiftRight: 16,
  ControlLeft: 17,
  ControlRight: 17,
  AltLeft: 18,
  AltRight: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  MetaLeft: 91,
  MetaRight: 92,
  ContextMenu: 93,
  Numpad0: 96,
  Numpad1: 97,
  Numpad2: 98,
  Numpad3: 99,
  Numpad4: 100,
  Numpad5: 101,
  Numpad6: 102,
  Numpad7: 103,
  Numpad8: 104,
  Numpad9: 105,
  NumpadMultiply: 106,
  NumpadAdd: 107,
  NumpadSubtract: 109,
  NumpadDecimal: 110,
  NumpadDivide: 111,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};

function codeFallbackVk(code: string): number {
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
  if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
  return CODE_TO_VK[code] ?? 0;
}

function modifierMask(modifiers: { alt: boolean; ctrl: boolean; meta: boolean; shift: boolean }): number {
  return (modifiers.alt ? 1 : 0) | (modifiers.ctrl || modifiers.meta ? 2 : 0) | (modifiers.shift ? 8 : 0);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampString(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function safeBaseName(name: string): string {
  const cleaned = name
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    ?.trim()
    .replace(/^\.+/, "");
  if (!cleaned) return "file";
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

function normalizeViewport(width: number, height: number): { width: number; height: number } {
  return {
    width: Math.max(MIN_VIEWPORT_WIDTH, Math.min(MAX_VIEWPORT_WIDTH, Math.round(width))),
    height: Math.max(MIN_VIEWPORT_HEIGHT, Math.min(MAX_VIEWPORT_HEIGHT, Math.round(height))),
  };
}

function isMoveMessage(message: ClientMessage): boolean {
  return (
    (message.type === "mouse" || message.type === "touch") && message.action === "move"
  );
}

interface InputTarget {
  tab: TabState | null;
  document: number;
}

interface ClientSession {
  pendingTarget: InputTarget | null;
  resize: Extract<ClientMessage, { type: "resize" }> | null;
  heldKeys: Map<string, { tab: TabState; key: string; code: string; vk: number }>;
  video: VideoSender | null;
  generation: number;
  fallback: boolean;
  recovering: boolean;
  id: string;
  ws: WebSocket;
  workspaceId: string;
  userId: string;
  workspaceToken: string;
  startUrl: string;
  quality: StreamQuality;
  hidden: boolean;
  ready: boolean;
  preReady: ClientMessage[];
  queue: Promise<void>;
  framePump: LatestFramePump | null;
  pendingMove: (() => void) | null;
  moveTimer: NodeJS.Timeout | null;
}

interface WorkspaceInfo {
  id: string;
  userId: string;
  token: string;
  startUrl: string;
}

interface TabState {
  navigation: number;
  document: number;
  id: string;
  page: Page;
  cdp: CDPSession;
  title: string;
  url: string;
  active: boolean;
  screencastActive: boolean;
  touchEmulated: boolean;
  touchActive: boolean;
  removed: boolean;
}

interface PendingFileChooser {
  id: string;
  chooser: FileChooser;
  tabId: string;
  timer: NodeJS.Timeout;
}

export interface AgentStatusPayload {
  running: boolean;
  browserPid: number | null;
  workspaceId: string | null;
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
  cpuPercent: number | null;
  idle: boolean;
  clients: number;
  startedAt: string | null;
  lastError: string | null;
}

export class BrowserManager {
  private context: BrowserContext | null = null;
  private externalChrome: ExternalChromeHandle | null = null;
  private tabs = new Map<string, TabState>();
  private tabsByPage = new Map<Page, TabState>();
  private activeTabId: string | null = null;
  private previousActiveTabId: string | null = null;
  private client: ClientSession | null = null;
  private workspace: WorkspaceInfo | null = null;
  private sockets = new Set<WebSocket>();
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private mutationQueue: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private tabPersistTimer: NodeJS.Timeout | null = null;
  private tabsPersistenceReady = false;
  private suppressStartUrlForNextLaunch = false;
  private titleTimer: NodeJS.Timeout | null = null;
  private titlePollBusy = false;
  private tabEmitTimer: NodeJS.Timeout | null = null;
  private disposing = false;
  private browserStartedAt: Date | null = null;
  private lastError: string | null = null;
  private lastFrameSentAt = 0;
  private pendingScreencastFrame: {
    tabId: string;
    data: string;
    timer: NodeJS.Timeout;
  } | null = null;
  private suppressClipboardPushUntil = 0;
  private lastClipboardPush: { text: string; at: number } = { text: "", at: 0 };
  private viewport = { width: 1280, height: 800 };
  private pendingFileChoosers = new Map<string, PendingFileChooser>();
  private focusStateRevision = 0;
  private lastFocusEmitted: { tabId: string; key: string } | null = null;
  private focusRefreshTimer: NodeJS.Timeout | null = null;
  private focusRefreshSerial = 0;
  private readonly uploadRoot = path.join(os.tmpdir(), "rb-uploads");
  private readonly profileMarker: string;
  private readonly tabSessionFile: string;
  private readonly resourceSampler = new ResourceSampler();

  constructor(
    private readonly config: AgentConfig,
    private readonly logger: AgentLogger,
  ) {
    this.profileMarker = path.join(config.profileDir, ".remote-browser-workspace");
    this.tabSessionFile = path.join(config.profileDir, ".remote-browser-tabs.json");
  }

  attachSocket(ws: WebSocket): void {
    this.sockets.add(ws);
    let session: ClientSession | null = null;
    const initTimer = setTimeout(() => {
      if (!session) ws.close(1008, "init_timeout");
    }, 10_000);

    ws.on("close", () => {
      clearTimeout(initTimer);
      this.sockets.delete(ws);
      if (session) {
        session.video?.close();
        session.framePump?.close();
        session.framePump = null;
        if (session.moveTimer) {
          clearTimeout(session.moveTimer);
          session.moveTimer = null;
        }
        session.pendingMove = null;
      }
      if (session && this.client === session) {
        this.handleClientDisconnected(session);
      }
    });
    ws.on("error", () => {
      // Close event performs cleanup.
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (session) {
        this.handleClientData(session, data, isBinary);
        return;
      }
      clearTimeout(initTimer);
      if (isBinary) {
        ws.close(1003, "binary_not_supported");
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        ws.close(1008, "invalid_init");
        return;
      }
      const parsed = agentInitMessageSchema.safeParse(json);
      if (!parsed.success) {
        ws.close(1008, "invalid_init");
        return;
      }
      session = {
        video: null,
        generation: parsed.data.webrtc ? parsed.data.generation ?? 1 : 0,
        fallback: parsed.data.fallback !== false,
        recovering: false,
        pendingTarget: null,
        resize: null,
        heldKeys: new Map(),
        id: randomUUID(),
        ws,
        workspaceId: parsed.data.workspaceId,
        userId: parsed.data.userId,
        workspaceToken: parsed.data.workspaceToken,
        startUrl: parsed.data.startUrl,
        quality: "balanced",
        hidden: false,
        ready: false,
        preReady: [],
        queue: Promise.resolve(),
        framePump: null,
        pendingMove: null,
        moveTimer: null,
      };
      const currentSession = session;
      currentSession.framePump = new LatestFramePump({
        isOpen: () => ws.readyState === WebSocket.OPEN,
        bufferedAmount: () => ws.bufferedAmount,
        send: (frame) => {
          ws.send(frame, { binary: true });
        },
      });
      const init = parsed.data;
      void this.enqueueLifecycle(() => this.initializeSession(currentSession, init)).catch((error) => {
        this.handleInitFailure(currentSession, error);
      });
    });
  }

  private enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycleQueue.then(task, task);
    this.lifecycleQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private enqueueMutation<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(task, task);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private handleInitFailure(session: ClientSession, error: unknown): void {
    session.video?.close();
    const code = error instanceof UrlRejectedError ? "invalid_url" : "browser_start_failed";
    this.logger.debug("init_failed_detail", {
      name: error instanceof Error ? error.name : "unknown",
      detail: error instanceof Error ? error.message : String(error),
    });
    this.lastError = "Не удалось запустить браузер";
    this.logger.error("init_failed", { code });
    this.clearPendingScreencastFrame();
    if (this.client === session) {
      this.sendError(session, code, "Не удалось запустить браузер");
      session.ready = false;
      try {
        session.ws.close(1011, "browser_start_failed");
      } catch {
        // ignore
      }
    }
    if (!this.client && this.context) this.scheduleIdleSuspend();
  }

  private handleClientData(session: ClientSession, data: RawData, isBinary: boolean): void {
    if (isBinary) {
      session.ws.close(1003, "binary_not_supported");
      return;
    }
    if (this.client !== session) return;
    let json: unknown;
    try {
      json = JSON.parse(data.toString());
    } catch {
      this.sendError(session, "invalid_message", "Некорректное сообщение");
      return;
    }
    const parsed = clientMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.sendError(session, "invalid_message", "Некорректное сообщение");
      return;
    }
    const message = parsed.data;
    if (message.type.startsWith("rtc.")) {
      if (!session.ready || !session.generation) return;
      if (message.type === "rtc.retry") {
        if (message.generation <= session.generation || session.video || !session.fallback) return;
        session.framePump?.clearPending();
        this.clearPendingScreencastFrame();
        session.generation = message.generation;
        session.recovering = true;
        this.createVideo(session);
        void this.enqueueMutation(async () => {
          if (this.client !== session || session.generation !== message.generation || !session.video) return;
          const tab = this.activeTabInternal();
          if (tab) {
            await this.startScreencastInternal(tab);
            if (session.recovering) await this.sendScreenshotInternal(tab);
          }
        }).catch(() => this.logger.warn("retry_failed"));
        return;
      }
      if (("generation" in message ? message.generation ?? 1 : 1) !== session.generation) return;
      if (message.type === "rtc.playing") {
        if (!session.video || !session.recovering) return;
        session.recovering = false;
        session.framePump?.clearPending();
        this.clearPendingScreencastFrame();
        void this.enqueueMutation(async () => {
          if (this.client === session && session.generation === message.generation && session.video) {
            await this.stopActiveScreencastInternal();
          }
        }).catch(() => this.logger.warn("fallback_stop_failed"));
        return;
      }
      session.video?.handle(message);
      return;
    }
    if (message.type === "ping") {
      this.sendJson(session, { type: "pong", nonce: message.nonce });
      return;
    }
    if (!session.ready) {
      if (session.preReady.length >= 200) {
        this.sendError(session, "browser_not_ready", "Браузер ещё запускается");
        return;
      }
      session.preReady.push(message);
      return;
    }
    if (isMoveMessage(message)) {
      const target = session.pendingTarget ?? this.target(this.activeTabInternal());
      session.pendingMove = () => this.queueCommand(session, message, target);
      if (!session.moveTimer) {
        session.moveTimer = setTimeout(() => {
          session.moveTimer = null;
          const pending = session.pendingMove;
          session.pendingMove = null;
          if (pending) {
            pending();
          }
        }, 4);
      }
      return;
    }
    if (session.pendingMove) {
      if (session.moveTimer) {
        clearTimeout(session.moveTimer);
        session.moveTimer = null;
      }
      const pending = session.pendingMove;
      session.pendingMove = null;
      pending();
    }
    if (message.type === "filechooser.select") {
      // File transfer can take seconds and must not block input events.
      void this.handleFileChooserSelection(session, message).catch(() => {
        this.sendError(session, "file_unavailable", "Не удалось передать файл в браузер");
      });
      return;
    }
    this.queueCommand(session, message);
  }

  private target(tab: TabState | null): InputTarget {
    return { tab, document: tab?.document ?? -1 };
  }

  private queueCommand(session: ClientSession, message: ClientMessage, moveTarget?: InputTarget): void {
    // Capture the intended document before waiting for earlier input. Commands
    // behind a tab operation share its destination, never the old active tab.
    const target = moveTarget ?? session.pendingTarget ?? this.target(this.activeTabInternal());
    const changesTab = message.type === "tab.switch" || message.type === "tab.new" || message.type === "tab.close";
    const destination = changesTab
      ? this.target(message.type === "tab.switch" ? this.tabs.get(message.tabId) ?? null : null)
      : null;
    if (destination) session.pendingTarget = destination;
    if (message.type === "resize" && session.resize) {
      Object.assign(session.resize, message);
      return;
    }
    session.resize = message.type === "resize" ? message : null;
    this.enqueueClientCommand(session, async () => {
      if (message === session.resize) session.resize = null;
      if (message.type === "key" && message.action === "up") {
        await this.releaseKey(session, message.code || message.key, modifierMask({ ...message.modifiers, meta: false }));
        return;
      }
      if (["mouse", "touch", "key", "insertText", "clipboard.copy", "clipboard.cut", "clipboard.paste",
        "navigate", "history"].includes(message.type) &&
        (!target.tab || target.tab.removed || target.tab !== this.activeTabInternal() ||
          target.document !== target.tab.document)) return;
      try {
        // Only a successful mutation may fill its destination. In particular
        // a failed newPage must not adopt whichever tab is still active.
        await this.handleCommand(session, message, destination, target);
      } finally {
        if (destination && destination === session.pendingTarget) session.pendingTarget = null;
      }
    });
  }

  private async releaseKey(session: ClientSession, id: string, modifiers = 0): Promise<void> {
    const held = session.heldKeys.get(id);
    if (!held) return;
    session.heldKeys.delete(id);
    if (!held.tab.removed) {
      await held.tab.cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp", key: held.key, code: held.code, modifiers,
        windowsVirtualKeyCode: held.vk, nativeVirtualKeyCode: held.vk,
      }).catch(() => undefined);
    }
  }

  private releaseKeys(session: ClientSession): void {
    for (const id of session.heldKeys.keys()) void this.releaseKey(session, id);
  }

  private enqueueClientCommand(session: ClientSession, task: () => Promise<void>): void {
    session.queue = session.queue
      .then(async () => {
        if (this.client !== session || !session.ready) return;
        await task();
      })
      .catch((error: unknown) => this.handleCommandError(session, error));
  }

  private handleCommandError(session: ClientSession, error: unknown): void {
    const code = error instanceof UrlRejectedError ? "invalid_url" : "browser_error";
    const message =
      error instanceof UrlRejectedError
        ? "Недопустимый адрес"
        : "Не удалось выполнить действие в браузере";
    this.logger.warn("command_failed", { code });
    if (this.client === session) {
      this.sendError(session, code, message);
    }
  }

  private async initializeSession(session: ClientSession, init: AgentInitMessage): Promise<void> {
    if (session.ws.readyState !== WebSocket.OPEN) return;
    const previous = this.client;
    if (previous && previous !== session) {
      this.releaseKeys(previous);
      previous.video?.close();
      previous.ready = false;
      try {
        previous.ws.close(1000, "replaced");
      } catch {
        // ignore
      }
    }
    this.client = session;
    this.cancelIdleSuspend();

    const marker = await this.readProfileOwner();
    const previousWorkspaceId = this.workspace?.id ?? null;
    const mustReset =
      init.wipeProfile ||
      marker !== init.workspaceId ||
      (this.context !== null &&
        previousWorkspaceId !== null &&
        previousWorkspaceId !== init.workspaceId);
    this.workspace = {
      id: init.workspaceId,
      userId: init.userId,
      token: init.workspaceToken,
      startUrl: init.startUrl,
    };

    if (this.context) {
      if (mustReset) {
        await this.enqueueMutation(() => this.disposeBrowserInternal(true));
      } else {
        await this.enqueueMutation(() => this.stopActiveScreencastInternal());
      }
    } else if (mustReset) {
      await this.wipeProfile();
    }

    let launched = false;
    if (!this.context) {
      await this.enqueueMutation(() => this.launchBrowserInternal());
      launched = true;
    }
    await this.writeProfileOwner(init.workspaceId);

    if (session.ws.readyState !== WebSocket.OPEN || this.client !== session) {
      if (!this.client) this.scheduleIdleSuspend();
      return;
    }
    if (init.webrtc) this.createVideo(session);
    await this.attachClient(session, launched);
  }

  private createVideo(session: ClientSession): void {
    const generation = session.generation;
    const current = () => this.client === session && session.ready && session.generation === generation;
    session.video = new VideoSender(
      event => {
        if (current() && session.video && event.type.startsWith("rtc.")) {
          this.sendJson(session, Object.assign(event, { generation }));
        }
      },
      reason => {
        if (!current()) return;
        session.video = null;
        session.recovering = false;
        this.sendJson(session, { type: "rtc.fallback", reason, generation });
        if (!session.fallback) {
          this.sendError(session, "media_failed", "Видеопоток недоступен");
          return;
        }
        void this.enqueueMutation(async () => {
          if (!current()) return;
          const tab = this.activeTabInternal();
          if (!tab || session.hidden) return;
          // A resize can fail before X11 geometry measurement starts.
          await this.applyViewportToTabInternal(tab);
          await this.startScreencastInternal(tab);
          await this.sendScreenshotInternal(tab);
        }).catch(() => this.logger.warn("fallback_failed"));
      },
    );
  }

  private async attachClient(session: ClientSession, launched: boolean): Promise<void> {
    if (!this.context) throw new Error("browser_not_running");
    await this.enqueueMutation(async () => {
      if (!this.context) return;
      if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
        if (this.tabs.size === 0) {
          const page = await this.context.newPage();
          await this.attachPageInternal(page, true);
        } else {
          const first = Array.from(this.tabs.values())[0];
          if (first) await this.activateTabInternal(first.id);
        }
      }
      await this.applyViewportToActiveInternal();
    });
    await this.refreshTabsMetadata();

    const setup = session.queue
      .then(async () => {
        if (this.client !== session || !session.ready) return;
        await this.enqueueMutation(async () => {
          const tab = this.activeTabInternal();
          if (!tab) return;
          await this.startScreencastInternal(tab);
          await this.sendScreenshotInternal(tab);
        });
        if (launched && !this.suppressStartUrlForNextLaunch) {
          this.navigateStartUrl(session);
        }
      })
      .catch((error: unknown) => this.handleCommandError(session, error));
    session.queue = setup;
    session.ready = true;
    this.sendJson(session, { type: "ready" });
    this.emitTabs();
    this.sendJson(session, {
      type: "viewport",
      width: this.viewport.width,
      height: this.viewport.height,
    });
    this.lastFocusEmitted = null;
    const activeTab = this.activeTabInternal();
    if (activeTab) this.scheduleFocusRefresh(activeTab, 0);
    const pending = session.preReady;
    session.preReady = [];
    for (const message of pending) {
      if (message.type === "filechooser.select") {
        void this.handleFileChooserSelection(session, message).catch(() => {
          this.sendError(session, "file_unavailable", "Не удалось передать файл в браузер");
        });
      } else {
        this.queueCommand(session, message);
      }
    }
  }

  private handleClientDisconnected(session: ClientSession): void {
    if (this.client !== session) return;
    this.releaseKeys(session);
    this.client = null;
    session.ready = false;
    session.preReady = [];
    this.cancelFocusRefresh();
    this.lastFocusEmitted = null;
    this.clearPendingScreencastFrame();
    void this.enqueueMutation(async () => {
      // A reconnect may have already installed a new client while this task
      // was waiting in the mutation queue.
      if (this.client) return;
      await this.stopActiveScreencastInternal();
    }).catch(() => undefined);
    this.cancelPendingFileChoosers();
    this.scheduleIdleSuspend();
  }

  private scheduleIdleSuspend(): void {
    this.cancelIdleSuspend();
    // Unloading is based only on client disconnect. Mouse/keyboard silence and
    // long-running page computations never trigger it while a client is
    // connected.
    if (!this.context || this.client || this.config.idleUnloadMs === null) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.enqueueLifecycle(async () => {
        if (this.client || !this.context) return;
        await this.enqueueMutation(() => this.disposeBrowserInternal(false));
        this.logger.info("browser_unloaded_idle");
      }).catch(() => undefined);
    }, this.config.idleUnloadMs);
    this.idleTimer.unref();
  }

  private cancelIdleSuspend(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private schedulePersistTabs(): void {
    if (!this.tabsPersistenceReady || this.tabPersistTimer) return;
    this.tabPersistTimer = setTimeout(() => {
      this.tabPersistTimer = null;
      void this.persistTabsNow();
    }, 300);
    this.tabPersistTimer.unref();
  }

  private cancelTabPersistence(): void {
    if (this.tabPersistTimer) {
      clearTimeout(this.tabPersistTimer);
      this.tabPersistTimer = null;
    }
  }

  private async persistTabsNow(): Promise<void> {
    if (!this.tabsPersistenceReady || !this.context) return;
    const tabs = Array.from(this.tabs.values()).filter((tab) => !tab.removed);
    const activeIndex = tabs.findIndex((tab) => tab.id === this.activeTabId);
    const session = buildTabSession(
      tabs.map((tab) => ({ url: tab.url })),
      activeIndex,
    );
    try {
      await writeTabSession(this.tabSessionFile, session);
    } catch {
      this.logger.warn("tab_session_persist_failed");
    }
  }

  private async readProfileOwner(): Promise<string | null> {
    try {
      const value = await fsp.readFile(this.profileMarker, "utf8");
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }

  private async writeProfileOwner(workspaceId: string): Promise<void> {
    await fsp.mkdir(this.config.profileDir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(this.profileMarker, `${workspaceId}\n`, { mode: 0o600 });
  }

  private async wipeProfile(): Promise<void> {
    await fsp.mkdir(this.config.profileDir, { recursive: true, mode: 0o700 });
    // PROFILE_DIR is a volume mount point. Removing the directory itself
    // fails on a read-only root filesystem (and is wrong for a mount point),
    // so erase its contents while keeping the directory in place.
    const entries = await fsp.readdir(this.config.profileDir);
    for (const entry of entries) {
      await fsp.rm(path.join(this.config.profileDir, entry), { recursive: true, force: true });
    }
    await this.cleanupUploads();
  }

  private async cleanupUploads(): Promise<void> {
    try {
      await fsp.rm(this.uploadRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  private async launchBrowserInternal(): Promise<void> {
    if (this.context) return;
    if (this.externalChrome) {
      const stale = this.externalChrome;
      this.externalChrome = null;
      await stopExternalChrome(stale).catch(() => undefined);
    }
    this.tabsPersistenceReady = false;
    this.suppressStartUrlForNextLaunch = false;
    await fsp.mkdir(this.config.profileDir, { recursive: true, mode: 0o700 });
    await this.removeStaleSingletonFiles();
    if (this.config.browserEngine === "chrome-headed") {
      try {
        const migration = await clearLegacyCloudflareCookies(this.config.profileDir);
        if (!migration.skipped) {
          this.logger.info("cloudflare_cookie_migration", {
            removed: migration.removed,
            databases: migration.databases,
          });
        }
      } catch (error) {
        this.logger.warn("cloudflare_cookie_migration_failed", {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const args = [
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-quic",
      "--dns-prefetch-disable",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-breakpad",
      "--disable-crash-reporter",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-sync",
      "--disable-extensions",
      "--mute-audio",
      "--no-first-run",
      "--no-default-browser-check",
      "--password-store=basic",
      "--disk-cache-size=104857600",
      "--media-cache-size=52428800",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    ];
    if (this.config.egressProxy) {
      args.push(`--proxy-server=${this.config.egressProxy}`, "--proxy-bypass-list=<-loopback>");
    }
    if (process.env.BROWSER_LOCALE) args.push(`--lang=${process.env.BROWSER_LOCALE}`);
    const browserEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: process.env.HOME ?? "/home/pwuser",
      LANG: process.env.LANG ?? "C.UTF-8",
      TMPDIR: os.tmpdir(),
    };
    const externalEnv: Record<string, string> = { ...browserEnv };
    if (process.env.DISPLAY) externalEnv.DISPLAY = process.env.DISPLAY;
    if (process.env.XDG_RUNTIME_DIR) externalEnv.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
    if (process.env.BROWSER_TIMEZONE) externalEnv.TZ = process.env.BROWSER_TIMEZONE;
    let context: BrowserContext;
    let externalChrome: ExternalChromeHandle | null = null;
    try {
      if (this.config.browserEngine === "chrome-headed") {
        if (!process.env.DISPLAY) {
          throw new Error("DISPLAY is required for BROWSER_ENGINE=chrome-headed");
        }
        externalChrome = await launchExternalChrome({
          executablePath: this.config.browserExecutablePath ?? "/usr/bin/google-chrome-stable",
          profileDir: this.config.profileDir,
          args: buildExternalChromeArgs({
            egressProxy: this.config.egressProxy,
            locale: process.env.BROWSER_LOCALE,
          }),
          env: externalEnv,
          startupTimeoutMs: 30_000,
        });
        context = externalChrome.context;
      } else {
        context = await chromium.launchPersistentContext(this.config.profileDir, {
          headless: true,
          viewport: null,
          acceptDownloads: true,
          chromiumSandbox: true,
          args,
          env: browserEnv,
          ...(process.env.BROWSER_TIMEZONE ? { timezoneId: process.env.BROWSER_TIMEZONE } : {}),
          ...(process.env.BROWSER_LOCALE ? { locale: process.env.BROWSER_LOCALE } : {}),
        });
      }
    } catch (launchError) {
      this.logger.debug("browser_launch_error", {
        name: launchError instanceof Error ? launchError.name : "unknown",
        detail: launchError instanceof Error ? launchError.message : String(launchError),
      });
      this.lastError = "Не удалось запустить браузер";
      this.logger.error("browser_launch_failed");
      throw new Error("browser_launch_failed");
    }

    this.context = context;
    this.externalChrome = externalChrome;
    this.browserStartedAt = new Date();
    this.lastError = null;
    this.viewport = normalizeViewport(this.viewport.width, this.viewport.height);
    this.logger.info("browser_launched", { engine: this.config.browserEngine });

    context.on("close", () => {
      if (this.context === context) {
        this.handleContextClosedUnexpectedly(context);
      }
    });
    if (externalChrome) {
      externalChrome.process.once("exit", () => {
        if (this.disposing || this.context !== context) return;
        this.handleContextClosedUnexpectedly(context);
      });
    }
    try {
      await context.grantPermissions(["clipboard-write"]);
    } catch {
      this.logger.warn("clipboard_write_permission_unavailable");
    }
    if (this.config.browserEngine !== "chrome-headed") {
      await context.exposeBinding("__rbClipboardWrite", async (source, payload) => {
        this.handlePageClipboardWrite(source.page, payload);
      });
      await context.addInitScript({ content: CLIPBOARD_INIT_SCRIPT });
    }

    const existing = context.pages();
    if (this.config.browserEngine === "chrome-headed") {
      for (const page of existing) {
        const normalized = normalizeStartupTabUrl(page.url(), this.workspace?.startUrl);
        if (normalized !== page.url()) {
          await page.goto(normalized, { waitUntil: "commit", timeout: 15_000 }).catch(() => {
            this.logger.warn("tab_restore_failed");
          });
        }
      }
    }
    for (const page of existing) {
      await this.attachPageInternal(page, false);
    }
    const savedTabs = await readTabSession(this.tabSessionFile);
    const restoredByChromium = existing.some((page) => isRestorableTabUrl(page.url()));
    if (savedTabs && !restoredByChromium) {
      try {
        const reusable = Array.from(this.tabs.values()).filter((tab) => !isRestorableTabUrl(tab.url));
        const opened: TabState[] = [];
        const navigations: Array<Promise<void>> = [];
        for (const savedTab of savedTabs.tabs) {
          let tab = reusable.shift() ?? null;
          if (!tab) {
            const page = await context.newPage();
            tab = await this.attachPageInternal(page, false);
          }
          if (!tab) continue;
          opened.push(tab);
          const restoreUrl =
            this.config.browserEngine === "chrome-headed"
              ? normalizeStartupTabUrl(savedTab.url, this.workspace?.startUrl)
              : savedTab.url;
          navigations.push(
            tab.page
              .goto(restoreUrl, { waitUntil: "commit", timeout: 15_000 })
              .then(() => undefined)
              .catch(() => {
                this.logger.warn("tab_restore_failed");
              }),
          );
        }
        await Promise.allSettled(navigations);
        const active = opened[Math.min(savedTabs.activeIndex, opened.length - 1)];
        if (active) await this.activateTabInternal(active.id);
        this.suppressStartUrlForNextLaunch = true;
      } finally {
        // Restoration is complete before the page event handler is installed.
      }
    } else if (restoredByChromium) {
      this.suppressStartUrlForNextLaunch = true;
    }
    if (this.tabs.size === 0) {
      const page = await context.newPage();
      await this.attachPageInternal(page, true);
    } else if (!this.activeTabId) {
      const first = Array.from(this.tabs.values())[0];
      if (first) await this.activateTabInternal(first.id);
    }
    context.on("page", (page) => {
      if (this.context !== context) return;
      void this.enqueueMutation(() => this.attachPageInternal(page, true)).catch(() => undefined);
    });
    this.tabsPersistenceReady = true;
    this.schedulePersistTabs();
    this.startTitlePolling();
  }

  private async removeStaleSingletonFiles(): Promise<void> {
    for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
      await fsp.rm(path.join(this.config.profileDir, name), { force: true }).catch(() => undefined);
    }
  }

  private handleContextClosedUnexpectedly(context: BrowserContext): void {
    if (this.disposing || this.context !== context) return;
    this.client?.video?.close();
    this.logger.error("browser_crashed");
    void this.persistTabsNow();
    const external = this.externalChrome;
    this.externalChrome = null;
    if (external) {
      void stopExternalChrome(external).catch(() => undefined);
    }
    this.context = null;
    this.tabsPersistenceReady = false;
    this.cancelTabPersistence();
    this.browserStartedAt = null;
    this.stopTitlePolling();
    this.cancelIdleSuspend();
    this.cancelFocusRefresh();
    this.lastFocusEmitted = null;
    this.tabs.clear();
    this.tabsByPage.clear();
    this.activeTabId = null;
    this.previousActiveTabId = null;
    this.lastError = "Браузер был остановлен из-за ошибки";
    const session = this.client;
    if (session) {
      session.ready = false;
      if (session.ws.readyState === WebSocket.OPEN) {
        this.sendError(session, "browser_disconnected", "Браузер был остановлен из-за ошибки");
        try {
          session.ws.close(1011, "browser_disconnected");
        } catch {
          // ignore
        }
      }
    }
  }

  private stopTitlePolling(): void {
    if (this.titleTimer) {
      clearInterval(this.titleTimer);
      this.titleTimer = null;
    }
  }

  private startTitlePolling(): void {
    this.stopTitlePolling();
    this.titleTimer = setInterval(() => {
      void this.pollTabTitles();
    }, 1000);
    this.titleTimer.unref();
  }

  private async pollTabTitles(): Promise<void> {
    if (this.titlePollBusy || !this.context || !this.client?.ready) return;
    this.titlePollBusy = true;
    try {
      let changed = false;
      await Promise.all(
        Array.from(this.tabs.values()).map(async (tab) => {
          if (tab.removed) return;
          try {
            const title = clampString(await tab.page.title(), 300);
            const url = clampString(tab.page.url(), 4096);
            if (title !== tab.title || url !== tab.url) {
              tab.title = title;
              tab.url = url;
              changed = true;
            }
          } catch {
            // The page may be navigating or closing.
          }
        }),
      );
      if (changed) this.scheduleEmitTabs();
      if (changed) this.schedulePersistTabs();
    } finally {
      this.titlePollBusy = false;
    }
  }

  private async attachPageInternal(page: Page, activate: boolean): Promise<TabState | null> {
    if (!this.context || this.disposing) return null;
    const existing = this.tabsByPage.get(page);
    if (existing && !existing.removed) {
      if (activate) await this.activateTabInternal(existing.id);
      return existing;
    }
    if (page.isClosed()) return null;
    let cdp: CDPSession;
    try {
      cdp = await this.context.newCDPSession(page);
    } catch {
      return null;
    }
    const tab: TabState = {
      document: 0,
      navigation: 0,
      id: randomUUID(),
      page,
      cdp,
      title: "",
      url: clampString(page.url(), 4096),
      active: false,
      screencastActive: false,
      touchEmulated: false,
      touchActive: false,
      removed: false,
    };
    this.tabs.set(tab.id, tab);
    this.tabsByPage.set(page, tab);
    if (this.config.browserEngine === "chrome-headed") {
      await this.installChromeHeadedClipboardInternal(page, cdp);
    }
    await this.installFocusTrackerInternal(tab);
    cdp.on("Page.screencastFrame", (event) => {
      void this.handleScreencastFrame(tab, event);
    });
    page.on("framenavigated", (frame) => {
      if (tab.removed) return;
      if (frame === page.mainFrame()) {
        tab.document++;
        tab.url = clampString(page.url(), 4096);
        this.scheduleEmitTabs();
        this.schedulePersistTabs();
      }
    });
    page.on("close", () => {
      if (this.disposing || this.context === null) return;
      void this.enqueueMutation(() => this.removeTabInternal(tab, true)).catch(() => undefined);
    });
    page.on("filechooser", (chooser) => {
      this.handleFileChooser(tab, chooser);
    });
    page.on("download", (download) => {
      void this.handleDownload(download).catch(() => {
        this.logger.warn("download_failed");
      });
    });
    page.on("crash", () => {
      this.lastError = "Вкладка браузера аварийно завершилась";
      this.logger.warn("page_crashed");
    });
    if (activate || !this.activeTabId) {
      await this.activateTabInternal(tab.id);
    } else {
      this.scheduleEmitTabs();
    }
    // A popup can have its final title before the first polling interval.
    // Update and notify together, otherwise the next poll sees no change
    // and the UI keeps the initial empty title while showing the new window.
    void this.pollTabTitles();
    this.schedulePersistTabs();
    return tab;
  }

  private async installChromeHeadedClipboardInternal(
    page: Page,
    cdp: CDPSession,
  ): Promise<void> {
    cdp.on("Runtime.bindingCalled", (event) => {
      if (event.name !== "__rbClipboardWrite") return;
      this.handlePageClipboardWrite(page, event.payload);
    });
    await cdp.send("Page.enable").catch(() => undefined);
    cdp.on("Page.frameNavigated", (event) => {
      if (event.frame.parentId) return;
      // CDP bindings are lost when the main frame creates a new document.
      void cdp.send("Runtime.addBinding", { name: "__rbClipboardWrite" }).catch(() => undefined);
    });
    await cdp.send("Runtime.addBinding", { name: "__rbClipboardWrite" }).catch(() => undefined);
    await cdp
      .send("Page.addScriptToEvaluateOnNewDocument", { source: CLIPBOARD_INIT_SCRIPT })
      .catch(() => undefined);
    await cdp.send("Runtime.evaluate", { expression: CLIPBOARD_INIT_SCRIPT }).catch(() => undefined);
  }

  private async installFocusTrackerInternal(tab: TabState): Promise<void> {
    const { cdp } = tab;
    cdp.on("Runtime.bindingCalled", (event) => {
      if (event.name !== FOCUS_BINDING_NAME || tab.removed) return;
      // The page only tells us that focus may have moved; the state itself is
      // computed by the agent, so a page cannot inject arbitrary metadata.
      this.scheduleFocusRefresh(tab, 40);
    });
    cdp.on("Page.frameNavigated", (event) => {
      if (tab.removed) return;
      // Raw CDP bindings are lost when a document is replaced. Re-register for
      // the new document and recompute focus once it has had time to run its
      // own autofocus handlers.
      void cdp.send("Runtime.addBinding", { name: FOCUS_BINDING_NAME }).catch(() => undefined);
      if (!event.frame.parentId) {
        this.lastFocusEmitted = null;
      }
      this.scheduleFocusRefresh(tab, 60);
    });
    await cdp.send("Page.enable").catch(() => undefined);
    await cdp.send("Runtime.addBinding", { name: FOCUS_BINDING_NAME }).catch(() => undefined);
    await cdp
      .send("Page.addScriptToEvaluateOnNewDocument", { source: FOCUS_TRACKER_SCRIPT })
      .catch(() => undefined);
    for (const frame of tab.page.frames()) {
      await frame.evaluate(FOCUS_TRACKER_SCRIPT).catch(() => undefined);
    }
  }

  private cancelFocusRefresh(): void {
    this.focusRefreshSerial += 1;
    if (this.focusRefreshTimer) {
      clearTimeout(this.focusRefreshTimer);
      this.focusRefreshTimer = null;
    }
  }

  private scheduleFocusRefresh(tab: TabState, delayMs = 40): void {
    if (tab.removed || this.activeTabId !== tab.id) return;
    if (!this.client?.ready) return;
    this.focusRefreshSerial += 1;
    if (this.focusRefreshTimer) clearTimeout(this.focusRefreshTimer);
    this.focusRefreshTimer = setTimeout(() => {
      this.focusRefreshTimer = null;
      void this.refreshFocusStateInternal(tab);
    }, delayMs);
    this.focusRefreshTimer.unref();
  }

  private async refreshFocusStateInternal(tab: TabState): Promise<void> {
    if (tab.removed || this.activeTabId !== tab.id) return;
    const session = this.client;
    if (!session?.ready) return;
    const serial = this.focusRefreshSerial;
    let metadata: FocusMetadata;
    try {
      metadata = await inspectFocusState(tab.page);
    } catch {
      return;
    }
    if (serial !== this.focusRefreshSerial) return;
    if (tab.removed || this.activeTabId !== tab.id || this.client !== session || !session.ready) {
      return;
    }
    const key = focusStateKey(tab.id, metadata);
    if (
      this.lastFocusEmitted &&
      this.lastFocusEmitted.tabId === tab.id &&
      this.lastFocusEmitted.key === key
    ) {
      return;
    }
    this.lastFocusEmitted = { tabId: tab.id, key };
    this.focusStateRevision += 1;
    const event: FocusStateEvent = {
      type: "focusState",
      tabId: tab.id,
      revision: this.focusStateRevision,
      focusId: metadata.focusId,
      kind: metadata.kind,
      editable: metadata.editable,
      multiline: metadata.multiline,
      ...(metadata.sensitive ? { sensitive: true } : {}),
      ...(metadata.inputMode ? { inputMode: metadata.inputMode } : {}),
      ...(metadata.enterKeyHint ? { enterKeyHint: metadata.enterKeyHint } : {}),
    };
    this.sendJson(session, event);
  }

  private activeTabInternal(): TabState | null {
    if (!this.activeTabId) return null;
    const tab = this.tabs.get(this.activeTabId);
    return tab && !tab.removed ? tab : null;
  }

  private async activateTabInternal(tabId: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.removed || !this.context) return;
    this.logger.debug("tab_activate_start");
    const previous = this.activeTabId;
    if (previous === tabId) {
      // A page event may ask to activate the page that is already active
      // (for example after context.newPage() when the caller also attaches
      // it explicitly). Re-capturing a screenshot while a navigation is in
      // progress is unnecessary and can stall the mutation queue.
      return;
    }
    if (this.client) this.releaseKeys(this.client);
    this.previousActiveTabId = previous;
    this.client?.video?.pause();
    const previousTab = previous ? this.tabs.get(previous) : undefined;
    if (previousTab && !previousTab.removed) {
      await this.stopScreencastInternal(previousTab);
    }
    this.logger.debug("tab_activate_screencast_stopped");
    // The XID is shared by Chrome tabs. Until Chrome confirms the
    // activation there is no safe target, including for a concurrent retry.
    this.activeTabId = null;
    if (previousTab) previousTab.active = false;
    try {
      await tab.page.bringToFront();
      this.logger.debug("tab_activate_front");
      await this.applyViewportToTabInternal(tab);
      this.logger.debug("tab_activate_viewport");
      if (tab.removed || tab.page.isClosed()) throw new Error("tab_closed");
    } catch {
      this.logger.warn("tab_activation_failed");
      // Reconfirm the previous page, including its viewport, before showing
      // any pixels. activeTabId is null, so a failed restore cannot recurse.
      if (previousTab?.page && !previousTab.removed && !previousTab.page.isClosed() && !this.disposing) {
        await this.activateTabInternal(previousTab.id);
      } else {
        this.emitTabs();
      }
      return;
    }
    this.activeTabId = tab.id;
    tab.active = true;
    this.emitTabs();
    this.schedulePersistTabs();
    this.lastFocusEmitted = null;
    this.scheduleFocusRefresh(tab, 30);
    this.logger.debug("tab_activate_emitted");
    if (this.client?.ready) {
      await this.startScreencastInternal(tab);
      this.logger.debug("tab_activate_screencast_started");
      await this.sendScreenshotInternal(tab);
      this.logger.debug("tab_activate_screenshot_sent");
    }
  }

  private async removeTabInternal(tab: TabState, pageAlreadyClosed: boolean, destination?: InputTarget | null): Promise<void> {
    if (tab.removed) return;
    if (tab.active && this.client) this.releaseKeys(this.client);
    if (tab.active) this.client?.video?.pause();
    tab.removed = true;
    if (tab.screencastActive) {
      await this.stopScreencastInternal(tab);
    }
    this.tabs.delete(tab.id);
    this.tabsByPage.delete(tab.page);
    if (this.previousActiveTabId === tab.id) this.previousActiveTabId = null;
    const wasActive = this.activeTabId === tab.id;
    if (wasActive) this.activeTabId = null;
    const previous = this.previousActiveTabId ? this.tabs.get(this.previousActiveTabId) : undefined;
    const fallback = previous && !previous.removed ? previous : Array.from(this.tabs.values()).at(-1);
    const next = this.target(fallback ?? null);
    if (!pageAlreadyClosed) {
      try {
        await tab.page.close({ runBeforeUnload: false });
      } catch {
        // ignore
      }
    }
    if (wasActive && this.context && !this.disposing) {
      if (fallback) {
        await this.activateTabInternal(fallback.id);
        if (destination && fallback === this.activeTabInternal()) Object.assign(destination, next);
      } else {
        try {
          const page = await this.context.newPage();
          const created = await this.attachPageInternal(page, true);
          if (destination && created && created === this.activeTabInternal()) Object.assign(destination, this.target(created));
        } catch {
          // Browser is shutting down.
        }
      }
    }
    this.emitTabs();
    this.schedulePersistTabs();
  }

  private emitTabs(): void {
    const session = this.client;
    if (!session?.ready) return;
    const tabs: TabInfo[] = Array.from(this.tabs.values())
      .filter((tab) => !tab.removed)
      .map((tab) => ({
        id: tab.id,
        title: tab.title,
        url: tab.url,
        active: tab.id === this.activeTabId,
      }));
    this.sendJson(session, { type: "tabs", tabs });
  }

  private scheduleEmitTabs(): void {
    if (this.tabEmitTimer) return;
    this.tabEmitTimer = setTimeout(() => {
      this.tabEmitTimer = null;
      this.emitTabs();
    }, 60);
    this.tabEmitTimer.unref();
  }

  private async refreshTabsMetadata(): Promise<void> {
    await Promise.all(
      Array.from(this.tabs.values()).map(async (tab) => {
        if (tab.removed) return;
        try {
          tab.url = clampString(tab.page.url(), 4096);
          tab.title = clampString(await tab.page.title(), 300);
        } catch {
          // ignore transient navigation errors
        }
      }),
    );
  }

  private async applyViewportToActiveInternal(): Promise<void> {
    const tab = this.activeTabInternal();
    if (tab) await this.applyViewportToTabInternal(tab);
  }

  private async applyViewportToTabInternal(tab: TabState): Promise<void> {
    await tab.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: this.viewport.width,
      height: this.viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  private async startScreencastInternal(tab: TabState): Promise<void> {
    if (!this.client?.ready || this.client.hidden || this.activeTabId !== tab.id || tab.removed) return;
    const session = this.client;
    if (session.video) {
      // Keep the last JPEG on the client, but never sample the transient
      // desktop geometry while measureWindow clears device metrics.
      const { video, generation } = session;
      const valid = () => this.client === session && session.ready && !session.hidden &&
        session.video === video && session.generation === generation && this.activeTabInternal() === tab;
      if (session.recovering && tab.screencastActive) await this.stopScreencastInternal(tab);
      if (!valid()) return;
      await video.show(tab.cdp, this.externalChrome?.process.pid, this.viewport, session.quality);
      if (!valid() || !session.recovering) return;
    }
    if (tab.screencastActive) return;
    this.clearPendingScreencastFrame();
    this.lastFrameSentAt = 0;
    const preset = STREAM_PRESETS[this.client.quality];
    try {
      await tab.cdp.send("Page.enable");
      await tab.cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: preset.jpegQuality,
        everyNthFrame: 1,
      });
      tab.screencastActive = true;
    } catch {
      tab.screencastActive = false;
      this.logger.warn("screencast_start_failed");
    }
  }

  private async stopScreencastInternal(tab: TabState): Promise<void> {
    if (!tab.screencastActive) return;
    tab.screencastActive = false;
    this.clearPendingScreencastFrame();
    this.client?.framePump?.clearPending();
    try {
      await tab.cdp.send("Page.stopScreencast");
    } catch {
      // A closed page or detached CDP session does not need cleanup.
    }
  }

  private async stopActiveScreencastInternal(): Promise<void> {
    const tab = this.activeTabInternal();
    if (tab) await this.stopScreencastInternal(tab);
  }

  private async sendScreenshotInternal(tab: TabState): Promise<void> {
    const session = this.client;
    if (!session?.ready || (session.video && !session.recovering) || session.hidden || tab.removed) return;
    const generation = session.generation;
    this.clearPendingScreencastFrame();
    try {
      const preset = STREAM_PRESETS[session.quality];
      const result = await tab.cdp.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: preset.jpegQuality,
        fromSurface: true,
      });
      if (tab.active && !tab.removed && !session.hidden && session.generation === generation) {
        this.sendFrame(session, Buffer.from(result.data, "base64"));
      }
    } catch {
      // Navigation or tab shutdown can invalidate a screenshot.
    }
  }

  private sendFrame(session: ClientSession, jpeg: Buffer): void {
    if (this.client !== session || !session.ready || (session.video && !session.recovering) || !session.framePump) return;
    const frame = Buffer.allocUnsafe(jpeg.length + 1);
    frame[0] = BINARY_FRAME_JPEG;
    jpeg.copy(frame, 1);
    session.framePump.push(frame);
  }

  private async handleScreencastFrame(
    tab: TabState,
    event: { data: string; sessionId: number },
  ): Promise<void> {
    const owner = this.client;
    const generation = owner?.generation;
    try {
      await tab.cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId });
    } catch {
      return;
    }
    const session = this.client;
    if (
      !session?.ready || session !== owner || session.generation !== generation ||
      session.hidden ||
      !tab.screencastActive ||
      tab.removed ||
      this.activeTabId !== tab.id
    ) {
      return;
    }
    const now = Date.now();
    const preset = STREAM_PRESETS[session.quality];
    if (this.lastFrameSentAt > 0 && now - this.lastFrameSentAt < preset.minIntervalMs) {
      this.queuePendingScreencastFrame(tab, event.data);
      return;
    }
    this.clearPendingScreencastFrame();
    this.lastFrameSentAt = now;
    this.sendFrame(session, Buffer.from(event.data, "base64"));
  }

  private clearPendingScreencastFrame(): void {
    if (this.pendingScreencastFrame) {
      clearTimeout(this.pendingScreencastFrame.timer);
      this.pendingScreencastFrame = null;
    }
  }

  private queuePendingScreencastFrame(tab: TabState, data: string): void {
    this.clearPendingScreencastFrame();
    const owner = this.client;
    const generation = owner?.generation;
    const timer = setTimeout(() => {
      const pending = this.pendingScreencastFrame;
      this.pendingScreencastFrame = null;
      if (!pending) return;
      const session = this.client;
      const currentTab = this.tabs.get(pending.tabId);
      if (
        !session?.ready || session !== owner || session.generation !== generation ||
        session.hidden ||
        !currentTab ||
        currentTab.removed ||
        this.activeTabId !== currentTab.id
      ) {
        return;
      }
      this.lastFrameSentAt = Date.now();
      this.sendFrame(session, Buffer.from(pending.data, "base64"));
    }, FRAME_QUIET_MS);
    timer.unref();
    this.pendingScreencastFrame = { tabId: tab.id, data, timer };
  }

  private async handleCommand(session: ClientSession, message: ClientMessage,
      destination: InputTarget | null, target: InputTarget): Promise<void> {
    if (this.client !== session || !this.context) return;
    session.video?.handle(message);
    this.logger.debug("browser_command", { command: message.type });
    switch (message.type) {
      case "resize": {
        if (this.viewport.width === message.width && this.viewport.height === message.height) return;
        this.viewport = normalizeViewport(message.width, message.height);
        await this.enqueueMutation(async () => {
          const tab = this.activeTabInternal();
          if (session.video && tab && !session.hidden) {
            await this.startScreencastInternal(tab);
            if (session.recovering) await this.sendScreenshotInternal(tab);
          }
          else await this.applyViewportToActiveInternal();
        });
        this.sendJson(session, {
          type: "viewport",
          width: this.viewport.width,
          height: this.viewport.height,
        });
        return;
      }
      case "mouse": {
        const tab = this.activeTabInternal();
        if (!tab) return;
        const button =
          message.button === "right" ? "right" : message.button === "middle" ? "middle" : "left";
        const buttonMask = button === "right" ? 2 : button === "middle" ? 4 : 1;
        if (message.action === "wheel") {
          await tab.cdp.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: message.x,
            y: message.y,
            deltaX: message.deltaX ?? 0,
            deltaY: message.deltaY ?? 0,
            modifiers: message.modifiers ? modifierMask(message.modifiers) : 0,
          });
          return;
        }
        const type =
          message.action === "move"
            ? "mouseMoved"
            : message.action === "down"
              ? "mousePressed"
              : "mouseReleased";
        const buttons =
          message.buttons ??
          (message.action === "down" ? buttonMask : message.action === "up" ? 0 : buttonMask);
        await tab.cdp.send("Input.dispatchMouseEvent", {
          type,
          x: message.x,
          y: message.y,
          button: message.action === "move" && buttons === 0 ? "none" : button,
          buttons,
          clickCount: message.clickCount ?? 1,
          modifiers: message.modifiers ? modifierMask(message.modifiers) : 0,
        });
        if (message.action !== "move") this.scheduleFocusRefresh(tab, 60);
        return;
      }
      case "key": {
        const tab = this.activeTabInternal();
        if (!tab) return;
        let key = message.key;
        let code = message.code;
        let keyCode = message.keyCode;
        const modifiers = message.modifiers;
        if (key === "Meta" || code.startsWith("Meta")) {
          key = "Control";
          code = "ControlLeft";
          keyCode = 17;
        }
        const effectiveCtrl = modifiers.ctrl || modifiers.meta;
        const altGr = modifiers.ctrl && modifiers.alt;
        const allowText =
          message.text !== undefined &&
          message.text.length > 0 &&
          (!effectiveCtrl || altGr) &&
          !modifiers.meta;
        let text: string | undefined;
        if (message.action === "down" && allowText) {
          text = message.text;
        } else if (
          message.action === "down" &&
          key === "Enter" &&
          !effectiveCtrl &&
          !modifiers.alt &&
          message.text === undefined
        ) {
          text = "\r";
        }
        const windowsVirtualKeyCode = keyCode || codeFallbackVk(code);
        session.heldKeys.set(message.code || message.key, { tab, key, code, vk: windowsVirtualKeyCode });
        await tab.cdp.send("Input.dispatchKeyEvent", {
          type: message.action === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown",
          key,
          code,
          modifiers: modifierMask({ ...modifiers, meta: false }),
          windowsVirtualKeyCode,
          nativeVirtualKeyCode: windowsVirtualKeyCode,
          text,
          unmodifiedText: text,
        });
        if (
          message.action === "down" &&
          (key === "Tab" || key === "Escape" || key === "Enter")
        ) {
          this.scheduleFocusRefresh(tab, 60);
        }
        return;
      }
      case "touch": {
        const tab = this.activeTabInternal();
        if (!tab) return;
        if (!tab.touchEmulated) {
          await tab.cdp.send("Emulation.setTouchEmulationEnabled", {
            enabled: true,
            maxTouchPoints: 1,
          });
          tab.touchEmulated = true;
        }
        const touchPoint = {
          x: message.x,
          y: message.y,
          radiusX: 1,
          radiusY: 1,
          force: 1,
          id: 1,
        };
        if (message.action === "start") tab.touchActive = true;
        if (!tab.touchActive) return;
        if (message.action === "end" || message.action === "cancel") tab.touchActive = false;
        const type =
          message.action === "start"
            ? "touchStart"
            : message.action === "move"
              ? "touchMove"
              : message.action === "cancel"
                ? "touchCancel"
                : "touchEnd";
        await tab.cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" || type === "touchCancel" ? [] : [touchPoint],
          modifiers: modifierMask(message.modifiers),
        });
        if (message.action !== "move") this.scheduleFocusRefresh(tab, 60);
        return;
      }
      case "insertText": {
        const tab = this.activeTabInternal();
        if (!tab || message.text.length === 0) return;
        await tab.cdp.send("Input.insertText", { text: message.text });
        return;
      }
      case "navigate": {
        const tab = this.activeTabInternal();
        if (tab) this.navigate(session, tab, normalizeNavigationUrl(message.url));
        return;
      }
      case "history": {
        const tab = this.activeTabInternal();
        if (tab) this.navigate(session, tab, null, message.action);
        return;
      }
      case "tab.new": {
        const url = message.url ? normalizeNavigationUrl(message.url) : null;
        const tab = await this.enqueueMutation(async () => {
          if (!this.context || this.client !== session) return null;
          const page = await this.context.newPage();
          return this.attachPageInternal(page, true);
        });
        if (tab && tab === this.activeTabInternal() && this.client === session) {
          if (destination) Object.assign(destination, this.target(tab));
          if (url) this.navigate(session, tab, url);
        }
        this.emitTabs();
        return;
      }
      case "tab.close": {
        const tab = this.tabs.get(message.tabId);
        if (!tab) return;
        await this.enqueueMutation(async () => {
          // A background close cannot change the intended document even if
          // its close event waits for a new document to commit elsewhere.
          const closingTarget = target.tab === tab;
          if (destination && !closingTarget) Object.assign(destination, target);
          await this.removeTabInternal(tab, false, closingTarget ? destination : null);
        });
        return;
      }
      case "tab.switch": {
        if (!this.tabs.has(message.tabId)) return;
        await this.enqueueMutation(() => this.activateTabInternal(message.tabId));
        return;
      }
      case "clipboard.copy":
      case "clipboard.cut": {
        await this.handleCopyOrCut(session, message.requestId, message.type === "clipboard.cut" ? "cut" : "copy");
        return;
      }
      case "clipboard.paste": {
        await this.handlePaste(session, message.text, message.mode);
        return;
      }
      case "stream": {
        session.quality = message.quality;
        if (session.video) return;
        await this.enqueueMutation(async () => {
          const tab = this.activeTabInternal();
          if (!tab) return;
          await this.stopScreencastInternal(tab);
          await this.startScreencastInternal(tab);
        });
        return;
      }
      case "visibility": {
        if (session.hidden === message.hidden) return;
        session.hidden = message.hidden;
        if (session.hidden) {
          session.video?.pause();
          this.releaseKeys(session);
        }
        await this.enqueueMutation(async () => {
          if (this.client !== session) return;
          const tab = this.activeTabInternal();
          if (!tab) return;
          if (session.hidden) {
            await this.stopScreencastInternal(tab);
          } else {
            await this.startScreencastInternal(tab);
            await this.sendScreenshotInternal(tab);
            this.scheduleFocusRefresh(tab, 60);
          }
        });
        return;
      }
      case "ping":
        this.sendJson(session, { type: "pong", nonce: message.nonce });
        return;
      case "filechooser.select":
        return;
    }
  }

  private navigateStartUrl(session: ClientSession): void {
    const tab = this.activeTabInternal();
    if (!tab) return;
    try {
      this.navigate(session, tab, normalizeNavigationUrl(session.startUrl));
    } catch { /* start URL is optional */ }
  }

  private navigate(session: ClientSession, tab: TabState, url: string | null, action?: "back" | "forward" | "reload"): void {
    const attempt = ++tab.navigation;
    const document = tab.document;
    const current = () => this.client === session && session.ready && !tab.removed &&
      this.tabs.get(tab.id) === tab && attempt === tab.navigation && !tab.page.isClosed();
    // Start in order, settle off the input queue. A superseded operation
    // cannot activate a tab, replace metadata, or report a stale error.
    const options = { waitUntil: "commit", timeout: 20_000 } as const;
    const commit = url !== null ? tab.page.goto(url, options)
      : action === "back" ? tab.page.goBack(options)
      : action === "forward" ? tab.page.goForward(options)
      : tab.page.reload(options);
    void commit.then(() => {
      if (!current()) return;
      this.scheduleEmitTabs();
      if (tab.active) this.scheduleFocusRefresh(tab, 80);
      void this.pollTabTitles().catch(() => undefined);
    }, () => {
      if (current() && tab.document === document && tab.active) {
        this.sendError(session, "navigation_failed", "Не удалось открыть страницу");
      }
    });
  }

  private async dispatchShortcut(tab: TabState, letter: string, keyCode: number): Promise<void> {
    await tab.cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: letter,
      code: `Key${letter.toUpperCase()}`,
      modifiers: 2,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
    await tab.cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: letter,
      code: `Key${letter.toUpperCase()}`,
      modifiers: 2,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
  }

  private async handleCopyOrCut(
    session: ClientSession,
    requestId: string,
    action: "copy" | "cut",
  ): Promise<void> {
    const tab = this.activeTabInternal();
    if (!tab) {
      this.sendJson(session, {
        type: "clipboardResult",
        requestId,
        action,
        ok: false,
        text: null,
      });
      return;
    }
    this.suppressClipboardPushUntil = Date.now() + 700;
    const document = tab.document;
    const confirmTarget = () => {
      if (this.client !== session || this.activeTabInternal() !== tab || document !== tab.document) {
        throw new Error("clipboard_target_changed");
      }
    };
    try {
      await tab.page.bringToFront();
      for (const frame of tab.page.frames()) {
        confirmTarget();
        await frame.evaluate(() => {
          (window as unknown as { __rbLastCopy?: string }).__rbLastCopy = "";
        }).catch(() => undefined);
      }
      confirmTarget();
      await this.dispatchShortcut(tab, action === "copy" ? "c" : "x", action === "copy" ? 67 : 88);
      await delay(120);
      confirmTarget();
      let text = await this.readClipboardTextFromFrames(tab);
      if (!text) {
        await delay(180);
        confirmTarget();
        text = await this.readClipboardTextFromFrames(tab);
      }
      confirmTarget();
      this.sendJson(session, {
        type: "clipboardResult",
        requestId,
        action,
        ok: true,
        text: text || null,
      });
    } catch {
      this.sendJson(session, {
        type: "clipboardResult",
        requestId,
        action,
        ok: false,
        text: null,
      });
    }
  }

  private async readClipboardTextFromFrames(tab: TabState): Promise<string> {
    let result = "";
    for (const frame of tab.page.frames()) {
      try {
        const value = await frame.evaluate(() => {
          const global = window as unknown as { __rbLastCopy?: string };
          if (typeof global.__rbLastCopy === "string" && global.__rbLastCopy) return global.__rbLastCopy;
          const selection = window.getSelection ? window.getSelection() : null;
          if (selection && selection.toString()) return selection.toString();
          const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
          if (active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) {
            const start = active.selectionStart;
            const end = active.selectionEnd;
            if (typeof start === "number" && typeof end === "number" && end > start) {
              return String(active.value).slice(start, end);
            }
          }
          return "";
        });
        if (typeof value === "string" && value.length > result.length) result = value;
      } catch {
        // Cross-origin frame may be gone.
      }
    }
    return result.slice(0, 2_000_000);
  }

  private async handlePaste(session: ClientSession, text: string, mode: "native" | "insert"): Promise<void> {
    const tab = this.activeTabInternal();
    if (!tab || text.length === 0) return;
    if (mode === "insert") {
      await tab.cdp.send("Input.insertText", { text });
      return;
    }
    const document = tab.document;
    const valid = () => this.client === session && this.activeTabInternal() === tab && tab.document === document;
    let clipboardSet = false;
    try {
      await tab.page.bringToFront();
      for (const frame of tab.page.frames()) {
        try {
          if (!valid()) return;
          const ok = await frame.evaluate(async (value) => {
            if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") return false;
            await navigator.clipboard.writeText(value);
            return true;
          }, text);
          if (ok) {
            clipboardSet = true;
            break;
          }
        } catch {
          // Try the next frame.
        }
      }
      if (!valid()) return;
      if (clipboardSet) {
        await this.dispatchShortcut(tab, "v", 86);
      } else {
        await tab.cdp.send("Input.insertText", { text });
      }
    } catch {
      this.sendError(session, "clipboard_failed", "Не удалось вставить текст из буфера");
    }
  }

  private handlePageClipboardWrite(page: Page, payload: unknown): void {
    if (typeof payload !== "string" || payload.length === 0 || payload.length > 2_000_000) return;
    if (Date.now() < this.suppressClipboardPushUntil) return;
    const active = this.activeTabInternal();
    if (!active || active.page !== page) return;
    const now = Date.now();
    if (this.lastClipboardPush.text === payload && now - this.lastClipboardPush.at < 1000) return;
    this.lastClipboardPush = { text: payload, at: now };
    const session = this.client;
    if (session?.ready) {
      this.sendJson(session, { type: "clipboardPush", text: payload });
    }
  }

  private handleFileChooser(tab: TabState, chooser: FileChooser): void {
    const session = this.client;
    if (!session?.ready || tab.removed) {
      void chooser.setFiles([]).catch(() => undefined);
      return;
    }
    const id = randomUUID();
    const timer = setTimeout(() => {
      const entry = this.pendingFileChoosers.get(id);
      if (entry) {
        this.pendingFileChoosers.delete(id);
        void entry.chooser.setFiles([]).catch(() => undefined);
      }
    }, 10 * 60_000);
    timer.unref();
    this.pendingFileChoosers.set(id, { id, chooser, tabId: tab.id, timer });
    this.sendJson(session, {
      type: "filechooser",
      chooserId: id,
      multiple: chooser.isMultiple(),
    });
  }

  private cancelPendingFileChoosers(): void {
    for (const entry of this.pendingFileChoosers.values()) {
      clearTimeout(entry.timer);
      void entry.chooser.setFiles([]).catch(() => undefined);
    }
    this.pendingFileChoosers.clear();
  }

  private async handleFileChooserSelection(
    session: ClientSession,
    message: Extract<ClientMessage, { type: "filechooser.select" }>,
  ): Promise<void> {
    if (this.client !== session) return;
    const pending = this.pendingFileChoosers.get(message.chooserId);
    if (!pending) return;
    this.pendingFileChoosers.delete(message.chooserId);
    clearTimeout(pending.timer);
    if (message.fileId === null) {
      await pending.chooser.setFiles([]).catch(() => undefined);
      return;
    }
    if (!message.fileName || !this.workspace) {
      await pending.chooser.setFiles([]).catch(() => undefined);
      this.sendError(session, "file_unavailable", "Файл недоступен");
      return;
    }
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-chooser-"));
    try {
      const target = path.join(directory, safeBaseName(message.fileName));
      await this.fetchOwnedFileToPath(message.fileId, target);
      if (this.client !== session) {
        await pending.chooser.setFiles([]).catch(() => undefined);
        return;
      }
      await pending.chooser.setFiles(target);
      const cleanup = setTimeout(() => {
        void fsp.rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }, 10 * 60_000);
      cleanup.unref();
    } catch {
      await pending.chooser.setFiles([]).catch(() => undefined);
      this.sendError(session, "file_unavailable", "Не удалось передать файл в браузер");
    } finally {
      // The directory is kept for a while for large files; it lives in tmpfs.
    }
  }

  private async fetchOwnedFileToPath(fileId: string, target: string): Promise<void> {
    if (!this.workspace) throw new Error("workspace_missing");
    const response = await fetch(
      `${this.config.appInternalUrl}/internal/files/${encodeURIComponent(fileId)}/content`,
      {
        headers: {
          "x-internal-secret": this.config.internalApiSecret,
          "x-workspace-id": this.workspace.id,
          "x-workspace-token": this.workspace.token,
        },
        signal: AbortSignal.timeout(120_000),
      },
    );
    if (!response.ok) throw new Error("file_fetch_failed");
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (contentLength > this.config.maxFileBytes) throw new Error("file_too_large");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > this.config.maxFileBytes) throw new Error("file_too_large");
    await fsp.writeFile(target, buffer, { mode: 0o600 });
  }

  private async handleDownload(download: Download): Promise<void> {
    const workspace = this.workspace;
    if (!workspace) return;
    const downloadPath = await download.path();
    if (!downloadPath) return;
    try {
      const stats = await fsp.stat(downloadPath);
      if (stats.size > this.config.maxFileBytes) {
        this.sendBrowserError("download_too_large", "Скачанный файл слишком большой");
        return;
      }
      const buffer = await fsp.readFile(downloadPath);
      const fileName = safeBaseName(download.suggestedFilename());
      const form = new FormData();
      form.append("file", new Blob([buffer], { type: "application/octet-stream" }), fileName);
      const response = await fetch(`${this.config.appInternalUrl}/internal/files`, {
        method: "POST",
        headers: {
          "x-internal-secret": this.config.internalApiSecret,
          "x-workspace-id": workspace.id,
          "x-workspace-token": workspace.token,
          "x-file-name-b64": Buffer.from(fileName, "utf8").toString("base64url"),
          "x-file-mime": "application/octet-stream",
        },
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) {
        this.sendBrowserError("download_failed", "Не удалось сохранить скачанный файл");
        return;
      }
      this.logger.info("download_saved", { size: stats.size });
    } catch {
      this.sendBrowserError("download_failed", "Не удалось сохранить скачанный файл");
    } finally {
      await download.delete().catch(() => undefined);
    }
  }

  private sendBrowserError(code: string, message: string): void {
    this.lastError = message;
    const session = this.client;
    if (session?.ready) this.sendError(session, code, message);
  }

  private sendError(session: ClientSession, code: string, message: string): void {
    // Errors must also reach a client whose initialization has not completed.
    this.sendRawJson(session, { type: "error", code, message });
  }

  private sendJson(session: ClientSession, event: AgentEvent): void {
    if (!session.ready) return;
    this.sendRawJson(session, event);
  }

  private sendRawJson(session: ClientSession, event: AgentEvent): void {
    if (session.ws.readyState !== WebSocket.OPEN) return;
    try {
      session.ws.send(JSON.stringify(event));
    } catch {
      // Close handler cleans up.
    }
  }

  private async disposeBrowserInternal(wipe: boolean): Promise<void> {
    this.client?.video?.close();
    const context = this.context;
    const external = this.externalChrome;
    if (!context && !external) {
      if (wipe) await this.wipeProfile();
      return;
    }
    if (!wipe) await this.persistTabsNow();
    this.tabsPersistenceReady = false;
    this.cancelTabPersistence();
    this.disposing = true;
    this.context = null;
    this.externalChrome = null;
    this.stopTitlePolling();
    this.cancelPendingFileChoosers();
    this.cancelFocusRefresh();
    this.lastFocusEmitted = null;
    this.clearPendingScreencastFrame();
    this.tabs.clear();
    this.tabsByPage.clear();
    this.activeTabId = null;
    this.previousActiveTabId = null;
    this.browserStartedAt = null;
    try {
      if (external) {
        await stopExternalChrome(external);
      } else if (context) {
        await context.close();
      }
    } catch {
      // Closing an already closed browser is harmless.
    }
    this.disposing = false;
    if (wipe) {
      await this.wipeProfile();
    } else {
      await this.cleanupUploads();
    }
  }

  async control(action: "restart" | "release"): Promise<void> {
    await this.enqueueLifecycle(async () => {
      this.logger.info("control", { action });
      this.cancelIdleSuspend();
      if (action === "restart") {
        if (this.context || this.externalChrome) {
          await this.enqueueMutation(() => this.disposeBrowserInternal(false));
        }
        return;
      }
      if (this.context || this.externalChrome) {
        await this.enqueueMutation(() => this.disposeBrowserInternal(true));
      } else {
        await this.wipeProfile();
      }
      this.workspace = null;
      this.lastError = null;
      const session = this.client;
      if (session) session.ready = false;
    });
  }

  status(): AgentStatusPayload {
    const resources = this.resourceSampler.sample();
    const running = Boolean(this.context);
    return {
      running,
      browserPid: running ? findBrowserPid(this.config.profileDir) : null,
      workspaceId: this.workspace?.id ?? null,
      memoryBytes: resources.memoryBytes,
      memoryLimitBytes: resources.memoryLimitBytes,
      cpuPercent: resources.cpuPercent,
      idle: !this.client,
      clients: this.client ? 1 : 0,
      startedAt: this.browserStartedAt?.toISOString() ?? null,
      lastError: this.lastError,
    };
  }

  async shutdown(): Promise<void> {
    this.client?.video?.close();
    this.logger.info("shutdown");
    for (const socket of Array.from(this.sockets)) {
      try {
        socket.close(1001, "server_shutdown");
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    this.client = null;
    this.cancelIdleSuspend();
    try {
      await this.enqueueLifecycle(async () => {
        if (this.context || this.externalChrome) {
          await this.enqueueMutation(() => this.disposeBrowserInternal(false));
        }
      });
    } catch {
      // Best-effort shutdown.
    }
  }
}
