import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  KEYBOARD_PIN_THRESHOLD_PX,
  TAP_SLOP_PX,
  computeVisualViewportPin,
  isTapWithinSlop,
  proxyFieldAttributes,
  visualViewportNeedsPin,
  type LayoutViewportSize,
  type VisualViewportMetrics,
} from "../src/input/mobileKeyboard.js";

const PHONE_LAYOUT: LayoutViewportSize = { width: 390, height: 844 };

function viewport(overrides: Partial<VisualViewportMetrics> = {}): VisualViewportMetrics {
  return {
    width: 390,
    height: 844,
    offsetTop: 0,
    offsetLeft: 0,
    scale: 1,
    ...overrides,
  };
}

describe("mobile keyboard proxy attributes", () => {
  test("uses conservative defaults when no editable remote focus is active", () => {
    assert.deepEqual(proxyFieldAttributes(null), {
      inputMode: "text",
      enterKeyHint: undefined,
      autoComplete: "off",
      autoCorrect: "off",
      autoCapitalize: "none",
      spellCheck: false,
    });
    const nonEditableNumeric = proxyFieldAttributes({
      editable: false,
      inputMode: "numeric",
      enterKeyHint: "done",
      sensitive: false,
    });
    assert.equal(nonEditableNumeric.inputMode, "text");
    assert.equal(nonEditableNumeric.enterKeyHint, undefined);
    assert.equal(nonEditableNumeric.autoCorrect, "off");
  });

  test("mirrors inputMode and enterKeyHint for editable text fields", () => {
    const text = proxyFieldAttributes({ editable: true, inputMode: "text", enterKeyHint: "next" });
    assert.deepEqual(text, {
      inputMode: "text",
      enterKeyHint: "next",
      autoComplete: "off",
      autoCorrect: "on",
      autoCapitalize: "sentences",
      spellCheck: true,
    });
    const search = proxyFieldAttributes({ editable: true, inputMode: "search" });
    assert.equal(search.inputMode, "search");
    assert.equal(search.autoCorrect, "off");
    assert.equal(search.autoCapitalize, "none");
    assert.equal(search.spellCheck, false);
  });

  test("disables autocorrect for non-prose keyboards", () => {
    for (const inputMode of ["email", "url", "tel", "numeric", "decimal", "none"] as const) {
      const attributes = proxyFieldAttributes({ editable: true, inputMode });
      assert.equal(attributes.inputMode, inputMode);
      assert.equal(attributes.autoCorrect, "off", inputMode);
      assert.equal(attributes.autoCapitalize, "none", inputMode);
      assert.equal(attributes.spellCheck, false, inputMode);
      assert.equal(attributes.autoComplete, "off", inputMode);
    }
  });

  test("keeps password semantics: sensitive fields never get suggestions", () => {
    const password = proxyFieldAttributes({
      editable: true,
      inputMode: "text",
      enterKeyHint: "go",
      sensitive: true,
    });
    assert.deepEqual(password, {
      inputMode: "text",
      enterKeyHint: "go",
      autoComplete: "off",
      autoCorrect: "off",
      autoCapitalize: "none",
      spellCheck: false,
    });
  });
});

describe("tap recognition", () => {
  test("accepts movement within the slop and rejects drags", () => {
    assert.equal(isTapWithinSlop(100, 100, 100, 100), true);
    assert.equal(isTapWithinSlop(100, 100, 106, 108), true); // distance 10
    assert.equal(isTapWithinSlop(100, 100, 107, 108), false); // distance > 10
    assert.equal(isTapWithinSlop(100, 100, 100, 100 + TAP_SLOP_PX + 1), false);
    assert.equal(isTapWithinSlop(100, 100, 100, 100, 0), true);
    assert.equal(isTapWithinSlop(100, 100, 100, 101, 0), false);
    assert.equal(isTapWithinSlop(Number.NaN, 100, 100, 100), false);
  });
});

describe("visual viewport pinning", () => {
  test("returns null for unusable metrics and pinch zoom", () => {
    assert.equal(computeVisualViewportPin(null), null);
    assert.equal(computeVisualViewportPin(viewport({ scale: 1.5 })), null);
    assert.equal(computeVisualViewportPin(viewport({ height: 0 })), null);
    assert.equal(computeVisualViewportPin(viewport({ width: Number.NaN })), null);
  });

  test("rounds geometry and clamps negative offsets", () => {
    assert.deepEqual(
      computeVisualViewportPin(viewport({ width: 390.4, height: 500.6, offsetTop: 12.3, offsetLeft: -4 })),
      { width: 390, height: 501, top: 12, left: 0 },
    );
  });

  test("only pins when the keyboard (or visual scroll) covers the layout", () => {
    const keyboard = computeVisualViewportPin(viewport({ height: 500 }));
    assert.equal(visualViewportNeedsPin(keyboard, PHONE_LAYOUT), true);
    // Exactly at the threshold is still browser chrome, not a keyboard.
    const threshold = computeVisualViewportPin(
      viewport({ height: PHONE_LAYOUT.height - KEYBOARD_PIN_THRESHOLD_PX }),
    );
    assert.equal(visualViewportNeedsPin(threshold, PHONE_LAYOUT), false);
    // A collapsed address bar is smaller than the layout viewport too, but
    // below the threshold it must not toggle the pinned layout.
    const toolbar = computeVisualViewportPin(viewport({ height: PHONE_LAYOUT.height - 60 }));
    assert.equal(visualViewportNeedsPin(toolbar, PHONE_LAYOUT), false);
    // A visual-viewport scroll (keyboard pushed the page) also needs a pin.
    const scrolled = computeVisualViewportPin(viewport({ height: 700, offsetTop: 40 }));
    assert.equal(visualViewportNeedsPin(scrolled, PHONE_LAYOUT), true);
    assert.equal(visualViewportNeedsPin(null, PHONE_LAYOUT), false);
    assert.equal(visualViewportNeedsPin(computeVisualViewportPin(viewport({ height: 0 })), PHONE_LAYOUT), false);
  });

  test("does not pin on a desktop-sized viewport without a keyboard", () => {
    const full = computeVisualViewportPin(viewport({ width: 1280, height: 800 }));
    assert.equal(visualViewportNeedsPin(full, { width: 1280, height: 800 }), false);
  });
});
