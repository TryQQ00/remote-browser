import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router-dom";
import type {
  ClientMessage,
  FileInfo,
  Modifiers,
  ServerEvent,
  StreamQuality,
  TabInfo,
} from "@rb/protocol";
import { useAuth } from "../AuthContext";
import { ApiError, apiRequest, type FilesResponse } from "../api";
import { BrowserConnection, type ConnectionStatus } from "../browserConnection";
import { AppHeader } from "../components/AppHeader";
import { FileChooserModal } from "../components/FileChooserModal";
import { FilesDrawer } from "../components/FilesDrawer";
import { Icon } from "../components/Icon";
import { TextDrawer } from "../components/TextDrawer";
import { Toast, type ToastAction, type ToastMessage, type ToastTone } from "../components/Toast";
import {
  copyTextToClipboard,
  isCoarsePointer,
  normalizeAddressInput,
  readTextFromClipboard,
  triggerDownload,
} from "../utils";

type Panel = "files" | "text" | null;
type ChooserState = { chooserId: string; multiple: boolean };

const QUALITY_LABELS: Record<StreamQuality, string> = {
  low: "Экономия трафика",
  balanced: "Сбалансированное",
  high: "Высокое",
};

const STATUS_LABELS: Record<ConnectionStatus, string> = {
  connecting: "Подключение…",
  reconnecting: "Переподключение…",
  connected: "Онлайн",
  error: "Нет соединения",
};

interface PressedKey {
  key: string;
  code: string;
  keyCode: number;
}

interface PointerState {
  pointerId: number;
  kind: "mouse" | "touch";
  button: "left" | "middle" | "right";
  clickCount: number;
}

function displayUrl(url: string): string {
  return !url || url === "about:blank" ? "" : url;
}

function tabLabel(tab: TabInfo): string {
  return tab.title.trim() || displayUrl(tab.url) || "Новая вкладка";
}

function modifiersOf(event: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): Modifiers {
  return {
    alt: event.altKey,
    ctrl: event.ctrlKey,
    meta: event.metaKey,
    shift: event.shiftKey,
  };
}

function pointerButton(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

export function WorkspacePage({
  preparationSlotId,
  preparationBar,
}: {
  preparationSlotId?: string;
  preparationBar?: ReactNode;
} = {}) {
  const auth = useAuth();
  const navigate = useNavigate();
  const coarsePointer = isCoarsePointer();
  const fullscreenSupported =
    typeof document !== "undefined" && typeof document.documentElement.requestFullscreen === "function";

  const [quality, setQuality] = useState<StreamQuality>(
    auth.user?.preferences.quality ?? "balanced",
  );
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("connecting");
  const [connectionMessage, setConnectionMessage] = useState<string | null>(null);
  const [tabs, setTabs] = useState<TabInfo[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [remoteViewport, setRemoteViewport] = useState({ width: 1280, height: 800 });
  const [address, setAddress] = useState("");
  const [hasFrame, setHasFrame] = useState(false);
  const [activePanel, setActivePanel] = useState<Panel>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [chooser, setChooser] = useState<ChooserState | null>(null);
  const [filesData, setFilesData] = useState<FilesResponse | null>(null);
  const [sharedFilesData, setSharedFilesData] = useState<FilesResponse | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [text, setText] = useState("");
  const [copyBusy, setCopyBusy] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  const connectionRef = useRef<BrowserConnection | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const keyCaptureRef = useRef<HTMLTextAreaElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const workspaceMainRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const chooserRef = useRef<ChooserState | null>(null);
  const eventHandlerRef = useRef<(event: ServerEvent) => void>(() => undefined);
  const frameHandlerRef = useRef<(data: ArrayBuffer) => void>(() => undefined);
  const pendingFrameRef = useRef<ArrayBuffer | null>(null);
  const decodingRef = useRef(false);
  const hasFrameRef = useRef(false);
  const qualityRef = useRef(quality);
  const activeTabIdRef = useRef<string | null>(null);
  const addressFocusedRef = useRef(false);
  const newTabBaselineRef = useRef<{ count: number; activeId: string | null } | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const toastIdRef = useRef(0);
  const uploadingRef = useRef(false);
  const composingRef = useRef(false);
  const supportedKeyUpsRef = useRef<Set<string>>(new Set());
  const pressedKeysRef = useRef<Map<string, PressedKey>>(new Map());
  const pointerStateRef = useRef<PointerState | null>(null);
  const lastClickRef = useRef<{ time: number; x: number; y: number; count: number } | null>(null);
  const wheelHandlerRef = useRef<(event: WheelEvent) => void>(() => undefined);

  qualityRef.current = quality;
  activeTabIdRef.current = activeTabId;
  chooserRef.current = chooser;

  const showToast = useCallback(
    (message: string, tone: ToastTone = "neutral", actions?: ToastAction[], durationMs?: number): void => {
      toastIdRef.current += 1;
      setToast({ id: toastIdRef.current, message, tone, actions, durationMs });
    },
    [],
  );

  const dismissToast = useCallback((): void => setToast(null), []);

  const send = useCallback(
    (message: ClientMessage): boolean => {
      const connection = connectionRef.current;
      if (!connection?.isReady) {
        showToast("Нет соединения с браузером", "error");
        return false;
      }
      const sent = connection.send(message);
      if (!sent) showToast("Не удалось отправить команду браузеру", "error");
      return sent;
    },
    [showToast],
  );

  const scheduleResize = useCallback((): void => {
    if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
    resizeTimerRef.current = window.setTimeout(() => {
      resizeTimerRef.current = null;
      const element = viewportRef.current;
      const connection = connectionRef.current;
      if (!element || !connection?.isReady) return;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const width = Math.min(1920, Math.max(320, Math.round(rect.width)));
      const height = Math.min(1200, Math.max(240, Math.round(rect.height)));
      connection.send({ type: "resize", width, height });
    }, 60);
  }, []);

  const loadFiles = useCallback(
    async (quiet = false): Promise<void> => {
      setFilesLoading(true);
      try {
        const [data, shared] = await Promise.all([
          apiRequest<FilesResponse>("/api/files"),
          apiRequest<FilesResponse>("/api/shared-files"),
        ]);
        setFilesData(data);
        setSharedFilesData(shared);
      } catch (error) {
        if (!quiet) {
          showToast(error instanceof ApiError ? error.message : "Не удалось загрузить файлы", "error");
        }
      } finally {
        setFilesLoading(false);
      }
    },
    [showToast],
  );

  const uploadFile = useCallback(
    async (file: File, scope: "private" | "shared"): Promise<FileInfo | null> => {
      if (uploadingRef.current) return null;
      uploadingRef.current = true;
      setUploading(true);
      const formData = new FormData();
      formData.append("file", file);
      try {
        const response = await apiRequest<{ file: FileInfo }>(
          scope === "shared" ? "/api/shared-files" : "/api/files",
          {
            method: "POST",
            formData,
          },
        );
        await loadFiles(true);
        return response.file;
      } catch (error) {
        showToast(error instanceof ApiError ? error.message : "Не удалось загрузить файл", "error");
        return null;
      } finally {
        uploadingRef.current = false;
        setUploading(false);
      }
    },
    [loadFiles, showToast],
  );

  const remotePoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const imageWidth = canvas.width;
      const imageHeight = canvas.height;
      if (rect.width <= 0 || rect.height <= 0 || imageWidth <= 0 || imageHeight <= 0) return null;
      const scale = Math.min(rect.width / imageWidth, rect.height / imageHeight);
      const contentWidth = imageWidth * scale;
      const contentHeight = imageHeight * scale;
      const offsetX = (rect.width - contentWidth) / 2;
      const offsetY = (rect.height - contentHeight) / 2;
      const x = ((clientX - rect.left - offsetX) / contentWidth) * remoteViewport.width;
      const y = ((clientY - rect.top - offsetY) / contentHeight) * remoteViewport.height;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      return {
        x: Math.min(Math.max(x, 0), Math.max(0, remoteViewport.width - 1)),
        y: Math.min(Math.max(y, 0), Math.max(0, remoteViewport.height - 1)),
      };
    },
    [remoteViewport],
  );

  const copyToLocalClipboard = async (value: string, successMessage: string): Promise<void> => {
    const ok = await copyTextToClipboard(value);
    if (ok) {
      showToast(successMessage, "success", undefined, 2200);
      return;
    }
    setText(value);
    setActivePanel("text");
    showToast(
      "Не удалось записать текст в локальный буфер. Текст открыт в панели «Текст».",
      "error",
    );
  };

  const handleRemoteCopy = async (action: "copy" | "cut"): Promise<void> => {
    const connection = connectionRef.current;
    if (!connection?.isReady) {
      showToast("Нет соединения с браузером", "error");
      return;
    }
    const value = await connection.requestCopy(action);
    if (value === null) return;
    setText(value);
    await copyToLocalClipboard(value, action === "copy" ? "Скопировано" : "Вырезано");
  };

  const handleKeyboardPaste = async (plainText: boolean): Promise<void> => {
    const value = await readTextFromClipboard();
    if (value === null) {
      setActivePanel("text");
      showToast(
        "Браузер не разрешил чтение локального буфера. Вставьте текст через панель «Текст».",
        "error",
      );
      return;
    }
    if (!value) return;
    send({ type: "clipboard.paste", text: value, mode: plainText ? "insert" : "native" });
  };

  const focusKeyboard = (): void => {
    if (coarsePointer) return;
    keyCaptureRef.current?.focus({ preventScroll: true });
  };

  const suppressKeyUp = (code: string): void => {
    supportedKeyUpsRef.current.add(code);
    window.setTimeout(() => supportedKeyUpsRef.current.delete(code), 1500);
  };

  const releasePressedKeys = (): void => {
    const connection = connectionRef.current;
    if (connection?.isReady) {
      for (const pressed of pressedKeysRef.current.values()) {
        connection.send({
          type: "key",
          action: "up",
          key: pressed.key,
          code: pressed.code,
          keyCode: pressed.keyCode,
          modifiers: { alt: false, ctrl: false, meta: false, shift: false },
        });
      }
    }
    pressedKeysRef.current.clear();
  };

  // ---- WebSocket lifecycle and rendering --------------------------------

  useEffect(() => {
    document.title = "Рабочее пространство — Удалённый браузер";
  }, []);

  useEffect(() => {
    const connection = new BrowserConnection(
      {
        onEvent: (event) => eventHandlerRef.current(event),
        onFrame: (data) => frameHandlerRef.current(data),
        onStatus: (status, message) => {
          setConnectionStatus(status);
          setConnectionMessage(message);
          if (status !== "connected") {
            setChooser(null);
            setCopyBusy(false);
          }
        },
        onAuthExpired: () => {
          window.dispatchEvent(new Event("rb:unauthorized"));
        },
        onAuthRefresh: () => {
          window.dispatchEvent(new Event("rb:refresh-auth"));
        },
      },
      { preparationSlotId },
    );
    connectionRef.current = connection;
    connection.start();
    return () => {
      releasePressedKeys();
      connection.stop();
      connectionRef.current = null;
    };
  }, [preparationSlotId]);

  useEffect(() => {
    void loadFiles(false);
  }, [loadFiles]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => scheduleResize());
    observer.observe(element);
    scheduleResize();
    return () => observer.disconnect();
  }, [scheduleResize]);

  useEffect(() => {
    const onFullscreenChange = (): void => {
      setFullscreen(document.fullscreenElement === workspaceMainRef.current);
      scheduleResize();
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, [scheduleResize]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (menuRef.current && event.target instanceof Node && !menuRef.current.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    const onWindowBlur = (): void => {
      releasePressedKeys();
    };
    window.addEventListener("blur", onWindowBlur);
    return () => window.removeEventListener("blur", onWindowBlur);
    // releasePressedKeys intentionally reads current refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const listener = (event: WheelEvent): void => wheelHandlerRef.current(event);
    canvas.addEventListener("wheel", listener, { passive: false });
    return () => canvas.removeEventListener("wheel", listener);
  }, []);

  useEffect(
    () => () => {
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
    },
    [],
  );

  const handleFrame = (data: ArrayBuffer): void => {
    pendingFrameRef.current = data;
    if (decodingRef.current) return;
    decodingRef.current = true;
    void (async () => {
      while (pendingFrameRef.current) {
        const current = pendingFrameRef.current;
        pendingFrameRef.current = null;
        try {
          const bytes = new Uint8Array(current);
          if (bytes.length < 2 || bytes[0] !== 0x01) continue;
          const blob = new Blob([current.slice(1)], { type: "image/jpeg" });
          const bitmap = await createImageBitmap(blob);
          const canvas = canvasRef.current;
          if (canvas) {
            if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
            }
            const context = canvas.getContext("2d", { alpha: false });
            context?.drawImage(bitmap, 0, 0);
          }
          bitmap.close();
          if (!hasFrameRef.current) {
            hasFrameRef.current = true;
            setHasFrame(true);
          }
        } catch {
          // A broken JPEG frame must not break the stream.
        }
      }
      decodingRef.current = false;
    })();
  };
  frameHandlerRef.current = handleFrame;

  // ---- Keyboard, pointer, address ---------------------------------------

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!connectionRef.current?.isReady) return;
    const ctrlOrMeta = event.ctrlKey || event.metaKey;
    const noAlt = !event.altKey;

    if (ctrlOrMeta && noAlt && event.code === "KeyC" && !event.shiftKey) {
      suppressKeyUp(event.code);
      if (!event.repeat) void handleRemoteCopy("copy");
      return;
    }
    if (ctrlOrMeta && noAlt && event.code === "KeyX" && !event.shiftKey) {
      suppressKeyUp(event.code);
      if (!event.repeat) void handleRemoteCopy("cut");
      return;
    }
    if (ctrlOrMeta && noAlt && event.code === "KeyV") {
      suppressKeyUp(event.code);
      if (!event.repeat) void handleKeyboardPaste(event.shiftKey);
      return;
    }
    if ((ctrlOrMeta && noAlt && event.code === "KeyR") || event.key === "F5") {
      suppressKeyUp(event.code === "KeyR" ? event.code : "F5");
      if (!event.repeat) send({ type: "history", action: "reload" });
      return;
    }
    if (ctrlOrMeta && noAlt && event.code === "KeyT") {
      suppressKeyUp(event.code);
      if (!event.repeat) {
        if (send({ type: "tab.new" })) {
          newTabBaselineRef.current = { count: tabs.length, activeId: activeTabIdRef.current };
          window.setTimeout(() => {
            newTabBaselineRef.current = null;
          }, 3000);
        }
      }
      return;
    }
    if (ctrlOrMeta && noAlt && event.code === "KeyW") {
      suppressKeyUp(event.code);
      if (!event.repeat) {
        const active = activeTabIdRef.current;
        if (active) send({ type: "tab.close", tabId: active });
      }
      return;
    }
    if (ctrlOrMeta && noAlt && event.code === "KeyL") {
      suppressKeyUp(event.code);
      addressInputRef.current?.focus();
      addressInputRef.current?.select();
      return;
    }

    const modifiers = modifiersOf(event);
    let textToInsert: string | undefined;
    if (event.key.length === 1) {
      textToInsert = event.key;
    } else if (event.key === "Enter") {
      textToInsert = "\r";
    }
    const sent = send({
      type: "key",
      action: "down",
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      text: textToInsert,
      modifiers,
    });
    if (sent) {
      pressedKeysRef.current.set(event.code, {
        key: event.key,
        code: event.code,
        keyCode: event.keyCode,
      });
    }
  };

  const handleKeyUp = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!connectionRef.current?.isReady) return;
    if (supportedKeyUpsRef.current.has(event.code)) {
      supportedKeyUpsRef.current.delete(event.code);
      return;
    }
    pressedKeysRef.current.delete(event.code);
    send({
      type: "key",
      action: "up",
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      modifiers: modifiersOf(event),
    });
  };

  const handleCompositionStart = (): void => {
    composingRef.current = true;
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>): void => {
    composingRef.current = false;
    const value = event.data;
    event.currentTarget.value = "";
    if (value) send({ type: "insertText", text: value });
  };

  const handleProxyInput = (event: FormEvent<HTMLTextAreaElement>): void => {
    if (composingRef.current) return;
    const value = event.currentTarget.value;
    if (!value) return;
    event.currentTarget.value = "";
    send({ type: "insertText", text: value });
  };

  const pointerDown = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    if (connectionStatus !== "connected" || pointerStateRef.current) return;
    const point = remotePoint(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort.
    }
    if (event.pointerType === "touch") {
      pointerStateRef.current = {
        pointerId: event.pointerId,
        kind: "touch",
        button: "left",
        clickCount: 1,
      };
      send({
        type: "touch",
        action: "start",
        x: point.x,
        y: point.y,
        modifiers: modifiersOf(event),
      });
      return;
    }
    focusKeyboard();
    const button = pointerButton(event.button);
    let clickCount = 1;
    if (button === "left") {
      const now = performance.now();
      const previous = lastClickRef.current;
      if (
        previous &&
        now - previous.time < 500 &&
        Math.hypot(point.x - previous.x, point.y - previous.y) < 5
      ) {
        clickCount = previous.count >= 3 ? 1 : previous.count + 1;
      }
      lastClickRef.current = { time: now, x: point.x, y: point.y, count: clickCount };
    }
    pointerStateRef.current = {
      pointerId: event.pointerId,
      kind: "mouse",
      button,
      clickCount,
    };
    send({
      type: "mouse",
      action: "down",
      x: point.x,
      y: point.y,
      button,
      buttons: event.buttons,
      clickCount,
      modifiers: modifiersOf(event),
    });
  };

  const pointerMove = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    if (connectionStatus !== "connected") return;
    const active = pointerStateRef.current;
    if (active && active.pointerId !== event.pointerId) return;
    const point = remotePoint(event.clientX, event.clientY);
    if (!point) return;
    if (event.pointerType === "touch") {
      if (active?.kind !== "touch") return;
      event.preventDefault();
      send({
        type: "touch",
        action: "move",
        x: point.x,
        y: point.y,
        modifiers: modifiersOf(event),
      });
      return;
    }
    event.preventDefault();
    send({
      type: "mouse",
      action: "move",
      x: point.x,
      y: point.y,
      buttons: event.buttons,
      modifiers: modifiersOf(event),
    });
  };

  const pointerUp = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    const active = pointerStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const point = remotePoint(event.clientX, event.clientY);
    pointerStateRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ignore
    }
    if (!point) return;
    event.preventDefault();
    if (active.kind === "touch") {
      send({
        type: "touch",
        action: event.type === "pointercancel" ? "cancel" : "end",
        x: point.x,
        y: point.y,
        modifiers: modifiersOf(event),
      });
      return;
    }
    send({
      type: "mouse",
      action: "up",
      x: point.x,
      y: point.y,
      button: active.button,
      buttons: event.buttons,
      clickCount: active.clickCount,
      modifiers: modifiersOf(event),
    });
  };

  const pointerLostCapture = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    const active = pointerStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    pointerStateRef.current = null;
    const point = remotePoint(event.clientX, event.clientY);
    if (!point) return;
    if (active.kind === "touch") {
      send({
        type: "touch",
        action: "cancel",
        x: point.x,
        y: point.y,
        modifiers: modifiersOf(event),
      });
    } else {
      send({
        type: "mouse",
        action: "up",
        x: point.x,
        y: point.y,
        button: active.button,
        buttons: 0,
        clickCount: active.clickCount,
        modifiers: modifiersOf(event),
      });
    }
  };

  wheelHandlerRef.current = (event: WheelEvent): void => {
    if (connectionStatus !== "connected") return;
    const point = remotePoint(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    const factor = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? remoteViewport.height : 1;
    send({
      type: "mouse",
      action: "wheel",
      x: point.x,
      y: point.y,
      deltaX: event.deltaX * factor,
      deltaY: event.deltaY * factor,
      modifiers: modifiersOf(event),
    });
  };

  const openFiles = (): void => {
    setMenuOpen(false);
    setActivePanel("files");
    void loadFiles(true);
  };

  const openText = (): void => {
    setMenuOpen(false);
    setActivePanel("text");
  };

  const newTab = (): void => {
    if (send({ type: "tab.new" })) {
      newTabBaselineRef.current = { count: tabs.length, activeId: activeTabIdRef.current };
      window.setTimeout(() => {
        newTabBaselineRef.current = null;
      }, 3000);
    }
  };

  const switchTab = (tabId: string): void => {
    send({ type: "tab.switch", tabId });
    focusKeyboard();
  };

  const closeTab = (tabId: string): void => {
    send({ type: "tab.close", tabId });
  };

  const navigateHistory = (action: "back" | "forward" | "reload"): void => {
    send({ type: "history", action });
    focusKeyboard();
  };

  const submitAddress = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const normalized = normalizeAddressInput(address);
    if (!normalized) return;
    if (send({ type: "navigate", url: normalized })) {
      addressInputRef.current?.blur();
      focusKeyboard();
    }
  };

  const selectChooserFile = (fileId: string | null): void => {
    const current = chooserRef.current;
    if (!current) return;
    send({ type: "filechooser.select", chooserId: current.chooserId, fileId });
    setChooser(null);
  };

  const cancelChooser = (): void => {
    selectChooserFile(null);
  };

  const handlePanelUpload = async (file: File, scope: "private" | "shared"): Promise<void> => {
    const uploaded = await uploadFile(file, scope);
    if (uploaded) {
      showToast(scope === "shared" ? "Файл добавлен в общую папку" : "Файл загружен", "success", undefined, 2200);
    }
  };

  const handleChooserUpload = async (file: File): Promise<void> => {
    const current = chooserRef.current;
    if (!current) return;
    const uploaded = await uploadFile(file, "private");
    if (uploaded && chooserRef.current?.chooserId === current.chooserId) {
      if (send({ type: "filechooser.select", chooserId: current.chooserId, fileId: uploaded.id })) {
        setChooser(null);
      }
    }
  };

  const deleteFile = async (file: FileInfo): Promise<void> => {
    if (!window.confirm(`Удалить файл «${file.name}»?`)) return;
    try {
      await apiRequest<void>(
        `${file.scope === "shared" ? "/api/shared-files" : "/api/files"}/${encodeURIComponent(file.id)}`,
        { method: "DELETE" },
      );
      await loadFiles(true);
      showToast("Файл удалён", "success", undefined, 2000);
    } catch (error) {
      showToast(error instanceof ApiError ? error.message : "Не удалось удалить файл", "error");
    }
  };

  const changeQuality = async (next: StreamQuality): Promise<void> => {
    const previous = qualityRef.current;
    if (next === previous) return;
    setQuality(next);
    qualityRef.current = next;
    if (connectionRef.current?.isReady) {
      connectionRef.current.send({ type: "stream", quality: next });
    }
    setMenuOpen(false);
    try {
      await auth.savePreferences(next);
    } catch (error) {
      setQuality(previous);
      qualityRef.current = previous;
      if (connectionRef.current?.isReady) {
        connectionRef.current.send({ type: "stream", quality: previous });
      }
      showToast(
        error instanceof ApiError ? error.message : "Не удалось сохранить настройки",
        "error",
      );
    }
  };

  const toggleFullscreen = async (): Promise<void> => {
    if (!fullscreenSupported) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await workspaceMainRef.current?.requestFullscreen();
      }
    } catch {
      showToast("Не удалось переключить полноэкранный режим", "error");
    }
  };

  const insertTextToPage = (): void => {
    if (!text) return;
    if (send({ type: "clipboard.paste", text, mode: "insert" })) {
      showToast("Текст вставлен в страницу", "success", undefined, 2000);
    }
  };

  const copySelectionToPanel = async (): Promise<void> => {
    const connection = connectionRef.current;
    if (!connection?.isReady) {
      showToast("Нет соединения с браузером", "error");
      return;
    }
    setCopyBusy(true);
    try {
      const value = await connection.requestCopy("copy");
      if (value === null) {
        showToast("На странице ничего не выделено", "neutral", undefined, 2500);
        return;
      }
      setText(value);
      await copyToLocalClipboard(value, "Скопировано");
    } finally {
      setCopyBusy(false);
    }
  };

  const readLocalClipboardIntoPanel = async (): Promise<void> => {
    const value = await readTextFromClipboard();
    if (value === null) {
      showToast("Браузер не разрешил чтение локального буфера", "error");
      return;
    }
    setText(value);
  };

  const handleServerEvent = (event: ServerEvent): void => {
    switch (event.type) {
      case "ready": {
        connectionRef.current?.send({ type: "stream", quality: qualityRef.current });
        scheduleResize();
        return;
      }
      case "tabs": {
        setTabs(event.tabs);
        const active = event.tabs.find((tab) => tab.active) ?? null;
        setActiveTabId(active?.id ?? null);
        activeTabIdRef.current = active?.id ?? null;
        if (!addressFocusedRef.current) {
          setAddress(active ? displayUrl(active.url) : "");
        }
        const baseline = newTabBaselineRef.current;
        if (baseline && active && (event.tabs.length > baseline.count || active.id !== baseline.activeId)) {
          newTabBaselineRef.current = null;
          window.setTimeout(() => {
            addressInputRef.current?.focus();
            addressInputRef.current?.select();
          }, 0);
        }
        return;
      }
      case "viewport": {
        setRemoteViewport({ width: event.width, height: event.height });
        return;
      }
      case "clipboardPush": {
        setText(event.text);
        showToast(
          "Текст скопирован на странице",
          "neutral",
          [
            {
              label: "Скопировать",
              onClick: () => {
                void copyToLocalClipboard(event.text, "Скопировано");
              },
            },
          ],
          12_000,
        );
        return;
      }
      case "filechooser": {
        setActivePanel(null);
        setMenuOpen(false);
        setChooser({ chooserId: event.chooserId, multiple: event.multiple });
        void loadFiles(true);
        return;
      }
      case "fileAdded": {
        void loadFiles(true);
        if (event.file.kind === "download") {
          showToast(
            `Файл из браузера готов: ${event.file.name}`,
            "success",
            [
              {
                label: "Скачать",
                onClick: () => {
                  triggerDownload(event.file.id);
                  setToast(null);
                },
              },
              {
                label: "Все файлы",
                onClick: () => {
                  setActivePanel("files");
                  setToast(null);
                },
              },
            ],
            12_000,
          );
        }
        return;
      }
      case "error": {
        showToast(event.message, "error");
        return;
      }
      case "pong":
      default:
        return;
    }
  };
  eventHandlerRef.current = handleServerEvent;

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const canControl = connectionStatus === "connected";
  const overlayVisible = connectionStatus !== "connected" || !hasFrame;
  const overlayText =
    connectionStatus === "connected"
      ? "Запуск удалённого браузера…"
      : connectionMessage ??
        (connectionStatus === "error"
          ? "Соединение потеряно"
          : STATUS_LABELS[connectionStatus]);
  const overlaySpinner =
    connectionStatus === "connecting" ||
    connectionStatus === "reconnecting" ||
    (connectionStatus === "connected" && !hasFrame);

  return (
    <div className="workspace-shell">
      <AppHeader />
      {preparationBar}
      <div className="workspace-main" ref={workspaceMainRef}>
        <div className="browser-toolbar">
          <div className="toolbar-nav">
            <button
              type="button"
              className="icon-button"
              aria-label="Назад"
              title="Назад"
              disabled={!canControl || !activeTab}
              onClick={() => navigateHistory("back")}
            >
              <Icon name="back" />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Вперёд"
              title="Вперёд"
              disabled={!canControl || !activeTab}
              onClick={() => navigateHistory("forward")}
            >
              <Icon name="forward" />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Обновить"
              title="Обновить"
              disabled={!canControl || !activeTab}
              onClick={() => navigateHistory("reload")}
            >
              <Icon name="reload" />
            </button>
          </div>
          <form className="address-form" onSubmit={submitAddress}>
            <input
              ref={addressInputRef}
              className="address-input"
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
              placeholder="Адрес сайта"
              aria-label="Адрес сайта"
              value={address}
              disabled={!canControl || !activeTab}
              onFocus={(event) => {
                addressFocusedRef.current = true;
                event.currentTarget.select();
              }}
              onBlur={() => {
                addressFocusedRef.current = false;
                setAddress(displayUrl(activeTab?.url ?? ""));
              }}
              onChange={(event) => setAddress(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
          </form>
          <button
            type="button"
            className="icon-button new-tab"
            aria-label="Новая вкладка"
            title="Новая вкладка"
            disabled={!canControl}
            onClick={newTab}
          >
            <Icon name="plus" />
          </button>
          <div className="toolbar-actions">
            <span
              className={`conn-pill ${connectionStatus}`}
              title={connectionMessage ?? STATUS_LABELS[connectionStatus]}
            >
              <span className="conn-dot" aria-hidden="true" />
              <span className="conn-text">{STATUS_LABELS[connectionStatus]}</span>
            </span>
            <button
              type="button"
              className="toolbar-button"
              onClick={openFiles}
              title="Файлы"
              aria-label="Файлы"
            >
              <Icon name="files" />
              <span className="button-label">Файлы</span>
            </button>
            <button
              type="button"
              className="toolbar-button"
              onClick={openText}
              title="Текст и буфер"
              aria-label="Текст и буфер"
            >
              <Icon name="text" />
              <span className="button-label">Текст</span>
            </button>
            {fullscreenSupported ? (
              <button
                type="button"
                className="toolbar-button"
                onClick={() => void toggleFullscreen()}
                title={fullscreen ? "Выйти из полноэкранного режима" : "Полноэкранный режим"}
                aria-label={fullscreen ? "Выйти из полноэкранного режима" : "Полноэкранный режим"}
              >
                <Icon name="fullscreen" />
                <span className="button-label">{fullscreen ? "Выйти" : "Во весь экран"}</span>
              </button>
            ) : null}
            <div className="menu" ref={menuRef}>
              <button
                type="button"
                className="icon-button"
                aria-label="Дополнительные действия"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                title="Дополнительные действия"
                onClick={() => setMenuOpen((open) => !open)}
              >
                <Icon name="menu" />
              </button>
              {menuOpen ? (
                <div className="menu-popover" role="menu">
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      connectionRef.current?.reconnectNow();
                    }}
                  >
                    Переподключиться
                  </button>
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    disabled={!canControl}
                    onClick={() => {
                      setMenuOpen(false);
                      newTab();
                    }}
                  >
                    Новая вкладка
                  </button>
                  <div className="menu-divider" />
                  <label className="menu-label" htmlFor="quality-select">
                    Качество изображения
                  </label>
                  <select
                    id="quality-select"
                    className="menu-select"
                    value={quality}
                    onChange={(event) => void changeQuality(event.target.value as StreamQuality)}
                  >
                    {(Object.keys(QUALITY_LABELS) as StreamQuality[]).map((value) => (
                      <option key={value} value={value}>
                        {QUALITY_LABELS[value]}
                      </option>
                    ))}
                  </select>
                  <div className="menu-divider" />
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      navigate("/change-password");
                    }}
                  >
                    Сменить пароль
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
        {tabs.length > 1 ? (
          <div className="tab-strip" role="tablist" aria-label="Вкладки браузера">
            {tabs.map((tab) => (
              <div key={tab.id} className={`tab ${tab.active ? "active" : ""}`}>
                <button
                  type="button"
                  className="tab-title"
                  role="tab"
                  aria-selected={tab.active}
                  title={tab.url}
                  onClick={() => switchTab(tab.id)}
                >
                  {tabLabel(tab)}
                </button>
                <button
                  type="button"
                  className="tab-close"
                  aria-label={`Закрыть вкладку ${tabLabel(tab)}`}
                  title="Закрыть вкладку"
                  onClick={() => closeTab(tab.id)}
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <div className="browser-area" ref={viewportRef}>
          <canvas
            ref={canvasRef}
            className="browser-canvas"
            role="img"
            aria-label="Удалённый экран браузера"
            tabIndex={-1}
            onPointerDown={pointerDown}
            onPointerMove={pointerMove}
            onPointerUp={pointerUp}
            onPointerCancel={pointerUp}
            onLostPointerCapture={pointerLostCapture}
            onContextMenu={(event) => event.preventDefault()}
            onWheel={(event) => event.preventDefault()}
          />
          {overlayVisible ? (
            <div className="browser-overlay" role="status" aria-live="polite">
              {overlaySpinner ? <span className="spinner large" aria-hidden="true" /> : null}
              <p className="overlay-text">{overlayText}</p>
              {connectionStatus === "error" || (connectionStatus === "connected" && !hasFrame) ? (
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => connectionRef.current?.reconnectNow()}
                >
                  {connectionStatus === "error" ? "Повторить" : "Переподключиться"}
                </button>
              ) : null}
            </div>
          ) : null}
          <textarea
            ref={keyCaptureRef}
            className="key-capture"
            aria-hidden="true"
            tabIndex={-1}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            onBlur={releasePressedKeys}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onInput={handleProxyInput}
          />
        </div>
      </div>

      <FilesDrawer
        open={activePanel === "files"}
        onClose={() => setActivePanel(null)}
        files={filesData?.files ?? []}
        quota={filesData?.quota ?? null}
        sharedFiles={sharedFilesData?.files ?? []}
        sharedQuota={sharedFilesData?.quota ?? null}
        currentUserId={auth.user?.id ?? null}
        isAdmin={auth.user?.role === "admin"}
        loading={filesLoading}
        uploading={uploading}
        onUpload={(file, scope) => void handlePanelUpload(file, scope)}
        onDelete={(file) => void deleteFile(file)}
      />
      <TextDrawer
        open={activePanel === "text"}
        onClose={() => setActivePanel(null)}
        text={text}
        onTextChange={setText}
        onInsert={insertTextToPage}
        onCopySelection={() => void copySelectionToPanel()}
        onReadClipboard={() => void readLocalClipboardIntoPanel()}
        copyBusy={copyBusy}
      />
      <FileChooserModal
        chooser={chooser}
        files={filesData?.files ?? []}
        loading={filesLoading}
        uploading={uploading}
        onSelect={selectChooserFile}
        onUpload={(file) => void handleChooserUpload(file)}
        onCancel={cancelChooser}
      />
      <Toast toast={toast} onDismiss={dismissToast} />
    </div>
  );
}
