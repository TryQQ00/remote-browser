import type { ClientMessage, Modifiers } from "./index.js";

/**
 * Pure planning helpers for the mobile input proxy.
 *
 * A phone's soft keyboard cannot send arbitrary key events to a remote page.
 * Instead, the UI keeps a hidden local <textarea> focused, diffs what the user
 * typed locally and translates that diff into the existing protocol commands:
 * `insertText` for inserted text and `key` for deletions, caret moves, Enter
 * and undo/redo. Everything here is DOM-free so it can be unit-tested and
 * reused by both the browser UI and protocol tests.
 */

export const MAX_PROXY_BUFFER_GRAPHEMES = 4096;

const NO_MODIFIERS: Modifiers = { alt: false, ctrl: false, meta: false, shift: false };
const CTRL_MODIFIERS: Modifiers = { alt: false, ctrl: true, meta: false, shift: false };
const CTRL_SHIFT_MODIFIERS: Modifiers = { alt: false, ctrl: true, meta: false, shift: true };

interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const KEYS = {
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  arrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  undo: { key: "z", code: "KeyZ", keyCode: 90 },
  redo: { key: "y", code: "KeyY", keyCode: 89 },
} as const satisfies Record<string, KeyDefinition>;

export type RemoteKeyName = keyof typeof KEYS;

export interface TextEditDiff {
  /** Grapheme clusters shared at the beginning of both values. */
  prefix: string;
  /** Grapheme clusters removed from the previous value. */
  removed: string;
  /** Text inserted into the next value. */
  inserted: string;
  /** Grapheme clusters shared at the end of both values. */
  suffix: string;
  removedCount: number;
  insertedCount: number;
  suffixCount: number;
}

export interface BeforeInputDecision {
  preventDefault: boolean;
  commands: ClientMessage[];
}

export interface BeforeInputSelection {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

type GraphemeSegmenter = { segment(input: string): Iterable<{ segment: string }> };
type SegmenterConstructor = new (
  locale?: string,
  options?: { granularity: "grapheme" },
) => GraphemeSegmenter;

const Segmenter = (Intl as unknown as { Segmenter?: SegmenterConstructor }).Segmenter;
const graphemeSegmenter = Segmenter
  ? new Segmenter(undefined, { granularity: "grapheme" })
  : null;

/** Splits text into user-perceived characters (code points as a fallback). */
export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    const parts: string[] = [];
    for (const part of graphemeSegmenter.segment(text)) parts.push(part.segment);
    return parts;
  }
  return Array.from(text);
}

export function countGraphemes(text: string): number {
  return splitGraphemes(text).length;
}

/**
 * Keeps only the newest `max` grapheme clusters.
 *
 * The proxy buffer mirrors what the user typed since the remote caret was last
 * known to sit at the end of the buffer. Dropping the oldest part of that
 * window is safe: the remote field already contains those characters, and
 * future diffs only need the suffix that can still be edited (backspace) or
 * replaced (autocorrect). The local field must be truncated to the same value
 * so the next `input` event diffs from the same baseline.
 */
export function boundProxyText(
  text: string,
  max: number = MAX_PROXY_BUFFER_GRAPHEMES,
): string {
  if (!Number.isFinite(max)) return text;
  const limit = Math.floor(max);
  if (limit <= 0) return "";
  // Grapheme count never exceeds UTF-16 length, so this common case can skip
  // segmentation (important for large pastes).
  if (text.length <= limit) return text;
  const graphemes = splitGraphemes(text);
  if (graphemes.length <= limit) return text;
  return graphemes.slice(graphemes.length - limit).join("");
}

function repeatCommands(commands: ClientMessage[], count: number): ClientMessage[] {
  if (count <= 0) return [];
  const result: ClientMessage[] = [];
  for (let index = 0; index < count; index += 1) {
    for (const command of commands) result.push(command);
  }
  return result;
}

/**
 * Builds a key-down + key-up pair. Mobile soft keyboards often never deliver
 * a keyup event, so proxy edits send the full pair immediately.
 */
export function keySequence(
  name: RemoteKeyName,
  modifiers: Modifiers = NO_MODIFIERS,
): ClientMessage[] {
  const definition: KeyDefinition = KEYS[name];
  const down: ClientMessage = {
    type: "key",
    action: "down",
    key: definition.key,
    code: definition.code,
    keyCode: definition.keyCode,
    ...(definition.text === undefined ? {} : { text: definition.text }),
    modifiers: { ...modifiers },
  };
  const up: ClientMessage = {
    type: "key",
    action: "up",
    key: definition.key,
    code: definition.code,
    keyCode: definition.keyCode,
    modifiers: { ...modifiers },
  };
  return [down, up];
}

const MAX_INSERT_TEXT_CHUNK = 1_000_000;

/** Splits large pastes into protocol-sized `insertText` commands. */
export function insertTextCommands(text: string): ClientMessage[] {
  if (!text) return [];
  const commands: ClientMessage[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + MAX_INSERT_TEXT_CHUNK);
    // Never split a surrogate pair between two commands.
    if (end < text.length && end > start + 1) {
      const previous = text.charCodeAt(end - 1);
      if (previous >= 0xd800 && previous <= 0xdbff) end -= 1;
    }
    commands.push({ type: "insertText", text: text.slice(start, end) });
    start = end;
  }
  return commands;
}

/**
 * Grapheme-aware common prefix/suffix diff.
 *
 * Comparing grapheme clusters instead of UTF-16 code units keeps deletions
 * count-correct for emoji and combining characters: one Backspace deletes one
 * user-perceived character, not one surrogate code unit.
 */
export function diffText(previous: string, next: string): TextEditDiff {
  const before = splitGraphemes(previous);
  const after = splitGraphemes(next);
  let prefixCount = 0;
  while (
    prefixCount < before.length &&
    prefixCount < after.length &&
    before[prefixCount] === after[prefixCount]
  ) {
    prefixCount += 1;
  }
  let suffixCount = 0;
  while (
    suffixCount < before.length - prefixCount &&
    suffixCount < after.length - prefixCount &&
    before[before.length - 1 - suffixCount] === after[after.length - 1 - suffixCount]
  ) {
    suffixCount += 1;
  }
  return {
    prefix: before.slice(0, prefixCount).join(""),
    removed: before.slice(prefixCount, before.length - suffixCount).join(""),
    inserted: after.slice(prefixCount, after.length - suffixCount).join(""),
    suffix: before.slice(before.length - suffixCount).join(""),
    removedCount: before.length - prefixCount - suffixCount,
    insertedCount: after.length - prefixCount - suffixCount,
    suffixCount,
  };
}

/**
 * Plans the remote edits that turn the previously buffered local value into
 * the next one.
 *
 * The invariant is that the remote caret sits at the end of the typed buffer.
 * When the local edit happens before a trailing suffix, the plan moves the
 * remote caret left over that suffix, applies the deletion/insertion and moves
 * it back to the end. This is what makes autocorrect word replacements work.
 */
export function planTextEdit(previous: string, next: string): ClientMessage[] {
  if (previous === next) return [];
  const diff = diffText(previous, next);
  const commands: ClientMessage[] = [];
  if (diff.suffixCount > 0) {
    commands.push(...repeatCommands(keySequence("arrowLeft"), diff.suffixCount));
  }
  if (diff.removedCount > 0) {
    commands.push(...repeatCommands(keySequence("backspace"), diff.removedCount));
  }
  if (diff.inserted) commands.push(...insertTextCommands(diff.inserted));
  if (diff.suffixCount > 0) {
    commands.push(...repeatCommands(keySequence("arrowRight"), diff.suffixCount));
  }
  return commands;
}

const BACKWARD_DELETE_TYPES = new Set([
  "deleteContentBackward",
  "deleteWordBackward",
  "deleteSoftLineBackward",
  "deleteHardLineBackward",
]);
const FORWARD_DELETE_TYPES = new Set([
  "deleteContentForward",
  "deleteWordForward",
  "deleteSoftLineForward",
  "deleteHardLineForward",
]);
const WORD_DELETE_TYPES = new Set([
  "deleteWordBackward",
  "deleteWordForward",
  "deleteSoftLineBackward",
  "deleteSoftLineForward",
  "deleteHardLineBackward",
  "deleteHardLineForward",
]);

function passThrough(): BeforeInputDecision {
  return { preventDefault: false, commands: [] };
}

/**
 * Decides whether a `beforeinput` event must be intercepted.
 *
 * Local deletions are allowed to proceed through the browser when the hidden
 * field actually has text to delete; the following `input` event then reports
 * the exact diff and `planTextEdit` forwards it. When the local field is empty
 * or the caret is at the edge, the browser would do nothing locally, but the
 * remote field may still have content to delete, so we prevent the default and
 * send the deletion ourselves. This also covers Backspace in an empty proxy
 * without relying on a keydown event that some soft keyboards omit.
 */
export function planBeforeInput(
  inputType: string,
  selection: BeforeInputSelection,
): BeforeInputDecision {
  const { value, selectionStart, selectionEnd } = selection;
  const length = value.length;
  const start = Math.max(0, Math.min(length, Number.isFinite(selectionStart) ? selectionStart : length));
  const end = Math.max(start, Math.min(length, Number.isFinite(selectionEnd) ? selectionEnd : start));
  const hasSelection = end > start;

  if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
    return { preventDefault: true, commands: keySequence("enter") };
  }
  if (inputType === "historyUndo") {
    return { preventDefault: true, commands: keySequence("undo", CTRL_MODIFIERS) };
  }
  if (inputType === "historyRedo") {
    return { preventDefault: true, commands: keySequence("redo", CTRL_MODIFIERS) };
  }
  if (BACKWARD_DELETE_TYPES.has(inputType)) {
    const hasLocalText = hasSelection || start > 0;
    if (hasLocalText) return passThrough();
    return {
      preventDefault: true,
      commands: keySequence(
        "backspace",
        WORD_DELETE_TYPES.has(inputType) ? CTRL_MODIFIERS : NO_MODIFIERS,
      ),
    };
  }
  if (FORWARD_DELETE_TYPES.has(inputType)) {
    const hasLocalText = hasSelection || start < length;
    if (hasLocalText) return passThrough();
    return {
      preventDefault: true,
      commands: keySequence(
        "delete",
        WORD_DELETE_TYPES.has(inputType) ? CTRL_MODIFIERS : NO_MODIFIERS,
      ),
    };
  }
  if (inputType === "deleteContent") {
    if (hasSelection || length > 0) return passThrough();
    return { preventDefault: true, commands: keySequence("backspace") };
  }
  // deleteByCut / deleteByDrag / composition deletions: let the browser update
  // the local field; the following input event forwards the resulting diff.
  return passThrough();
}

function insertAt(value: string, caret: number, text: string): string {
  const index = Math.max(0, Math.min(value.length, Number.isFinite(caret) ? caret : value.length));
  return `${value.slice(0, index)}${text}${value.slice(index)}`;
}

/**
 * Stateful wrapper around the hidden proxy field.
 *
 * It mirrors the committed text typed through the proxy. `handleInput` receives
 * the field's new value and returns the protocol edits; while an IME
 * composition is active the intermediate text is ignored and only the final
 * committed value is forwarded, so a composition is never sent twice.
 */
export class InputProxyBuffer {
  private value = "";
  private composing = false;
  private compositionBase = "";
  private compositionCaret = 0;
  private readonly maxGraphemes: number;

  constructor(maxGraphemes: number = MAX_PROXY_BUFFER_GRAPHEMES) {
    const limit = Number.isFinite(maxGraphemes)
      ? Math.floor(maxGraphemes)
      : MAX_PROXY_BUFFER_GRAPHEMES;
    this.maxGraphemes = Math.max(1, limit);
  }

  get currentValue(): string {
    return this.value;
  }

  get isComposing(): boolean {
    return this.composing;
  }

  get graphemeLength(): number {
    return countGraphemes(this.value);
  }

  reset(): void {
    this.value = "";
    this.composing = false;
    this.compositionBase = "";
    this.compositionCaret = 0;
  }

  beginComposition(caret: number): void {
    this.composing = true;
    this.compositionBase = this.value;
    this.compositionCaret = Math.max(
      0,
      Math.min(this.value.length, Number.isFinite(caret) ? caret : this.value.length),
    );
  }

  endComposition(currentValue: string, data: string): ClientMessage[] {
    this.composing = false;
    let finalValue = currentValue;
    // Some browsers fire compositionend before updating the DOM value. In that
    // case the committed text is inserted at the caret that started the
    // composition; a trailing input event with the same value is a no-op.
    if (finalValue === this.compositionBase && data) {
      finalValue = insertAt(this.compositionBase, this.compositionCaret, data);
    }
    const commands = planTextEdit(this.value, finalValue);
    this.value = boundProxyText(finalValue, this.maxGraphemes);
    this.compositionBase = "";
    this.compositionCaret = 0;
    return commands;
  }

  handleInput(nextValue: string): ClientMessage[] {
    if (this.composing) return [];
    if (nextValue === this.value) return [];
    const commands = planTextEdit(this.value, nextValue);
    this.value = boundProxyText(nextValue, this.maxGraphemes);
    return commands;
  }

  handleBeforeInput(
    inputType: string,
    fieldValue: string,
    selectionStart: number,
    selectionEnd: number,
  ): BeforeInputDecision {
    if (this.composing) return passThrough();
    return planBeforeInput(inputType, { value: fieldValue, selectionStart, selectionEnd });
  }
}

export { NO_MODIFIERS, CTRL_MODIFIERS, CTRL_SHIFT_MODIFIERS };
