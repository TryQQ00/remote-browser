import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  InputProxyBuffer,
  MAX_PROXY_BUFFER_GRAPHEMES,
  boundProxyText,
  countGraphemes,
  diffText,
  insertTextCommands,
  keySequence,
  planBeforeInput,
  planTextEdit,
  splitGraphemes,
  type ClientMessage,
} from "../src/index.js";

const NO_MODIFIERS = { alt: false, ctrl: false, meta: false, shift: false };
const CTRL_MODIFIERS = { alt: false, ctrl: true, meta: false, shift: false };

function keyMessages(commands: ClientMessage[]): Array<{ action: string; key: string }> {
  return commands
    .filter((message): message is Extract<ClientMessage, { type: "key" }> => message.type === "key")
    .map((message) => ({ action: message.action, key: message.key }));
}

function insertedText(commands: ClientMessage[]): string {
  return commands
    .filter((message): message is Extract<ClientMessage, { type: "insertText" }> => message.type === "insertText")
    .map((message) => message.text)
    .join("");
}

describe("grapheme helpers", () => {
  test("splits emoji and combining marks into user-perceived characters", () => {
    assert.deepEqual(splitGraphemes("a😀e\u0301"), ["a", "😀", "e\u0301"]);
    assert.deepEqual(splitGraphemes("👨‍👩‍👧‍👦"), ["👨‍👩‍👧‍👦"]);
    assert.equal(splitGraphemes("").length, 0);
    assert.equal(countGraphemes("a😀e\u0301"), 3);
  });

  test("diffText is grapheme aware", () => {
    const diff = diffText("a😀b", "a😀c");
    assert.equal(diff.prefix, "a😀");
    assert.equal(diff.removed, "b");
    assert.equal(diff.inserted, "c");
    assert.equal(diff.suffix, "");
    assert.equal(diff.removedCount, 1);
    assert.equal(diff.insertedCount, 1);
    assert.equal(diff.suffixCount, 0);
  });

  test("diffText isolates a shared suffix for autocorrect replacements", () => {
    const diff = diffText("teh ", "the ");
    assert.equal(diff.prefix, "t");
    assert.equal(diff.removed, "eh");
    assert.equal(diff.inserted, "he");
    assert.equal(diff.suffix, " ");
    assert.equal(diff.removedCount, 2);
    assert.equal(diff.insertedCount, 2);
    assert.equal(diff.suffixCount, 1);
  });

  test("boundProxyText keeps the newest graphemes", () => {
    assert.equal(boundProxyText("abcdef", 3), "def");
    assert.equal(boundProxyText("abcdef", 10), "abcdef");
    assert.equal(boundProxyText("a😀e\u0301b", 3), "😀e\u0301b");
    assert.equal(boundProxyText("abc", 0), "");
    assert.equal(boundProxyText("abc", -2), "");
    assert.equal(boundProxyText("abc", Number.NaN), "abc");
  });
});

describe("keySequence", () => {
  test("sends a down/up pair with text only on keydown", () => {
    const commands = keySequence("enter");
    assert.equal(commands.length, 2);
    const [down, up] = commands;
    assert.equal(down?.type, "key");
    assert.equal(up?.type, "key");
    assert.deepEqual(keyMessages(commands), [
      { action: "down", key: "Enter" },
      { action: "up", key: "Enter" },
    ]);
    if (down?.type === "key") {
      assert.equal(down.text, "\r");
      assert.equal(down.keyCode, 13);
      assert.deepEqual(down.modifiers, NO_MODIFIERS);
    }
    if (up?.type === "key") {
      assert.equal(up.text, undefined);
    }
  });

  test("carries modifier state for undo and redo", () => {
    const [down] = keySequence("undo", CTRL_MODIFIERS);
    assert.equal(down?.type, "key");
    if (down?.type === "key") {
      assert.equal(down.key, "z");
      assert.equal(down.code, "KeyZ");
      assert.deepEqual(down.modifiers, CTRL_MODIFIERS);
    }
    const [redo] = keySequence("redo", CTRL_MODIFIERS);
    if (redo?.type === "key") assert.equal(redo.key, "y");
  });
});

describe("planTextEdit", () => {
  test("inserts characters at the end of the buffer", () => {
    const commands = planTextEdit("abc", "abcd");
    assert.deepEqual(keyMessages(commands), []);
    assert.equal(insertedText(commands), "d");
  });

  test("backspaces removed graphemes", () => {
    const commands = planTextEdit("a😀b", "a");
    assert.deepEqual(keyMessages(commands), [
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
    ]);
    assert.equal(insertedText(commands), "");
  });

  test("moves the remote caret over the suffix, replaces and restores it", () => {
    const commands = planTextEdit("teh ", "the ");
    assert.deepEqual(keyMessages(commands), [
      { action: "down", key: "ArrowLeft" },
      { action: "up", key: "ArrowLeft" },
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
      { action: "down", key: "ArrowRight" },
      { action: "up", key: "ArrowRight" },
    ]);
    assert.equal(insertedText(commands), "he");
  });

  test("handles selection replacement in the middle of the buffer", () => {
    const commands = planTextEdit("abc", "aXc");
    assert.deepEqual(keyMessages(commands), [
      { action: "down", key: "ArrowLeft" },
      { action: "up", key: "ArrowLeft" },
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
      { action: "down", key: "ArrowRight" },
      { action: "up", key: "ArrowRight" },
    ]);
    assert.equal(insertedText(commands), "X");
  });

  test("returns no commands for identical values", () => {
    assert.deepEqual(planTextEdit("same", "same"), []);
  });
});

describe("insertTextCommands", () => {
  test("splits oversized pastes and never splits a surrogate pair", () => {
    const boundary = 1_000_000;
    const text = `${"a".repeat(boundary - 1)}😀b`;
    const commands = insertTextCommands(text);
    assert.equal(commands.length, 2);
    const first = commands[0];
    const second = commands[1];
    assert.equal(first?.type, "insertText");
    assert.equal(second?.type, "insertText");
    if (first?.type === "insertText" && second?.type === "insertText") {
      assert.equal(first.text.length, boundary - 1);
      assert.equal(second.text, "😀b");
      assert.equal(first.text + second.text, text);
    }
  });

  test("returns nothing for empty text", () => {
    assert.deepEqual(insertTextCommands(""), []);
  });
});

describe("planBeforeInput", () => {
  test("forwards a Backspace when the local buffer has nothing to delete", () => {
    const decision = planBeforeInput("deleteContentBackward", {
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
    assert.equal(decision.preventDefault, true);
    assert.deepEqual(keyMessages(decision.commands), [
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
    ]);
  });

  test("lets the browser delete locally and forwards the diff instead", () => {
    const decision = planBeforeInput("deleteContentBackward", {
      value: "abc",
      selectionStart: 3,
      selectionEnd: 3,
    });
    assert.equal(decision.preventDefault, false);
    assert.deepEqual(decision.commands, []);
  });

  test("forwards a forward Delete only at the end of the local buffer", () => {
    const atEnd = planBeforeInput("deleteContentForward", {
      value: "abc",
      selectionStart: 3,
      selectionEnd: 3,
    });
    assert.equal(atEnd.preventDefault, true);
    assert.deepEqual(keyMessages(atEnd.commands), [
      { action: "down", key: "Delete" },
      { action: "up", key: "Delete" },
    ]);
    const inMiddle = planBeforeInput("deleteContentForward", {
      value: "abc",
      selectionStart: 1,
      selectionEnd: 1,
    });
    assert.equal(inMiddle.preventDefault, false);
  });

  test("marks word deletions with the Ctrl modifier", () => {
    const decision = planBeforeInput("deleteWordBackward", {
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
    assert.equal(decision.preventDefault, true);
    const [down] = decision.commands;
    assert.equal(down?.type, "key");
    if (down?.type === "key") {
      assert.equal(down.key, "Backspace");
      assert.deepEqual(down.modifiers, CTRL_MODIFIERS);
    }
  });

  test("treats a selection as local text", () => {
    const decision = planBeforeInput("deleteContentBackward", {
      value: "abc",
      selectionStart: 1,
      selectionEnd: 3,
    });
    assert.equal(decision.preventDefault, false);
  });

  test("maps Enter, undo and redo to remote keys", () => {
    const enter = planBeforeInput("insertLineBreak", {
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
    assert.equal(enter.preventDefault, true);
    assert.deepEqual(keyMessages(enter.commands), [
      { action: "down", key: "Enter" },
      { action: "up", key: "Enter" },
    ]);
    const paragraph = planBeforeInput("insertParagraph", {
      value: "abc",
      selectionStart: 3,
      selectionEnd: 3,
    });
    assert.deepEqual(keyMessages(paragraph.commands), [
      { action: "down", key: "Enter" },
      { action: "up", key: "Enter" },
    ]);
    const undo = planBeforeInput("historyUndo", {
      value: "abc",
      selectionStart: 3,
      selectionEnd: 3,
    });
    assert.equal(undo.preventDefault, true);
    const [undoDown] = undo.commands;
    if (undoDown?.type === "key") {
      assert.equal(undoDown.key, "z");
      assert.deepEqual(undoDown.modifiers, CTRL_MODIFIERS);
    }
    const redo = planBeforeInput("historyRedo", {
      value: "abc",
      selectionStart: 3,
      selectionEnd: 3,
    });
    const [redoDown] = redo.commands;
    if (redoDown?.type === "key") assert.equal(redoDown.key, "y");
  });

  test("lets ordinary insertions and IME input reach the local field", () => {
    for (const inputType of ["insertText", "insertCompositionText", "insertFromPaste"]) {
      const decision = planBeforeInput(inputType, {
        value: "",
        selectionStart: 0,
        selectionEnd: 0,
      });
      assert.equal(decision.preventDefault, false, inputType);
      assert.deepEqual(decision.commands, []);
    }
  });
});

describe("InputProxyBuffer", () => {
  test("forwards typing and deletion as diffs", () => {
    const buffer = new InputProxyBuffer();
    assert.equal(insertedText(buffer.handleInput("a")), "a");
    assert.equal(buffer.currentValue, "a");
    assert.equal(insertedText(buffer.handleInput("ab")), "b");
    assert.equal(buffer.currentValue, "ab");
    assert.deepEqual(keyMessages(buffer.handleInput("a")), [
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
    ]);
    assert.equal(buffer.currentValue, "a");
    assert.deepEqual(keyMessages(buffer.handleInput("")), [
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
    ]);
    assert.equal(buffer.currentValue, "");
    assert.deepEqual(buffer.handleInput(""), []);
  });

  test("ignores intermediate composition text and forwards the committed value once", () => {
    const buffer = new InputProxyBuffer();
    buffer.beginComposition(0);
    assert.equal(buffer.isComposing, true);
    assert.deepEqual(buffer.handleInput("中"), []);
    assert.deepEqual(buffer.handleInput("中文"), []);
    const commands = buffer.endComposition("中文", "中文");
    assert.equal(buffer.isComposing, false);
    assert.equal(insertedText(commands), "中文");
    assert.equal(keyMessages(commands).length, 0);
    assert.equal(buffer.currentValue, "中文");
    // The trailing input event after compositionend must be a no-op.
    assert.deepEqual(buffer.handleInput("中文"), []);
  });

  test("inserts the committed composition text when the browser reports it late", () => {
    const buffer = new InputProxyBuffer();
    assert.equal(insertedText(buffer.handleInput("ab")), "ab");
    buffer.beginComposition(1);
    const commands = buffer.endComposition("ab", "X");
    assert.equal(insertedText(commands), "X");
    assert.deepEqual(keyMessages(commands), [
      { action: "down", key: "ArrowLeft" },
      { action: "up", key: "ArrowLeft" },
      { action: "down", key: "ArrowRight" },
      { action: "up", key: "ArrowRight" },
    ]);
    assert.equal(buffer.currentValue, "aXb");
  });

  test("lets the browser handle deletions while composing", () => {
    const buffer = new InputProxyBuffer();
    buffer.beginComposition(0);
    const decision = buffer.handleBeforeInput("deleteContentBackward", "", 0, 0);
    assert.equal(decision.preventDefault, false);
    assert.deepEqual(decision.commands, []);
  });

  test("resets its window and accepts fresh input", () => {
    const buffer = new InputProxyBuffer();
    buffer.handleInput("abc");
    buffer.reset();
    assert.equal(buffer.currentValue, "");
    assert.equal(buffer.graphemeLength, 0);
    assert.equal(insertedText(buffer.handleInput("x")), "x");
  });

  test("bounds the mirrored window while still forwarding the full edit", () => {
    const buffer = new InputProxyBuffer(3);
    assert.equal(insertedText(buffer.handleInput("abc")), "abc");
    assert.equal(buffer.currentValue, "abc");
    // The user keeps typing: the edit is sent in full, only the local window
    // is truncated so the mirror stays bounded.
    assert.equal(insertedText(buffer.handleInput("abcd")), "d");
    assert.equal(buffer.currentValue, "bcd");
    assert.equal(insertedText(buffer.handleInput("bcde")), "e");
    assert.equal(buffer.currentValue, "cde");
    assert.deepEqual(keyMessages(buffer.handleInput("cd")), [
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
    ]);
    assert.equal(buffer.currentValue, "cd");
  });

  test("counts truncation in graphemes, not UTF-16 code units", () => {
    const buffer = new InputProxyBuffer(2);
    assert.equal(insertedText(buffer.handleInput("a😀b")), "a😀b");
    assert.equal(buffer.currentValue, "😀b");
    assert.equal(buffer.graphemeLength, 2);
  });

  test("never keeps more than MAX_PROXY_BUFFER_GRAPHEMES by default", () => {
    const buffer = new InputProxyBuffer();
    const text = "a".repeat(MAX_PROXY_BUFFER_GRAPHEMES + 5);
    const commands = buffer.handleInput(text);
    assert.equal(insertedText(commands), text);
    assert.equal(buffer.graphemeLength, MAX_PROXY_BUFFER_GRAPHEMES);
    assert.equal(buffer.currentValue, "a".repeat(MAX_PROXY_BUFFER_GRAPHEMES));
  });
});
