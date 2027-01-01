// Run separately with "node apps/web/test/player-loopback.mjs" and installed Chrome.
// Two in-page peers, synthetic colors, no STUN/TURN, application or user profile.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";

const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
const bundle = await build({
  configFile: false, logLevel: "silent",
  build: {
    write: false,
    lib: {
      entry: fileURLToPath(new URL("../src/media/streamPlayer.ts", import.meta.url)),
      name: "PlayerTest", formats: ["iife"],
    },
  },
});
const { output } = Array.isArray(bundle) ? bundle[0] : bundle;
const browser = await chromium.launch({
  channel: "chrome", headless: true,
  // Both peers are inside this temporary browser.
  args: ["--allow-loopback-in-peer-connection"],
});
try {
  const page = await browser.newPage({ viewport: { width: 320, height: 240 } });
  await page.setContent(`<div class="browser-screen">
    <video class="browser-video" playsinline muted></video>
    <canvas class="browser-canvas" width="320" height="240"></canvas>
  </div>`);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: output.find(chunk => chunk.type === "chunk").code });
  const result = await page.evaluate(async () => {
    const screen = document.querySelector(".browser-screen");
    const video = screen.querySelector("video");
    const jpeg = screen.querySelector("canvas");
    const source = document.createElement("canvas");
    source.width = 320;
    source.height = 240;
    const context = source.getContext("2d");
    const probe = document.createElement("canvas").getContext("2d");
    const stream = source.captureStream(8);
    const [track] = stream.getVideoTracks();
    const codecs = RTCRtpSender.getCapabilities("video").codecs.filter(c => c.mimeType === "video/H264");
    if (!codecs.length) throw Error("missing H.264 in test browser");
    const colors = ["red", "lime", "blue"];
    let generation = 0;
    let sender;
    let chain = Promise.resolve();
    let error = false;
    const retries = [];
    const acknowledged = [];
    const displayed = [];
    const signals = [];
    // Both endpoints are local. Exchange only loopback candidates so this
    // functional test does not depend on mDNS, DNS or the machine's LAN.
    function loopback(c) {
      return { ...c, candidate: c.candidate.replace(/^(\S+ \S+ \S+ \S+) \S+/, "$1 127.0.0.1") };
    }
    const paint = setInterval(() => {
      context.fillStyle = colors[generation - 1];
      context.fillRect(0, 0, 320, 240);
      context.fillStyle = "white";
      context.fillRect(Math.floor(performance.now() / 20) % 310, 10, 4, 4);
    }, 75);
    const player = new PlayerTest.StreamPlayer(video, message => {
      signals.push(message.type === "rtc.fallback" ? message.reason : message.type);
      if (message.generation !== generation) error = true;
      if (message.type === "rtc.retry") retries.push(generation);
      if (message.type === "rtc.playing") acknowledged.push(generation);
      const current = sender;
      chain = chain.then(async () => {
        if (message.type === "rtc.answer") await current.setRemoteDescription({ type: "answer", sdp: message.sdp });
        if (message.type === "rtc.candidate") await current.addIceCandidate(loopback(message.candidate));
      }).catch(() => { error = true; });
      return true;
    }, state => { screen.dataset.transport = state.transport; screen.dataset.state = state.phase; });
    async function until(check, stage) {
      const deadline = performance.now() + 8_000;
      while (!check()) {
        if (error || performance.now() > deadline) {
          throw Error(JSON.stringify({ stage, generation, signals, error, state: sender.connectionState,
            decoded: player.stats.receiver?.framesDecoded, width: video.videoWidth, paused: video.paused }));
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      for (const [index] of colors.entries()) {
        if (generation) {
          sender.close();
          player.handle({ type: "rtc.fallback", reason: "sender_exited", generation });
          const blob = await new Promise(resolve => source.toBlob(resolve, "image/jpeg"));
          const image = await createImageBitmap(blob);
          jpeg.getContext("2d").drawImage(image, 0, 0);
          image.close();
          player.jpegDisplayed();
          await until(() => retries.length === index, "peer request");
        }
        const id = ++generation;
        if (id === 3) Object.defineProperty(video, "requestVideoFrameCallback", { value: undefined });
        const pc = sender = new RTCPeerConnection({ iceServers: [] });
        const tx = pc.addTransceiver(track, { direction: "sendonly", streams: [stream] });
        tx.setCodecPreferences(codecs);
        pc.onicecandidate = ({ candidate }) => {
          if (candidate) player.handle({ type: "rtc.candidate", candidate: loopback(candidate.toJSON()), generation: id });
        };
        player.handle({ type: "rtc.config", generation, fallback: true, relayOnly: false, iceServers: [] });
        if (index && (!player.acceptsJpeg || screen.dataset.state !== "playing" ||
            !jpeg.clientWidth || !video.clientWidth)) throw Error("JPEG continuity failed");
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        player.handle({ type: "rtc.offer", generation, sdp: offer.sdp });
        await until(() => screen.dataset.transport === "webrtc" && screen.dataset.state === "playing", "playout");
        if (id === 1) {
          player.suspend();
          if (!jpeg.clientWidth || screen.dataset.state === "playing") throw Error("old video visible on suspend");
          player.resume();
          if (!jpeg.clientWidth) throw Error("old video visible before a resumed frame");
          await until(() => screen.dataset.state === "playing", "resume");
        }
        probe.drawImage(video, 0, 0);
        const rgb = probe.getImageData(80, 80, 1, 1).data;
        if (rgb[index] < 220 || jpeg.clientWidth) throw Error("stale color or canvas after handoff");
        displayed.push(colors[index]);
      }
      return { displayed, retries, acknowledged, error };
    } finally {
      clearInterval(paint);
      track.stop();
      player.reset();
      sender?.close();
    }
  });
  assert.deepEqual(result, { displayed: ["red", "lime", "blue"], retries: [1, 2], acknowledged: [2, 3], error: false });
  console.log("H.264 loopback OK", result);
} finally {
  await browser.close();
}
