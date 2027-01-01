/*!
 * Peer recovery adapted from m1k1o/neko 8b1cebb6, client/core/src/transport/webrtc.ts.
 * Apache-2.0, see /THIRD-PARTY-NOTICES.txt. Modified for our WebSocket
 * generations, ICE restart, jittered backoff and continuous JPEG fallback.
 */
import type { ClientMessage, ServerEvent } from "@rb/protocol";
import { receiverStats, type ReceiverStats } from "./receiverStats";
import { watchFrames } from "./resumedFrame";

type Config = Extract<ServerEvent, { type: "rtc.config" }>;
type EncoderStats = Extract<ServerEvent, { type: "rtc.stats" }>;
type Candidate = Extract<ServerEvent, { type: "rtc.candidate" }>["candidate"];
type Signal = Extract<ClientMessage, { type: `rtc.${string}` }>;

export interface PlaybackState {
  transport: "webrtc" | "websocket";
  phase: "connecting" | "playing" | "restarting" | "failed";
  fallbackReason: string | null;
}

export const INITIAL_PLAYBACK: PlaybackState = {
  transport: "websocket",
  phase: "connecting",
  fallbackReason: null,
};

const CONNECT_MS = 6_000;
const FIRST_FRAME_GRACE_MS = 3_000;
const STALL_MS = 4_000;
const DISCONNECT_GRACE_MS = 2_500;
const STABLE_MS = 60_000;
const RETRY_LIMIT = 4;
const REQUEST_MS = 8_000;
const PERMANENT = new Set(["unsupported", "video_rejected", "h264_unsupported", "playback_blocked", "headed_required"]);

// Only the payload types in the screen's media line are negotiated. An
// unrelated H264 rtpmap (or an inactive/rejected screen) is insufficient.
function videoError(sdp: string) {
  const section = sdp.split(/^m=/m).find(s => s.startsWith("video "));
  if (!section || /^video\s+0\s|^a=inactive\s*$/m.test(section)) return "video_rejected";
  const payloads = section.split(/\r?\n/, 1)[0]!.split(/\s+/).slice(3);
  for (const match of section.matchAll(/^a=rtpmap:(\d+)\s+H264\/90000\s*$/gim)) {
    if (payloads.includes(match[1]!)) return null;
  }
  return "h264_unsupported";
}

function lacksH264(): boolean {
  try {
    const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.("video")?.codecs;
    return !!codecs?.length && !codecs.some(codec => codec.mimeType.toLowerCase() === "video/h264");
  } catch {
    // Let SDP decide on browsers which do not expose decoder capabilities.
    return false;
  }
}

/**
 * One receiver per authorized control socket. The sender offers, including
 * during ICE restart. The UI can keep displaying a working JPEG fallback
 * while the server creates a new generation of the peer on the same socket.
 */
export class StreamPlayer {
  private playback = INITIAL_PLAYBACK;
  private peer: RTCPeerConnection | null = null;
  private generation: number | undefined;
  private allowFallback = true;
  private attempts = 0;
  private retryTimer: { id: number } | null = null;
  private waiting = false;
  private signaling: Promise<void> = Promise.resolve();
  private earlyCandidates: Candidate[] = [];
  private localCandidates: Candidate[] = [];
  private answered = false;
  private answering = false;
  private timer: number | null = null;
  private frames: ReturnType<typeof watchFrames> | null = null;
  private deadline = 0;
  private firstFrameLimit: number | null = null;
  private disconnectedSince: number | null = null;
  private playingSince = 0;
  private restarted = false;
  private sampling = false;
  private sampledAt = 0;
  private hasReport = false;
  private lastRtpAt = -Infinity;
  private lastDecodeAt = -Infinity;
  private receiver: ReceiverStats | null = null;
  private encoder: EncoderStats | null = null;
  private lastFrameAt: number | null = null;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly send: (message: ClientMessage) => boolean,
    private readonly onChange: (state: PlaybackState) => void,
  ) {}

  get stats() {
    return { receiver: this.receiver, encoder: this.encoder, lastFrameAt: this.lastFrameAt };
  }

  get acceptsJpeg(): boolean {
    return this.playback.transport === "websocket";
  }

  jpegDisplayed(): void {
    if (this.acceptsJpeg && this.playback.phase === "connecting") {
      this.change({ ...this.playback, phase: "playing" });
    }
  }

  reset(notify = true): void {
    this.cancelRetry();
    this.releasePeer();
    this.generation = undefined;
    this.attempts = 0;
    this.allowFallback = true;
    this.playback = INITIAL_PLAYBACK;
    if (notify) this.onChange(this.playback);
  }

  handle(event: ServerEvent): void {
    switch (event.type) {
      case "rtc.config":
        this.configure(event);
        return;
      case "rtc.fallback":
        if (event.generation !== this.generation) {
          // A sender may fail before the new config reaches the receiver.
          const initialFailure = this.generation === undefined && event.generation === 1;
          if ((!this.waiting && !initialFailure) || !event.generation || event.generation <= (this.generation ?? 0)) return;
          this.generation = event.generation;
        }
        if (this.peer || this.waiting || !this.playback.fallbackReason) this.fallback(event.reason, false);
        return;
      case "rtc.stats":
        if (this.peer && event.generation === this.generation) this.encoder = event;
        return;
      case "rtc.offer":
      case "rtc.candidate": {
        const pc = this.peer;
        if (!pc || event.generation !== this.generation) return;
        // WS ordering alone does not serialize asynchronous SDP operations.
        this.signaling = this.signaling.then(async () => {
          if (pc !== this.peer) return;
          if (event.type === "rtc.offer") {
            if (!this.answered) await this.answer(pc, event.sdp);
          } else if (this.answered) await this.addCandidate(pc, event.candidate);
          else if (this.earlyCandidates.length < 64) this.earlyCandidates.push(event.candidate);
        }).catch(() => {
          if (pc === this.peer) this.fallback("negotiation_failed");
        });
        return;
      }
    }
  }

  suspend(): void {
    this.frames?.stop();
    this.frames = null;
    if (!this.waiting) this.cancelRetry();
    if (this.playback.phase === "playing" || this.acceptsJpeg) {
      this.change({ ...this.playback, phase: "connecting" });
    }
  }

  resume(): void {
    if (document.hidden) return;
    if (!this.peer) {
      this.scheduleRetry();
      return;
    }
    this.deadline = performance.now() + (this.lastFrameAt === null ? CONNECT_MS : STALL_MS);
    this.disconnectedSince = null;
    if (!this.acceptsJpeg && this.playback.phase === "playing") {
      this.change({ ...this.playback, phase: "connecting" });
    }
    if (this.video.srcObject) this.observe(this.peer);
    this.watch();
  }

  online(): void {
    if (document.hidden || this.waiting) return;
    if (this.peer) return this.watch();
    this.cancelRetry();
    this.attempts = 0;
    this.scheduleRetry();
  }

  private signal(message: Signal): boolean {
    return this.send(this.generation === undefined ? message : { ...message, generation: this.generation });
  }

  private change(state: PlaybackState): void {
    this.playback = state;
    this.onChange(state);
  }

  private configure(config: Config): void {
    const same = config.generation === this.generation;
    if (!same) {
      if (!config.generation || config.generation <= (this.generation ?? 0)) return;
      if (this.playback.fallbackReason && PERMANENT.has(this.playback.fallbackReason)) return;
      this.cancelRetry();
      this.releasePeer();
      this.generation = config.generation;
    } else if (!this.peer && this.playback.fallbackReason) {
      return; // A credential rotation cannot resurrect a closed peer.
    }
    this.allowFallback = config.fallback;
    const options: RTCConfiguration = {
      iceServers: config.iceServers,
      iceTransportPolicy: config.relayOnly ? "relay" : "all",
    };
    if (typeof RTCPeerConnection === "undefined") {
      this.fallback("unsupported");
      return;
    }
    if (lacksH264()) return this.fallback("h264_unsupported");
    try {
      if (this.peer) {
        this.peer.setConfiguration(options);
        return;
      }
      const pc = new RTCPeerConnection(options);
      this.peer = pc;
      this.deadline = performance.now() + CONNECT_MS;
      this.firstFrameLimit = this.deadline + FIRST_FRAME_GRACE_MS;
      if (!this.playback.fallbackReason) this.change({ transport: "webrtc", phase: "connecting", fallbackReason: null });
      pc.onconnectionstatechange = pc.oniceconnectionstatechange = () => {
        if (pc === this.peer) this.watch();
      };
      pc.onicecandidate = ({ candidate }) => {
        if (pc !== this.peer || !candidate?.candidate) return;
        const ice = { ...candidate.toJSON(), candidate: candidate.candidate };
        if (this.answered) this.signal({ type: "rtc.candidate", candidate: ice });
        else if (this.localCandidates.length < 64) this.localCandidates.push(ice);
      };
      pc.ontrack = ({ track, streams, receiver }) => {
        if (pc !== this.peer || track.kind !== "video") return;
        try {
          if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0;
        } catch {
          // Browser-controlled playout on implementations without a latency hint.
        }
        const video = this.video;
        video.muted = true;
        video.srcObject = streams[0] ?? new MediaStream([track]);
        this.observe(pc);
      };
      this.timer = window.setInterval(() => {
        if (pc === this.peer) this.watch();
      }, 500);
    } catch {
      this.fallback("configuration_failed");
    }
  }

  private async answer(pc: RTCPeerConnection, sdp: string): Promise<void> {
    const offerError = videoError(sdp);
    if (offerError) return this.fallback(offerError);
    this.answering = true;
    await pc.setRemoteDescription({ type: "offer", sdp });
    if (pc !== this.peer) return;
    const answer = await pc.createAnswer();
    if (pc !== this.peer) return;
    const answerError = videoError(answer.sdp ?? "");
    if (answerError) return this.fallback(answerError);
    await pc.setLocalDescription(answer);
    if (pc !== this.peer) return;
    if (!answer.sdp || !this.signal({ type: "rtc.answer", sdp: answer.sdp })) {
      this.fallback("answer_not_sent");
      return;
    }
    this.answering = false;
    this.answered = true;
    if (!this.frames && this.video.srcObject) this.observe(pc);
    for (const candidate of this.localCandidates.splice(0)) this.signal({ type: "rtc.candidate", candidate });
    for (const candidate of this.earlyCandidates.splice(0)) {
      if (pc !== this.peer) return;
      await this.addCandidate(pc, candidate);
    }
  }

  private async addCandidate(pc: RTCPeerConnection, candidate: Candidate): Promise<void> {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // Candidates from a previous ICE generation may arrive during a restart.
      // Other candidates can still connect; the deadline bounds this attempt.
    }
  }

  private observe(pc: RTCPeerConnection): void {
    this.frames?.stop();
    if (document.hidden) return;
    const frames = this.frames = watchFrames(this.video, () => {
      if (pc === this.peer && this.answered) this.displayed();
    });
    void this.video.play().catch((error: unknown) => {
      if (pc !== this.peer || frames !== this.frames || document.hidden) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      this.fallback("playback_blocked");
    });
  }

  private displayed(): void {
    this.lastFrameAt = performance.now();
    if (this.acceptsJpeg || this.playback.phase !== "playing") {
      if (this.acceptsJpeg && this.generation !== undefined &&
          !this.send({ type: "rtc.playing", generation: this.generation })) return;
      this.playingSince = this.lastFrameAt;
      this.change({ transport: "webrtc", phase: "playing", fallbackReason: null });
    }
    this.deadline = this.lastFrameAt + STALL_MS;
  }

  private watch(): void {
    const pc = this.peer;
    if (!pc || document.hidden) return;
    const now = performance.now();
    const iceReady = pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed";
    if (iceReady && this.answered && this.firstFrameLimit !== null) {
      // A late ICE success can leave only milliseconds for DTLS and the first
      // keyframe. Grant time once, never on a restart or an established stream.
      if (!this.restarted && this.lastFrameAt === null) {
        this.deadline = Math.max(this.deadline, Math.min(this.firstFrameLimit, now + FIRST_FRAME_GRACE_MS));
      }
      this.firstFrameLimit = null;
    }
    const fastSample = this.frames?.needsSamples && (this.acceptsJpeg || this.playback.phase !== "playing");
    if (now - this.sampledAt >= (fastSample ? 500 : 2_000) && !this.sampling) {
      this.sampledAt = now;
      void this.sample(pc);
    }
    const failed = pc.iceConnectionState === "failed" || pc.connectionState === "failed";
    const disconnected = pc.iceConnectionState === "disconnected" || pc.connectionState === "disconnected";
    if (disconnected) this.disconnectedSince ??= now;
    else this.disconnectedSince = null;
    const lost = failed || (this.disconnectedSince !== null && now - this.disconnectedSince > DISCONNECT_GRACE_MS);
    if (!this.acceptsJpeg && this.playback.phase === "playing" && now - this.playingSince >= STABLE_MS && !lost) {
      this.restarted = false;
      this.attempts = 0;
    }
    // A restart may remain in 'failed' until the new offer/answer is applied.
    if (now < this.deadline && (!lost || this.playback.phase === "restarting")) return;
    // Never start a second exchange on top of unresolved SDP operations.
    if (this.answering) return this.fallback("signaling_timeout");
    if (this.acceptsJpeg || this.restarted || !this.signal({ type: "rtc.restart" })) {
      if (lost || (this.answered && !iceReady)) {
        return this.fallback("ice_failed");
      }
      if (!this.answered) return this.fallback("signaling_timeout");
      if (this.hasReport) {
        if (now - this.lastRtpAt >= STALL_MS) return this.fallback("no_rtp");
        if (now - this.lastDecodeAt >= STALL_MS) return this.fallback("no_decode");
        return this.fallback("no_playout");
      }
      this.fallback(this.lastFrameAt === null ? "first_frame_timeout" : "stream_stalled");
      return;
    }
    this.restarted = true;
    this.answered = false;
    this.frames?.stop();
    this.frames = null;
    this.earlyCandidates = [];
    this.localCandidates = [];
    this.deadline = now + CONNECT_MS;
    this.change({ transport: "webrtc", phase: "restarting", fallbackReason: null });
  }

  private async sample(pc: RTCPeerConnection): Promise<void> {
    this.sampling = true;
    const frames = this.frames;
    try {
      const report = await pc.getStats();
      if (pc !== this.peer || frames !== this.frames || document.hidden) return;
      const previous = this.receiver;
      const current = receiverStats(report, previous);
      this.hasReport = true;
      if (!current) return;
      this.receiver = current;
      const prev = previous?.source === current.source ? previous : null;
      if (current.packetsReceived > (prev?.packetsReceived ?? 0) || current.bytesReceived > (prev?.bytesReceived ?? 0)) {
        this.lastRtpAt = performance.now();
      }
      if (current.framesDecoded > (prev?.framesDecoded ?? 0)) this.lastDecodeAt = performance.now();
      frames?.sample(current.source, current.framesDecoded);
      if (!prev || current.lossPct === null) return;
      this.signal({
        type: "rtc.network",
        lossPct: current.lossPct,
        rttMs: current.rttMs ?? 0,
        jitterMs: current.jitterMs ?? 0,
        fps: current.fps,
        bitrateKbps: current.bitrateKbps,
      });
    } catch {
      // Stats may be unavailable even while video playback is healthy.
    } finally {
      if (pc === this.peer) this.sampling = false;
    }
  }

  private fallback(reason: string, notify = true): void {
    this.cancelRetry();
    this.releasePeer();
    if (this.allowFallback && (!notify || this.signal({ type: "rtc.fallback", reason }))) {
      const phase = this.acceptsJpeg ? this.playback.phase : "connecting";
      if (!this.acceptsJpeg || this.playback.fallbackReason !== reason) {
        this.change({ transport: "websocket", phase, fallbackReason: reason });
      }
      this.scheduleRetry();
    } else {
      this.change({ transport: "webrtc", phase: "failed", fallbackReason: reason });
    }
  }

  private cancelRetry(): void {
    if (this.retryTimer) window.clearTimeout(this.retryTimer.id);
    this.retryTimer = null;
    this.waiting = false;
  }

  private scheduleRetry(): void {
    const reason = this.playback.fallbackReason;
    const generation = this.generation;
    if (!generation || !this.acceptsJpeg || !reason || PERMANENT.has(reason) ||
        this.retryTimer || this.peer || document.hidden || navigator.onLine === false ||
        this.attempts >= RETRY_LIMIT) return;
    const delay = 1_000 * 2 ** this.attempts * (0.8 + 0.4 * Math.random());
    const timer = this.retryTimer = { id: 0 };
    timer.id = window.setTimeout(() => {
      if (timer !== this.retryTimer) return;
      if (document.hidden || navigator.onLine === false || !this.send({ type: "rtc.retry", generation })) {
        return this.cancelRetry();
      }
      this.attempts++;
      this.waiting = true;
      timer.id = window.setTimeout(() => {
        if (timer !== this.retryTimer) return;
        this.fallback("retry_timeout", false);
      }, REQUEST_MS);
    }, delay);
  }

  private releasePeer(): void {
    const pc = this.peer;
    this.peer = null;
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    this.frames?.stop();
    this.frames = null;
    this.video.srcObject = null;
    if (pc) {
      pc.ontrack = pc.onicecandidate = pc.onconnectionstatechange = pc.oniceconnectionstatechange = null;
      pc.close();
    }
    this.signaling = Promise.resolve();
    this.earlyCandidates = [];
    this.localCandidates = [];
    this.answered = false;
    this.answering = false;
    this.restarted = false;
    this.firstFrameLimit = null;
    this.sampling = false;
    this.sampledAt = 0;
    this.hasReport = false;
    this.lastDecodeAt = this.lastRtpAt = -Infinity;
    this.disconnectedSince = null;
    this.receiver = null;
    this.encoder = null;
    this.lastFrameAt = null;
  }
}
