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
import {
  InputProxyBuffer,
  MAX_PROXY_BUFFER_GRAPHEMES,
  type ClientMessage,
  type FileInfo,
  type FocusStateEvent,
  type Modifiers,
  type ServerEvent,
  type StreamQuality,
  type TabInfo,
} from "@rb/protocol";
import { useAuth } from "../AuthContext";
import { ApiError, apiRequest, type FilesResponse } from "../api";
import { BrowserConnection, type ConnectionStatus } from "../browserConnection";
import { AppHeader } from "../components/AppHeader";
import { FileChooserModal } from "../components/FileChooserModal";
import { FilesDrawer } from "../components/FilesDrawer";
import { Icon } from "../components/Icon";
import { StreamDiagnostics, type StreamDiagnosticsData } from "../components/StreamDiagnostics";
import { TextDrawer } from "../components/TextDrawer";
import { Toast, type ToastAction, type ToastMessage, type ToastTone } from "../components/Toast";
import { KeyboardIcon } from "../input/KeyboardIcon";
import { streamPoint } from "../input/streamCoordinates";
import { INITIAL_PLAYBACK, type PlaybackState } from "../media/streamPlayer";
import {
  AUTO_DISMISS_MS,
  focusKeyboardProxy,
  isTapWithinSlop,
  isTouchCapable,
  proxyFieldAttributes,
  syncVisualViewportPin,
  TAP_SLOP_PX,
} from "../input/mobileKeyboard";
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
  lastPoint: { x: number; y: number };
}

interface TapCandidate {
  x: number;
  y: number;
  pointerId: number;
  moved: boolean;
}

const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "OS",
]);
const NO_MODIFIERS: Modifiers = { alt: false, ctrl: false, meta: false, shift: false };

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
  const touchCapable = isTouchCapable();
  const isAdmin = auth.user?.role === "admin";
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
  const [playback, setPlayback] = useState<PlaybackState>(INITIAL_PLAYBACK);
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
  const [focusState, setFocusState] = useState<FocusStateEvent | null>(null);
  const [localKeyboardActive, setLocalKeyboardActive] = useState(false);
  const [diagnosticsVisible, setDiagnosticsVisible] = useState(false);
  const [diagnosticsData, setDiagnosticsData] = useState<StreamDiagnosticsData>({
    playback: INITIAL_PLAYBACK,
    receiver: null,
    encoder: null,
    connection: "connecting",
    rttMs: null,
    fps: 0,
    bitrateKbps: 0,
    resolution: "—",
    lastFrameAgeMs: null,
    framesReceived: 0,
  });

  const connectionRef = useRef<BrowserConnection | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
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
  const imageGenerationRef = useRef(0);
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
  const inputBufferRef = useRef(new InputProxyBuffer(MAX_PROXY_BUFFER_GRAPHEMES));
  const touchModeRef = useRef(coarsePointer);
  const tapRef = useRef<TapCandidate | null>(null);
  const autoDismissTimerRef = useRef<number | null>(null);
  const lastFocusIdRef = useRef<string | null>(null);
  const lastFocusTabIdRef = useRef<string | null>(null);
  const remoteFocusRef = useRef<FocusStateEvent | null>(null);
  const localKeyboardActiveRef = useRef(false);
  const suppressedInputRef = useRef(false);
  const suppressInputTimerRef = useRef<number | null>(null);
  const beforeInputHandlerRef = useRef<(event: InputEvent) => void>(() => undefined);
  const diagnosticsPreviousRef = useRef<{ at: number; frames: number; bytes: number } | null>(null);

  qualityRef.current = quality;
  activeTabIdRef.current = activeTabId;
  chooserRef.current = chooser;
  const remoteFocus =
    focusState && focusState.tabId === activeTabId ? focusState : null;
  const remoteEditable = Boolean(remoteFocus?.editable);
  const proxyAttributes = proxyFieldAttributes(remoteFocus);
  remoteFocusRef.current = remoteFocus;
  localKeyboardActiveRef.current = localKeyboardActive;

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

  const sendCommands = useCallback(
    (messages: ClientMessage[]): boolean => {
      if (messages.length === 0) return true;
      const connection = connectionRef.current;
      if (!connection?.isReady) {
        showToast("Нет соединения с браузером", "error");
        return false;
      }
      for (const message of messages) {
        if (!connection.send(message)) {
          showToast("Не удалось отправить команду браузеру", "error");
          return false;
        }
      }
      return true;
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
      const screen = screenRef.current;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!screen || !video || !canvas || playback.phase !== "playing") return null;
      return streamPoint(
        { x: clientX, y: clientY },
        screen.getBoundingClientRect(),
        playback.transport === "webrtc" ? { width: video.videoWidth, height: video.videoHeight } : canvas,
        remoteViewport,
        pointerStateRef.current !== null,
      );
    },
    [remoteViewport, playback],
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
    // Cutting removes remote text and moves the remote caret.
    if (action === "cut") resetInputProxy();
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
    if (send({ type: "clipboard.paste", text: value, mode: plainText ? "insert" : "native" })) {
      // The remote insertion moved the remote caret outside the proxy window.
      resetInputProxy();
    }
  };

  const clearAutoDismiss = useCallback((): void => {
    if (autoDismissTimerRef.current !== null) {
      window.clearTimeout(autoDismissTimerRef.current);
      autoDismissTimerRef.current = null;
    }
  }, []);

  /**
   * Makes the hidden local field match the proxy buffer again. The buffer may
   * drop its oldest graphemes once the typing window reaches
   * MAX_PROXY_BUFFER_GRAPHEMES; the local field must shrink with it so the next
   * input event diffs from the same baseline.
   */
  const syncProxyField = useCallback((): void => {
    const field = keyCaptureRef.current;
    if (!field) return;
    const target = inputBufferRef.current.currentValue;
    if (field.value === target) return;
    field.value = target;
    try {
      field.setSelectionRange(target.length, target.length);
    } catch {
      // Selection support is best-effort; the proxy is a textarea.
    }
  }, []);

  const resetInputProxy = useCallback((): void => {
    // Never truncate the local field in the middle of an IME composition.
    if (composingRef.current) return;
    inputBufferRef.current.reset();
    const field = keyCaptureRef.current;
    if (field && field.value !== "") field.value = "";
  }, []);

  const armAutoDismissIfNeeded = useCallback((): void => {
    clearAutoDismiss();
    if (!touchModeRef.current || !localKeyboardActiveRef.current || composingRef.current) return;
    const focus = remoteFocusRef.current;
    if (!focus || focus.editable) return;
    autoDismissTimerRef.current = window.setTimeout(() => {
      autoDismissTimerRef.current = null;
      if (!touchModeRef.current || composingRef.current) return;
      const field = keyCaptureRef.current;
      const latest = remoteFocusRef.current;
      if (!field || document.activeElement !== field) return;
      if (!latest || latest.editable) return;
      // The remote focus left an editable element: let the native keyboard go.
      field.blur();
    }, AUTO_DISMISS_MS);
  }, [clearAutoDismiss]);

  const cancelSuppressedInput = useCallback((): void => {
    suppressedInputRef.current = false;
    if (suppressInputTimerRef.current !== null) {
      window.clearTimeout(suppressInputTimerRef.current);
      suppressInputTimerRef.current = null;
    }
  }, []);

  const suppressNextInput = useCallback((): void => {
    suppressedInputRef.current = true;
    if (suppressInputTimerRef.current !== null) {
      window.clearTimeout(suppressInputTimerRef.current);
    }
    suppressInputTimerRef.current = window.setTimeout(() => {
      suppressInputTimerRef.current = null;
      suppressedInputRef.current = false;
    }, 200);
  }, []);

  /**
   * Opens the native keyboard by focusing the real local proxy field. This
   * must run synchronously inside a user gesture: the keyboard button's click
   * or the tap's pointerup handler. `touch` switches keyboard input to the
   * diffing proxy path used on touch and hybrid devices.
   *
   * `reopen` handles Android's back gesture, which can hide the IME while the
   * textarea keeps DOM focus: a bare focus() would not raise the keyboard
   * again, so the button briefly blurs the field first.
   */
  const openProxyKeyboard = useCallback(
    (touch: boolean, reopen = false): boolean => {
      if (touch) touchModeRef.current = true;
      clearAutoDismiss();
      cancelSuppressedInput();
      const field = keyCaptureRef.current;
      if (reopen && field && document.activeElement === field) field.blur();
      const focused = focusKeyboardProxy(field);
      if (focused) setLocalKeyboardActive(true);
      return focused;
    },
    [cancelSuppressedInput, clearAutoDismiss],
  );

  const focusKeyboard = useCallback((): boolean => {
    // Preserve the original behavior for toolbar navigation and mouse clicks
    // on coarse-pointer devices: those gestures must not raise the keyboard.
    if (coarsePointer) return false;
    return openProxyKeyboard(false);
  }, [coarsePointer, openProxyKeyboard]);

  const focusRemoteInputOnTap = (): void => {
    if (!remoteFocusRef.current?.editable) return;
    openProxyKeyboard(true);
  };

  const handleKeyboardButtonClick = (): void => {
    if (!openProxyKeyboard(true, true)) {
      showToast("Не удалось открыть клавиатуру", "error");
    }
  };

  const sendKeyPair = (
    key: string,
    code: string,
    keyCode: number,
    modifiers: Modifiers = NO_MODIFIERS,
    text?: string,
  ): boolean => {
    return sendCommands([
      {
        type: "key",
        action: "down",
        key,
        code,
        keyCode,
        ...(text === undefined ? {} : { text }),
        modifiers: { ...modifiers },
      },
      {
        type: "key",
        action: "up",
        key,
        code,
        keyCode,
        modifiers: { ...modifiers },
      },
    ]);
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

  const handleFieldFocus = (): void => {
    clearAutoDismiss();
    setLocalKeyboardActive(true);
  };

  const handleFieldBlur = (): void => {
    clearAutoDismiss();
    setLocalKeyboardActive(false);
    cancelSuppressedInput();
    releasePressedKeys();
  };

  // ---- WebSocket lifecycle and rendering --------------------------------

  useEffect(() => {
    document.title = "Рабочее пространство — Удалённый браузер";
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const connection = new BrowserConnection(
      {
        onEvent: (event) => eventHandlerRef.current(event),
        onFrame: (data) => frameHandlerRef.current(data),
        onPlayback: (next) => {
          setPlayback(next);
          if (next.phase === "playing" && next.transport === "websocket") return;
          // An outstanding JPEG decode must not paint after logout, a new
          // connection, or negotiation of a different transport.
          imageGenerationRef.current++;
          pendingFrameRef.current = null;
          const canvas = canvasRef.current;
          if (canvas && canvas.width) canvas.width = 0;
          if (next.transport === "websocket" && next.fallbackReason && !document.hidden) {
            showToast("Видео недоступно. Включён резервный режим.", "neutral");
          }
        },
        onStatus: (status, message) => {
          setConnectionStatus(status);
          setConnectionMessage(message);
          if (status !== "connected") {
            pointerStateRef.current = null;
            tapRef.current = null;
            pressedKeysRef.current.clear();
            setChooser(null);
            setCopyBusy(false);
            setFocusState(null);
          }
        },
        onAuthExpired: () => {
          window.dispatchEvent(new Event("rb:unauthorized"));
        },
        onAuthRefresh: () => {
          window.dispatchEvent(new Event("rb:refresh-auth"));
        },
      },
      { preparationSlotId, video },
    );
    connectionRef.current = connection;
    connection.start();
    const suspend = (): void => connection.stop();
    const restore = (event: PageTransitionEvent): void => {
      if (event.persisted) connection.start();
    };
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
      imageGenerationRef.current++;
      pendingFrameRef.current = null;
      releasePressedKeys();
      connection.stop();
      connectionRef.current = null;
    };
  }, [preparationSlotId, showToast]);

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
    const screen = screenRef.current;
    if (!screen) return;
    const listener = (event: WheelEvent): void => wheelHandlerRef.current(event);
    screen.addEventListener("wheel", listener, { passive: false });
    return () => screen.removeEventListener("wheel", listener);
  }, []);

  useEffect(() => {
    const field = keyCaptureRef.current;
    if (!field) return;
    const listener = (event: InputEvent): void => beforeInputHandlerRef.current(event);
    field.addEventListener("beforeinput", listener);
    return () => field.removeEventListener("beforeinput", listener);
  }, []);

  useEffect(() => {
    if (!touchCapable) return;
    return syncVisualViewportPin(shellRef.current);
  }, [touchCapable]);

  useEffect(() => {
    const focusId = remoteFocus?.focusId ?? "none";
    const tabId = activeTabId ?? "";
    if (lastFocusIdRef.current === focusId && lastFocusTabIdRef.current === tabId) return;
    lastFocusIdRef.current = focusId;
    lastFocusTabIdRef.current = tabId;
    resetInputProxy();
  }, [remoteFocus?.focusId, activeTabId, resetInputProxy]);

  useEffect(() => {
    armAutoDismissIfNeeded();
  }, [remoteFocus, localKeyboardActive, armAutoDismissIfNeeded]);

  useEffect(() => {
    if (!isAdmin || !diagnosticsVisible) {
      diagnosticsPreviousRef.current = null;
      return undefined;
    }
    const tick = (): void => {
      const connection = connectionRef.current;
      if (!connection) return;
      const now = performance.now();
      if (playback.transport === "webrtc") {
        const { receiver, encoder, lastFrameAt } = connection.player.stats;
        const video = videoRef.current;
        setDiagnosticsData({
          playback,
          receiver,
          encoder,
          connection: STATUS_LABELS[connectionStatus],
          rttMs: receiver?.rttMs ?? null,
          fps: receiver?.fps ?? 0,
          bitrateKbps: receiver?.bitrateKbps ?? 0,
          resolution: video?.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : "—",
          lastFrameAgeMs: lastFrameAt === null ? null : now - lastFrameAt,
          framesReceived: receiver?.framesReceived ?? 0,
        });
        return;
      }
      connection.ping();
      const stats = connection.getJpegStats();
      const previous = diagnosticsPreviousRef.current;
      let fps = 0;
      let bitrateKbps = 0;
      if (previous && now > previous.at) {
        const seconds = (now - previous.at) / 1000;
        fps = (stats.framesReceived - previous.frames) / seconds;
        bitrateKbps = ((stats.bytesReceived - previous.bytes) / (seconds * 1000)) * 8;
      }
      diagnosticsPreviousRef.current = {
        at: now,
        frames: stats.framesReceived,
        bytes: stats.bytesReceived,
      };
      const canvas = canvasRef.current;
      setDiagnosticsData({
        playback,
        receiver: null,
        encoder: null,
        connection: STATUS_LABELS[connectionStatus],
        rttMs: stats.rttMs,
        fps,
        bitrateKbps,
        resolution: canvas && canvas.width > 0 ? `${canvas.width}×${canvas.height}` : "—",
        lastFrameAgeMs: stats.lastFrameAt === null ? null : now - stats.lastFrameAt,
        framesReceived: stats.framesReceived,
      });
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => {
      window.clearInterval(timer);
      diagnosticsPreviousRef.current = null;
    };
  }, [isAdmin, diagnosticsVisible, connectionStatus, playback]);

  useEffect(
    () => () => {
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      if (autoDismissTimerRef.current !== null) {
        window.clearTimeout(autoDismissTimerRef.current);
        autoDismissTimerRef.current = null;
      }
      if (suppressInputTimerRef.current !== null) {
        window.clearTimeout(suppressInputTimerRef.current);
        suppressInputTimerRef.current = null;
      }
      suppressedInputRef.current = false;
      tapRef.current = null;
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
          const generation = imageGenerationRef.current;
          const bitmap = await createImageBitmap(blob);
          try {
            const canvas = canvasRef.current;
            if (!canvas || document.hidden || !connectionRef.current?.player.acceptsJpeg ||
                generation !== imageGenerationRef.current) continue;
            if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
            }
            const context = canvas.getContext("2d", { alpha: false });
            if (!context) continue;
            context.drawImage(bitmap, 0, 0);
            connectionRef.current?.player.jpegDisplayed();
          } finally {
            bitmap.close();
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
    if (!connectionRef.current?.isReady) {
      event.preventDefault();
      return;
    }
    const touchMode = touchModeRef.current;
    const ctrlOrMeta = event.ctrlKey || event.metaKey;
    const noAlt = !event.altKey;
    // On touch devices character input goes through the local field and its
    // input/beforeinput events instead of synthetic key events. Only shortcut
    // combinations and special keys are handled here.
    const touchPlain = touchMode && !ctrlOrMeta && noAlt;
    if (!touchPlain) event.preventDefault();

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
      event.preventDefault();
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
    if (touchPlain) {
      if (MODIFIER_KEYS.has(event.key)) return;
      if (event.key === "Backspace" || event.key === "Delete") {
        const field = event.currentTarget;
        const backward = event.key === "Backspace";
        const hasSelection = field.selectionStart !== field.selectionEnd;
        const hasLocalText =
          hasSelection ||
          (backward ? field.selectionStart > 0 : field.selectionStart < field.value.length);
        // The keyup is handled through beforeinput/input, so never send a
        // matching remote keyup for this keydown.
        suppressKeyUp(event.code);
        if (!hasLocalText) {
          // Nothing to delete locally, but the remote field may still have
          // text before/after the remote caret.
          event.preventDefault();
          sendKeyPair(
            backward ? "Backspace" : "Delete",
            backward ? "Backspace" : "Delete",
            backward ? 8 : 46,
            modifiers,
          );
          resetInputProxy();
        }
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        suppressKeyUp(event.code);
        sendKeyPair("Enter", "Enter", 13, modifiers, "\r");
        return;
      }
      if (
        event.key.length > 1 &&
        event.key !== "Unidentified" &&
        event.key !== "Dead" &&
        event.key !== "Process"
      ) {
        event.preventDefault();
        suppressKeyUp(event.code);
        sendKeyPair(event.key, event.code, event.keyCode, modifiers);
        // Caret/home/end/tab keys move the remote caret away from the end of
        // the local typing window; the next edit starts a fresh diff.
        if (event.key !== "Enter") resetInputProxy();
        return;
      }
      // Printable character: let the browser insert it into the local proxy
      // field; the input event forwards the diff. This works for both soft
      // keyboards and hardware keyboards on touch devices and never relies on
      // a keyup event that a soft keyboard may not deliver.
      return;
    }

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
      if (textToInsert !== undefined) suppressNextInput();
    }
  };

  const handleKeyUp = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    // In touch/proxy mode every remote key is sent as a complete down+up pair
    // from keydown or from the proxy diff. Soft keyboards may omit keyup, and
    // printable characters never had a remote keydown, so never send a stray
    // keyup here.
    if (touchModeRef.current) return;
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

  const handleBeforeInput = (event: InputEvent): void => {
    if (!touchModeRef.current || composingRef.current || event.isComposing) return;
    const field = keyCaptureRef.current;
    if (!field || event.target !== field) return;
    const value = field.value;
    const start = field.selectionStart ?? value.length;
    const end = field.selectionEnd ?? start;
    const decision = inputBufferRef.current.handleBeforeInput(event.inputType, value, start, end);
    if (decision.preventDefault) event.preventDefault();
    if (decision.commands.length === 0) return;
    sendCommands(decision.commands);
    // Undo/redo can rewrite arbitrary remote text, so the local mirror is no
    // longer a reliable diff baseline.
    if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
      resetInputProxy();
    }
  };
  beforeInputHandlerRef.current = handleBeforeInput;

  const handleCompositionStart = (event: CompositionEvent<HTMLTextAreaElement>): void => {
    composingRef.current = true;
    cancelSuppressedInput();
    if (touchModeRef.current) {
      const field = event.currentTarget;
      inputBufferRef.current.beginComposition(field.selectionStart ?? field.value.length);
    }
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>): void => {
    composingRef.current = false;
    if (touchModeRef.current) {
      const field = event.currentTarget;
      const commands = inputBufferRef.current.endComposition(field.value, event.data ?? "");
      if (commands.length > 0) {
        if (sendCommands(commands)) {
          syncProxyField();
        } else {
          resetInputProxy();
        }
      } else {
        syncProxyField();
      }
      armAutoDismissIfNeeded();
      return;
    }
    inputBufferRef.current.reset();
    const value = event.data;
    event.currentTarget.value = "";
    if (value) send({ type: "insertText", text: value });
  };

  const handleProxyInput = (event: FormEvent<HTMLTextAreaElement>): void => {
    if (composingRef.current) return;
    const field = event.currentTarget;
    if (suppressedInputRef.current) {
      // A hardware keydown already sent this character as a key event; some
      // engines still insert it locally. Drop it and restore the mirror.
      cancelSuppressedInput();
      syncProxyField();
      return;
    }
    if (!touchModeRef.current) {
      // Desktop behavior is unchanged: the local field is only a staging area
      // for insertions that bypass normal key events (IME, paste, drag/drop).
      const value = field.value;
      if (!value) return;
      field.value = "";
      send({ type: "insertText", text: value });
      return;
    }
    const commands = inputBufferRef.current.handleInput(field.value);
    if (commands.length > 0) {
      if (sendCommands(commands)) {
        syncProxyField();
      } else {
        resetInputProxy();
      }
      return;
    }
    syncProxyField();
  };

  const pointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (connectionStatus !== "connected" || pointerStateRef.current) return;
    const point = remotePoint(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort.
    }
    // A new touch/click can move the remote caret, so the local typing window
    // no longer matches what the remote field will do next.
    resetInputProxy();
    if (event.pointerType === "touch") {
      touchModeRef.current = true;
      tapRef.current = {
        x: event.clientX,
        y: event.clientY,
        pointerId: event.pointerId,
        moved: false,
      };
      pointerStateRef.current = {
        pointerId: event.pointerId,
        kind: "touch",
        button: "left",
        clickCount: 1,
        lastPoint: point,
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
    tapRef.current = null;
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
      lastPoint: point,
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

  const pointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (connectionStatus !== "connected") return;
    const active = pointerStateRef.current;
    if (active && active.pointerId !== event.pointerId) return;
    const point = remotePoint(event.clientX, event.clientY);
    if (!point) return;
    if (active) active.lastPoint = point;
    if (event.pointerType === "touch") {
      if (active?.kind !== "touch") return;
      const tap = tapRef.current;
      if (
        tap &&
        tap.pointerId === event.pointerId &&
        !tap.moved &&
        !isTapWithinSlop(tap.x, tap.y, event.clientX, event.clientY, TAP_SLOP_PX)
      ) {
        // Moving past the slop means this is a drag/scroll, not a tap.
        tap.moved = true;
      }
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

  const pointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const active = pointerStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const point = remotePoint(event.clientX, event.clientY) ?? active.lastPoint;
    pointerStateRef.current = null;
    const tap = active.kind === "touch" ? tapRef.current : null;
    if (active.kind === "touch") tapRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ignore
    }
    event.preventDefault();
    if (active.kind === "touch") {
      const cancelled = event.type === "pointercancel";
      send({
        type: "touch",
        action: cancelled ? "cancel" : "end",
        x: point.x,
        y: point.y,
        modifiers: modifiersOf(event),
      });
      // Pointerup is still inside the user gesture, so this is the one place
      // where focusing the proxy can raise the native keyboard. Only a tap
      // that stayed within TAP_SLOP_PX and only when the remote field is
      // already editable; the first tap on a field just reveals the keyboard
      // button, and scrolls never reach this branch as a tap.
      if (
        !cancelled &&
        tap &&
        tap.pointerId === event.pointerId &&
        !tap.moved &&
        isTapWithinSlop(tap.x, tap.y, event.clientX, event.clientY, TAP_SLOP_PX)
      ) {
        focusRemoteInputOnTap();
      }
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

  const pointerLostCapture = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const active = pointerStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const point = remotePoint(event.clientX, event.clientY) ?? active.lastPoint;
    pointerStateRef.current = null;
    if (active.kind === "touch") tapRef.current = null;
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
      resetInputProxy();
      newTabBaselineRef.current = { count: tabs.length, activeId: activeTabIdRef.current };
      window.setTimeout(() => {
        newTabBaselineRef.current = null;
      }, 3000);
    }
  };

  const switchTab = (tabId: string): void => {
    if (send({ type: "tab.switch", tabId })) resetInputProxy();
    focusKeyboard();
  };

  const closeTab = (tabId: string): void => {
    if (send({ type: "tab.close", tabId })) resetInputProxy();
  };

  const navigateHistory = (action: "back" | "forward" | "reload"): void => {
    if (send({ type: "history", action })) resetInputProxy();
    focusKeyboard();
  };

  const submitAddress = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const normalized = normalizeAddressInput(address);
    if (!normalized) return;
    if (send({ type: "navigate", url: normalized })) {
      addressInputRef.current?.blur();
      resetInputProxy();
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
      resetInputProxy();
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
        const previousActive = activeTabIdRef.current;
        const nextActive = active?.id ?? null;
        setActiveTabId(active?.id ?? null);
        activeTabIdRef.current = nextActive;
        if (previousActive !== nextActive) {
          // Focus state belongs to a tab; never let a stale tab's editable
          // state keep the local keyboard open.
          setFocusState(null);
          resetInputProxy();
        }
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
      case "focusState": {
        setFocusState(event);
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
  const hasFrame = playback.phase === "playing";
  const fallback = playback.transport === "websocket" && playback.fallbackReason !== null;
  const videoStatus = playback.phase === "failed"
    ? "Видео недоступно. Попробуйте подключиться ещё раз."
    : playback.phase === "restarting"
      ? "Восстанавливаем видео…"
      : fallback ? "Включаем резервный режим…" : "Запуск удалённого браузера…";
  const connectionLabel = canControl && fallback ? "Резервный режим" : STATUS_LABELS[connectionStatus];
  const overlayVisible = connectionStatus !== "connected" || !hasFrame;
  const overlayText =
    connectionStatus === "connected"
      ? videoStatus
      : connectionMessage ??
        (connectionStatus === "error"
          ? "Соединение потеряно"
          : STATUS_LABELS[connectionStatus]);
  const overlaySpinner =
    connectionStatus === "connecting" ||
    connectionStatus === "reconnecting" ||
    (connectionStatus === "connected" && !hasFrame && playback.phase !== "failed");

  return (
    <div className="workspace-shell" ref={shellRef}>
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
              className={`conn-pill ${connectionStatus}${fallback ? " fallback" : ""}`}
              title={connectionMessage ?? connectionLabel}
              aria-label={connectionMessage ?? connectionLabel}
            >
              <span className="conn-dot" aria-hidden="true" />
              <span className="conn-text">{connectionLabel}</span>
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
                  {isAdmin ? (
                    <>
                      <button
                        type="button"
                        className="menu-item"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          setDiagnosticsVisible((visible) => !visible);
                        }}
                      >
                        {diagnosticsVisible ? "Скрыть диагностику" : "Диагностика потока"}
                      </button>
                      <div className="menu-divider" />
                    </>
                  ) : null}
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
          <div
            ref={screenRef}
            className="browser-screen"
            data-transport={playback.transport}
            data-state={playback.phase}
            role="img"
            aria-label="Удалённый экран браузера"
            tabIndex={-1}
            onPointerDown={pointerDown}
            onPointerMove={pointerMove}
            onPointerUp={pointerUp}
            onPointerCancel={pointerUp}
            onLostPointerCapture={pointerLostCapture}
            onContextMenu={(event) => event.preventDefault()}
          >
            <video
              ref={videoRef}
              className="browser-video"
              autoPlay
              muted
              playsInline
              disablePictureInPicture
              disableRemotePlayback
              aria-hidden="true"
            />
            <canvas ref={canvasRef} className="browser-canvas" aria-hidden="true" />
          </div>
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
          {touchCapable && canControl && remoteEditable && !overlayVisible ? (
            <button
              type="button"
              className={`keyboard-toggle${localKeyboardActive ? " active" : ""}`}
              aria-label="Открыть клавиатуру"
              title={localKeyboardActive ? "Клавиатура открыта" : "Открыть клавиатуру"}
              onClick={handleKeyboardButtonClick}
            >
              <KeyboardIcon size={20} />
            </button>
          ) : null}
          <textarea
            ref={keyCaptureRef}
            className="key-capture"
            aria-hidden="true"
            tabIndex={-1}
            inputMode={proxyAttributes.inputMode}
            enterKeyHint={proxyAttributes.enterKeyHint}
            autoComplete={proxyAttributes.autoComplete}
            autoCorrect={proxyAttributes.autoCorrect}
            autoCapitalize={proxyAttributes.autoCapitalize}
            spellCheck={proxyAttributes.spellCheck}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            onFocus={handleFieldFocus}
            onBlur={handleFieldBlur}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onInput={handleProxyInput}
          />
          <StreamDiagnostics
            visible={isAdmin && diagnosticsVisible}
            data={diagnosticsData}
            onClose={() => setDiagnosticsVisible(false)}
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
