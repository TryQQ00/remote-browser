import type { ClientMessage, ServerEvent } from "@rb/protocol";
import { receiverStats, type ReceiverStats } from "./receiverStats";

type Config = Extract<ServerEvent, { type: "rtc.config" }>;
type EncoderStats = Extract<ServerEvent, { type: "rtc.stats" }>;
type Candidate = Extract<ServerEvent, { type: "rtc.candidate" }>["candidate"];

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

const CONNECT_MS = 10_000;
const STALL_MS = 7_000;
const DISCONNECT_GRACE_MS = 2_500;
const STABLE_MS = 60_000;

/**
 * One receiver per authorized control socket. The sender offers, including
 * during ICE restart. A failed negotiation stays on JPEG until a fresh socket.
 */
export class StreamPlayer {
  private playback = INITIAL_PLAYBACK;
  private peer: RTCPeerConnection | null = null;
  private allowFallback = true;
  private signaling: Promise<void> = Promise.resolve();
  private earlyCandidates: Candidate[] = [];
  private localCandidates: Candidate[] = [];
  private answered = false;
  private timer: number | null = null;
  private frameCallback: number | null = null;
  private deadline = 0;
  private disconnectedSince: number | null = null;
  private playingSince = 0;
  private restarted = false;
  private sampling = false;
  private sampledAt = 0;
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
    this.releasePeer();
    this.restarted = false;
    this.allowFallback = true;
    this.playback = INITIAL_PLAYBACK;
    if (notify) this.onChange(this.playback);
  }

  handle(event: ServerEvent): void {
    switch (event.type) {
      case "rtc.config":
        if (!this.playback.fallbackReason) this.configure(event);
        return;
      case "rtc.fallback":
        if (this.playback.fallbackReason) return;
        this.releasePeer();
        this.change({ transport: "websocket", phase: "connecting", fallbackReason: event.reason });
        return;
      case "rtc.stats":
        if (this.peer) this.encoder = event;
        return;
      case "rtc.offer":
      case "rtc.candidate": {
        const pc = this.peer;
        if (!pc) return;
        // WS ordering alone does not serialize asynchronous SDP operations.
        this.signaling = this.signaling.then(async () => {
          if (pc !== this.peer) return;
          if (event.type === "rtc.offer") await this.answer(pc, event.sdp);
          else if (this.answered) await this.addCandidate(pc, event.candidate);
          else if (this.earlyCandidates.length < 64) this.earlyCandidates.push(event.candidate);
        }).catch(() => {
          if (pc === this.peer) this.fallback("negotiation_failed");
        });
        return;
      }
    }
  }

  resume(): void {
    if (!this.peer || document.hidden) return;
    this.deadline = performance.now() + (this.playback.phase === "playing" ? STALL_MS : CONNECT_MS);
    this.disconnectedSince = null;
    if (this.video.srcObject && this.video.paused) this.play(this.peer);
    this.watch();
  }

  private change(state: PlaybackState): void {
    this.playback = state;
    this.onChange(state);
  }

  private configure(config: Config): void {
    this.allowFallback = config.fallback;
    const options: RTCConfiguration = {
      iceServers: config.iceServers,
      iceTransportPolicy: config.relayOnly ? "relay" : "all",
    };
    if (typeof RTCPeerConnection === "undefined") {
      this.fallback("unsupported");
      return;
    }
    try {
      if (this.peer) {
        this.peer.setConfiguration(options);
        return;
      }
      const pc = new RTCPeerConnection(options);
      this.peer = pc;
      this.deadline = performance.now() + CONNECT_MS;
      this.change({ transport: "webrtc", phase: "connecting", fallbackReason: null });
      pc.onicecandidate = ({ candidate }) => {
        if (pc !== this.peer || !candidate?.candidate) return;
        const ice = { ...candidate.toJSON(), candidate: candidate.candidate };
        if (this.answered) this.send({ type: "rtc.candidate", candidate: ice });
        else this.localCandidates.push(ice);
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
        if (typeof video.requestVideoFrameCallback === "function") {
          if (this.frameCallback !== null) video.cancelVideoFrameCallback(this.frameCallback);
          const frame = (): void => {
            if (pc !== this.peer) return;
            this.displayed();
            this.frameCallback = video.requestVideoFrameCallback(frame);
          };
          this.frameCallback = video.requestVideoFrameCallback(frame);
        } else {
          video.onplaying = () => {
            if (pc === this.peer && video.videoWidth > 0) this.displayed();
          };
        }
        this.play(pc);
      };
      this.timer = window.setInterval(() => this.watch(), 500);
    } catch {
      this.fallback("configuration_failed");
    }
  }

  private async answer(pc: RTCPeerConnection, sdp: string): Promise<void> {
    this.answered = false;
    await pc.setRemoteDescription({ type: "offer", sdp });
    if (pc !== this.peer) return;
    const answer = await pc.createAnswer();
    if (pc !== this.peer) return;
    await pc.setLocalDescription(answer);
    if (pc !== this.peer) return;
    if (!answer.sdp || !this.send({ type: "rtc.answer", sdp: answer.sdp })) {
      this.fallback("answer_not_sent");
      return;
    }
    this.answered = true;
    for (const candidate of this.localCandidates.splice(0)) this.send({ type: "rtc.candidate", candidate });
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

  private play(pc: RTCPeerConnection): void {
    void this.video.play().catch((error: unknown) => {
      if (pc !== this.peer || document.hidden) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      this.fallback("playback_blocked");
    });
  }

  private displayed(): void {
    this.lastFrameAt = performance.now();
    if (this.playback.phase !== "playing") {
      if (this.playback.phase === "restarting" && !this.answered) return;
      this.playingSince = this.lastFrameAt;
      this.change({ transport: "webrtc", phase: "playing", fallbackReason: null });
    }
    this.deadline = this.lastFrameAt + STALL_MS;
  }

  private watch(): void {
    const pc = this.peer;
    if (!pc || document.hidden) return;
    const now = performance.now();
    if (now - this.sampledAt >= 2_000 && !this.sampling) {
      this.sampledAt = now;
      void this.sample(pc);
    }
    const failed = pc.iceConnectionState === "failed" || pc.connectionState === "failed";
    const disconnected = pc.iceConnectionState === "disconnected" || pc.connectionState === "disconnected";
    if (disconnected) this.disconnectedSince ??= now;
    else this.disconnectedSince = null;
    const lost = failed || (this.disconnectedSince !== null && now - this.disconnectedSince > DISCONNECT_GRACE_MS);
    if (this.playback.phase === "playing" && now - this.playingSince >= STABLE_MS && !lost) {
      this.restarted = false;
    }
    // A restart may remain in 'failed' until the new offer/answer is applied.
    if (now < this.deadline && (!lost || this.playback.phase === "restarting")) return;
    if (this.restarted || !this.send({ type: "rtc.restart" })) {
      this.fallback(lost ? "ice_failed" : this.lastFrameAt === null ? "first_frame_timeout" : "stream_stalled");
      return;
    }
    this.restarted = true;
    this.answered = false;
    this.localCandidates = [];
    this.deadline = now + CONNECT_MS;
    this.change({ transport: "webrtc", phase: "restarting", fallbackReason: null });
  }

  private async sample(pc: RTCPeerConnection): Promise<void> {
    this.sampling = true;
    try {
      const report = await pc.getStats();
      if (pc !== this.peer) return;
      const previous = this.receiver;
      const current = receiverStats(report, previous);
      if (!current) return;
      this.receiver = current;
      if (this.frameCallback === null && !this.video.paused && this.video.videoWidth > 0 &&
          current.framesDecoded > (previous?.framesDecoded ?? 0)) this.displayed();
      if (!previous || current.lossPct === null || document.hidden) return;
      this.send({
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

  private fallback(reason: string): void {
    this.releasePeer();
    if (this.allowFallback && this.send({ type: "rtc.fallback", reason })) {
      this.change({ transport: "websocket", phase: "connecting", fallbackReason: reason });
    } else {
      this.change({ transport: "webrtc", phase: "failed", fallbackReason: reason });
    }
  }

  private releasePeer(): void {
    const pc = this.peer;
    this.peer = null;
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    if (this.frameCallback !== null) this.video.cancelVideoFrameCallback(this.frameCallback);
    this.frameCallback = null;
    this.video.onplaying = null;
    this.video.srcObject = null;
    pc?.close();
    this.signaling = Promise.resolve();
    this.earlyCandidates = [];
    this.localCandidates = [];
    this.answered = false;
    this.sampling = false;
    this.sampledAt = 0;
    this.disconnectedSince = null;
    this.receiver = null;
    this.encoder = null;
    this.lastFrameAt = null;
  }
}
