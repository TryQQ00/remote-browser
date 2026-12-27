import type { ElementHandle, Frame, JSHandle, Page } from "playwright";
import {
  focusEnterKeyHintSchema,
  focusInputModeSchema,
  focusKindSchema,
  type FocusEnterKeyHint,
  type FocusInputMode,
  type FocusKind,
  type FocusStateEvent,
} from "@rb/protocol";

/**
 * Remote editable-focus detection.
 *
 * The injected page script only reports that focus may have changed; the agent
 * then computes the authoritative state from the top frame down through shadow
 * roots and iframes. Focus metadata deliberately contains only structural
 * information (kind, editable, multiline, sensitive, inputMode, enterKeyHint
 * and an opaque element token). Field values, names, placeholders, passwords
 * and URLs are never read or transmitted; `sensitive` only marks that the
 * focused element is a password field.
 */

export const FOCUS_BINDING_NAME = "__rbFocusChange";

/**
 * Kept as a raw script string instead of function serialization: the agent can
 * run through tsx/esbuild in development, which injects `__name` helpers into
 * serialized functions that do not exist in the page context.
 */
const FOCUS_PAGE_SCRIPT = `(() => {
  const trackerWindow = window;
  const bindingName = ${JSON.stringify(FOCUS_BINDING_NAME)};
  const INPUT_MODES = ["none", "text", "decimal", "numeric", "tel", "search", "email", "url"];
  const ENTER_KEY_HINTS = ["enter", "done", "go", "next", "previous", "search", "send"];
  const TEXT_INPUT_TYPES = ["", "text", "search", "email", "url", "tel", "password", "number", "date", "datetime-local", "month", "time", "week"];

  const readEnterKeyHint = function (element) {
    const raw = (element.getAttribute("enterkeyhint") || "").toLowerCase();
    return ENTER_KEY_HINTS.indexOf(raw) >= 0 ? raw : undefined;
  };
  const readInputMode = function (element, type) {
    const attribute = (element.getAttribute("inputmode") || "").toLowerCase();
    if (INPUT_MODES.indexOf(attribute) >= 0) return attribute;
    if (type === "email") return "email";
    if (type === "tel") return "tel";
    if (type === "url") return "url";
    if (type === "search") return "search";
    if (type === "number") return "decimal";
    return "text";
  };

  if (!trackerWindow.__rbFocusFrameToken) {
    let frameToken = "";
    try {
      if (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function") {
        frameToken = crypto.randomUUID();
      }
    } catch (error) {}
    if (!frameToken) frameToken = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    trackerWindow.__rbFocusFrameToken = frameToken;
  }
  const tokens = trackerWindow.__rbFocusTokens || (trackerWindow.__rbFocusTokens = new WeakMap());
  trackerWindow.__rbFocusTokenSeq = trackerWindow.__rbFocusTokenSeq || 0;

  const tokenFor = function (element) {
    let token = tokens.get(element);
    if (!token) {
      trackerWindow.__rbFocusTokenSeq = (trackerWindow.__rbFocusTokenSeq || 0) + 1;
      token = trackerWindow.__rbFocusFrameToken + ":" + trackerWindow.__rbFocusTokenSeq;
      tokens.set(element, token);
    }
    return token;
  };

  const textFieldMetadata = function (element, kind, editable, multiline) {
    const type = typeof element.type === "string" ? element.type.toLowerCase() : undefined;
    const result = {
      kind: kind,
      editable: editable,
      multiline: multiline,
      sensitive: type === "password",
      inputMode: readInputMode(element, type),
      focusId: tokenFor(element),
    };
    const hint = readEnterKeyHint(element);
    if (hint) result.enterKeyHint = hint;
    return result;
  };

  const describe = function () {
    try {
      let element = document.activeElement;
      // document.activeElement stops at a shadow host; descend to the real target.
      while (element && element.shadowRoot && element.shadowRoot.activeElement) {
        element = element.shadowRoot.activeElement;
      }
      if (!element || element === document.body || element === document.documentElement) {
        if (document.designMode === "on" && document.body) {
          return textFieldMetadata(document.body, "contenteditable", true, true);
        }
        return { kind: "none", editable: false, multiline: false, focusId: "none" };
      }
      const tag = element.tagName;
      if (tag === "IFRAME" || tag === "FRAME") {
        // The agent resolves which child frame owns this iframe.
        return { kind: "none", editable: false, multiline: false, focusId: tokenFor(element), isFrame: true };
      }
      const focusId = tokenFor(element);
      if (tag === "INPUT") {
        const type = (element.type || "text").toLowerCase();
        if (TEXT_INPUT_TYPES.indexOf(type) < 0) {
          return { kind: "input", editable: false, multiline: false, focusId: focusId };
        }
        const result = textFieldMetadata(element, "input", !element.matches(":disabled") && !element.readOnly, false);
        result.focusId = focusId;
        return result;
      }
      if (tag === "TEXTAREA") {
        const result = textFieldMetadata(element, "textarea", !element.matches(":disabled") && !element.readOnly, true);
        result.focusId = focusId;
        return result;
      }
      if (tag === "SELECT") {
        return { kind: "select", editable: false, multiline: false, focusId: focusId };
      }
      if (element.isContentEditable) {
        const result = textFieldMetadata(element, "contenteditable", true, true);
        result.focusId = focusId;
        return result;
      }
      return { kind: "none", editable: false, multiline: false, focusId: focusId };
    } catch (error) {
      return { kind: "none", editable: false, multiline: false, focusId: "none" };
    }
  };

  trackerWindow.__rbFocusDescribe = describe;
  if (trackerWindow.__rbFocusTrackerInstalled) return;
  trackerWindow.__rbFocusTrackerInstalled = true;

  let scheduled = false;
  const notify = function () {
    try {
      const binding = trackerWindow[bindingName];
      // Runtime.addBinding requires exactly one string argument; calling the
      // binding with no argument throws inside the page and the agent would
      // never see the notification.
      if (typeof binding === "function") binding("focus");
    } catch (error) {}
  };
  const schedule = function () {
    if (scheduled) return;
    scheduled = true;
    window.setTimeout(function () {
      scheduled = false;
      notify();
    }, 0);
  };
  window.addEventListener("focusin", schedule, true);
  window.addEventListener("focusout", schedule, true);
  schedule();
})();`;

export const FOCUS_TRACKER_SCRIPT = FOCUS_PAGE_SCRIPT;

const MAX_FRAME_DEPTH = 8;
const FOCUS_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export type FocusMetadata = Omit<FocusStateEvent, "type" | "tabId" | "revision">;

/**
 * Evaluates the active element in one frame. Installs the tracker first when
 * the document was created before the init script ran (for example an
 * out-of-process iframe), then returns the metadata (or `{ isFrame: true }`).
 */
export const FOCUS_INSPECT_SCRIPT = `(() => {
  if (typeof window.__rbFocusDescribe !== "function") {
    ${FOCUS_TRACKER_SCRIPT}
  }
  return typeof window.__rbFocusDescribe === "function"
    ? window.__rbFocusDescribe()
    : { kind: "none", editable: false, multiline: false, focusId: "none" };
})()`;

export function emptyFocusMetadata(): FocusMetadata {
  return { kind: "none", editable: false, multiline: false, focusId: "none" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Validates and strips untrusted page-side metadata down to the protocol
 * fields. Unknown keys are discarded, so a page cannot smuggle values into
 * focus events even if it overrides our page-side helpers.
 */
export function normalizeFocusMetadata(raw: unknown): FocusMetadata {
  if (!isRecord(raw)) return emptyFocusMetadata();
  const parsedKind = focusKindSchema.safeParse(raw.kind);
  const kind: FocusKind = parsedKind.success ? parsedKind.data : "none";
  const textEntryKind =
    kind === "input" || kind === "textarea" || kind === "contenteditable";
  const editable = textEntryKind && raw.editable === true;
  const multiline = kind === "textarea" || kind === "contenteditable";
  const focusId =
    typeof raw.focusId === "string" && FOCUS_ID_PATTERN.test(raw.focusId)
      ? raw.focusId
      : "none";
  const metadata: FocusMetadata = { kind, editable, multiline, focusId };
  if (textEntryKind) {
    // Only the boolean marker is kept; the page never sends password values.
    if (raw.sensitive === true) metadata.sensitive = true;
    const parsedMode = focusInputModeSchema.safeParse(raw.inputMode);
    const inputMode: FocusInputMode = parsedMode.success ? parsedMode.data : "text";
    metadata.inputMode = inputMode;
    const parsedHint = focusEnterKeyHintSchema.safeParse(raw.enterKeyHint);
    if (parsedHint.success) {
      const enterKeyHint: FocusEnterKeyHint = parsedHint.data;
      metadata.enterKeyHint = enterKeyHint;
    }
  }
  return metadata;
}

/** Stable key for deduplicating focus events. */
export function focusStateKey(tabId: string, metadata: FocusMetadata): string {
  return [
    tabId,
    metadata.focusId,
    metadata.kind,
    metadata.editable ? "1" : "0",
    metadata.multiline ? "1" : "0",
    metadata.sensitive ? "1" : "0",
    metadata.inputMode ?? "",
    metadata.enterKeyHint ?? "",
  ].join("\u0001");
}

function resolveActiveElement(): Element | null {
  let element = document.activeElement;
  while (element && element.shadowRoot && element.shadowRoot.activeElement) {
    element = element.shadowRoot.activeElement;
  }
  return element;
}

async function focusedChildFrame(frame: Frame): Promise<Frame | null> {
  let active: JSHandle<Element | null> | null = null;
  try {
    active = await frame.evaluateHandle(resolveActiveElement);
    for (const child of frame.childFrames()) {
      let owner: ElementHandle<Node> | null = null;
      try {
        owner = await child.frameElement();
      } catch {
        continue;
      }
      if (!owner) continue;
      try {
        const matches = await active.evaluate(
          (candidate, ownerElement) => candidate === ownerElement,
          owner,
        );
        if (matches) return child;
      } catch {
        // The frame or its owner element may have navigated away.
      } finally {
        await owner.dispose().catch(() => undefined);
      }
    }
  } catch {
    return null;
  } finally {
    await active?.dispose().catch(() => undefined);
  }
  return null;
}

/**
 * Computes the current remote focus state, crossing shadow roots and iframes
 * (including cross-origin frames reachable through Playwright). Frame mapping
 * uses element identity, never URLs.
 */
export async function inspectFocusState(page: Page): Promise<FocusMetadata> {
  try {
    let frame = page.mainFrame();
    for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
      let raw: unknown;
      try {
        raw = await frame.evaluate(FOCUS_INSPECT_SCRIPT);
      } catch {
        return emptyFocusMetadata();
      }
      if (!isRecord(raw) || raw.isFrame !== true) {
        return normalizeFocusMetadata(raw);
      }
      const child = await focusedChildFrame(frame);
      if (!child) return emptyFocusMetadata();
      frame = child;
    }
    return emptyFocusMetadata();
  } catch {
    return emptyFocusMetadata();
  }
}
