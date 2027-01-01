// Recovery cases adapted from m1k1o/neko 8b1cebb6 webrtc.test.ts, Apache-2.0
// (../public/THIRD-PARTY-NOTICES.txt). Modified for node:test, JPEG and generation checks.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import type { ClientMessage, ServerEvent } from "@rb/protocol";
import { streamPoint } from "../src/input/streamCoordinates.js";
import { receiverStats } from "../src/media/receiverStats.js";
import { StreamPlayer, type PlaybackState } from "../src/media/streamPlayer.js";

describe("screen input", () => {
  const view = { width: 1600, height: 900 };
  const rect = { left: 10, top: 100, width: 800, height: 600 };

  test("same point for downscaled H.264 and full-size JPEG, ignoring letterbox clicks", () => {
    for (const frame of [view, { width: 1280, height: 720 }]) {
      assert.deepEqual(streamPoint({ x: 610, y: 287.5 }, rect, frame, view), { x: 1200, y: 225 });
      assert.equal(streamPoint({ x: 410, y: 120 }, rect, frame, view), null);
      assert.deepEqual(streamPoint({ x: 840, y: 110 }, rect, frame, view, true), { x: 1599, y: 0 });
    }
  });

  test("rotated phone, fractional CSS pixels and a high-DPI frame", () => {
    const phone = { width: 390, height: 720 };
    const rotated = { left: 0.5, top: 80.5, width: 844, height: 360 };
    const frame = { width: 780, height: 1440 };
    assert.deepEqual(streamPoint({ x: 422.5, y: 260.5 }, rotated, frame, phone), { x: 195, y: 360 });
    assert.equal(streamPoint({ x: 45, y: 260 }, rotated, frame, phone), null);
    assert.equal(streamPoint({ x: 0, y: 0 }, rotated, { width: 0, height: 0 }, phone), null);
    assert.equal(streamPoint({ x: NaN, y: 0 }, rotated, frame, phone, true), null);
  });
});

function report(offset: number): RTCStatsReport {
  return new Map<string, unknown>([
    ["rtp", {
      type: "inbound-rtp", id: "in", kind: "video", transportId: "tr", codecId: "codec",
      timestamp: 1000 + offset * 2000, bytesReceived: 100 + offset * 450000, jitter: 0.013,
      packetsReceived: 500 + offset * 99, packetsLost: 10 + offset,
      framesDecoded: 17 + 36 * offset, framesReceived: 19 + 36 * offset, framesDropped: 2, freezeCount: 1,
    }],
    ["old", { type: "candidate-pair", state: "succeeded", nominated: true }],
    ["tr", { type: "transport", selectedCandidatePairId: "pair" }],
    ["pair", { type: "candidate-pair", currentRoundTripTime: 0.06, localCandidateId: "l", remoteCandidateId: "r" }],
    ["l", { candidateType: "relay", address: "private" }],
    ["r", { candidateType: "host", address: "private" }],
    ["codec", { mimeType: "video/H264" }],
  ]) as RTCStatsReport;
}

test("receiver rates are interval deltas, selected ICE pair wins over stale nominated pair", () => {
  const stats = receiverStats(report(1), receiverStats(report(0), null))!;
  assert.equal(stats.codec, "H264");
  assert.equal(stats.localType, "relay");
  assert.equal(stats.remoteType, "host");
  assert.equal(stats.rttMs, 60);
  assert.equal(stats.jitterMs, 13);
  assert.equal(stats.fps, 18);
  assert.equal(stats.bitrateKbps, 1800);
  assert.equal(stats.lossPct, 1);
  assert.equal(stats.freezeCount, 1);
  assert.equal(stats.framesDropped, 2);
  assert.doesNotMatch(JSON.stringify(stats), /private/);
});

const config = { type: "rtc.config", fallback: true, relayOnly: false, iceServers: [] } as const;
const h264 = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n";
const offer = { type: "rtc.offer", sdp: h264 + "a=sendonly\r\n" } as const;
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(t: TestContext, supported = true) {
  let now = 100;
  let tick: (() => void) | null = null;
  let frame: VideoFrameRequestCallback | null = null;
  let frameNumber = 0;
  let nextTimer = 0;
  const timers = new Map<number, { at: number; cb: () => void }>();
  const states: PlaybackState[] = [];
  const sent: ClientMessage[] = [];
  const peers: Peer[] = [];
  class Peer {
    iceConnectionState = "connected";
    closed = false;
    onicecandidate?: (e: unknown) => void;
    ontrack?: (e: unknown) => void;
    remote = false;
    added = 0;
    statsIndex = 0;
    constructor(public options: RTCConfiguration) { peers.push(this); }
    setConfiguration(options: RTCConfiguration) { this.options = options; }
    async setRemoteDescription() { this.remote = true; }
    answerSdp = h264 + "a=recvonly\r\n";
    async createAnswer() { return { type: "answer", sdp: this.answerSdp }; }
    async setLocalDescription() {
      this.onicecandidate?.({ candidate: { candidate: "local", toJSON: () => ({}) } });
    }
    async addIceCandidate() {
      assert.ok(this.remote);
      this.added++;
    }
    async getStats() { return report(this.statsIndex++); }
    close() { this.closed = true; }
  }
  const doc = { hidden: false };
  const video = {
    paused: false, srcObject: null, readyState: 4, videoWidth: 1280, videoHeight: 720, currentTime: 0,
    play: async () => {},
    requestVideoFrameCallback(cb: VideoFrameRequestCallback) { frame = cb; return 1; },
    cancelVideoFrameCallback() { frame = null; },
  };
  const win = {
    setInterval(cb: () => void) { assert.equal(tick, null); tick = cb; return 1; },
    clearInterval() { tick = null; },
    setTimeout(cb: () => void, delay: number) {
      timers.set(++nextTimer, { at: now + delay, cb });
      return nextTimer;
    },
    clearTimeout(id: number) { timers.delete(id); },
  };
  const player = new StreamPlayer(
    video as unknown as HTMLVideoElement,
    (message) => { sent.push(message); return true; },
    state => states.push(state),
  );
  t.after(() => player.reset(false));
  for (const [name, value] of Object.entries({ window: win, document: doc, RTCPeerConnection: supported ? Peer : undefined })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  t.mock.method(performance, "now", () => now);
  return {
    player, sent, states, peers, doc, video,
    pending: () => timers.size + Number(Boolean(tick)),
    callback: () => frame,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (now >= timer.at && timers.delete(id)) timer.cb();
      }
      tick?.();
    },
    present(receiveTime = now) {
      const cb = frame;
      frame = null;
      cb?.(now, { receiveTime, presentedFrames: ++frameNumber, mediaTime: frameNumber / 18 } as VideoFrameCallbackMetadata);
    },
    track() { peers.at(-1)?.ontrack?.({ receiver: {}, track: { kind: "video" }, streams: [{}] }); },
  };
}

test("trickle ICE is ordered around SDP, network telemetry starts after two samples", async t => {
  const { player, sent, peers, states, advance, track, present } = setup(t);
  player.handle({ ...config, iceServers: [] });
  player.handle({ type: "rtc.candidate", candidate: { candidate: "remote" } });
  player.handle(offer);
  await flush();
  assert.equal(peers[0].added, 1);
  assert.deepEqual(sent.map(x => x.type), ["rtc.answer", "rtc.candidate"]);
  assert.equal(player.acceptsJpeg, false);
  assert.equal(states.at(-1)?.phase, "connecting");
  track();
  present();
  assert.equal(states.at(-1)?.phase, "playing");
  advance(2000);
  await flush();
  present();
  advance(2000);
  await flush();
  assert.deepEqual(sent.at(-1), {
    type: "rtc.network", lossPct: 1, jitterMs: 13, rttMs: 60, fps: 18, bitrateKbps: 1800,
  });
  player.handle({ ...config, iceServers: [], relayOnly: true });
  assert.equal(peers.length, 1);
  assert.equal(peers[0].options.iceTransportPolicy, "relay");
});

test("hidden tabs resume without spurious failures, then ICE restarts on the same connection", async t => {
  const { player, sent, peers, states, doc, advance, track, present } = setup(t);
  player.handle({ ...config, iceServers: [] });
  player.handle(offer);
  await flush();
  track();
  present();
  doc.hidden = true;
  player.suspend();
  advance(45_000);
  doc.hidden = false;
  player.resume();
  present(1000);
  assert.equal(states.at(-1)?.phase, "connecting");
  present();
  assert.equal(states.at(-1)?.phase, "playing");
  peers[0].iceConnectionState = "failed";
  advance(500);
  assert.equal(sent.at(-1)?.type, "rtc.restart");
  assert.equal(states.at(-1)?.phase, "restarting");
  player.handle(offer);
  await flush();
  peers[0].iceConnectionState = "connected";
  present();
  assert.equal(states.at(-1)?.phase, "playing");
  assert.equal(peers.length, 1);
  assert.equal(player.acceptsJpeg, false);
});

test("legacy signaling permits one ICE restart, then JPEG without new message types", t => {
  const { player, peers, sent, states, advance } = setup(t);
  player.handle({ ...config, iceServers: [] });
  advance(5_999);
  assert.equal(sent.length, 0);
  advance(2);
  assert.equal(sent.at(-1)?.type, "rtc.restart");
  advance(6_001);
  assert.deepEqual(sent.map(x => x.type), ["rtc.restart", "rtc.fallback"]);
  assert.equal(peers[0].closed, true);
  assert.equal(player.acceptsJpeg, true);
  player.handle({ ...config, iceServers: [] });
  player.handle({ type: "rtc.fallback", reason: "server_ack" });
  player.jpegDisplayed();
  assert.equal(peers.length, 1);
  assert.equal(states.at(-1)?.phase, "playing");
  assert.equal(states.at(-1)?.fallbackReason, "signaling_timeout");
});

test("ICE at 5892 ms gets time for the first picture instead of restarting at 6006 ms", async t => {
  const { player, peers, sent, advance, track, present, states } = setup(t);
  player.handle({ ...config, generation: 1 });
  player.handle({ ...offer, generation: 1 });
  await flush();
  track();
  const pc = peers[0]!;
  pc.iceConnectionState = "checking";
  advance(5_004);
  pc.iceConnectionState = "connected";
  advance(888);
  advance(114);
  assert.equal(sent.some(m => m.type === "rtc.restart"), false);
  assert.equal(states.at(-1)?.phase, "connecting");
  advance(500);
  present();
  assert.equal(states.at(-1)?.phase, "playing");
  pc.iceConnectionState = "completed";
  advance(3_999);
  assert.equal(sent.some(m => m.type === "rtc.restart"), false);
  advance(1);
  assert.equal(sent.at(-1)?.type, "rtc.restart", "playing deadline stays at four seconds");
});

for (const connectedAt of [5_892, 6_075]) {
  test(`one grace after late ICE at ${connectedAt} ms, capped at 9000 ms from config`, async t => {
    const { player, peers, sent, advance } = setup(t);
    player.handle({ ...config, generation: 1 });
    player.handle({ ...offer, generation: 1 });
    await flush();
    const pc = peers[0]!;
    pc.iceConnectionState = "checking";
    advance(5_000);
    pc.iceConnectionState = "connected";
    advance(connectedAt - 5_000);
    pc.iceConnectionState = "completed";
    advance(500);
    player.handle({ ...config, generation: 1 });
    pc.iceConnectionState = "connected";
    advance(Math.min(9_000, connectedAt + 3_000) - connectedAt - 501);
    assert.equal(sent.some(m => m.type === "rtc.restart"), false);
    advance(1);
    assert.equal(sent.at(-1)?.type, "rtc.restart");
  });
}

test("a failed ICE restart requests another peer and keeps JPEG until a fresh frame, twice", async t => {
  const { player, sent, peers, states, advance, track, present, callback, pending } = setup(t);
  player.handle({ ...config, generation: 1 });
  player.handle({ ...offer, generation: 1 });
  await flush();
  track();
  present();
  for (const generation of [1, 2]) {
    const oldFrame = callback();
    peers.at(-1)!.iceConnectionState = "failed";
    advance(500);
    advance(6_001);
    assert.ok(peers.at(-1)!.closed);
    player.jpegDisplayed();
    player.handle({ ...config, generation }); // TURN credential rotation
    assert.equal(peers.length, generation);
    advance(2_500);
    assert.deepEqual(sent.at(-1), { type: "rtc.retry", generation });
    assert.equal(pending(), 1);
    player.handle({ ...config, generation: generation + 1 });
    player.handle({ ...offer, generation });
    player.handle({ type: "rtc.candidate", generation, candidate: { candidate: "late" } });
    player.handle({ type: "rtc.candidate", generation: generation + 1, candidate: { candidate: "early" } });
    player.handle({ ...offer, generation: generation + 1 });
    await flush();
    track();
    assert.equal(peers.at(-1)!.added, 1);
    player.handle({ type: "rtc.fallback", generation, reason: "sender_exited" });
    oldFrame?.(performance.now(), { receiveTime: performance.now() } as VideoFrameCallbackMetadata);
    present(10);
    assert.equal(player.acceptsJpeg, true);
    assert.equal(states.at(-1)?.phase, "playing");
    present();
    assert.equal(player.acceptsJpeg, false);
    assert.deepEqual(sent.at(-1), { type: "rtc.playing", generation: generation + 1 });
    assert.equal(peers.filter(p => !p.closed).length, 1);
  }
  assert.ok(sent.every(m => "generation" in m));
  player.reset();
  assert.equal(pending(), 0);
});

for (const [reason, sdp] of [
  ["video_rejected", h264.replace("video 9", "video 0")],
  ["h264_unsupported", h264.replace("H264", "VP8")],
  ["h264_unsupported", h264.replace("SAVPF 96", "SAVPF 100")],
] as const) {
  test(`unusable video answer (${reason}) stays on JPEG and never retries`, async t => {
    const { player, sent, peers, advance, pending } = setup(t);
    player.handle({ ...config, generation: 1 });
    peers[0]!.answerSdp = sdp;
    player.handle({ ...offer, generation: 1 });
    await flush();
    advance(60_000);
    assert.deepEqual(sent, [{ type: "rtc.fallback", generation: 1, reason }]);
    assert.ok(player.acceptsJpeg);
    assert.equal(pending(), 0);
  });
}

test("unsupported browsers honor the server fallback flag", t => {
  const { player, states, sent } = setup(t, false);
  player.handle({ ...config, iceServers: [], fallback: false });
  assert.equal(states.at(-1)?.phase, "failed");
  assert.equal(sent.length, 0);
  player.reset();
  player.handle({ ...config, iceServers: [] });
  assert.deepEqual(sent, [{ type: "rtc.fallback", reason: "unsupported" }]);
});

test("only one pending retry, bounded backoff on denial, timeout and failed new sender", t => {
  const { player, sent, peers, states, advance, pending } = setup(t);
  t.mock.method(Math, "random", () => 0.5);
  player.handle({ ...config, generation: 1, relayOnly: true });
  player.handle({ type: "rtc.fallback", generation: 1, reason: "ice_failed" });
  player.jpegDisplayed();
  for (const [index, delay] of [1_000, 2_000, 4_000, 8_000].entries()) {
    advance(delay - 1);
    assert.equal(sent.length, index);
    advance(1);
    const generation = index < 3 ? 1 : 2;
    assert.deepEqual(sent.at(-1), { type: "rtc.retry", generation });
    player.handle({ ...config, generation });
    player.resume();
    player.online();
    assert.equal(pending(), 1);
    advance(7_999);
    assert.equal(sent.length, index + 1);
    if (index === 0) player.handle({ type: "rtc.fallback", reason: "retry_denied", generation });
    else if (index === 2) {
      player.handle({ ...config, generation: 2 });
      player.handle({ type: "rtc.fallback", reason: "sender_unavailable", generation: 2 });
    } else advance(1);
    assert.ok(player.acceptsJpeg);
    assert.equal(states.at(-1)?.phase, "playing");
  }
  advance(120_000);
  assert.equal(sent.length, 4);
  assert.equal(pending(), 0);
  assert.ok(peers.every(p => p.closed));
  player.online();
  advance(1_000);
  assert.equal(sent.length, 5);
  player.reset();
  assert.equal(pending(), 0);
});

test("a hidden tab cancels its retry, returning schedules only one", t => {
  const { player, sent, pending, advance, doc } = setup(t);
  player.handle({ ...config, generation: 17 });
  player.handle({ type: "rtc.fallback", generation: 17, reason: "capture_stalled" });
  doc.hidden = true;
  player.suspend();
  player.online();
  advance(120_000);
  assert.equal(pending(), 0);
  assert.deepEqual(sent, []);
  doc.hidden = false;
  player.resume();
  player.resume();
  advance(1_201);
  assert.deepEqual(sent, [{ type: "rtc.retry", generation: 17 }]);
  assert.equal(pending(), 1);
});

for (const reason of ["no_rtp", "no_decode", "no_playout"]) {
  test(`ICE connected without a frame identifies ${reason} after the restart`, async t => {
    const { player, peers, sent, advance, track } = setup(t);
    player.handle({ ...config, generation: 2 });
    const pc = peers[0]!;
    pc.getStats = async () => {
      const sample = report(pc.statsIndex++);
      if (reason === "no_rtp") return new Map() as RTCStatsReport;
      if (reason === "no_decode") sample.get("rtp").framesDecoded = 0;
      return sample;
    };
    for (const attempt of [0, 1]) {
      player.handle({ ...offer, generation: 2 });
      await flush();
      if (!attempt) track();
      for (let n = 0; n < 3; n++) {
        advance(2_000);
        await flush();
      }
    }
    assert.deepEqual(sent.at(-1), { type: "rtc.fallback", generation: 2, reason });
    assert.equal(sent.filter(m => m.type === "rtc.restart").length, 1);
    assert.equal(pc.closed, true);
  });
}

test("a stale SDP promise cannot send after a negotiation deadline", async t => {
  const { player, peers, sent, advance } = setup(t);
  const pending = Promise.withResolvers<{ type: string; sdp: string }>();
  player.handle({ ...config, generation: 3 });
  peers[0]!.createAnswer = () => pending.promise;
  player.handle({ ...offer, generation: 3 });
  await flush();
  advance(6_001);
  pending.resolve({ type: "answer", sdp: h264 });
  await flush();
  assert.deepEqual(sent, [{ type: "rtc.fallback", generation: 3, reason: "signaling_timeout" }]);
  assert.ok(peers[0]!.closed);
});

test("a missing inbound H.264 capability does not trigger a retry", t => {
  const { player, peers, sent, pending } = setup(t);
  const original = Object.getOwnPropertyDescriptor(globalThis, "RTCRtpReceiver");
  Object.defineProperty(globalThis, "RTCRtpReceiver", {
    configurable: true, value: { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }] }) },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "RTCRtpReceiver", original);
    else Reflect.deleteProperty(globalThis, "RTCRtpReceiver");
  });
  player.handle({ ...config, generation: 9 });
  player.online();
  assert.deepEqual(sent, [{ type: "rtc.fallback", reason: "h264_unsupported", generation: 9 }]);
  assert.equal(peers.length, 0);
  assert.equal(pending(), 0);
});

test("revocation and logout release the track and suppress pending answers, callbacks and stats", async t => {
  const { player, sent, peers, advance, track, present, video } = setup(t);
  player.handle({ ...config, iceServers: [] });
  track();
  present();
  assert.notEqual(video.srcObject, null);
  player.handle(offer);
  await Promise.resolve();
  player.reset();
  advance(30_000);
  present();
  await flush();
  assert.equal(video.srcObject, null);
  assert.equal(peers[0].closed, true);
  assert.equal(sent.length, 0);
  assert.equal(player.stats.lastFrameAt, null);
});

test("peer-reflexive TURN pair retains relay protocol without exposing addresses", () => {
  const mock = report(0);
  const local = mock.get("l");
  local.candidateType = "prflx";
  local.relayProtocol = "udp";
  const stats = receiverStats(mock, null)!;
  assert.equal(stats.localType, "prflx");
  assert.equal(stats.relayProtocol, "udp");
  assert.equal(JSON.stringify(stats).includes("private"), false);
});

test("bind failure before config still leaves a recoverable JPEG session", t => {
  const { player, sent, advance, pending } = setup(t);
  player.handle({ type: "rtc.fallback", generation: 1, reason: "port_unavailable" });
  player.jpegDisplayed();
  advance(1300);
  assert.deepEqual(sent, [{ type: "rtc.retry", generation: 1 }]);
  player.handle({ type: "rtc.fallback", generation: 2, reason: "headed_required" });
  assert.equal(pending(), 0);
});
