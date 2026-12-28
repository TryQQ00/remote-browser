/**
 * Isolated UI test. Build apps/web first. Uses real WebRTC/H.264 in Chromium
 * with a synthetic canvas sender and a mock WS endpoint. No cameras, server
 * accounts or production profiles are used. Mobile coverage is emulation.
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const dist = fileURLToPath(new URL("../../apps/web/dist/", import.meta.url));
const instrument = fileURLToPath(new URL("./latency/latency-instrumentation.js", import.meta.url));
const browser = await chromium.launch({
  headless: true,
  // Both peers are local on an isolated synthetic page. CI hosts may lack mDNS.
  args: ["--force-webrtc-ip-handling-policy=default", "--disable-features=WebRtcHideLocalIpsWithMdns",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
  ...(process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL } : {}),
});

async function exercise({ mobile, rtc }) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 3 : 1,
  });
  page.setDefaultTimeout(15_000);
  const errors = [];
  const controls = [];
  page.on("pageerror", e => errors.push(e.name));
  if (process.env.DEBUG_PLAYER) {
    page.on("pageerror", e => console.warn(e.message.slice(0, 100)));
    page.on("requestfailed", req => console.warn("request failed", new URL(req.url()).pathname));
  }
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/workspace") return route.fulfill({ path: dist + "index.html" });
    if (/^\/assets\/[-\w.]+$/.test(path)) return route.fulfill({ path: dist + path.slice(1) });
    if (path === "/api/auth/me") return route.fulfill({
      json: {
        user: { username: "test", displayName: "UI test", role: "employee", preferences: { quality: "balanced" } },
        csrfToken: "mock",
      },
    });
    if (path === "/api/workspace/ws-ticket") return route.fulfill({ json: { ticket: "mock" } });
    return route.fulfill({ json: { files: [] } });
  });
  await page.addInitScript({ path: instrument });
  if (!rtc) await page.addInitScript(() => { window.RTCPeerConnection = undefined; });
  // Both peer sockets are in this same Chrome process. Route synthetic
  // UDP checks over loopback even if the machine has a VPN interface.
  const loopback = init => {
    const parts = init.candidate.split(" ");
    if (parts[2]?.toLowerCase() !== "udp") return null;
    parts[4] = "127.0.0.1";
    return { ...init, candidate: parts.join(" ") };
  };
  let send;
  await page.exposeFunction("toViewer", value => send(value));
  await page.routeWebSocket("**/ws", ws => {
    send = data => {
      if (data.type === "rtc.candidate") {
        data.candidate = loopback(data.candidate);
        if (!data.candidate) return;
      }
      ws.send(JSON.stringify(data));
    };
    ws.onMessage(async data => {
      const msg = JSON.parse(data);
      if (process.env.DEBUG_PLAYER) console.log(msg.type);
      if (msg.type === "auth") {
        send({ type: "ready" });
        send({ type: "tabs", tabs: [{ id: "test", title: "test", url: "about:blank", active: true }] });
        send({ type: "viewport", width: 1280, height: 720 });
        if (rtc) await page.evaluate(() => { window.sender = new RTCPeerConnection(); });
        send({ type: "rtc.config", iceServers: [], fallback: true, relayOnly: false });
        if (rtc) await page.evaluate(async () => {
          const canvas = document.createElement("canvas");
          canvas.width = 640;
          canvas.height = 360;
          const ctx = canvas.getContext("2d");
          let i = 0;
          setInterval(() => {
            ctx.fillStyle = "#1e3a8a";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(i++ % 128, 10, 4, 4);
          }, 50);
          const sender = window.sender;
          const stream = canvas.captureStream(20);
          const tx = sender.addTransceiver(stream.getVideoTracks()[0], { direction: "sendonly", streams: [stream] });
          window.resumeTrack = () => tx.sender.replaceTrack(stream.getVideoTracks()[0]);
          const codecs = RTCRtpSender.getCapabilities("video").codecs.filter(c => c.mimeType === "video/H264");
          if (!codecs.length) throw new Error("H.264 unavailable. Run with CHROME_CHANNEL=chrome.");
          tx.setCodecPreferences(codecs);
          sender.onicecandidate = ({ candidate }) => {
            if (candidate) void window.toViewer({ type: "rtc.candidate", candidate: candidate.toJSON() });
          };
          const offer = await sender.createOffer();
          await sender.setLocalDescription(offer);
          await window.toViewer({ type: "rtc.offer", sdp: offer.sdp });
        });
      } else if (msg.type === "rtc.restart" && rtc) {
        await page.evaluate(async () => {
          const offer = await window.sender.createOffer({ iceRestart: true });
          await window.sender.setLocalDescription(offer);
          await window.toViewer({ type: "rtc.offer", sdp: offer.sdp });
          await window.resumeTrack();
          window.restarts = (window.restarts || 0) + 1;
        });
      } else if (msg.type === "rtc.answer") {
        await page.evaluate(sdp => window.sender.setRemoteDescription({ type: "answer", sdp }), msg.sdp);
      } else if (msg.type === "rtc.candidate") {
        const local = loopback(msg.candidate);
        if (local) await page.evaluate(candidate => window.sender.addIceCandidate(candidate), local);
      } else if (msg.type === "rtc.fallback") {
        if (rtc) throw new Error("Unexpected fallback: " + msg.reason);
        const jpeg = await page.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = 640;
          canvas.height = 360;
          return canvas.toDataURL("image/jpeg").split(",")[1];
        });
        ws.send(Buffer.concat([Buffer.from([1]), Buffer.from(jpeg, "base64")]));
      } else if (["touch", "mouse", "insertText", "stream", "key"].includes(msg.type)) controls.push(msg);
    });
  });
  await page.goto("http://localhost/workspace");
  const target = page.locator(`.browser-screen[data-state=playing][data-transport=${rtc ? "webrtc" : "websocket"}]`);
  await target.waitFor().catch(async error => {
    console.error(await page.evaluate(async () => ({
      overlay: document.querySelector(".overlay-text")?.textContent,
      state: document.querySelector(".browser-screen")?.dataset.state,
      sent: window.__rbLatency?.getRecording().sends.map(s => s.type),
      ice: window.sender?.iceConnectionState,
      sender: window.sender && [...(await window.sender.getStats()).values()].filter(v => v.type.includes("candidate")).map(v => ({
        kind: v.type, protocol: v.protocol, state: v.state, sent: v.requestsSent, received: v.requestsReceived, local: v.address === "127.0.0.1",
      })),
    })));
    throw error;
  });
  if (rtc) {
    await page.waitForFunction(() => window.__rbLatency.snapshot().initialSeen);
    const media = await page.evaluate(() => window.__rbLatency.mediaSample());
    assert.equal(media.codec, "video/H264");
    assert.equal(media.width, 640);
    assert.ok(media.framesDecoded > 0);
    assert.equal(await page.evaluate(() => window.__rbLatency.snapshot().frames), 0);
    if (!mobile && process.env.TEST_ICE_RESTART === "1") {
      await page.evaluate(() => window.sender.getSenders()[0].replaceTrack(null));
      await page.waitForFunction(() => window.restarts === 1);
      await target.waitFor();
      const restored = await page.evaluate(() => window.__rbLatency.mediaSample());
      assert.equal(restored.codec, "video/H264");
      assert.ok(restored.framesDecoded > media.framesDecoded);
      assert.equal(await page.evaluate(() => window.__rbLatency.snapshot().frames), 0);
      console.log("PASS loopback video interruption and ICE restart");
    }
  }
  if (mobile) await target.tap();
  else await target.click();
  const down = controls.find(msg => msg.action === (mobile ? "start" : "down"));
  assert.ok(down && Math.abs(down.x - 640) <= 3 && Math.abs(down.y - 360) <= 3, "center mapping");
  if (mobile) {
    send({ type: "focusState", tabId: "test", focusId: "abc", kind: "contenteditable", multiline: true, editable: true, revision: 1 });
    await page.getByRole("button", { name: "Открыть клавиатуру" }).tap();
    await page.locator(".key-capture").evaluate(field => {
      if (document.activeElement !== field) throw new Error("Input proxy lost focus");
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      field.value = "Привет🙂";
      field.dispatchEvent(new CompositionEvent("compositionend", { data: field.value, bubbles: true }));
      field.dispatchEvent(new InputEvent("input", { inputType: "insertCompositionText", bubbles: true }));
    });
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    assert.equal(controls.filter(m => m.type === "insertText" && m.text === "Привет🙂").length, 1);
    for (const key of ["Backspace", "Enter"]) assert.ok(controls.some(m => m.key === key && m.action === "down"), key);
  }
  await page.getByRole("button", { name: "Дополнительные действия" }).click();
  assert.equal(await page.getByText("Диагностика потока").count(), 0);
  await page.locator("#quality-select").selectOption("high");
  assert.ok(controls.some(m => m.type === "stream" && m.quality === "high"));
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await page.waitForURL("**/login");
  assert.deepEqual(errors, []);
  console.log(`PASS ${rtc ? "WebRTC H.264" : "JPEG fallback"} ${mobile ? "mobile emulation + IME" : "desktop"}`);
  await page.close();
}

try {
  await exercise({ mobile: true, rtc: false });
  await exercise({ mobile: false, rtc: true });
  await exercise({ mobile: true, rtc: true });
} finally {
  await browser.close();
}
