import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  FOCUS_BINDING_NAME,
  FOCUS_INSPECT_SCRIPT,
  FOCUS_TRACKER_SCRIPT,
  emptyFocusMetadata,
  focusStateKey,
  normalizeFocusMetadata,
  type FocusMetadata,
} from "../src/focusTracker.js";

const passwordRaw = {
  kind: "input",
  editable: true,
  multiline: false,
  sensitive: true,
  inputMode: "text",
  focusId: "frame-a:4",
};

describe("focus metadata normalization", () => {
  test("keeps structural metadata for an editable text field", () => {
    const metadata = normalizeFocusMetadata({
      kind: "input",
      editable: true,
      multiline: false,
      sensitive: false,
      inputMode: "email",
      enterKeyHint: "next",
      focusId: "frame-a:4",
    });
    assert.deepEqual(metadata, {
      kind: "input",
      editable: true,
      multiline: false,
      focusId: "frame-a:4",
      inputMode: "email",
      enterKeyHint: "next",
    });
  });

  test("marks password fields as sensitive without reading their value", () => {
    const metadata = normalizeFocusMetadata(passwordRaw);
    assert.equal(metadata.sensitive, true);
    assert.equal(metadata.kind, "input");
    assert.equal(metadata.editable, true);
    assert.equal(metadata.inputMode, "text");
  });

  test("only accepts the exact boolean marker for sensitive", () => {
    for (const sensitive of [false, "true", 1, null, undefined]) {
      const metadata = normalizeFocusMetadata({ ...passwordRaw, sensitive });
      assert.equal(metadata.sensitive, undefined, String(sensitive));
    }
  });

  test("drops values, names, placeholders, URLs and unknown keys", () => {
    const metadata = normalizeFocusMetadata({
      ...passwordRaw,
      value: "hunter2",
      password: "hunter2",
      name: "current-password",
      placeholder: "Пароль",
      url: "https://example.com/login",
      textContent: "secret",
      isFrame: false,
      innerText: "secret",
    });
    const serialized = JSON.stringify(metadata);
    assert.equal(serialized.includes("hunter2"), false);
    assert.equal(serialized.includes("secret"), false);
    assert.equal(serialized.includes("example.com"), false);
    assert.deepEqual(Object.keys(metadata).sort(), [
      "editable",
      "focusId",
      "inputMode",
      "kind",
      "multiline",
      "sensitive",
    ]);
  });

  test("forces kind-derived editability and multiline flags", () => {
    const select = normalizeFocusMetadata({
      kind: "select",
      editable: true,
      multiline: true,
      inputMode: "text",
      sensitive: true,
      focusId: "frame-a:5",
    });
    assert.deepEqual(select, {
      kind: "select",
      editable: false,
      multiline: false,
      focusId: "frame-a:5",
    });

    const textarea = normalizeFocusMetadata({
      kind: "textarea",
      editable: true,
      multiline: false,
      inputMode: "text",
      enterKeyHint: "enter",
      focusId: "frame-a:6",
    });
    assert.equal(textarea.multiline, true);
    assert.equal(textarea.editable, true);
    assert.equal(textarea.enterKeyHint, "enter");

    const readonlyInput = normalizeFocusMetadata({
      kind: "input",
      editable: false,
      multiline: true,
      inputMode: "text",
      focusId: "frame-a:7",
    });
    assert.equal(readonlyInput.editable, false);
    assert.equal(readonlyInput.multiline, false);
    assert.equal(readonlyInput.sensitive, undefined);

    const contentEditable = normalizeFocusMetadata({
      kind: "contenteditable",
      editable: true,
      focusId: "frame-a:8",
    });
    assert.equal(contentEditable.editable, true);
    assert.equal(contentEditable.multiline, true);
    assert.equal(contentEditable.inputMode, "text");
  });

  test("rejects unknown kinds and falls back to a neutral state", () => {
    assert.deepEqual(normalizeFocusMetadata({ kind: "password", editable: true }), {
      kind: "none",
      editable: false,
      multiline: false,
      focusId: "none",
    });
    assert.deepEqual(normalizeFocusMetadata(null), emptyFocusMetadata());
    assert.deepEqual(normalizeFocusMetadata("input"), emptyFocusMetadata());
    assert.deepEqual(normalizeFocusMetadata({ kind: "none", isFrame: true }), {
      kind: "none",
      editable: false,
      multiline: false,
      focusId: "none",
    });
  });

  test("sanitizes element tokens and enum values", () => {
    const metadata = normalizeFocusMetadata({
      kind: "input",
      editable: true,
      focusId: "bad focus id!",
      inputMode: "password",
      enterKeyHint: "submit",
      sensitive: true,
    });
    assert.equal(metadata.focusId, "none");
    assert.equal(metadata.inputMode, "text");
    assert.equal(metadata.enterKeyHint, undefined);
    assert.equal(metadata.sensitive, true);

    const valid = normalizeFocusMetadata({
      kind: "input",
      editable: true,
      focusId: "frame-1:12",
      inputMode: "numeric",
      enterKeyHint: "done",
      sensitive: false,
    });
    assert.equal(valid.focusId, "frame-1:12");
    assert.equal(valid.inputMode, "numeric");
    assert.equal(valid.enterKeyHint, "done");
  });
});

describe("focus state deduplication key", () => {
  const base: FocusMetadata = {
    kind: "input",
    editable: true,
    multiline: false,
    focusId: "frame-a:1",
    inputMode: "text",
    enterKeyHint: "done",
  };

  test("is stable for identical metadata", () => {
    assert.equal(focusStateKey("tab-1", base), focusStateKey("tab-1", { ...base }));
  });

  test("changes when any emitted field changes", () => {
    const variants: FocusMetadata[] = [
      { ...base, focusId: "frame-a:2" },
      { ...base, kind: "textarea", multiline: true },
      { ...base, editable: false },
      { ...base, inputMode: "email" },
      { ...base, enterKeyHint: "go" },
      { ...base, sensitive: true },
      { ...base, inputMode: undefined, enterKeyHint: undefined },
    ];
    for (const variant of variants) {
      assert.notEqual(focusStateKey("tab-1", base), focusStateKey("tab-1", variant));
    }
    assert.notEqual(focusStateKey("tab-1", base), focusStateKey("tab-2", base));
  });
});

describe("focus tracker page scripts", () => {
  test("never reads field values or page content", () => {
    for (const script of [FOCUS_TRACKER_SCRIPT, FOCUS_INSPECT_SCRIPT]) {
      assert.equal(/\.value\b/.test(script), false, "value must not be read");
      assert.equal(/\.innerText\b/.test(script), false, "innerText must not be read");
      assert.equal(/\.textContent\b/.test(script), false, "textContent must not be read");
      assert.equal(/\.placeholder\b/.test(script), false, "placeholder must not be read");
      assert.equal(/localStorage|sessionStorage|document\.cookie/.test(script), false);
    }
  });

  test("reports focus changes through the managed binding and installs idempotently", () => {
    assert.equal(FOCUS_TRACKER_SCRIPT.includes(JSON.stringify(FOCUS_BINDING_NAME)), true);
    // Runtime.addBinding rejects zero-argument calls, so the notification must
    // pass the required string payload or the agent never receives it.
    assert.equal(FOCUS_TRACKER_SCRIPT.includes('binding("focus")'), true);
    assert.equal(/binding\(\s*\)/.test(FOCUS_TRACKER_SCRIPT), false);
    assert.equal(FOCUS_TRACKER_SCRIPT.includes("focusin"), true);
    assert.equal(FOCUS_TRACKER_SCRIPT.includes("focusout"), true);
    assert.equal(FOCUS_TRACKER_SCRIPT.includes("__rbFocusTrackerInstalled"), true);
    assert.equal(FOCUS_TRACKER_SCRIPT.includes("shadowRoot"), true);
    assert.equal(FOCUS_TRACKER_SCRIPT.includes("isContentEditable"), true);
    assert.equal(FOCUS_TRACKER_SCRIPT.includes('"password"'), true);
    assert.equal(FOCUS_INSPECT_SCRIPT.includes("__rbFocusDescribe"), true);
  });
});
