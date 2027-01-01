import { test } from "node:test";
import assert from "node:assert/strict";
import { mediaWindows, auditCounts } from "./media-windows.mjs";

const report = (t, frames, peerId = 1) => ({
  t, peerId, framesDecoded: frames, totalDecodeTime: frames * .004,
  jitterBufferEmittedCount: frames, jitterBufferDelay: frames * .016,
  packetsReceived: 10 * frames, packetsLost: frames, transport: "webrtc",
});

const phase = {
  mode: "chat", phaseMs: 2000, before: report(80, 5), after: report(2100, 10),
  samples: [report(1120, 8), report(2090, 10)], draws: [], probes: [], pings: [],
};

test("count changed markers in fixed windows including zeroes, ignoring repeated or unreadable frames", () => {
  const result = mediaWindows({ ...phase, draws: [
    { t: 90, frame: 17, sourceFps: 60 },
    { t: 310, frame: 17 }, { t: 750 }, { t: 1079, frame: 18, sourceFps: 55 },
    { t: 1080, frame: 18 }, { t: 1640, frame: 18 },
  ] });
  assert.deepEqual(result.windows.map(w => w.unique), [2, 0]);
  assert.deepEqual(result.windows.map(w => w.drawn), [4, 2]);
  assert.equal(result.windows[0].sourceFps, 55);
  assert.equal(result.unreadable, 1);
  assert.equal(result.pauses, 2);
  assert.equal(result.maxGap, 1021);
});

test("RTP counter deltas follow getStats intervals, never a new peer", () => {
  const { windows: [a, b] } = mediaWindows({ ...phase, samples: [report(1120, 8), report(2090, 1, 2)] });
  assert.equal(a.rtpIntervalMs, 1040);
  assert.equal(a.decoded, 3);
  assert.equal(a.decodeMs, 4);
  assert.equal(a.jitterBufferMs, 16);
  assert.equal(a.lost, 3);
  assert.equal(b.decoded, null);
  assert.equal(b.lost, null);
  assert.equal(b.jitterBufferMs, null);
});

test("report input, send and control RTT on the same client clock", () => {
  const result = mediaWindows({ ...phase,
    probes: [
      { domKeydownAt: 1079, sendAt: 1083, drawAt: 1329, done: true },
      { domKeydownAt: 1080, sendAt: 1081, done: false },
    ], pings: [{ sentAt: 150, rttMs: 25 }],
  });
  assert.deepEqual(result.windows[0].inputMs, [250]);
  assert.deepEqual(result.windows[0].handlingMs, [4]);
  assert.deepEqual(result.windows[0].sendMs, [246]);
  assert.deepEqual(result.windows[1].inputMs, []);
  assert.equal(result.windows[0].controlRttMs, 25);
});

test("static reading carries no motion target", () => {
  const result = mediaWindows({ ...phase, mode: "read" });
  assert.equal(result.pauses, null);
  assert.equal(result.maxGap, null);
  assert.equal(result.unique, null);
});

test("sealed input audit catches a dropped key plus a duplicate with unchanged length", () => {
  const clean = { clicks: 1, duplicates: 0, wrong: 0, length: 10 };
  assert.equal(auditCounts(10, 10, clean, true).inputMismatch, false);
  const counts = auditCounts(10, 10, { ...clean, clicks: 2, duplicates: 1, wrong: 2 }, true);
  assert.equal(counts.inputMismatch, true);
  assert.equal(counts.duplicateClicks, 1);
  assert.equal(counts.duplicateKeys, 1);
  assert.equal(auditCounts(10, 9, clean, true).missingKeys, 1);
  assert.equal(auditCounts(10, 10, clean, false).sealed, false);
});

test("JPEG and new RTC generation keep separate deltas and displayed frame counts", () => {
  const result = mediaWindows({ ...phase, draws: [
    { t: 160, frame: 2, transport: "websocket" }, { t: 1500, frame: 6, transport: "webrtc" },
  ], samples: [{ t: 1080, transport: "websocket" }, report(2080, 3, 2)] });
  assert.deepEqual(result.windows.map(w => w.decoded), [null, null]);
  assert.deepEqual(result.windows.map(w => w.unique), [1, 1]);
  assert.deepEqual(result.windows.map(w => w.jpegDraws), [1, 0]);
});
