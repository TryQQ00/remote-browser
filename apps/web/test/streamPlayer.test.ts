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
const offer: ServerEvent = { type: "rtc.offer", sdp: "v=0\r\n" };
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(t: TestContext, supported = true) {
  let now = 0;
  let tick: (() => void) | null = null;
  let frame: (() => void) | null = null;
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
    async createAnswer() { return { type: "answer", sdp: "v=0\r\n" }; }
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
    paused: false, srcObject: null,
    play: async () => {},
    requestVideoFrameCallback(cb: () => void) { frame = cb; return 1; },
    cancelVideoFrameCallback() { frame = null; },
  };
  const win = {
    setInterval(cb: () => void) { tick = cb; return 1; },
    clearInterval() { tick = null; },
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
    advance(ms: number) { now += ms; tick?.(); },
    present() { frame?.(); },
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
  advance(45_000);
  doc.hidden = false;
  player.resume();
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

test("first-frame timeout permits one ICE restart, then sticky JPEG fallback", t => {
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
  assert.equal(states.at(-1)?.fallbackReason, "first_frame_timeout");
});

test("unsupported browsers honor the server fallback flag", t => {
  const { player, states, sent } = setup(t, false);
  player.handle({ ...config, iceServers: [], fallback: false });
  assert.equal(states.at(-1)?.phase, "failed");
  assert.equal(sent.length, 0);
  player.reset();
  player.handle({ ...config, iceServers: [] });
  assert.deepEqual(sent, [{ type: "rtc.fallback", reason: "unsupported" }]);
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
