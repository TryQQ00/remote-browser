#!/usr/bin/env node
/**
 * Isolated E2E stack only. Create the ordinary E2E admin first (see
 * run-e2e.sh). The first run creates rb_load_1..3 as needed via the app API.
 * Run successive tests against the same isolated profiles, one run at a time.
 *
 * E2E_BROWSER_CHANNEL=chrome LOAD_USERS=3 LOAD_PHASE_SECONDS=20 \
 *   LOAD_DURATION_SECONDS=3600 LOAD_OUT=test-results/soak node scripts/testing/media-load.mjs
 * LOAD_EXPECT=websocket measures JPEG. LOAD_FORCE_FALLBACK=1 additionally
 * disables WebRTC in the receiver. LOAD_ICE=relay forces the client to TURN.
 * LOAD_DEVICE=fullhd|desktop|retina|phone changes receiver geometry only.
 * LOAD_SCREENSHOTS=1 captures fixture content only. No raw socket logs,
 * Playwright traces, storage state, URLs, credentials or page titles are saved.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, request } from "playwright";
import { DEFAULTS, PALETTE, PAGE_TITLES } from "./latency/constants.mjs";
import { checkGeometry } from "./check-geometry.mjs";

const env = process.env;
const base = env.E2E_BASE_URL ?? DEFAULTS.baseUrl;
const out = env.LOAD_OUT || path.join("test-results", "media-" + Date.now());
const count = Number(env.LOAD_USERS ?? 3);
const phaseMs = Number(env.LOAD_PHASE_SECONDS ?? 20) * 1000;
const durationMs = Number(env.LOAD_DURATION_SECONDS ?? 0) * 1000;
const device = env.LOAD_DEVICE || "desktop";
const quality = env.LOAD_QUALITY || "balanced";
const forceFallback = env.LOAD_FORCE_FALLBACK === "1";
const transport = env.LOAD_EXPECT || (forceFallback ? "websocket" : "webrtc");
const rtc = transport === "webrtc";
const ice = env.LOAD_ICE || "any";
const channel = env.E2E_BROWSER_CHANNEL || env.CHROME_CHANNEL;
const screenshots = env.LOAD_SCREENSHOTS === "1";
const outage = env.LOAD_OUTAGE;
const probeGap = Number(env.LOAD_PROBE_MS ?? DEFAULTS.probeIntervalMs);
const modes = ["read", "typing", "scroll", "reply", "animated", "mixed"];
const phases = (env.LOAD_PHASES || modes.join(",")).split(",").map(s => s.trim());
const screens = {
  desktop: { viewport: DEFAULTS.viewport },
  fullhd: { viewport: { width: 1920, height: 1080 } },
  retina: { viewport: DEFAULTS.viewport, deviceScaleFactor: 2 },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
};
const rows = [];
const workers = [];
const markerColors = [PALETTE[0].rgb, PALETTE[1].rgb, PALETTE[3].rgb];
const instrumentation = readFileSync(new URL("./latency/latency-instrumentation.js", import.meta.url), "utf8");
const timestamp = () => new Date().toISOString();
const round = x => Number.isFinite(x) ? +x.toFixed(3) : null;
const safeError = code => Object.assign(new Error(code), { safeCode: code });
function check(condition, code) { if (!condition) throw safeError(code); }
function emit(event, data = {}) {
  const line = JSON.stringify({ at: timestamp(), event, ...data });
  appendFileSync(path.join(out, "events.jsonl"), line + "\n");
  console.log(line);
}
function distribution(values) {
  const xs = values.filter(Number.isFinite).sort((a, b) => a - b);
  const p = frac => {
    if (!xs.length) return null;
    const i = (xs.length - 1) * frac;
    return round(xs[Math.floor(i)] + (i % 1) * (xs[Math.ceil(i)] - xs[Math.floor(i)]));
  };
  return {
    n: xs.length, p50: p(.5), p95: p(.95), p99: p(.99),
    mean: round(xs.reduce((a,b) => a + b, 0) / xs.length), max: xs.at(-1) ?? null,
  };
}

function validate() {
  check(/^http:\/\/(localhost|127\.0\.0\.1):\d{1,5}$/.test(base), "loopback_e2e_origin_required");
  check([1, 2, 3].includes(count), "invalid_user_count");
  check(Object.hasOwn(screens, device) && ["low", "balanced", "high"].includes(quality), "invalid_screen_or_quality");
  check(phases.every(p => [...modes, "static"].includes(p)), "invalid_phase");
  check([phaseMs, durationMs, probeGap].every(Number.isFinite) && phaseMs >= 1000 &&
    phaseMs <= 3600000 && durationMs >= 0 && probeGap >= 50, "invalid_duration");
  check(["webrtc", "websocket"].includes(transport) && (!forceFallback || !rtc), "invalid_transport");
  check(["direct", "relay", "any"].includes(ice) && (rtc || ice === "any"), "invalid_ice");
  if (outage) check(env.LOAD_EDGE && rtc && count === 1 && ["restart", "fallback"].includes(outage),
    "isolated_receiver_required");
}

async function api(client, method, route, data, csrf) {
  const result = await client.fetch("/api/" + route, {
    method, maxRedirects: 0, data, headers: { origin: base, ...(csrf && { "x-csrf-token": csrf }) },
  });
  const status = result.status();
  try {
    if (status === 401 && route === "auth/login") return null;
    check(result.ok(), route + "_http_" + status);
    return status === 204 ? null : await result.json();
  } finally {
    await result.dispose();
  }
}

async function login(client, username, temp, final, fresh = false) {
  const attempt = password => api(client, "POST", "auth/login", { username, password });
  let current = fresh ? temp : final;
  let auth = await attempt(current);
  if (!auth && !fresh) {
    current = temp;
    auth = await attempt(current);
  }
  check(auth, "e2e_login_rejected");
  if (auth.user.mustChangePassword) {
    await api(client, "POST", "auth/change-password", { currentPassword: current, newPassword: final }, auth.csrfToken);
  }
  return auth;
}

// Install after the existing player instrumentation. Keep only the test site's
// numeric counters, never arbitrary tab content, ICE addresses or SDP.
function observe() {
  const state = window.__rbLoad = {
    ready: 0, jpeg: 0, fallback: 0, configured: 0, restarts: 0, current: "", progress: 0, viewport: null,
  };
  window.WebSocket = class extends window.WebSocket {
    send(payload) {
      if (typeof payload === "string" && payload.includes('"rtc.restart"') &&
          JSON.parse(payload).type === "rtc.restart") state.restarts++;
      super.send(payload);
    }

    constructor(...args) {
      super(...args);
      this.addEventListener("message", event => {
        if (typeof event.data !== "string") { state.jpeg++; return; }
        const msg = JSON.parse(event.data);
        if (msg.type === "ready") { state.ready++; state.current = ""; }
        if (msg.type === "rtc.config") state.configured++;
        if (msg.type === "rtc.fallback") state.fallback++;
        if (msg.type === "viewport") state.viewport = { width: msg.width, height: msg.height };
        if (msg.type !== "tabs") return;
        const tab = msg.tabs.find(t => t.active);
        state.current = "";
        state.progress = 0;
        if (!tab?.url?.startsWith("http://page.test/")) return;
        const match = /^(rb-workload-(?:read|typing|scroll|reply)-[123]-\d+)-(\d+)$/.exec(tab.title);
        if (match) { state.current = match[1]; state.progress = Number(match[2]); }
        if (/^rb-latency-(?:anim|static)$/.test(tab.title)) state.current = tab.title;
      });
    }
  };
  state.marker = rgb => {
    const rtc = document.querySelector(".browser-screen")?.dataset.transport === "webrtc";
    const source = document.querySelector(rtc ? "video.browser-video" : "canvas.browser-canvas");
    const w = rtc ? source?.videoWidth : source?.width;
    const h = rtc ? source?.videoHeight : source?.height;
    if (!w || !h || (rtc && source.readyState < 2)) return false;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(source, Math.floor(w * .04), Math.floor(h * .03), 1, 1, 0, 0, 1, 1);
    const pixel = ctx.getImageData(0, 0, 1, 1).data;
    return rgb.every((value, i) => Math.abs(pixel[i] - value) < 55);
  };
}

async function createWorker(browser, admin, adminCsrf, users, id) {
  const username = "rb_load_" + id;
  const existing = users.find(user => user.username === username);
  check(!existing || (existing.role === "employee" && !existing.connected && !existing.disabled),
    "test_employee_not_available");
  const temp = env.E2E_EMPLOYEE_TEMP_PASSWORD || DEFAULTS.employeeTempPassword;
  const final = env.E2E_EMPLOYEE_PASSWORD || DEFAULTS.employeePassword;
  if (!existing) await api(admin, "POST", "admin/users", {
    username, displayName: "Media Load " + id, role: "employee", password: temp,
  }, adminCsrf);
  const context = await browser.newContext({ baseURL: base, ...screens[device] });
  const auth = await login(context.request, username, temp, final, !existing);
  const worker = { id, context, csrf: auth.csrfToken, uid: auth.user.id, marker: markerColors[id - 1] };
  workers.push(worker);
  await api(context.request, "PUT", "workspace/preferences", { quality }, worker.csrf);
  const override = forceFallback ? "window.RTCPeerConnection = undefined;"
    : ice === "relay" ? `window.RTCPeerConnection = class extends window.RTCPeerConnection {
        constructor(config) { super({...config, iceTransportPolicy: 'relay'}); }
        setConfiguration(config) { super.setConfiguration({...config, iceTransportPolicy: 'relay'}); }
      };` : "";
  // In an isolated netem viewer both peers are on the same E2E bridge.
  // Change only the announced destination, never the auth or ICE credentials.
  const inside = env.LOAD_EDGE && rtc && ice !== "relay" ? `
    window.RTCPeerConnection = class extends window.RTCPeerConnection {
      addIceCandidate(init) {
        if (!init?.candidate) return super.addIceCandidate(init);
        const parts = init.candidate.split(" ");
        parts[4] = ${JSON.stringify(env.LOAD_EDGE)};
        return super.addIceCandidate({...init, candidate: parts.join(" ")});
      }
    };` : "";
  await context.addInitScript({ content: override + inside + "\n" + instrumentation + "\n(" + observe.toString() + ")();" });
  const page = worker.page = await context.newPage();
  page.setDefaultTimeout(20_000);
  worker.exceptions = 0;
  page.on("pageerror", () => { worker.exceptions++; });
  if (env.LOAD_DEBUG === "1") {
    page.on("websocket", ws => {
      for (const dir of ["framereceived","framesent"]) ws.on(dir, ({payload}) => {
        if(typeof payload !== "string") return;
        const { type, reason, code } = JSON.parse(payload);
        if (type?.startsWith("rtc.") && type !== "rtc.network" || type === "error") emit("signal",{dir,type,reason,code});
      });
    });
    page.on("pageerror", e => emit("script_error", { name: e.name }));
  }
  await page.goto("/workspace", { waitUntil: "domcontentloaded" });
  await online(worker);
  emit("online", { worker: id });
}

async function online(worker, previousReady = 0) {
  const { page } = worker;
  await page.waitForFunction(({ previousReady, transport }) => {
    const screen = document.querySelector(".browser-screen")?.dataset;
    return window.__rbLoad.ready > previousReady && screen?.state === "playing" &&
      screen.transport === transport && document.querySelector(".conn-pill.connected") !== null;
  }, { previousReady, transport }, { timeout: 60_000, polling: 50 });
  // The first presentation and the first populated inbound-rtp report
  // need not be delivered in the same task. Count the wait as reconnect time.
  if (rtc) await page.waitForFunction(async () => {
    const r = await window.__rbLatency.mediaSample();
    return r.framesDecoded > 0 && r.codec === "video/H264";
  }, null, { timeout: 5_000, polling: 50 });
  const sample = await page.evaluate(() => window.__rbLatency.mediaSample());
  if (env.LOAD_DEBUG === "1") emit("path", { local: sample.localType, remote: sample.remoteType,
    protocol: sample.relayProtocol, policy: sample.icePolicy });
  checkMedia(sample);
}

function checkMedia(sample) {
  check(sample.transport === transport, "unexpected_transport");
  if (!rtc) return;
  check(sample.codec === "video/H264" && sample.framesDecoded > 0, "missing_h264_decode");
  if (ice !== "any") {
    const relay = sample.localType === "relay" || sample.remoteType === "relay" ||
      ["udp", "tcp", "tls"].includes(sample.relayProtocol);
    if (ice === "relay") check(sample.icePolicy === "relay", "relay_policy_missing");
    check(sample.localType && sample.remoteType && relay === (ice === "relay"), "unexpected_ice_path");
  }
}

async function verifyConnections(admin) {
  const { connections } = await api(admin, "GET", "admin/connections");
  const ids = workers.map(w => {
    const connection = connections.find(c => c.userId === w.uid);
    check(connection?.agentReady && /^slot-\d+$/.test(connection.slotId), "missing_test_bridge");
    check(!w.slot || w.slot === connection.slotId, "workspace_changed");
    w.slot = connection.slotId;
    return w.slot;
  });
  check(new Set(ids).size === count, "slot_collision");
}

async function verifyFixture(w) {
  await w.page.waitForFunction(({ title, color }) =>
    window.__rbLoad.current === title && window.__rbLoad.marker(color),
    { title: w.title, color: w.marker }, { polling: 75 });
}

async function capture(w, browser) {
  await verifyFixture(w);
  const { page } = w;
  const viewport = await page.evaluate(() => window.__rbLoad.viewport);
  const name = [transport, quality, device].join("-");
  const png = await page.locator(".browser-screen").screenshot({ scale: "device" });
  const decoded = await page.evaluate(({ color, title }) => {
    if (window.__rbLoad.current !== title || !window.__rbLoad.marker(color)) return null;
    const rtc = document.querySelector(".browser-screen").dataset.transport === "webrtc";
    const source = document.querySelector(rtc ? "video.browser-video" : "canvas.browser-canvas");
    const canvas = document.createElement("canvas");
    canvas.width = rtc ? source.videoWidth : source.width;
    canvas.height = rtc ? source.videoHeight : source.height;
    canvas.getContext("2d").drawImage(source, 0, 0);
    return canvas.toDataURL("image/png").split(",")[1];
  }, { color: w.marker, title: w.title });
  check(decoded, "fixture_changed_during_screenshot");
  writeFileSync(path.join(out, name + "-display.png"), png);
  writeFileSync(path.join(out, name + "-decoded.png"), Buffer.from(decoded, "base64"));
  if (viewport) {
    // Same HTML and logical viewport on local Chrome. OS/font differences
    // mean this is a reference render, not a remote CDP screenshot.
    const ref = await browser.newPage({ viewport, deviceScaleFactor: 1 });
    await ref.goto(new URL("./test-site/workload.html?mode=read&worker=1", import.meta.url).href);
    await ref.screenshot({ path: path.join(out, name + "-reference-local.png") });
    await ref.close();
  }
  emit("fixture_screenshots", { device, viewport, localReference: !!viewport });
}

async function navigate(w, mode, seq, browser) {
  const { page, id } = w;
  w.mode = mode;
  w.probe = mode === "animated" || mode === "static";
  const title = w.title = w.probe ? PAGE_TITLES[mode] : ["rb-workload", mode, id, seq].join("-");
  const fixture = w.probe ? "latency.html?anim=" + (mode === "animated" ? 1 : 0)
    : "workload.html?mode=" + mode;
  const url = "http://page.test/" + fixture + "&worker=" + id + "&seq=" + seq;
  const address = page.locator('input[aria-label="Адрес сайта"]');
  await address.click();
  await address.fill(url);
  await sleep(120);
  await page.evaluate(() => {
    window.__rbLatency.resetScenario();
    window.__rbLoad.current = "";
  });
  await address.press("Enter");
  await page.waitForFunction(title => window.__rbLoad?.current === title, title, { polling: 50 });
  if (w.probe) {
    await page.locator(".key-capture").focus();
    if (device !== "phone") await page.keyboard.press("r");
    await page.waitForFunction(() => window.__rbLatency.snapshot().initialSeen, null, { polling: 50 });
    return;
  }
  await verifyFixture(w);
  if (screenshots && mode === "read" && id === 1 && !w.captured) {
    await sleep(750);
    await capture(w, browser);
    w.captured = true;
  }
  if (mode === "typing" || mode === "scroll") {
    const point = await page.evaluate(yRatio => {
      const area = document.querySelector(".browser-screen").getBoundingClientRect();
      const { width, height } = window.__rbLoad.viewport;
      const scale = Math.min(area.width / width, area.height / height);
      return { x: area.x + area.width / 2, y: area.y + area.height / 2 + (yRatio - .5) * height * scale };
    }, mode === "typing" ? .28 : .55);
    if (mode === "scroll") await page.mouse.move(point.x, point.y);
    else {
      if (device === "phone") {
        await page.touchscreen.tap(point.x, point.y);
        await sleep(350);
        if (!await page.locator(".key-capture").evaluate(el => el === document.activeElement)) {
          await page.locator(".keyboard-toggle").tap();
        }
      } else {
        await page.mouse.click(point.x, point.y);
      }
      await page.locator(".key-capture").focus();
    }
  }
}

async function workload(w, deadline) {
  const { page, mode } = w;
  const probe = w.probe && device !== "phone";
  const alphabet = "test note number " + w.id + " ";
  let actions = 0;
  if (!probe && mode !== "typing" && mode !== "scroll") {
    await sleep(Math.max(0, deadline - Date.now()));
    return actions;
  }
  while (Date.now() < deadline) {
    const start = Date.now();
    let interval;
    if (probe) {
      const entry = PALETTE[(actions + (w.id - 1) * 2) % PALETTE.length];
      const id = await page.evaluate(({ key, rgb }) => window.__rbLatency.armProbe(key, rgb), entry);
      await page.keyboard.press(entry.key);
      try {
        await page.waitForFunction(id => window.__rbLatency.getProbe(id)?.done, id, {
          polling: 20, timeout: 4_000,
        });
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
        await page.evaluate(id => window.__rbLatency.failProbe(id, "timeout"), id);
      }
      interval = probeGap;
    } else if (mode === "typing") {
      const key = alphabet[actions % alphabet.length];
      await page.keyboard.press(key === " " ? "Space" : key);
      interval = 140;
    } else {
      await page.mouse.wheel(0, (Math.floor(actions / 25) % 2 ? -1 : 1) * 110);
      interval = 65;
    }
    actions++;
    await sleep(Math.max(0, Math.min(start + interval, deadline) - Date.now()));
  }
  return actions;
}

async function measure(w, phase, seq, deadline) {
  const { page, id, mode } = w;
  const before = await page.evaluate(() => window.__rbLatency.mediaSample());
  checkMedia(before);
  const started = timestamp();
  const actions = await workload(w, deadline);
  const data = await page.evaluate(async before => {
    const api = window.__rbLatency;
    const after = await api.mediaSample();
    const rec = api.getRecording();
    const inside = item => item.t >= before.t && item.t <= after.t;
    const draws = rec.draws.filter(inside);
    const frames = rec.frames.filter(inside);
    const buffered = rec.bufferedSamples.filter(inside);
    const max = list => list.reduce((max, value) => Math.max(max, value), 0);
    const load = window.__rbLoad;
    return {
      after, nDraws: draws.length, jpegCount: frames.length,
      jpegBytes: frames.reduce((sum, frame) => sum + frame.bytes, 0),
      width: draws.at(-1)?.width ?? document.querySelector(".browser-canvas")?.width,
      height: draws.at(-1)?.height ?? document.querySelector(".browser-canvas")?.height,
      maxDrawGap: max([...draws, after].map((x, i) => x.t - (draws[i-1]?.t ?? before.t))),
      buffered: max(buffered.map(s => s.amount)),
      inputMs: rec.probes.filter(p => p.done).map(p => p.drawAt - p.sendAt),
      failures: rec.probes.filter(p => !p.done).length,
      errors: rec.errors.length, jpegTotal: load.jpeg, fallback: load.fallback, configured: load.configured,
      progress: load.progress, ready: load.ready, viewport: load.viewport,
    };
  }, before);
  const after = data.after;
  checkMedia(after);
  if (!w.probe) await verifyFixture(w);
  if (mode === "typing" || mode === "scroll" || mode === "reply") {
    // Tab metadata is polled by Browser Agent every second. Exclude this
    // post-measurement wait from active FPS and throughput.
    await page.waitForFunction(({ target, title }) => {
      const state = window.__rbLoad;
      return state.current === title && state.progress >= target;
    }, { target: mode === "typing" ? actions : 1, title: w.title }, { timeout: 4_000 })
      .catch(() => undefined);
    data.progress = await page.evaluate(() => window.__rbLoad.progress);
  }
  const elapsed = after.t - before.t;
  const delta = prop => Number.isFinite(after[prop]) && Number.isFinite(before[prop])
    ? after[prop] - before[prop] : null;
  const received = rtc ? delta("framesReceived") : data.jpegCount;
  const bytes = rtc ? delta("bytesReceived") : data.jpegBytes;
  const perFrame = (duration, count) => delta(count) && delta(duration) !== null
    ? round(delta(duration) * 1000 / delta(count)) : null;
  const row = {
    started, seq, phase, mode, worker: id, slot: w.slot, transport, quality, device,
    elapsedMs: round(elapsed), codec: after.codec || "JPEG",
    logical: data.viewport, width: rtc ? after.width : data.width, height: rtc ? after.height : data.height,
    localIce: after.localType, remoteIce: after.remoteType, relayProtocol: after.relayProtocol, icePolicy: after.icePolicy,
    rttMs: round(after.roundTripTime * 1000), jitterMs: round(after.jitter * 1000),
    playoutExtension: after.immediatePlayout,
    jitterBufferMs: perFrame("jitterBufferDelay", "jitterBufferEmittedCount"),
    decodeMs: perFrame("totalDecodeTime", "framesDecoded"),
    lostPackets: delta("packetsLost"), dropped: delta("framesDropped"), freezes: delta("freezeCount"),
    bufferedMaxBytes: data.buffered, maxDrawGapMs: round(data.maxDrawGap),
    received, drawn: data.nDraws, bytes, jpegFrames: data.jpegCount, jpegTotal: data.jpegTotal,
    fallbacks: data.fallback, readyCount: data.ready, exceptions: w.exceptions, instrumentationErrors: data.errors,
    deliveredFps: received === null ? null : round(received * 1000 / elapsed),
    fps: round(data.nDraws * 1000 / elapsed),
    mbit: bytes === null ? null : round(bytes * .008 / elapsed),
    actions, progress: data.progress, probeFailures: data.failures,
    inputToDisplayMs: distribution(data.inputMs),
  };
  rows.push({ ...row, probes: data.inputMs });
  emit("sample", { ...row, probes: data.inputMs.map(round) });
  check(!rtc || (!data.jpegTotal && !data.fallback), "unexpected_jpeg_or_fallback");
  check(!forceFallback || (data.configured && data.jpegTotal), "fallback_not_exercised");
  check(!rtc || (bytes !== null && bytes >= 0 && received >= 0), "rtc_counter_reset");
}

function summarize(selected) {
  const samples = prop => distribution(selected.map(row => row[prop]));
  const total = prop => selected.reduce((sum, row) => sum + (row[prop] ?? 0), 0);
  return {
    samples: selected.length,
    inputToDisplayMs: distribution(selected.flatMap(r => r.probes)),
    probeFailures: total("probeFailures"),
    fps: samples("fps"), deliveredFps: samples("deliveredFps"), mbit: samples("mbit"),
    rttMs: samples("rttMs"), jitterMs: samples("jitterMs"),
    jpegFrames: total("jpegFrames"), dropped: total("dropped"), freezes: total("freezes"),
    lostPackets: total("lostPackets"), bufferedMaxBytes: samples("bufferedMaxBytes").max,
    maxDrawGapMs: samples("maxDrawGapMs").max,
    inputMismatches: selected.filter(r => r.mode === "typing" && r.progress !== r.actions).length,
    inactive: selected.filter(r => (["typing","scroll","reply","animated"].includes(r.mode) && !r.drawn)
      || (["scroll","reply"].includes(r.mode) && !r.progress)).length,
  };
}

async function reconnect(w) {
  const { page } = w;
  const previous = await page.evaluate(() => window.__rbLoad.ready);
  await page.getByRole("button", { name: "Дополнительные действия" }).click();
  const button = page.getByRole("menuitem", { name: "Переподключиться" });
  await button.waitFor();
  const start = performance.now();
  await button.click();
  await online(w, previous);
  w.reconnectMs = round(performance.now() - start);
  if (!w.probe) await verifyFixture(w);
  else await page.waitForFunction(title => window.__rbLoad.current === title, w.title);
  check(!rtc || await page.evaluate(() => window.__rbLoad.jpeg === 0), "jpeg_after_reconnect");
  emit("reconnect", { worker: w.id, slot: w.slot, reconnectMs: w.reconnectMs });
}

// run-netem.sh drops only the test app's UDP replies to this receiver.
// Check the original tab and the same control socket after real packet loss.
async function checkOutage(w, admin) {
  const { page } = w;
  const before = await page.evaluate(() => window.__rbLoad.ready);
  const start = Date.now();
  emit("outage_ready", { outage });
  await page.waitForFunction(() => window.__rbLoad.restarts, null, { timeout: 14_000 });
  const restartMs = Date.now() - start;
  const expected = outage === "restart" ? "webrtc" : "websocket";
  await page.waitForFunction(expected => {
    const screen = document.querySelector(".browser-screen").dataset;
    return screen.state === "playing" && screen.transport === expected;
  }, expected, { timeout: 20_000 });
  const restoredMs = Date.now() - start;
  const sample = await page.evaluate(() => window.__rbLatency.mediaSample());
  await sleep(2200);
  await verifyFixture(w);
  await verifyConnections(admin);
  const state = await page.evaluate(async () => {
    const { ready, restarts, jpeg, fallback } = window.__rbLoad;
    return { ready, restarts, jpeg, fallback, current: await window.__rbLatency.mediaSample() };
  });
  const { restarts } = state;
  check(state.ready === before && restarts === 1 && state.current.transport === expected, "outage_session_changed");
  if (outage === "restart") {
    checkMedia(state.current);
    check(!state.jpeg && !state.fallback && state.current.framesDecoded > sample.framesDecoded, "restart_failed");
  } else check(state.jpeg > 0 && state.fallback, "no_jpeg_after_timeout");
  emit("outage_recovered", { outage, restartMs, restoredMs, restarts, jpeg: state.jpeg });
}

async function main() {
  validate();
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "events.jsonl"), "");
  const settings = { users: count, transport, forceFallback, ice, quality, device, phases,
    phaseMs, durationMs, probeGap, screenshots, mobileEmulation: device === "phone" };
  emit("start", settings);
  let browser, admin, adminCsrf, start, end, failed;
  let stage = "bootstrap";
  try {
    admin = await request.newContext({ baseURL: base });
    const auth = await login(admin, env.E2E_ADMIN_USERNAME || DEFAULTS.adminUsername,
      env.E2E_ADMIN_TEMP_PASSWORD || DEFAULTS.adminTempPassword, env.E2E_ADMIN_PASSWORD || DEFAULTS.adminPassword);
    check(auth.user.role === "admin", "e2e_admin_required");
    adminCsrf = auth.csrfToken;
    const { users } = await api(admin, "GET", "admin/users");
    browser = await chromium.launch({ channel, headless: true });
    for (let id = 1; id <= count; id++) {
      stage = "login_and_stream_" + id;
      await createWorker(browser, admin, adminCsrf, users, id);
    }
    await verifyConnections(admin);
    let seq = 0;
    do {
      const phase = phases[seq % phases.length];
      const cycle = Math.floor(seq / phases.length);
      seq++;
      stage = "navigate_" + phase;
      emit("prepare", { phase, seq });
      await Promise.all(workers.map(w => {
        const mode = phase === "mixed" ? ["typing", "scroll", "reply"][(cycle + w.id - 1) % 3] : phase;
        return navigate(w, mode, seq, browser);
      }));
      await verifyConnections(admin);
      stage = "measure_" + phase;
      const now = Date.now();
      start ??= now;
      emit("phase", { phase, seq, elapsedMs: now - start });
      await Promise.all(workers.map(w => measure(w, phase, seq, now + phaseMs)));
      end = Date.now();
    } while (durationMs ? end - start < durationMs : seq < phases.length);
    if (outage) {
      stage = "outage";
      await checkOutage(workers[0], admin);
    }
    stage = "reconnect";
    if (env.LOAD_RECONNECT !== "0") {
      await Promise.all(workers.map(reconnect));
      await verifyConnections(admin);
    }
    if (env.LOAD_GEOMETRY === "1") {
      stage = "geometry";
      await checkGeometry(workers[0].page, transport, device === "phone", emit);
      await verifyConnections(admin);
      checkMedia(await workers[0].page.evaluate(() => window.__rbLatency.mediaSample()));
    }
    const totals = summarize(rows);
    check(!totals.probeFailures && !totals.inputMismatches && !totals.inactive, "workload_incomplete");
    check(rows.every(r => !r.instrumentationErrors && !r.exceptions), "client_errors");
  } catch (error) {
    failed = { stage, reason: error.safeCode || (error.name === "TimeoutError" ? "timeout" : "test_failed") };
    emit("failure", failed);
    if (env.LOAD_DEBUG === "1") {
      // Only numeric state and whitelisted fixture flags. Never log the
      // Playwright exception message, URLs, session identifiers or SDP.
      for (const w of workers) {
        const debug = await w.page?.evaluate(() => {
          const s = window.__rbLoad;
          if (!s) return null;
          const video = document.querySelector(".browser-video");
          const active = document.querySelector(".tab.active .tab-title")?.textContent;
          return {
            viewport: s.viewport, size: [video?.videoWidth, video?.videoHeight],
            red: s.marker([230,25,75]), green: s.marker([60,180,75]),
            popup: active === "geo-popup", upload: active === "geo-uploaded",
            read: !!s.current?.startsWith("rb-workload-read-"),
            initial: window.__rbLatency?.snapshot().initialSeen,
            jpeg: s.jpeg, fallbacks: s.fallback, restarts: s.restarts, ready: s.ready,
          };
        }).catch(() => null);
        if (debug) emit("fixture_state", { worker: w.id, ...debug });
      }
    }
  } finally {
    await Promise.all(workers.map(async w => {
      await api(w.context.request, "POST", "auth/logout", undefined, w.csrf).catch(() => {
        failed ??= { stage: "cleanup", reason: "employee_logout_failed" };
      });
      await w.context.close().catch(() => {});
    }));
    if (adminCsrf) await api(admin, "POST", "auth/logout", undefined, adminCsrf).catch(() => {});
    await admin?.dispose().catch(() => {});
    await browser?.close().catch(() => {});
    const report = {
      settings, status: failed ? "failed" : "ok", failed, started: start && new Date(start).toISOString(),
      finished: timestamp(), workloadWallMs: start ? (end || Date.now()) - start : 0,
      notes: [
        "Input latency starts at client keydown WS send and ends at the first matching decoded presentation callback or JPEG canvas draw.",
        "FPS counts displayed frames. Delivered FPS and bitrate count inbound video payload, excluding transport overhead. Static scenes can be idle.",
        "Percentiles use linear interpolation. FPS and bitrate samples are per worker per phase. Mixed mode rotates roles. Phase setup is excluded from FPS.",
        "Phone mode is Chromium touch emulation. Character probes use desktop keydown and are disabled for the phone.",
      ],
      reconnectMs: distribution(workers.map(w => w.reconnectMs)),
      total: summarize(rows),
      byPhase: Object.fromEntries([...new Set(rows.map(r => r.phase))].map(phase =>
        [phase, summarize(rows.filter(row => row.phase === phase))])),
    };
    writeFileSync(path.join(out, "summary.json"), JSON.stringify(report, null, 2) + "\n");
    emit("finish", { status: report.status, wallMs: report.workloadWallMs, ...report.total });
    if (failed) process.exitCode = 1;
  }
}
main().catch(error => {
  console.error(error.safeCode || "harness_setup_failed");
  process.exitCode = 1;
});
