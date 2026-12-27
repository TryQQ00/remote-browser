import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  agentEventSchema,
  focusEnterKeyHintSchema,
  focusInputModeSchema,
  focusKindSchema,
  serverEventSchema,
} from "../src/index.js";

const baseFocusState = {
  type: "focusState" as const,
  tabId: "tab-1",
  revision: 3,
  focusId: "frame-1:7",
  kind: "input" as const,
  editable: true,
  multiline: false,
  inputMode: "email" as const,
  enterKeyHint: "go" as const,
};

describe("focusState protocol event", () => {
  test("accepts an editable focus description", () => {
    const parsed = agentEventSchema.parse(baseFocusState);
    assert.equal(parsed.type, "focusState");
    if (parsed.type === "focusState") {
      assert.equal(parsed.tabId, "tab-1");
      assert.equal(parsed.revision, 3);
      assert.equal(parsed.focusId, "frame-1:7");
      assert.equal(parsed.kind, "input");
      assert.equal(parsed.editable, true);
      assert.equal(parsed.multiline, false);
      assert.equal(parsed.inputMode, "email");
      assert.equal(parsed.enterKeyHint, "go");
      assert.equal(parsed.sensitive, undefined);
    }
  });

  test("carries the password marker without any field value", () => {
    const raw = {
      ...baseFocusState,
      kind: "input",
      sensitive: true,
      // A compromised or buggy producer might attach content. The schema must
      // drop it instead of forwarding values to the UI or server logs.
      value: "hunter2",
      password: "hunter2",
      name: "current-password",
      placeholder: "Пароль",
      url: "https://example.com/login",
      selectionStart: 7,
    };
    const parsed = agentEventSchema.parse(raw);
    assert.equal(parsed.type, "focusState");
    if (parsed.type === "focusState") {
      assert.equal(parsed.sensitive, true);
      for (const key of [
        "value",
        "password",
        "name",
        "placeholder",
        "url",
        "selectionStart",
      ]) {
        assert.equal(key in parsed, false, `${key} must not survive validation`);
      }
      assert.equal(JSON.stringify(parsed).includes("hunter2"), false);
    }
  });

  test("accepts non-text focus kinds with optional metadata omitted", () => {
    const parsed = agentEventSchema.parse({
      type: "focusState",
      tabId: "tab-2",
      revision: 0,
      focusId: "none",
      kind: "select",
      editable: false,
      multiline: false,
    });
    if (parsed.type === "focusState") {
      assert.equal(parsed.kind, "select");
      assert.equal(parsed.editable, false);
      assert.equal(parsed.inputMode, undefined);
      assert.equal(parsed.enterKeyHint, undefined);
    }
  });

  test("rejects malformed focus events", () => {
    const invalid: unknown[] = [
      { ...baseFocusState, type: "focusState", focusId: "" },
      { ...baseFocusState, type: "focusState", revision: -1 },
      { ...baseFocusState, type: "focusState", kind: "password" },
      { ...baseFocusState, type: "focusState", editable: "yes" },
      { ...baseFocusState, type: "focusState", inputMode: "password" },
      { ...baseFocusState, type: "focusState", enterKeyHint: "submit" },
      { ...baseFocusState, type: "focusState", sensitive: "true" },
      { ...baseFocusState, type: "focusState", tabId: "" },
    ];
    for (const candidate of invalid) {
      assert.equal(agentEventSchema.safeParse(candidate).success, false);
    }
  });

  test("is part of the server events forwarded to the browser UI", () => {
    const parsed = serverEventSchema.parse({ ...baseFocusState, sensitive: true });
    assert.equal(parsed.type, "focusState");
  });

  test("keeps the enum vocabularies aligned with the DOM attributes", () => {
    assert.deepEqual(focusKindSchema.options, [
      "none",
      "input",
      "textarea",
      "contenteditable",
      "select",
    ]);
    assert.deepEqual(focusInputModeSchema.options, [
      "none",
      "text",
      "decimal",
      "numeric",
      "tel",
      "search",
      "email",
      "url",
    ]);
    assert.deepEqual(focusEnterKeyHintSchema.options, [
      "enter",
      "done",
      "go",
      "next",
      "previous",
      "search",
      "send",
    ]);
  });
});
