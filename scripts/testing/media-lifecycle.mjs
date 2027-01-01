// Seed this isolated stack with media-load first. For the legacy case bind
// the same old static directory to the test app's /app/web (read-only) and
// the viewer's test-results/legacy-web. Check bytes as served by the app.
import { chromium, request } from "playwright";
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULTS } from "./latency/constants.mjs";

const origin = DEFAULTS.baseUrl;
const variant = process.env.LOAD_LIFECYCLE;
assert(["current", "legacy", "broken-relay"].includes(variant));
assert.equal(origin, "http://localhost:3100");
assert(process.env.LOAD_EDGE);
const admin = await request.newContext({ baseURL: origin });
const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ baseURL: origin, viewport: { width:1280, height:816 } });
const page = await context.newPage();
const http = [];
page.on("pageerror", e => http.push(["exception", e.name]));
page.on("requestfailed", r => http.push(["failed", r.resourceType()]));
page.on("response", r => {
  const path = new URL(r.url()).pathname;
  if (path === "/api/workspace/ws-ticket" || path === "/api/auth/me") {
    http.push([path.split("/").pop(), r.status()]);
  } else if (path === "/workspace" || path.startsWith("/assets/") || r.status() >= 400) {
    http.push([r.request().resourceType(), r.status()]);
  }
});
async function login(client, username, password) {
  const r = await client.post("/api/auth/login", { headers:{ origin }, data:{ username,password } });
  assert(r.ok());
  return (await r.json()).user.id;
}
try {
  await login(admin, DEFAULTS.adminUsername, DEFAULTS.adminPassword);
  const uid = await login(context.request, "rb_load_1", DEFAULTS.employeePassword);
  await page.addInitScript(({ edge, broken }) => {
    const s = window.testState = { peers:0, closed:0, ready:0, retries:0, restart:0, jpeg:0, errors:0 };
    window.testTrace = [];
    window.RTCPeerConnection = class extends window.RTCPeerConnection {
      constructor(config) {
        const fail = broken && s.peers === 0;
        super(fail ? { ...config, iceTransportPolicy:"relay",
          iceServers:[{ urls:"turn:127.0.0.1:9?transport=tcp", username:"test", credential:"test" }] } : config);
        this.broken = fail;
        s.peers++;
        this.addEventListener("iceconnectionstatechange", () => window.testTrace.push(this.iceConnectionState));
      }
      addIceCandidate(init) {
        if (!init?.candidate) return super.addIceCandidate(init);
        const parts = init.candidate.split(" ");
        parts[4] = edge;
        return super.addIceCandidate({ ...init, candidate:parts.join(" ") });
      }
      setConfiguration(config) {
        if (!this.broken) super.setConfiguration(config);
      }
      close() {
        if (this.signalingState !== "closed") s.closed++;
        super.close();
      }
    };
    window.WebSocket = class extends window.WebSocket {
      constructor(...args) {
        super(...args);
        window.testSocket = this;
        window.testTrace.push("socket");
        this.addEventListener("open", () => window.testTrace.push("open"));
        this.addEventListener("close", event => window.testTrace.push(event.code));
        this.addEventListener("message", e => {
          if (typeof e.data !== "string") { s.jpeg++; return; }
          const m = JSON.parse(e.data);
          if (/^rtc\.(config|offer|fallback)$/.test(m.type)) window.testTrace.push(m.type);
          if (m.type === "ready") s.ready++;
          if (m.type === "viewport") window.testSize = { width:m.width, height:m.height };
          if (m.type === "error") s.errors++;
        });
      }
      send(data) {
        if (typeof data === "string") {
          const type = JSON.parse(data).type;
          if (/^rtc\.(answer|restart|retry|fallback)$/.test(type)) window.testTrace.push(type);
          if (type === "rtc.retry") s.retries++;
          if (type === "rtc.restart") s.restart++;
        }
        super.send(data);
      }
    };
  }, { edge:process.env.LOAD_EDGE, broken:variant === "broken-relay" });
  async function playing(ready) {
    await page.waitForFunction(ready => {
      const video = document.querySelector(".browser-video");
      return window.testState.ready === ready && video?.videoWidth > 0 &&
        !!document.querySelector('.browser-screen[data-state="playing"][data-transport="webrtc"]');
    }, ready, { timeout:45_000 });
  }
  async function stats(stage) {
    await sleep(2500);
    const r = await admin.get("/api/admin/connections");
    const c = (await r.json()).connections.find(c => c.userId === uid);
    assert(c?.agentReady);
    const { captureOpens, captureCloses } = c.mediaStats ?? {};
    const s = await page.evaluate(() => window.testState);
    console.log(JSON.stringify({ variant, stage, captureOpens, captureCloses, ...s }));
    assert.equal(s.errors, 0);
    assert.equal(s.peers - s.closed, 1);
    return { ...s, captureOpens, captureCloses };
  }
  const send = (...messages) => page.evaluate(messages => {
    for (const msg of messages) window.testSocket.send(JSON.stringify(msg));
  }, messages);
  const script = variant === "legacy" ? page.waitForResponse(r =>
    /^\/assets\/[a-zA-Z0-9._-]+\.js$/.test(new URL(r.url()).pathname)) : null;
  await page.goto("/workspace", { waitUntil:"domcontentloaded" });
  if (script) {
    const response = await script;
    const expected = await readFile("test-results/legacy-web" + new URL(response.url()).pathname);
    assert((await response.body()).equals(expected), "wrong legacy bundle");
  }
  await playing(1);
  const first = await stats("login");
  if (variant === "broken-relay") {
    assert(first.retries > 0 && first.jpeg > 0 && first.closed > 0);
  } else {
    await page.waitForFunction(() => window.testSize);
    const size = await page.evaluate(() => window.testSize);
    const show = { type:"visibility", hidden:false };
    await send(...Array(8).fill(show), ...Array(12).fill({ type:"resize", ...size }));
    const same = await stats("same");
    assert.equal(first.captureOpens, same.captureOpens);
    assert.equal(first.captureCloses, same.captureCloses);
    assert.equal(first.peers, same.peers);
    await send({ type:"visibility", hidden:true });
    await sleep(400);
    await send(show, show);
    const resumed = await stats("resume");
    assert.equal(resumed.peers, first.peers);
    assert.equal(resumed.captureOpens, first.captureOpens + 1);
    await send({ type:"tab.new", url:"http://page.test/chat.html?seq=8190" });
    await page.waitForSelector(".tab.active .tab-title:text-is('rb-workload-chat-1-8190-0')");
    const switched = await stats("tab");
    assert.equal(switched.peers, first.peers);
    await page.locator(".key-capture").focus();
    await page.keyboard.press("a");
    const key = ".tab.active .tab-title:text-is('rb-workload-chat-1-8190-1')";
    await page.waitForSelector(key);
    await page.evaluate(() => window.testSocket.close());
    await playing(2);
    const recovered = await stats("socket-return");
    await page.waitForSelector(key);
    assert.equal(recovered.peers, first.peers + 1);
    await page.locator(".tab.active .tab-close").click();
  }
} catch (error) {
  const state = await page.evaluate(() => ({
    ...window.testState, trace:window.testTrace,
    transport:document.querySelector(".browser-screen")?.dataset.transport,
    phase:document.querySelector(".browser-screen")?.dataset.state,
    workspace:location.pathname === "/workspace",
  })).catch(() => null);
  console.log(JSON.stringify({ variant, stage:"error", state, http }));
  throw error;
} finally {
  await context.close();
  await browser.close();
  await admin.dispose();
}
