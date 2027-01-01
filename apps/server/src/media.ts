import { createHmac } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import type { ServerEvent } from "@rb/protocol";
import type { SlotConfig } from "./config.js";

type MediaConfig = Extract<ServerEvent, { type: "rtc.config" }>;

export function mediaSettings(slot: SlotConfig, env = process.env) {
  const number = /^slot-(\d+)$/.exec(slot.id)?.[1];
  const transport = env[`STREAM_TRANSPORT_SLOT_${number}`] || env.STREAM_TRANSPORT || "websocket";
  const port = 42000 + Number(number);
  return {
    enabled: transport === "webrtc" && !!number && port > 42000 && port <= 42032,
    port,
    fallback: env.WEBRTC_FALLBACK_ENABLED !== "false",
    relayOnly: env.WEBRTC_RELAY_ONLY === "true",
  };
}

// Credential usernames are random bridge identifiers, never Telegram IDs.
// Refresh the client configuration before the next allocation/ICE restart.
export function mediaConfig(id: string, slot: SlotConfig, env = process.env, now = Date.now()): MediaConfig {
  const { fallback, relayOnly } = mediaSettings(slot, env);
  const urls = env.TURN_URLS?.split(",").map(s => s.trim()).filter(s => /^turns?:/.test(s)) ?? [];
  const secret = env.TURN_SECRET;
  const username = `${Math.floor(now / 1000) + 3600}:${id}`;
  return {
    type: "rtc.config", fallback, relayOnly,
    iceServers: secret && urls.length ? [{
      urls, username, credential: createHmac("sha1", secret).update(username).digest("base64"),
    }] : [],
  };
}

// Only a STUN Binding request for this offer may open a mapping. The ICE
// endpoint still checks MESSAGE-INTEGRITY and authenticates DTLS/SRTP.
export function matchesOffer(data: Buffer, ufrag: string): boolean {
  if (!ufrag || data.length < 20 || data.readUInt16BE() !== 1 ||
      data.readUInt32BE(4) !== 0x2112a442 || data.readUInt16BE(2) !== data.length - 20) return false;
  for (let i = 20; i + 4 <= data.length;) {
    const length = data.readUInt16BE(i + 2);
    if (i + 4 + length > data.length) return false;
    if (data.readUInt16BE(i) === 6) {
      return data.toString("utf8", i + 4, i + 4 + length).startsWith(ufrag + ":");
    }
    i += 4 + Math.ceil(length / 4) * 4;
  }
  return false;
}

/**
 * The agent has no default route. A bridge-scoped UDP mapping lets an ICE-lite
 * sender answer authenticated checks without giving Chrome Internet access.
 * The upstream is always the assigned Docker service, never a client candidate.
 */
export class MediaPort {
  private readonly socket = createSocket("udp4");
  private readonly peers = new Map<string, { socket: Socket; last: number; ready: boolean }>();
  private ufrag = "";
  private packets = 0;
  private maxSendMs = 0;
  private maxQueueBytes = 0;

  sample() {
    const stats = { bridgeSendMs: this.maxSendMs, bridgeQueueBytes: this.maxQueueBytes };
    this.maxSendMs = this.maxQueueBytes = 0;
    return stats;
  }
  private closed = false;
  private readonly sweep: NodeJS.Timeout;

  constructor(port: number, host: string, failed: () => void) {
    this.socket.on("error", () => { if (!this.closed) failed(); });
    this.socket.on("message", (packet, remote) => {
      if (this.closed || packet.length > 2048) return;
      const key = `${remote.address}:${remote.port}`;
      const peer = this.peers.get(key);
      if (peer) {
        peer.last = Date.now();
        if (peer.ready) peer.socket.send(packet);
        return;
      }
      if (this.peers.size >= 24 || !matchesOffer(packet, this.ufrag)) return;
      const upstream = createSocket("udp4");
      upstream.on("error", () => {
        if (this.peers.get(key)?.socket === upstream) this.peers.delete(key);
        try { upstream.close(); } catch { /* already closed */ }
      });
      upstream.on("message", data => {
        if (!this.closed && this.peers.get(key)?.socket === upstream) {
          // Sample one datagram per 32. This measures local submission
          // through callback, not packet delivery or one-way network time.
          if ((this.packets++ & 31) === 0) {
            const start = performance.now();
            this.socket.send(data, remote.port, remote.address, (err) => {
              if (!err) this.maxSendMs = Math.max(this.maxSendMs, performance.now() - start);
            });
            this.maxQueueBytes = Math.max(this.maxQueueBytes, this.socket.getSendQueueSize());
          } else {
            this.socket.send(data, remote.port, remote.address);
          }
        }
      });
      const mapping = { socket: upstream, last: Date.now(), ready: false };
      this.peers.set(key, mapping);
      upstream.connect(port, host, () => {
        mapping.ready = true;
        if (!this.closed && this.peers.get(key)?.socket === upstream) upstream.send(packet);
      });
    });
    this.sweep = setInterval(() => {
      for (const [key, peer] of this.peers) {
        if (Date.now() - peer.last > 45_000) {
          this.peers.delete(key);
          peer.socket.close();
        }
      }
    }, 10_000);
    this.sweep.unref();
    this.socket.bind(port, "0.0.0.0");
  }

  offer(sdp: string) {
    const next = /^a=ice-ufrag:([a-zA-Z0-9+/]+)\r?$/m.exec(sdp)?.[1] ?? "";
    if (next !== this.ufrag) {
      this.ufrag = next;
      this.closeMappings();
    }
  }

  private closeMappings() {
    for (const peer of this.peers.values()) {
      try { peer.socket.close(); } catch { /* DNS lookup or bind already failed */ }
    }
    this.peers.clear();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.sweep);
    this.closeMappings();
    try { this.socket.close(); } catch { /* bind failed */ }
  }
}
