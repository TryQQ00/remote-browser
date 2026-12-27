import type { FocusEnterKeyHint, FocusInputMode, FocusStateEvent } from "@rb/protocol";

/**
 * Small helpers for the mobile keyboard bridge.
 *
 * The keyboard itself is a real local textarea; these helpers only cover
 * device capability detection, synchronous focus, proxy-field attributes and
 * keeping the workspace pinned to the visual viewport while the soft keyboard
 * is open. The pure functions are unit-tested without a browser.
 */

export const TAP_SLOP_PX = 10;
export const AUTO_DISMISS_MS = 700;
/**
 * A visual viewport that is at least this much shorter than the layout
 * viewport is treated as a soft keyboard covering the page. Smaller
 * differences are browser chrome (address bar / toolbars) and must not make
 * the shell jump between pinned and unpinned layouts.
 */
export const KEYBOARD_PIN_THRESHOLD_PX = 120;

export function isTouchCapable(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (window.matchMedia("(pointer: coarse)").matches) return true;
  } catch {
    // matchMedia can be unavailable in older embedded browsers.
  }
  return (navigator.maxTouchPoints ?? 0) > 0;
}

/**
 * Focuses the proxy field synchronously. Call this from a user gesture
 * (pointerup / click) so iOS is allowed to raise the keyboard.
 * `preventScroll` keeps the document from jumping to the hidden field.
 */
export function focusKeyboardProxy(
  field: HTMLTextAreaElement | HTMLInputElement | null,
): boolean {
  if (!field || typeof document === "undefined") return false;
  try {
    field.focus({ preventScroll: true });
  } catch {
    try {
      field.focus();
    } catch {
      return false;
    }
  }
  const focused = document.activeElement === field;
  if (focused) {
    // The proxy buffer invariant is that the caret follows the typed text.
    // Restore that if the browser kept an older selection across blur/focus.
    const end = field.value.length;
    try {
      if (field.selectionStart !== end || field.selectionEnd !== end) {
        field.setSelectionRange(end, end);
      }
    } catch {
      // Some input types do not support selection; the textarea always does.
    }
  }
  return focused;
}

/** True when a touch that started at (startX, startY) is still a tap. */
export function isTapWithinSlop(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  slop: number = TAP_SLOP_PX,
): boolean {
  if (![startX, startY, endX, endY].every((value) => Number.isFinite(value))) return false;
  return Math.hypot(endX - startX, endY - startY) <= Math.max(0, slop);
}

export interface ProxyFieldAttributes {
  inputMode: FocusInputMode;
  enterKeyHint: FocusEnterKeyHint | undefined;
  autoComplete: "off";
  autoCorrect: "on" | "off";
  autoCapitalize: "none" | "sentences";
  spellCheck: boolean;
}

type ProxyFocusInput = Pick<
  FocusStateEvent,
  "editable" | "inputMode" | "enterKeyHint" | "sensitive"
>;

const PROSE_INPUT_MODES: ReadonlySet<FocusInputMode> = new Set<FocusInputMode>(["text"]);

/**
 * Derives the attributes for the hidden proxy field from the remote focus
 * state.
 *
 * - `inputMode` / `enterKeyHint` are mirrored so the soft keyboard matches the
 *   remote control (email, numeric, search, "next"/"go" action key, ...).
 * - Plain text editing enables autocorrect/autocapitalization so the diff
 *   planner can forward word replacements; non-prose modes (email, URL, phone,
 *   number, ...) and password fields keep them off.
 * - Passwords are reported as `sensitive` and never as a value. While such a
 *   field is focused the local field only holds the current typing window and
 *   disables autocorrect, capitalization and spell checking.
 * - `autoComplete` is always off so the hidden field never tempts the browser
 *   or a password manager to autofill it.
 */
export function proxyFieldAttributes(
  remoteFocus: ProxyFocusInput | null | undefined,
): ProxyFieldAttributes {
  const editable = remoteFocus?.editable === true;
  const inputMode: FocusInputMode = (editable && remoteFocus?.inputMode) || "text";
  const sensitive = editable && remoteFocus?.sensitive === true;
  const enterKeyHint = editable ? remoteFocus?.enterKeyHint : undefined;
  // Autocorrect only applies while a remote text field owns focus; outside an
  // editable field the proxy is either unfocused or about to be dismissed.
  const prose = editable && !sensitive && PROSE_INPUT_MODES.has(inputMode);
  return {
    inputMode,
    enterKeyHint,
    autoComplete: "off",
    autoCorrect: prose ? "on" : "off",
    autoCapitalize: prose ? "sentences" : "none",
    spellCheck: prose,
  };
}

export interface VisualViewportPin {
  width: number;
  height: number;
  top: number;
  left: number;
}

export interface VisualViewportMetrics {
  width: number;
  height: number;
  offsetTop: number;
  offsetLeft: number;
  scale: number;
}

/**
 * Computes the pinned shell geometry for the current visual viewport.
 * Returns null when the page is pinch-zoomed (the user needs the normal
 * scrollable layout) or when metrics are unusable.
 */
export function computeVisualViewportPin(
  viewport: VisualViewportMetrics | null | undefined,
): VisualViewportPin | null {
  if (!viewport) return null;
  const { width, height, offsetTop, offsetLeft, scale } = viewport;
  if (![width, height, offsetTop, offsetLeft].every((value) => Number.isFinite(value))) {
    return null;
  }
  if (Number.isFinite(scale) && scale > 1.01) return null;
  if (width <= 0 || height <= 0) return null;
  return {
    width: Math.round(width),
    height: Math.round(height),
    top: Math.max(0, Math.round(offsetTop)),
    left: Math.max(0, Math.round(offsetLeft)),
  };
}

export interface LayoutViewportSize {
  width: number;
  height: number;
}

/**
 * Decides whether pinning is needed. Pinning only while the visual viewport is
 * actually covered by a soft keyboard (or scrolled) keeps normal touch
 * scrolling and browser-toolbar changes from making the shell jump.
 */
export function visualViewportNeedsPin(
  pin: VisualViewportPin | null,
  layout: LayoutViewportSize,
  thresholdPx: number = KEYBOARD_PIN_THRESHOLD_PX,
): boolean {
  if (!pin) return false;
  if (pin.top > 0 || pin.left > 0) return true;
  if (!Number.isFinite(layout.height) || layout.height <= 0) return false;
  return layout.height - pin.height > thresholdPx;
}

interface AppliedPin extends VisualViewportPin {
  layoutHeight: number;
}

/**
 * Keeps the workspace shell inside the visual viewport, above the soft
 * keyboard. On iOS the layout viewport does not shrink when the keyboard
 * opens, so without this the toolbar and canvas would be covered.
 *
 * Only writes CSS variables when the geometry actually changes, so the visual
 * viewport listeners cannot feed back into a resize/scroll loop.
 */
export function syncVisualViewportPin(element: HTMLElement | null): () => void {
  if (!element || typeof window === "undefined") return () => undefined;
  const viewport = window.visualViewport;
  if (!viewport) return () => undefined;

  let frame = 0;
  let applied: AppliedPin | null = null;

  const clear = (): void => {
    if (!applied) return;
    applied = null;
    element.classList.remove("vv-pinned");
    element.style.removeProperty("--rb-vv-width");
    element.style.removeProperty("--rb-vv-height");
    element.style.removeProperty("--rb-vv-top");
    element.style.removeProperty("--rb-vv-left");
  };
  const apply = (): void => {
    frame = 0;
    const pin = computeVisualViewportPin(viewport);
    const layout = { width: window.innerWidth, height: window.innerHeight };
    if (!pin || !visualViewportNeedsPin(pin, layout)) {
      clear();
      return;
    }
    if (
      applied &&
      applied.width === pin.width &&
      applied.height === pin.height &&
      applied.top === pin.top &&
      applied.left === pin.left &&
      applied.layoutHeight === layout.height
    ) {
      return;
    }
    applied = { ...pin, layoutHeight: layout.height };
    element.style.setProperty("--rb-vv-width", `${pin.width}px`);
    element.style.setProperty("--rb-vv-height", `${pin.height}px`);
    element.style.setProperty("--rb-vv-top", `${pin.top}px`);
    element.style.setProperty("--rb-vv-left", `${pin.left}px`);
    element.classList.add("vv-pinned");
  };
  const schedule = (): void => {
    if (frame) return;
    frame = window.requestAnimationFrame(apply);
  };

  apply();
  viewport.addEventListener("resize", schedule);
  viewport.addEventListener("scroll", schedule);
  window.addEventListener("resize", schedule);
  window.addEventListener("orientationchange", schedule);
  return () => {
    if (frame) window.cancelAnimationFrame(frame);
    viewport.removeEventListener("resize", schedule);
    viewport.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("orientationchange", schedule);
    clear();
  };
}
