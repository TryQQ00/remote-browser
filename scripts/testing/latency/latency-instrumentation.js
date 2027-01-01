/*
 * Page-side instrumentation for the Remote Browser latency harness.
 *
 * measure-latency.mjs injects this file into the local workspace page (the
 * browser UI that opens the control socket and presents the remote stream).
 * It does not touch the remote browser or
 * the server. It records:
 *
 *   - outgoing WebSocket sends (timestamp, JSON type, client bufferedAmount);
 *   - incoming binary frames (arrival timestamp, byte length);
 *   - canvas 2D drawImage() calls on the remote-screen canvas;
 *   - WebRTC video frame callbacks and selected getStats counters;
 *   - the centre pixel of the first rendered frame matching an expected colour;
 *   - periodic WebSocket.bufferedAmount samples;
 *   - window keydown timestamps (to separate local UI handling from the send).
 *
 * Nothing here sends data anywhere; the harness reads window.__rbLatency via
 * Playwright evaluate() at the end of each scenario.
 *
 * Config comes from window.__rbLatencyConfig, injected immediately before this
 * file by measure-latency.mjs:
 *   { initialRgb: [r,g,b], initialTolerance, paletteTolerance, bufferedSampleMs }
 */
(() => {
  if (window.top !== window) return;
  if (window.__rbLatency && window.__rbLatency.version === 1) return;

  const CONFIG = window.__rbLatencyConfig || {};
  const INITIAL_RGB = Array.isArray(CONFIG.initialRgb) ? CONFIG.initialRgb.slice(0, 3) : [30, 58, 138];
  const INITIAL_TOLERANCE = Number.isFinite(CONFIG.initialTolerance) ? CONFIG.initialTolerance : 45;
  const PALETTE_TOLERANCE = Number.isFinite(CONFIG.paletteTolerance) ? CONFIG.paletteTolerance : 60;
  const BUFFERED_SAMPLE_MS = Number.isFinite(CONFIG.bufferedSampleMs) ? CONFIG.bufferedSampleMs : 100;
  const MAX_ERRORS = 25;

  const now = () => performance.now();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const state = {
    initialSeen: false,
    chat: false,
    lastMarker: null,
    awaitColor: null,
    activeProbe: null,
    probes: [],
    pendingPings: new Map(),
    lastDomKeydown: null,
    lastTabs: null,
    nextNonce: 1,
    socketList: [],
    recording: {
      frames: [],
      draws: [],
      sends: [],
      bufferedSamples: [],
    },
    counters: {
      frames: 0,
      draws: 0,
      keyDownSends: 0,
    },
    errors: [],
  };

  function pushError(message) {
    if (state.errors.length < MAX_ERRORS) state.errors.push(String(message));
  }

  function armInitial() {
    state.initialSeen = false;
    state.awaitColor = {
      rgb: INITIAL_RGB,
      tolerance: INITIAL_TOLERANCE,
      seen: false,
      seenAt: null,
      measured: null,
      distance: null,
    };
  }

  function resetScenario(mode, stamp = 0) {
    state.chat = mode === "chat";
    state.stamp = stamp;
    state.lastMarker = null;
    state.recording.frames.length = 0;
    state.recording.draws.length = 0;
    state.recording.sends.length = 0;
    state.recording.bufferedSamples.length = 0;
    state.probes.length = 0;
    state.activeProbe = null;
    state.pendingPings.clear();
    state.lastDomKeydown = null;
    state.counters.frames = 0;
    state.counters.draws = 0;
    state.counters.keyDownSends = 0;
    state.errors.length = 0;
    if (!mode || mode === "static" || mode === "animated") armInitial();
    else state.awaitColor = null;
    return true;
  }

  // ---- WebSocket tracing -------------------------------------------------

  const NativeWebSocket = window.WebSocket;

  function traceSocket(socket) {
    state.socketList.push(socket);
    socket.addEventListener("message", (event) => {
      const t = now();
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        state.recording.frames.push({
          t,
          bytes: data.byteLength,
          outBuffered: socket.bufferedAmount,
        });
        state.counters.frames += 1;
        return;
      }
      if (typeof data === "string") {
        let message = null;
        try {
          message = JSON.parse(data);
        } catch {
          return;
        }
        if (!message || typeof message !== "object") return;
        if (message.type === "pong" && typeof message.nonce === "number") {
          const pending = state.pendingPings.get(message.nonce);
          if (pending) {
            pending.pongAt = t;
            state.pendingPings.delete(message.nonce);
          }
        } else if (message.type === "tabs" && Array.isArray(message.tabs)) {
          state.lastTabs = message.tabs
            .filter((tab) => /^rb-latency-(anim|static)$/.test(tab?.title))
            .map((tab) => ({ title: tab.title, active: !!tab.active }));
        }
      }
    });
    socket.addEventListener("close", () => {
      const index = state.socketList.indexOf(socket);
      if (index !== -1) state.socketList.splice(index, 1);
    });
  }

  if (typeof NativeWebSocket === "function") {
    class TracedWebSocket extends NativeWebSocket {
      constructor(url, protocols) {
        if (protocols === undefined) super(url);
        else super(url, protocols);
        traceSocket(this);
      }

      send(data) {
        const t = now();
        const bufferedBefore = this.bufferedAmount;
        let parsed = null;
        if (typeof data === "string") {
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = null;
          }
        }
        super.send(data);
        const bufferedAfter = this.bufferedAmount;
        const kind = parsed && typeof parsed === "object" ? parsed.type : null;
        state.recording.sends.push({
          t,
          type: kind,
          action: parsed && typeof parsed === "object" && parsed.action ? parsed.action : null,
          key: parsed?.type === "key" && /^[a-hr]$/.test(parsed.key) ? parsed.key : null,
          bytes:
            typeof data === "string"
              ? data.length
              : data && typeof data.byteLength === "number"
                ? data.byteLength
                : null,
          bufferedBefore,
          bufferedAfter,
        });
        if (parsed && parsed.type === "key" && parsed.action === "down") {
          state.counters.keyDownSends += 1;
          const probe = state.activeProbe !== null ? state.probes[state.activeProbe] : null;
          if (probe && probe.sendAt === null && parsed.key === probe.key) {
            probe.sendAt = t;
            const dom = state.lastDomKeydown;
            probe.domKeydownAt = dom && dom.key === parsed.key ? dom.t : null;
            probe.localHandlingMs = probe.domKeydownAt !== null ? t - probe.domKeydownAt : null;
          }
        }
        if (parsed && parsed.type === "ping" && typeof parsed.nonce === "number") {
          const pending = state.pendingPings.get(parsed.nonce);
          if (pending && pending.sentAt === null) pending.sentAt = t;
        }
      }
    }
    window.WebSocket = TracedWebSocket;
  }

  function openSocket() {
    for (let index = state.socketList.length - 1; index >= 0; index -= 1) {
      const socket = state.socketList[index];
      if (socket && socket.readyState === 1) return socket;
    }
    return null;
  }

  // Outgoing bufferedAmount is sampled lazily: this is the only queue the local
  // UI can observe without server cooperation. Server-side frame-pump stats are
  // read separately through the admin API when the commit exposes them.
  if (BUFFERED_SAMPLE_MS > 0) {
    setInterval(() => {
      try {
        let open = 0;
        let amount = 0;
        for (const socket of state.socketList) {
          if (socket && socket.readyState === 1) {
            open += 1;
            if (socket.bufferedAmount > amount) amount = socket.bufferedAmount;
          }
        }
        if (open > 0) {
          state.recording.bufferedSamples.push({ t: now(), amount, open });
        }
      } catch (error) {
        pushError("buffered sample: " + (error && error.message ? error.message : String(error)));
      }
    }, BUFFERED_SAMPLE_MS);
  }

  // ---- DOM keydown timestamps -------------------------------------------

  window.addEventListener(
    "keydown",
    (event) => {
      state.lastDomKeydown = { key: event.key, code: event.code, t: now() };
    },
    true,
  );

  // ---- Canvas draw tracing and colour matching --------------------------

  function colorDistance(a, b) {
    const dr = a[0] - b[0];
    const dg = a[1] - b[1];
    const db = a[2] - b[2];
    return Math.sqrt(dr * dr + dg * dg + db * db);
  }

  function isBrowserCanvas(canvas) {
    if (!canvas || typeof canvas.getAttribute !== "function") return false;
    if (canvas.classList && canvas.classList.contains("browser-canvas")) return true;
    return canvas.getAttribute("aria-label") === "Удалённый экран браузера";
  }

  function sampleCenter(context) {
    const canvas = context && context.canvas;
    if (!canvas || canvas.width < 2 || canvas.height < 2) return null;
    try {
      const data = context.getImageData(
        Math.floor(canvas.width / 2),
        Math.floor(canvas.height / 2),
        1,
        1,
      ).data;
      return [data[0], data[1], data[2]];
    } catch (error) {
      pushError("sampleCenter: " + (error && error.message ? error.message : String(error)));
      return null;
    }
  }

  // chat.html draws this strip from the source's animation callback. A frame
  // ID is not a timestamp. Only the local clock is used for probe latency.
  const strip = document.createElement("canvas");
  strip.width = 48;
  strip.height = 1;
  const stripCtx = strip.getContext("2d", { willReadFrequently: true });
  stripCtx.imageSmoothingEnabled = false;
  function readMarker(source, width, height) {
    originalDrawImage.call(stripCtx, source, width * .08, Math.floor(height * .03),
      width * .80, 1, 0, 0, 48, 1);
    const data = stripCtx.getImageData(0, 0, 48, 1).data;
    const bytes = new Uint8Array(6);
    for (let i = 0; i < 48; i++) {
      const value = data[4 * i + 1];
      if (value > 80 && value < 175) return null;
      if (value >= 175) bytes[i >> 3] |= (128 >> (i % 8));
    }
    if (bytes.reduce((a, b) => a ^ b, 0) !== (0xa5 ^ state.stamp)) return null;
    return { frame: bytes[0] * 256 + bytes[1], action: bytes[2] * 256 + bytes[3], sourceFps: bytes[4] };
  }

  function onDraw(width, height, transport, source, sample) {
    const screen = document.querySelector(".browser-screen")?.dataset;
    if (document.hidden || (screen?.transport && screen.transport !== transport)) return;
    if (transport === "webrtc" && screen?.state && screen.state !== "playing") return;
    const t = now();
    window.__rbLoad?.presented?.(transport, t);
    state.counters.draws += 1;
    const draw = { t, width, height, transport };
    state.recording.draws.push(draw);

    if (state.chat) {
      const marker = readMarker(source, width, height);
      if (!marker) return;
      Object.assign(draw, marker);
      state.lastMarker = marker;
      const probe = state.probes[state.activeProbe];
      if (probe && !probe.failed && probe.sendAt !== null && probe.domKeydownAt !== null &&
          marker.action === (((probe.sequence & 8191) << 3) | (probe.key.charCodeAt(0) - 97))) {
        probe.drawAt = t;
        window.__rbLoad?.confirmed?.(transport, t, probe.domKeydownAt);
        probe.done = true;
        state.activeProbe = null;
      }
      return;
    }

    if (state.awaitColor && !state.awaitColor.seen) {
      const rgb = sample();
      if (rgb) {
        const distance = colorDistance(rgb, state.awaitColor.rgb);
        state.awaitColor.measured = rgb;
        state.awaitColor.distance = distance;
        if (distance <= state.awaitColor.tolerance) {
          state.awaitColor.seen = true;
          state.awaitColor.seenAt = t;
          state.initialSeen = true;
          state.awaitColor = null;
        }
      }
      return;
    }

    if (state.activeProbe !== null) {
      const probe = state.probes[state.activeProbe];
      if (
        probe &&
        !probe.done &&
        !probe.failed &&
        probe.sendAt !== null &&
        probe.drawAt === null
      ) {
        const rgb = sample();
        if (rgb) {
          const distance = colorDistance(rgb, probe.targetRgb);
          probe.centerRgb = rgb;
          probe.colorDistance = distance;
          if (distance <= PALETTE_TOLERANCE) {
            probe.drawAt = t;
            probe.done = true;
            state.activeProbe = null;
          }
        }
      }
    }
  }

  const originalDrawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function patchedDrawImage(...args) {
    const result = originalDrawImage.apply(this, args);
    try {
      if (this && isBrowserCanvas(this.canvas)) {
        onDraw(this.canvas.width, this.canvas.height, "websocket", this.canvas, () => sampleCenter(this));
      }
    } catch (error) {
      pushError("draw hook: " + (error && error.message ? error.message : String(error)));
    }
    return result;
  };

  // Only test code samples pixels. Use the actual video presentation callback,
  // without introducing a second full-frame decode/copy path in the product.
  const tracedVideo = new WeakSet();
  document.addEventListener("playing", ({ target: video }) => {
    if (!video?.matches?.("video.browser-video") || tracedVideo.has(video)) return;
    if (typeof video.requestVideoFrameCallback !== "function") {
      pushError("requestVideoFrameCallback unavailable");
      return;
    }
    tracedVideo.add(video);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const frame = () => {
      if (!video.isConnected) return;
      video.requestVideoFrameCallback(frame);
      const { videoWidth: w, videoHeight: h } = video;
      if (!video.srcObject || !w || !h) return;
      try {
        onDraw(w, h, "webrtc", video, () => {
          originalDrawImage.call(context, video, Math.floor(w / 2), Math.floor(h / 2), 1, 1, 0, 0, 1, 1);
          const pixel = context.getImageData(0, 0, 1, 1).data;
          return [pixel[0], pixel[1], pixel[2]];
        });
      } catch {
        pushError("WebRTC centre sample failed");
      }
    };
    video.requestVideoFrameCallback(frame);
  }, true);

  let latestPeer = null;
  let peerNumber = 0;
  const NativePeer = window.RTCPeerConnection;
  if (typeof NativePeer === "function") {
    window.RTCPeerConnection = class extends NativePeer {
      constructor(...args) {
        super(...args);
        latestPeer = this;
        peerNumber++;
      }
    };
  }

  async function mediaSample() {
    const transport = document.querySelector(".browser-screen")?.dataset.transport ?? "websocket";
    if (transport !== "webrtc" || !latestPeer) return { t: now(), transport };
    const peer = latestPeer;
    const peerId = peerNumber;
    const report = await peer.getStats();
    const entries = Array.from(report.values());
    const video = entries.find((r) => r.type === "inbound-rtp" && (r.kind ?? r.mediaType) === "video");
    if (!video) return { t: now(), transport };
    const pair = report.get(report.get(video.transportId)?.selectedCandidatePairId);
    return {
      t: now(),
      transport,
      peerId,
      bytesReceived: video.bytesReceived,
      framesReceived: video.framesReceived,
      framesDecoded: video.framesDecoded,
      jitterBufferDelay: video.jitterBufferDelay,
      jitterBufferEmittedCount: video.jitterBufferEmittedCount,
      totalDecodeTime: video.totalDecodeTime,
      immediatePlayout: !!peer.remoteDescription?.sdp.includes("rtp-hdrext/playout-delay") &&
        !!peer.localDescription?.sdp.includes("rtp-hdrext/playout-delay"),
      framesDropped: video.framesDropped,
      freezeCount: video.freezeCount,
      packetsLost: video.packetsLost,
      packetsReceived: video.packetsReceived,
      nackCount: video.nackCount,
      pliCount: video.pliCount,
      jitter: video.jitter,
      roundTripTime: pair?.currentRoundTripTime,
      codec: report.get(video.codecId)?.mimeType,
      localType: report.get(pair?.localCandidateId)?.candidateType,
      relayProtocol: report.get(pair?.localCandidateId)?.relayProtocol,
      protocol: report.get(pair?.localCandidateId)?.protocol,
      icePolicy: peer.getConfiguration().iceTransportPolicy,
      remoteType: report.get(pair?.remoteCandidateId)?.candidateType,
      width: video.frameWidth,
      height: video.frameHeight,
    };
  }

  // ---- Probe API ---------------------------------------------------------

  function cloneProbe(probe) {
    return {
      id: probe.id,
      key: probe.key,
      kind: probe.kind,
      sequence: probe.sequence,
      targetRgb: probe.targetRgb.slice(),
      armedAt: probe.armedAt,
      domKeydownAt: probe.domKeydownAt,
      localHandlingMs: probe.localHandlingMs,
      sendAt: probe.sendAt,
      drawAt: probe.drawAt,
      done: probe.done,
      failed: probe.failed,
      centerRgb: probe.centerRgb ? probe.centerRgb.slice() : null,
      colorDistance: probe.colorDistance,
    };
  }

  function armProbe(key, targetRgb, kind = "probe", sequence = 0) {
    if (state.activeProbe !== null) {
      const previous = state.probes[state.activeProbe];
      if (previous && !previous.done && !previous.failed) previous.failed = "superseded";
    }
    const probe = {
      id: state.probes.length,
      key: String(key),
      kind: String(kind || "probe"),
      sequence: Number(sequence) || 0,
      targetRgb: Array.isArray(targetRgb) ? targetRgb.slice(0, 3) : [0, 0, 0],
      armedAt: now(),
      domKeydownAt: null,
      localHandlingMs: null,
      sendAt: null,
      drawAt: null,
      done: false,
      failed: null,
      centerRgb: null,
      colorDistance: null,
    };
    state.probes.push(probe);
    state.activeProbe = probe.id;
    return probe.id;
  }

  function failProbe(id, reason) {
    const probe = state.probes[id];
    if (probe && !probe.done) {
      probe.failed = reason ? String(reason) : "failed";
      if (state.activeProbe === id) state.activeProbe = null;
    }
    return probe ? cloneProbe(probe) : null;
  }

  function getProbe(id) {
    const probe = state.probes[id];
    return probe ? cloneProbe(probe) : null;
  }

  async function runPings(count, gapMs = 250, timeoutMs = 5000) {
    const socket = openSocket();
    const results = [];
    if (!socket) return { error: "no_open_socket", results };
    const total = Math.max(1, Math.min(200, Number(count) || 1));
    const gap = Math.max(0, Number(gapMs) || 0);
    state.pendingPings.clear();
    for (let index = 0; index < total; index += 1) {
      const nonce = state.nextNonce++;
      const entry = { nonce, sentAt: null, pongAt: null, error: null };
      state.pendingPings.set(nonce, entry);
      try {
        const t0 = now();
        socket.send(JSON.stringify({ type: "ping", nonce }));
        if (entry.sentAt === null) entry.sentAt = t0;
      } catch (error) {
        state.pendingPings.delete(nonce);
        entry.error = error && error.message ? error.message : String(error);
      }
      results.push(entry);
      await sleep(gap);
    }
    const deadline = now() + Math.max(500, Number(timeoutMs) || 5000);
    while (now() < deadline && results.some((entry) => !entry.error && entry.pongAt === null)) {
      await sleep(20);
    }
    for (const entry of results) {
      entry.rttMs = entry.sentAt !== null && entry.pongAt !== null ? entry.pongAt - entry.sentAt : null;
      if (entry.pongAt === null) state.pendingPings.delete(entry.nonce);
    }
    return {
      results: results.map((entry) => ({
        nonce: entry.nonce,
        sentAt: entry.sentAt,
        pongAt: entry.pongAt,
        rttMs: entry.rttMs,
        error: entry.error,
      })),
    };
  }

  function getRecording() {
    return {
      initialSeen: state.initialSeen,
      marker: state.lastMarker,
      awaitColor: state.awaitColor
        ? {
            seen: state.awaitColor.seen,
            measured: state.awaitColor.measured,
            distance: state.awaitColor.distance,
          }
        : null,
      frames: state.recording.frames,
      draws: state.recording.draws,
      sends: state.recording.sends,
      bufferedSamples: state.recording.bufferedSamples,
      probes: state.probes.map(cloneProbe),
      counters: { ...state.counters },
      errors: state.errors.slice(),
      activeProbe: state.activeProbe,
      lastTabs: state.lastTabs,
    };
  }

  function snapshot() {
    return {
      marker: state.lastMarker,
      transport: document.querySelector(".browser-screen")?.dataset.transport ?? "websocket",
      initialSeen: state.initialSeen,
      frames: state.counters.frames,
      draws: state.counters.draws,
      keyDownSends: state.counters.keyDownSends,
      activeProbe: state.activeProbe,
      probeCount: state.probes.length,
      openSockets: state.socketList.filter((socket) => socket && socket.readyState === 1).length,
      awaitColor: state.awaitColor
        ? {
            seen: state.awaitColor.seen,
            measured: state.awaitColor.measured,
            distance: state.awaitColor.distance,
          }
        : null,
      lastTabs: state.lastTabs,
      errors: state.errors.slice(),
    };
  }

  armInitial();

  window.__rbLatency = {
    version: 1,
    resetScenario,
    armProbe,
    failProbe,
    getProbe,
    getRecording,
    mediaSample,
    runPings,
    snapshot,
  };
})();
