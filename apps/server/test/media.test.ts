import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { agentCommandSchema, clientMessageSchema, serverEventSchema } from "@rb/protocol";
import { matchesOffer, mediaConfig, mediaSettings } from "../src/media.js";

const slot = { id: "slot-2", httpUrl: "http://browser-2:7001", wsUrl: "ws://browser-2:7001" };
test("only the chosen slot gets an offer, short-lived TURN and an isolated port", () => {
  const env = {
    STREAM_TRANSPORT: "websocket", STREAM_TRANSPORT_SLOT_2: "webrtc",
    TURN_SECRET: "x".repeat(64), TURN_URLS: "turn:192.0.2.1:3478?transport=udp",
  };
  assert.equal(mediaSettings(slot, env).port, 42002);
  assert.equal(mediaSettings(slot, env).enabled, true);
  assert.equal(mediaSettings({ ...slot, id: "slot-3" }, env).enabled, false);
  const event = mediaConfig("bridge", slot, env, 100000);
  assert.deepEqual(event.iceServers, [{
    urls: [env.TURN_URLS], username: "3700:bridge",
    credential: createHmac("sha1", env.TURN_SECRET).update("3700:bridge").digest("base64"),
  }]);
  assert.ok(serverEventSchema.safeParse(event).success);
  assert.ok(!JSON.stringify(event).includes(env.TURN_SECRET));
  assert.ok(!agentCommandSchema.safeParse(event).success);
  assert.ok(!clientMessageSchema.safeParse({ type: "rtc.offer", sdp: "v=0" }).success);
  assert.ok(!clientMessageSchema.safeParse({ type: "rtc.answer", sdp: "v=0" + " ".repeat(32768) }).success);
  assert.ok(!clientMessageSchema.safeParse({ type: "rtc.candidate", candidate: { candidate: "x".repeat(1600) } }).success);
});

test("only a well-formed STUN binding request with this bridge's ICE username creates a peer", () => {
  const packet = Buffer.alloc(36);
  packet.writeUInt16BE(1);
  packet.writeUInt16BE(16, 2);
  packet.writeUInt32BE(0x2112a442, 4);
  packet.writeUInt16BE(6, 20);
  packet.writeUInt16BE(11, 22);
  packet.write("abcde:other", 24);
  assert.ok(matchesOffer(packet, "abcde"));
  for (const wrong of ["", "abc", "other", "abcdf"]) assert.ok(!matchesOffer(packet, wrong));
  for (let i=0; i<packet.length; i++) assert.ok(!matchesOffer(packet.subarray(0,i), "abcde"));
  packet.writeUInt16BE(0xffff,22);
  assert.ok(!matchesOffer(packet, "abcde"));
});
