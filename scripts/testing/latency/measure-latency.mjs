#!/usr/bin/env node
/**
 * Remote Browser latency / FPS measurement.
 *
 * Normally started by run-latency.mjs after the test-only E2E stack is up and
 * an admin exists. It:
 *   1. logs in as admin, creates a temporary employee and prepares a workspace;
 *   2. opens the preparation workspace, navigates the remote browser to
 *      page.test/latency.html, hands the slot over and logs in as the employee;
 *   3. instruments the local workspace page (WebSocket + canvas/video frames +
 *      bufferedAmount + ping/pong) and measures the animated and static page;
 *   4. reads container CPU/RAM (cgroup v2 + docker stats) and, when the commit
 *      exposes it, the server frame-pump statistics via /api/admin/connections;
 *   5. writes a JSON report and prints a compact summary.
 *
 * It never modifies production code or talks to production; the HTTP base URL
 * defaults to the local E2E stack at http://localhost:3100.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, request } from "playwright";
import {
  COLOR_TOLERANCE,
  DEFAULTS,
  INITIAL_COLOR,
  KEY_ORDER,
  PAGE_TITLES,
  PALETTE,
  RESET_KEY,
} from "./constants.mjs";
import {
  getDockerVersions,
  getGitInfo,
  getImageInfo,
  readCgroupSnapshots,
  readDockerStats,
  repoRootFrom,
  resolveContainers,
} from "./docker-tools.mjs";

const SCRIPT_REPO_ROOT = repoRootFrom(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- small utilities -------------------------------------------------------

function round(value, digits = 2) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function summarize(values, digits = 3) {
  const finite = (Array.isArray(values) ? values : [])
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .sort((a, b) => a - b);
  if (finite.length === 0) {
    return { count: 0, min: null, max: null, mean: null, stdev: null, p50: null, p90: null, p95: null, p99: null };
  }
  const count = finite.length;
  const mean = finite.reduce((total, value) => total + value, 0) / count;
  let variance = 0;
  if (count > 1) {
    for (const value of finite) variance += (value - mean) ** 2;
    variance /= count - 1;
  }
  const percentile = (p) => {
    if (count === 1) return finite[0];
    const index = (count - 1) * p;
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    if (lower === upper) return finite[lower];
    return finite[lower] + (finite[upper] - finite[lower]) * (index - lower);
  };
  return {
    count,
    min: round(finite[0], digits),
    max: round(finite[count - 1], digits),
    mean: round(mean, digits),
    stdev: round(Math.sqrt(variance), digits),
    p50: round(percentile(0.5), digits),
    p90: round(percentile(0.9), digits),
    p95: round(percentile(0.95), digits),
    p99: round(percentile(0.99), digits),
  };
}

function bytesToMiB(bytes) {
  return typeof bytes === "number" && Number.isFinite(bytes) ? round(bytes / 1048576, 2) : null;
}

function parseArguments(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const equals = token.indexOf("=");
    if (equals !== -1) {
      values[token.slice(2, equals)] = token.slice(equals + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values[key] = next;
      index += 1;
    } else {
      values[key] = true;
    }
  }
  return values;
}

function stringOption(value, fallback) {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function numberOption(value, fallback, name) {
  if (value === undefined || value === true || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`invalid number for --${name}: ${value}`);
  return parsed;
}

function resolveOptions(argv) {
  const args = parseArguments(argv);
  const env = process.env;
  const baseUrl = stringOption(
    args["base-url"] ?? env.LATENCY_BASE_URL ?? env.E2E_BASE_URL,
    DEFAULTS.baseUrl,
  ).replace(/\/+$/, "");
  const testPageUrl = stringOption(
    args["test-page-url"] ?? env.E2E_TEST_PAGE_URL,
    DEFAULTS.testPageUrl,
  );
  const testBase = testPageUrl.endsWith("/") ? testPageUrl : `${testPageUrl}/`;
  const pageBase = new URL("latency.html", testBase).toString();
  const animatedUrl = `${pageBase}?anim=1`;
  const staticUrl = `${pageBase}?anim=0`;

  const quality = stringOption(args.quality ?? env.LATENCY_QUALITY, DEFAULTS.quality);
  if (!["low", "balanced", "high"].includes(quality)) {
    throw new Error(`invalid --quality "${quality}" (expected low|balanced|high)`);
  }
  const scenarioText = stringOption(args.scenarios ?? env.LATENCY_SCENARIOS, DEFAULTS.scenarios.join(","));
  const scenarios = scenarioText.split(",").map((entry) => entry.trim()).filter(Boolean);
  for (const scenario of scenarios) {
    if (!["animated", "static"].includes(scenario)) {
      throw new Error(`invalid scenario "${scenario}" (expected animated|static)`);
    }
  }
  if (scenarios.length === 0) throw new Error("at least one scenario is required");

  const label = stringOption(args.label ?? env.LATENCY_LABEL, "latency");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const output = path.resolve(
    stringOption(args.out ?? env.LATENCY_OUT, path.join(SCRIPT_REPO_ROOT, "scripts", "testing", "latency", "results", `${label}-${timestamp}.json`)),
  );

  const repoDir = path.resolve(stringOption(args["repo-dir"] ?? env.LATENCY_REPO_DIR, SCRIPT_REPO_ROOT));
  const containerServices = stringOption(
    args["container-services"] ?? env.LATENCY_CONTAINER_SERVICES,
    DEFAULTS.containerServices.join(","),
  )
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return {
    repoDir,
    baseUrl,
    testPageUrl,
    animatedUrl,
    staticUrl,
    label,
    output,
    adminUsername: stringOption(args["admin-username"] ?? env.E2E_ADMIN_USERNAME, DEFAULTS.adminUsername),
    adminTempPassword: stringOption(
      args["admin-temp-password"] ?? env.E2E_ADMIN_TEMP_PASSWORD,
      DEFAULTS.adminTempPassword,
    ),
    adminPassword: stringOption(args["admin-password"] ?? env.E2E_ADMIN_PASSWORD, DEFAULTS.adminPassword),
    employeeTempPassword: stringOption(
      args["employee-temp-password"] ?? env.E2E_EMPLOYEE_TEMP_PASSWORD,
      DEFAULTS.employeeTempPassword,
    ),
    employeePassword: stringOption(
      args["employee-password"] ?? env.E2E_EMPLOYEE_PASSWORD,
      DEFAULTS.employeePassword,
    ),
    quality,
    scenarios,
    probes: Math.max(1, Math.round(numberOption(args.probes ?? env.LATENCY_PROBES, DEFAULTS.probes, "probes"))),
    probeIntervalMs: Math.max(0, numberOption(args["probe-interval-ms"], DEFAULTS.probeIntervalMs, "probe-interval-ms")),
    warmupProbes: Math.max(0, Math.round(numberOption(args["warmup-probes"], DEFAULTS.warmupProbes, "warmup-probes"))),
    probeTimeoutMs: Math.max(500, numberOption(args["probe-timeout-ms"], DEFAULTS.probeTimeoutMs, "probe-timeout-ms")),
    maxProbeFailures: Math.max(0, Math.round(numberOption(args["max-probe-failures"], DEFAULTS.maxProbeFailures, "max-probe-failures"))),
    animationWindowMs: Math.max(1000, numberOption(args["animation-window-ms"], DEFAULTS.animationWindowMs, "animation-window-ms")),
    pingCount: Math.max(1, Math.round(numberOption(args["ping-count"], DEFAULTS.pingCount, "ping-count"))),
    pingGapMs: Math.max(0, numberOption(args["ping-gap-ms"], DEFAULTS.pingGapMs, "ping-gap-ms")),
    pingTimeoutMs: Math.max(500, numberOption(args["ping-timeout-ms"], DEFAULTS.pingTimeoutMs, "ping-timeout-ms")),
    httpRttSamples: Math.max(1, Math.round(numberOption(args["http-rtt-samples"], DEFAULTS.httpRttSamples, "http-rtt-samples"))),
    httpRttWarmup: Math.max(0, Math.round(numberOption(args["http-rtt-warmup"], DEFAULTS.httpRttWarmup, "http-rtt-warmup"))),
    bufferedSampleMs: Math.max(20, numberOption(args["buffered-sample-ms"], DEFAULTS.bufferedSampleMs, "buffered-sample-ms")),
    containerServices,
    containerStats: args["no-container-stats"] !== true,
    viewport: { ...DEFAULTS.viewport },
  };
}

// ---- Playwright / API helpers ---------------------------------------------

function csrfHeaders(csrf, baseUrl) {
  return { "x-csrf-token": csrf, origin: baseUrl };
}

async function expectOk(response, label) {
  if (!response.ok()) {
    const body = await response.text().catch(() => "");
    throw new Error(`${label}: HTTP ${response.status()} ${body.slice(0, 500)}`);
  }
  return response;
}

async function loginAndPreparePassword(api, baseUrl, username, tempPassword, finalPassword) {
  let response = await api.post("/api/auth/login", { data: { username, password: tempPassword } });
  let usedPassword = tempPassword;
  let changed = false;
  if (!response.ok()) {
    response = await api.post("/api/auth/login", { data: { username, password: finalPassword } });
    usedPassword = finalPassword;
  }
  await expectOk(response, `login ${username}`);
  const body = await response.json();
  if (body.user.mustChangePassword) {
    await expectOk(
      await api.post("/api/auth/change-password", {
        headers: csrfHeaders(body.csrfToken, baseUrl),
        data: { currentPassword: usedPassword, newPassword: finalPassword },
      }),
      `change password ${username}`,
    );
    changed = true;
  }
  return { csrf: body.csrfToken, changed };
}

async function waitForOnline(page, timeout = 90_000) {
  await page.waitForFunction(
    () => document.querySelector(".conn-pill.connected") !== null,
    undefined,
    { timeout },
  );
}

async function navigateRemote(page, url) {
  const input = page.locator('input[aria-label="Адрес сайта"]');
  await input.waitFor({ state: "visible", timeout: 60_000 });
  await input.click();
  await input.fill(url);
  // Let React commit the controlled input before submitting the form.
  await page.waitForTimeout(150);
  await input.press("Enter");
}

async function waitForTabsTitle(page, expected, timeoutMs = 20_000) {
  try {
    await page.waitForFunction(
      (title) => {
        const tabs = window.__rbLatency?.snapshot?.().lastTabs;
        return Array.isArray(tabs) && tabs.some((tab) => typeof tab.title === "string" && tab.title.includes(title));
      },
      expected,
      { timeout: timeoutMs, polling: 50 },
    );
    return true;
  } catch {
    return false;
  }
}

async function pageDiagnostics(page) {
  try {
    return await page.evaluate(() => ({
      path: location.pathname,
      conn: document.querySelector(".conn-text")?.textContent?.trim() ?? null,
      activeElement: document.activeElement?.className || document.activeElement?.tagName || null,
      hasInstrumentation: !!window.__rbLatency,
      snapshot: window.__rbLatency?.snapshot?.() ?? null,
    }));
  } catch (error) {
    return { error: error && error.message ? error.message : String(error) };
  }
}

async function waitForInitial(page, timeoutMs, soft = false) {
  try {
    await page.waitForFunction(
      () => window.__rbLatency?.snapshot?.().initialSeen === true,
      undefined,
      { timeout: timeoutMs, polling: 50 },
    );
    return true;
  } catch (error) {
    if (soft) return false;
    const diagnostics = await pageDiagnostics(page);
    throw new Error(
      `latency page did not show its initial tile colour within ${timeoutMs} ms; diagnostics=${JSON.stringify(diagnostics)}`,
    );
  }
}

async function assertInstrumentation(page, label) {
  const installed = await page.evaluate(
    () => !!(window.__rbLatency && window.__rbLatency.version === 1),
  );
  if (!installed) {
    throw new Error(`${label}: latency instrumentation was not installed in the local workspace page`);
  }
}

async function waitForStreaming(page, minFrames, timeoutMs = 15_000) {
  await page.waitForFunction(
    (minimum) => (window.__rbLatency?.snapshot?.().draws ?? 0) >= minimum,
    minFrames,
    { timeout: timeoutMs, polling: 50 },
  );
}

/**
 * Focus the hidden keyboard textarea used by the desktop workspace UI. Falls
 * back to clicking the remote canvas (which calls the UI's focusKeyboard()) if
 * the textarea cannot be focused directly.
 */
async function focusKeyboardCapture(page) {
  const direct = await page.evaluate(() => {
    const candidates = [
      document.querySelector(".key-capture"),
      document.querySelector("textarea.key-capture"),
    ].filter(Boolean);
    const element = candidates[0] ?? null;
    if (!element) {
      return { focused: false, reason: "textarea.key-capture not found", activeElement: document.activeElement?.className || document.activeElement?.tagName || null };
    }
    element.focus({ preventScroll: true });
    return {
      focused: document.activeElement === element,
      tagName: element.tagName,
      className: element.className,
      activeElement: document.activeElement?.className || document.activeElement?.tagName || null,
    };
  });
  if (direct.focused) return { method: "direct-focus", ...direct };

  const canvas = page.locator(".browser-screen, canvas.browser-canvas:only-child").first();
  try {
    await canvas.click({ position: { x: 8, y: 8 }, force: true, timeout: 5000 });
  } catch {
    // The explicit focus attempt below decides whether we can continue.
  }
  const fallback = await page.evaluate(() => {
    const element = document.querySelector(".key-capture");
    if (element) element.focus({ preventScroll: true });
    return {
      focused: !!element && document.activeElement === element,
      activeElement: document.activeElement?.className || document.activeElement?.tagName || null,
    };
  });
  if (!fallback.focused) {
    throw new Error(`could not focus the keyboard capture field; direct=${JSON.stringify(direct)} fallback=${JSON.stringify(fallback)}`);
  }
  return { method: "canvas-click-fallback", ...fallback };
}

// ---- WebSocket / frame-pump stats via the admin API ------------------------

async function readFrameStats(adminApi, userId) {
  const sampledAt = Date.now();
  try {
    const response = await adminApi.get("/api/admin/connections");
    if (!response.ok()) return { available: null, error: `HTTP ${response.status()}`, sampledAt };
    const body = await response.json();
    const connection = (body.connections || []).find((entry) => entry.userId === userId);
    if (!connection) return { available: null, error: "employee connection not found", sampledAt };
    if (!connection.frameStats || typeof connection.frameStats !== "object") {
      return {
        available: false,
        connectionId: connection.id,
        reason: "the running app does not expose frameStats on /api/admin/connections",
        sampledAt,
      };
    }
    return { available: true, connectionId: connection.id, frameStats: { ...connection.frameStats }, sampledAt };
  } catch (error) {
    return { available: null, error: error && error.message ? error.message : String(error), sampledAt };
  }
}

function startFrameStatsPolling({ adminApi, userId, intervalMs = 500 }) {
  let stopped = false;
  const samples = [];
  const loop = (async () => {
    while (!stopped) {
      const sample = await readFrameStats(adminApi, userId);
      samples.push(sample);
      if (sample.available !== true) break;
      await sleep(intervalMs);
    }
  })();
  return {
    async stop() {
      stopped = true;
      await loop;
      return samples;
    },
  };
}

function computeFrameStatsDelta(before, after, pollSamples) {
  const polls = Array.isArray(pollSamples) ? pollSamples : [];
  const beforeAvailable = before && before.available === true;
  const afterAvailable = after && after.available === true;
  if (!beforeAvailable || !afterAvailable) {
    const reason =
      (before && before.available === false && before.reason) ||
      (after && after.available === false && after.reason) ||
      before?.error ||
      after?.error ||
      "server frameStats unavailable";
    return { available: false, reason, polls: polls.length };
  }
  const sameConnection = before.connectionId === after.connectionId;
  const counters = ["received", "sent", "coalesced", "dropped", "bytesReceived", "bytesSent"];
  const start = {};
  const end = {};
  const delta = {};
  for (const key of counters) {
    const startValue = Number(before.frameStats[key] ?? 0);
    const endValue = Number(after.frameStats[key] ?? 0);
    start[key] = startValue;
    end[key] = endValue;
    delta[key] = sameConnection ? endValue - startValue : null;
  }
  const series = polls
    .filter((sample) => sample.available === true)
    .map((sample) => ({
      sampledAt: new Date(sample.sampledAt).toISOString(),
      received: sample.frameStats.received,
      sent: sample.frameStats.sent,
      coalesced: sample.frameStats.coalesced,
      dropped: sample.frameStats.dropped,
      bytesReceived: sample.frameStats.bytesReceived,
      bytesSent: sample.frameStats.bytesSent,
      bufferedBytes: sample.frameStats.bufferedBytes,
      lastFrameBytes: sample.frameStats.lastFrameBytes,
    }));
  const bufferedValues = [
    before.frameStats.bufferedBytes,
    after.frameStats.bufferedBytes,
    ...series.map((entry) => entry.bufferedBytes),
  ].filter((value) => typeof value === "number" && Number.isFinite(value));
  return {
    available: true,
    connectionId: before.connectionId,
    sameConnection,
    start,
    end,
    delta,
    bufferedBytesMax: bufferedValues.length ? Math.max(...bufferedValues) : null,
    bufferedBytesEnd: after.frameStats.bufferedBytes ?? null,
    polls: series.length,
    series,
    notes:
      "App-side LatestFramePump view: received = frames from the browser agent; sent = frames handed to the client socket; coalesced = a pending frame was replaced by a newer one; dropped = a pending frame was discarded (close/send error).",
  };
}

// ---- container stats -------------------------------------------------------

async function safeCgroupSnapshot(containers) {
  try {
    return await readCgroupSnapshots(containers);
  } catch (error) {
    return { error: error && error.message ? error.message : String(error) };
  }
}

function computeContainerStats(phase) {
  const start = phase.containerStart;
  const end = phase.containerEnd;
  if (!start || !end || start.error || end.error) {
    return {
      available: false,
      error: start?.error || end?.error || "container stats were not collected",
    };
  }
  const services = {};
  for (const service of Object.keys(start)) {
    const startEntry = start[service];
    const endEntry = end[service];
    if (!startEntry || !endEntry) continue;
    const docker = phase.dockerStats?.services?.[service] ?? null;
    let cpuPercentAvg = null;
    let cpuNrPeriodsDelta = null;
    let cpuNrThrottledDelta = null;
    let cpuThrottledUsecDelta = null;
    let throttledPeriodsPercent = null;
    if (
      typeof startEntry.cpuUsageUsec === "number" &&
      typeof endEntry.cpuUsageUsec === "number" &&
      endEntry.sampledAtMs > startEntry.sampledAtMs
    ) {
      const elapsedMs = endEntry.sampledAtMs - startEntry.sampledAtMs;
      cpuPercentAvg =
        ((endEntry.cpuUsageUsec - startEntry.cpuUsageUsec) / (elapsedMs * 1000)) * 100;
    }
    if (
      typeof startEntry.cpuNrPeriods === "number" &&
      typeof endEntry.cpuNrPeriods === "number" &&
      typeof startEntry.cpuNrThrottled === "number" &&
      typeof endEntry.cpuNrThrottled === "number"
    ) {
      cpuNrPeriodsDelta = endEntry.cpuNrPeriods - startEntry.cpuNrPeriods;
      cpuNrThrottledDelta = endEntry.cpuNrThrottled - startEntry.cpuNrThrottled;
      if (cpuNrPeriodsDelta > 0) {
        throttledPeriodsPercent = (cpuNrThrottledDelta / cpuNrPeriodsDelta) * 100;
      }
    }
    if (
      typeof startEntry.cpuThrottledUsec === "number" &&
      typeof endEntry.cpuThrottledUsec === "number"
    ) {
      cpuThrottledUsecDelta = endEntry.cpuThrottledUsec - startEntry.cpuThrottledUsec;
    }
    services[service] = {
      containerId: startEntry.containerId,
      cpuPercentAvg: round(cpuPercentAvg, 2),
      cpuPercentDocker: docker ? round(docker.cpuPercent, 2) : null,
      cpuNrPeriodsDelta,
      cpuNrThrottledDelta,
      cpuThrottledUsecDelta,
      throttledPeriodsPercent: round(throttledPeriodsPercent, 2),
      memoryUsedBytesDocker: docker?.memoryUsedBytes ?? null,
      memoryUsedMiB: bytesToMiB(docker?.memoryUsedBytes),
      memoryLimitBytes: docker?.memoryLimitBytes ?? endEntry.memoryMaxBytes ?? null,
      memoryLimitMiB: bytesToMiB(docker?.memoryLimitBytes ?? endEntry.memoryMaxBytes ?? null),
      memoryPercentDocker: docker ? round(docker.memoryPercent, 2) : null,
      cgroupMemoryCurrentStartBytes: startEntry.memoryCurrentBytes,
      cgroupMemoryCurrentEndBytes: endEntry.memoryCurrentBytes,
      cgroupMemoryMaxBytes: endEntry.memoryMaxBytes,
      cgroupCpuUsageUsecStart: startEntry.cpuUsageUsec,
      cgroupCpuUsageUsecEnd: endEntry.cpuUsageUsec,
      cgroupWindowMs: round(endEntry.sampledAtMs - startEntry.sampledAtMs, 0),
      errors: [startEntry.error, endEntry.error].filter(Boolean),
    };
  }
  return {
    available: true,
    dockerStatsAt: phase.dockerStats?.sampledAtMs ?? null,
    dockerStatsError: phase.dockerStats?.error ?? null,
    services,
  };
}

// ---- probe / phase analysis ------------------------------------------------

function summarizeProbes(probes, frames, kind) {
  const rows = [];
  for (const probe of probes) {
    const done = !!(probe.done && typeof probe.sendAt === "number" && typeof probe.drawAt === "number");
    const row = { ...probe };
    if (done) {
      row.inputToDrawMs = probe.drawAt - probe.sendAt;
      const arrivals = frames.filter((frame) => frame.t >= probe.sendAt && frame.t <= probe.drawAt);
      row.frameArrivalsAfterSend = arrivals.length;
      row.sendToFirstArrivalMs = arrivals.length ? arrivals[0].t - probe.sendAt : null;
      row.sendToLastArrivalMs = arrivals.length ? arrivals[arrivals.length - 1].t - probe.sendAt : null;
      row.arrivalToDrawMs = arrivals.length ? probe.drawAt - arrivals[arrivals.length - 1].t : null;
      row.firstArrivalBytes = arrivals.length ? arrivals[0].bytes : null;
      row.lastArrivalBytes = arrivals.length ? arrivals[arrivals.length - 1].bytes : null;
    } else {
      row.inputToDrawMs = null;
      row.frameArrivalsAfterSend = null;
      row.sendToFirstArrivalMs = null;
      row.sendToLastArrivalMs = null;
      row.arrivalToDrawMs = null;
      row.firstArrivalBytes = null;
      row.lastArrivalBytes = null;
    }
    rows.push(row);
  }
  const values = (field) =>
    rows.map((row) => row[field]).filter((value) => typeof value === "number" && Number.isFinite(value));
  return {
    kind,
    count: rows.length,
    done: rows.filter((row) => row.done).length,
    failed: rows.filter((row) => !row.done).length,
    inputToDrawMs: summarize(values("inputToDrawMs")),
    localHandlingMs: summarize(values("localHandlingMs")),
    sendToFirstArrivalMs: summarize(values("sendToFirstArrivalMs")),
    sendToLastArrivalMs: summarize(values("sendToLastArrivalMs")),
    arrivalToDrawMs: summarize(values("arrivalToDrawMs")),
    frameArrivalsAfterSend: summarize(values("frameArrivalsAfterSend")),
    colorDistance: summarize(values("colorDistance")),
    probes: rows,
  };
}

function summarizePings(raw) {
  const results = Array.isArray(raw?.results) ? raw.results : [];
  const rtts = results
    .map((entry) => entry.rttMs)
    .filter((value) => typeof value === "number" && Number.isFinite(value));
  return {
    error: raw?.error ?? null,
    count: results.length,
    answered: rtts.length,
    unanswered: results.length - rtts.length,
    rttMs: summarize(rtts),
    results,
  };
}

function computePhaseMetrics(recording, t0, t1, before, after) {
  const durationMs = Math.max(0, t1 - t0);
  const seconds = durationMs / 1000;
  const frames = recording.frames.filter((frame) => frame.t >= t0 && frame.t <= t1);
  const draws = recording.draws.filter((draw) => draw.t >= t0 && draw.t <= t1);
  const sends = recording.sends.filter((send) => send.t >= t0 && send.t <= t1);
  const buffered = recording.bufferedSamples.filter((sample) => sample.t >= t0 && sample.t <= t1);

  const frameTimes = frames.map((frame) => frame.t);
  const frameIntervals = frameTimes.slice(1).map((time, index) => time - frameTimes[index]);
  const drawTimes = draws.map((draw) => draw.t);
  const drawIntervals = drawTimes.slice(1).map((time, index) => time - drawTimes[index]);
  const bytes = frames.map((frame) => frame.bytes);
  const rtc = before.transport === "webrtc";
  const totalBytes = rtc ? after.bytesReceived - before.bytesReceived : bytes.reduce((total, value) => total + value, 0);
  const delivered = rtc ? after.framesReceived - before.framesReceived : frames.length;

  const outgoingByType = {};
  for (const send of sends) {
    const type = send.type || "unknown";
    outgoingByType[type] = (outgoingByType[type] || 0) + 1;
  }
  const bufferedAmounts = buffered.map((sample) => sample.amount);
  const sendBufferedValues = sends.flatMap((send) => [send.bufferedBefore, send.bufferedAfter]).filter((value) => typeof value === "number");
  const frameOutBuffered = frames.map((frame) => frame.outBuffered).filter((value) => typeof value === "number");

  const deliveredFps = seconds > 0 ? delivered / seconds : null;
  const drawnFps = seconds > 0 ? draws.length / seconds : null;
  const bytesPerSec = seconds > 0 ? totalBytes / seconds : null;

  const byteSummary = summarize(bytes, 2);
  return {
    transport: before.transport,
    receiver: rtc ? { before, after } : null,
    window: { t0Ms: round(t0, 3), t1Ms: round(t1, 3), durationMs: round(durationMs, 2) },
    frames: {
      delivered,
      drawn: draws.length,
      deliveredFps: round(deliveredFps, 2),
      drawnFps: round(drawnFps, 2),
      interArrivalMs: summarize(frameIntervals),
      drawIntervalsMs: summarize(drawIntervals),
    },
    frameBytes: {
      totalBytes,
      meanBytes: round(byteSummary.mean, 2),
      meanKiB: byteSummary.mean !== null ? round(byteSummary.mean / 1024, 2) : null,
      maxBytes: byteSummary.max,
      maxKiB: byteSummary.max !== null ? round(byteSummary.max / 1024, 2) : null,
      minBytes: byteSummary.min,
      p50Bytes: byteSummary.p50,
      p95Bytes: byteSummary.p95,
      note: rtc
        ? "Inbound video payload from getStats. Individual frame sizes unavailable."
        : "Binary WebSocket payload length (1-byte frame type prefix + JPEG); excludes WebSocket framing overhead.",
    },
    throughput: {
      bytesPerSec: round(bytesPerSec, 1),
      mibPerSec: bytesPerSec !== null ? round(bytesPerSec / 1048576, 3) : null,
      mbitPerSec: bytesPerSec !== null ? round((bytesPerSec * 8) / 1e6, 3) : null,
      note: "Payload bytes only. Transport overhead is excluded.",
    },
    websocket: {
      binaryFrames: frames.length,
      outgoingMessages: sends.length,
      outgoingByType,
      clientBufferedOutBytes: {
        samples: buffered.length,
        maxBytes: bufferedAmounts.length ? Math.max(...bufferedAmounts) : null,
        meanBytes: bufferedAmounts.length
          ? round(bufferedAmounts.reduce((total, value) => total + value, 0) / bufferedAmounts.length, 2)
          : null,
        p95Bytes: summarize(bufferedAmounts, 2).p95,
        nonZeroSamples: bufferedAmounts.filter((value) => value > 0).length,
      },
      sendBufferedMaxBytes: sendBufferedValues.length ? Math.max(...sendBufferedValues) : null,
      frameArrivalOutBufferedMaxBytes: frameOutBuffered.length ? Math.max(...frameOutBuffered) : null,
      note: "bufferedAmount is the local UI's outgoing WebSocket buffer; server-side frame-pump buffering is reported in serverFrameStats.",
    },
  };
}

async function runProbeSequence({ page, opts, label, kind, count, keyOffset, intervalMs, timeoutMs, maxFailures }) {
  if (count <= 0) return;
  await focusKeyboardCapture(page);
  let failures = 0;
  for (let index = 0; index < count; index += 1) {
    const key = KEY_ORDER[(keyOffset + index) % KEY_ORDER.length];
    const paletteEntry = PALETTE.find((entry) => entry.key === key);
    const slotStart = Date.now();
    const probeId = await page.evaluate(
      ({ key: pressedKey, targetRgb, probeKind, sequence }) =>
        window.__rbLatency.armProbe(pressedKey, targetRgb, probeKind, sequence),
      { key, targetRgb: Array.from(paletteEntry.rgb), probeKind: kind, sequence: index },
    );
    let timedOut = false;
    let failureMessage = null;
    try {
      await page.keyboard.press(key);
      await page.waitForFunction(
        (id) => {
          const probe = window.__rbLatency?.getProbe(id);
          return !!probe && (probe.done || probe.failed);
        },
        probeId,
        { timeout: timeoutMs, polling: 25 },
      );
    } catch (error) {
      timedOut = !!(error && error.name === "TimeoutError");
      failureMessage = error && error.message ? error.message : String(error);
      await page
        .evaluate(
          ({ id, reason }) => {
            try {
              window.__rbLatency?.failProbe(id, reason);
            } catch {
              // ignore
            }
          },
          { id: probeId, reason: timedOut ? "timeout" : failureMessage.slice(0, 300) },
        )
        .catch(() => undefined);
    }
    const probe = await page
      .evaluate((id) => window.__rbLatency?.getProbe(id) ?? null, probeId)
      .catch(() => null);
    if (!probe || !probe.done) {
      failures += 1;
      const detail = probe
        ? {
            sendAt: probe.sendAt,
            centerRgb: probe.centerRgb,
            colorDistance: probe.colorDistance,
            failed: probe.failed,
          }
        : null;
      console.warn(
        `[latency] ${label} ${kind} #${index + 1} key=${key} failed${timedOut ? " (timeout)" : ""} ${JSON.stringify(detail)}`,
      );
      if (failures > maxFailures) {
        throw new Error(
          `${label}: ${failures} failed ${kind} probe(s) (budget ${maxFailures}); last key=${key} diagnosis=${JSON.stringify(detail)}`,
        );
      }
    }
    const elapsed = Date.now() - slotStart;
    const wait = Math.max(0, intervalMs - elapsed);
    if (index < count - 1 && wait > 0) await sleep(wait);
  }
}

async function runMeasuredPhase({ name, page, opts, adminApi, employeeId, containers, run, pollFrameStats }) {
  const phase = {
    name,
    t0: null,
    t1: null,
    durationMs: null,
    actionError: null,
    frameStatsBefore: null,
    frameStatsAfter: null,
    frameStatsPoll: null,
    containerStart: null,
    containerEnd: null,
    dockerStats: null,
  };
  if (containers) phase.containerStart = await safeCgroupSnapshot(containers);
  phase.frameStatsBefore = await readFrameStats(adminApi, employeeId);
  phase.mediaBefore = await page.evaluate(() => window.__rbLatency.mediaSample());
  const t0 = phase.mediaBefore.t;
  phase.t0 = t0;
  const dockerPromise = containers
    ? readDockerStats(containers).catch((error) => ({
        sampledAtMs: Date.now(),
        services: {},
        error: error && error.message ? error.message : String(error),
      }))
    : Promise.resolve(null);
  const poll = pollFrameStats ? startFrameStatsPolling({ adminApi, userId: employeeId, intervalMs: 500 }) : null;
  try {
    await run();
  } catch (error) {
    phase.actionError = error && error.message ? error.message : String(error);
  }
  phase.mediaAfter = await page.evaluate(() => window.__rbLatency.mediaSample());
  const t1 = phase.mediaAfter.t;
  phase.t1 = t1;
  phase.durationMs = t1 - t0;
  phase.dockerStats = await dockerPromise;
  if (poll) phase.frameStatsPoll = await poll.stop();
  phase.frameStatsAfter = await readFrameStats(adminApi, employeeId);
  if (containers) phase.containerEnd = await safeCgroupSnapshot(containers);
  return phase;
}

async function measureHttpRtt(page, opts) {
  const raw = await page.evaluate(
    async ({ warmup, samples }) => {
      const out = { warmup: [], samples: [], errors: [] };
      const runOne = async (target) => {
        const started = performance.now();
        const response = await fetch("/healthz", { cache: "no-store" });
        await response.text();
        target.push(performance.now() - started);
      };
      for (let index = 0; index < warmup; index += 1) {
        try {
          await runOne(out.warmup);
        } catch (error) {
          out.errors.push(String(error));
        }
      }
      for (let index = 0; index < samples; index += 1) {
        try {
          await runOne(out.samples);
        } catch (error) {
          out.errors.push(String(error));
        }
      }
      return out;
    },
    { warmup: opts.httpRttWarmup, samples: opts.httpRttSamples },
  );
  return {
    endpoint: "GET /healthz (local browser -> app)",
    warmup: raw.warmup,
    samples: raw.samples,
    summary: summarize(raw.samples),
    errors: raw.errors,
  };
}

// ---- scenario runner -------------------------------------------------------

async function runScenario({ page, opts, name, animated, adminApi, employeeId, containers }) {
  const scenario = {
    name,
    animated,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    warmup: null,
    controlRtt: null,
    phases: {},
    probes: null,
    recording: null,
  };

  await waitForOnline(page, 10_000);
  const warmupCount = Math.max(0, Math.floor(opts.warmupProbes));
  if (warmupCount > 0) {
    await runProbeSequence({
      page,
      opts,
      label: name,
      kind: "warmup",
      count: warmupCount,
      keyOffset: 0,
      intervalMs: 600,
      timeoutMs: opts.probeTimeoutMs,
      maxFailures: 0,
    });
  }

  const pingRaw = await page.evaluate(
    ({ count, gapMs, timeoutMs }) => window.__rbLatency.runPings(count, gapMs, timeoutMs),
    { count: opts.pingCount, gapMs: opts.pingGapMs, timeoutMs: opts.pingTimeoutMs },
  );
  scenario.controlRtt = summarizePings(pingRaw);

  if (animated) {
    scenario.phases.animation = await runMeasuredPhase({
      name: "animation",
      page,
      opts,
      adminApi,
      employeeId,
      containers,
      run: () => sleep(opts.animationWindowMs),
      pollFrameStats: true,
    });
  }

  scenario.phases.probes = await runMeasuredPhase({
    name: "probes",
    page,
    opts,
    adminApi,
    employeeId,
    containers,
    run: () =>
      runProbeSequence({
        page,
        opts,
        label: name,
        kind: "probe",
        count: opts.probes,
        keyOffset: warmupCount % KEY_ORDER.length,
        intervalMs: opts.probeIntervalMs,
        timeoutMs: opts.probeTimeoutMs,
        maxFailures: opts.maxProbeFailures,
      }),
    pollFrameStats: false,
  });

  const recording = await page.evaluate(() => window.__rbLatency.getRecording());
  scenario.recording = recording;

  const warmupProbes = recording.probes.filter((probe) => probe.kind === "warmup");
  const measuredProbes = recording.probes.filter((probe) => probe.kind === "probe");
  scenario.warmup = summarizeProbes(warmupProbes, recording.frames, "warmup");
  scenario.probes = summarizeProbes(measuredProbes, recording.frames, "probe");

  const phaseErrors = [];
  for (const [phaseName, phase] of Object.entries(scenario.phases)) {
    const metrics = computePhaseMetrics(recording, phase.t0, phase.t1, phase.mediaBefore, phase.mediaAfter);
    const expected = process.env.LATENCY_EXPECT_TRANSPORT;
    if (expected && metrics.transport !== expected) {
      phaseErrors.push(`${phaseName}: expected ${expected}, received ${metrics.transport}`);
    }
    if (phase.mediaAfter.transport !== metrics.transport ||
        recording.draws.some(d => d.t >= phase.t0 && d.t <= phase.t1 && d.transport !== metrics.transport)) {
      phaseErrors.push(`${phaseName}: transport changed during measurement`);
    }
    if (metrics.transport === "webrtc" && (metrics.websocket.binaryFrames > 0 ||
        !Number.isFinite(metrics.frames.delivered) || metrics.frames.delivered <= 0 ||
        !Number.isFinite(metrics.frameBytes.totalBytes) || metrics.frameBytes.totalBytes <= 0 ||
        metrics.frames.drawn <= 0)) {
      phaseErrors.push(`${phaseName}: WebRTC frames or counters unavailable, or concurrent JPEG detected`);
    }
    const serverFrameStats = computeFrameStatsDelta(
      phase.frameStatsBefore,
      phase.frameStatsAfter,
      phase.frameStatsPoll,
    );
    const containerStats = computeContainerStats(phase);
    if (phase.actionError) phaseErrors.push(`${phaseName}: ${phase.actionError}`);
    scenario.phases[phaseName] = {
      name: phaseName,
      t0Ms: round(phase.t0, 3),
      t1Ms: round(phase.t1, 3),
      durationMs: round(phase.durationMs, 2),
      actionError: phase.actionError,
      metrics,
      serverFrameStats,
      containers: containerStats,
    };
  }
  if (phaseErrors.length > 0) scenario.error = phaseErrors.join("; ");
  scenario.finishedAt = new Date().toISOString();
  return scenario;
}

// ---- final summary ---------------------------------------------------------

function buildFinalSummary(result) {
  const scenarioErrors = Object.values(result.scenarios || {})
    .map((scenario) => scenario.error)
    .filter(Boolean);
  const summary = {
    ok: !result.error && scenarioErrors.length === 0,
    label: result.harness.label,
    gitCommit: result.environment?.git?.commit ?? null,
    quality: result.settings?.quality ?? null,
    transport: {
      httpRttMs: result.transport?.httpRtt?.summary ?? null,
      wsPingRttMsByScenario: {},
    },
    scenarios: {},
  };
  for (const [name, scenario] of Object.entries(result.scenarios || {})) {
    const control = scenario.controlRtt?.rttMs ?? null;
    const input = scenario.probes?.inputToDrawMs ?? null;
    summary.transport.wsPingRttMsByScenario[name] = control;
    const estimate =
      input && control && typeof input.p50 === "number" && typeof control.p50 === "number"
        ? {
            p50Ms: round(input.p50 - control.p50, 2),
            p95Ms:
              typeof input.p95 === "number" && typeof control.p95 === "number"
                ? round(input.p95 - control.p95, 2)
                : null,
            note: "inputToDraw minus WS ping/pong RTT; rough estimate, not a strict component sum (ping/pong bypasses CDP input dispatch and frame encoding).",
          }
        : null;
    summary.scenarios[name] = {
      transport: scenario.phases?.probes?.metrics?.transport,
      receiver: scenario.phases?.probes?.metrics?.receiver,
      probes: {
        total: scenario.probes?.count ?? null,
        done: scenario.probes?.done ?? null,
        failed: scenario.probes?.failed ?? null,
        inputToDrawMs: scenario.probes?.inputToDrawMs ?? null,
        sendToFirstArrivalMs: scenario.probes?.sendToFirstArrivalMs ?? null,
        sendToLastArrivalMs: scenario.probes?.sendToLastArrivalMs ?? null,
        arrivalToDrawMs: scenario.probes?.arrivalToDrawMs ?? null,
        localHandlingMs: scenario.probes?.localHandlingMs ?? null,
        frameArrivalsAfterSend: scenario.probes?.frameArrivalsAfterSend ?? null,
      },
      controlRttMs: control,
      pipelineEstimateMs: estimate,
      animationPhase: scenario.phases?.animation
        ? {
            durationMs: scenario.phases.animation.durationMs,
            deliveredFps: scenario.phases.animation.metrics.frames.deliveredFps,
            drawnFps: scenario.phases.animation.metrics.frames.drawnFps,
            deliveredFrames: scenario.phases.animation.metrics.frames.delivered,
            drawnFrames: scenario.phases.animation.metrics.frames.drawn,
            frameBytes: scenario.phases.animation.metrics.frameBytes,
            throughput: scenario.phases.animation.metrics.throughput,
            websocket: scenario.phases.animation.metrics.websocket,
            serverFrameStats: scenario.phases.animation.serverFrameStats,
            containers: scenario.phases.animation.containers,
          }
        : null,
      probesPhase: scenario.phases?.probes
        ? {
            durationMs: scenario.phases.probes.durationMs,
            deliveredFps: scenario.phases.probes.metrics.frames.deliveredFps,
            drawnFps: scenario.phases.probes.metrics.frames.drawnFps,
            deliveredFrames: scenario.phases.probes.metrics.frames.delivered,
            drawnFrames: scenario.phases.probes.metrics.frames.drawn,
            frameBytes: scenario.phases.probes.metrics.frameBytes,
            throughput: scenario.phases.probes.metrics.throughput,
            serverFrameStats: scenario.phases.probes.serverFrameStats,
            containers: scenario.phases.probes.containers,
          }
        : null,
      error: scenario.error,
    };
  }
  return summary;
}

// ---- console summary -------------------------------------------------------

function fmt(value, digits = 2) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "n/a";
  return value.toFixed(digits);
}

function fmtDistribution(label, distribution) {
  if (!distribution || !distribution.count) return `${label}: n/a`;
  return `${label}: n=${distribution.count} p50=${fmt(distribution.p50)} p95=${fmt(distribution.p95)} p99=${fmt(distribution.p99)} max=${fmt(distribution.max)} ms`;
}

function formatServerFrameStats(stats) {
  if (!stats) return "n/a";
  if (!stats.available) return `unavailable (${stats.reason || "unknown"})`;
  const delta = stats.delta || {};
  return [
    `received=+${delta.received}`,
    `sent=+${delta.sent}`,
    `coalesced=+${delta.coalesced}`,
    `dropped=+${delta.dropped}`,
    `bytesReceived=+${delta.bytesReceived}`,
    `bytesSent=+${delta.bytesSent}`,
    `bufferedMax=${stats.bufferedBytesMax ?? "n/a"}B`,
  ].join(" ");
}

function formatContainers(containers) {
  if (!containers) return "n/a";
  if (!containers.available) return `unavailable (${containers.error || "not collected"})`;
  return Object.entries(containers.services)
    .map(([service, entry]) => {
      const cpu = entry.cpuPercentAvg !== null ? `${entry.cpuPercentAvg}%` : "n/a";
      const dockerCpu = entry.cpuPercentDocker !== null ? ` (docker sample ${entry.cpuPercentDocker}%)` : "";
      const throttled =
        entry.throttledPeriodsPercent !== null
          ? ` throttled=${entry.throttledPeriodsPercent}% periods`
          : "";
      const mem = entry.memoryUsedMiB !== null ? `${entry.memoryUsedMiB}MiB` : "n/a";
      const limit = entry.memoryLimitMiB !== null ? `/${entry.memoryLimitMiB}MiB` : "";
      return `${service}: cpuAvg=${cpu}${dockerCpu}${throttled} mem=${mem}${limit}`;
    })
    .join("; ");
}

function printSummary(result, opts) {
  console.log("");
  console.log(`[latency] label=${result.harness.label} commit=${result.environment?.git?.commit ?? "n/a"} clean=${result.environment?.git?.clean ?? "n/a"} quality=${opts.quality}`);
  console.log(`[latency] pages: animated=${opts.animatedUrl} static=${opts.staticUrl}`);
  if (result.environment?.git?.subject) console.log(`[latency] commit subject: ${result.environment.git.subject}`);
  if (result.transport?.httpRtt) {
    console.log(`[latency] ${fmtDistribution("HTTP RTT /healthz", result.transport.httpRtt.summary)}`);
  }
  for (const [name, scenario] of Object.entries(result.scenarios || {})) {
    console.log(`[latency] scenario=${name}${scenario.animated ? " (continuous animation)" : " (static page; frames only on input)"}`);
    console.log(`  warmup: ${scenario.warmup?.done ?? 0}/${scenario.warmup?.count ?? 0} ok`);
    console.log(`  control RTT (WS ping/pong via app+agent): ${fmtDistribution("rtt", scenario.controlRtt?.rttMs)} (answered ${scenario.controlRtt?.answered ?? 0}/${scenario.controlRtt?.count ?? 0})`);
    console.log(`  probes: ${scenario.probes?.done ?? 0}/${scenario.probes?.count ?? 0} ok; ${fmtDistribution("input->display", scenario.probes?.inputToDrawMs)}`);
    console.log(`  breakdown (approx): ${fmtDistribution("send->last frame arrival", scenario.probes?.sendToLastArrivalMs)}; ${fmtDistribution("arrival->draw", scenario.probes?.arrivalToDrawMs)}; ${fmtDistribution("local keydown->send", scenario.probes?.localHandlingMs)}`);
    for (const [phaseName, phase] of Object.entries(scenario.phases || {})) {
      const metrics = phase.metrics;
      console.log(
        `  phase=${phaseName} ${fmt(phase.durationMs, 1)}ms: traffic delivered=${metrics.frames.delivered} (${fmt(metrics.frames.deliveredFps)} fps), drawn=${metrics.frames.drawn} (${fmt(metrics.frames.drawnFps)} fps), frameAvg=${fmt(metrics.frameBytes.meanKiB)}KiB frameMax=${fmt(metrics.frameBytes.maxKiB)}KiB, throughput=${fmt(metrics.throughput.mbitPerSec)}Mbit/s; clientBufferedMax=${metrics.websocket.clientBufferedOutBytes.maxBytes ?? "n/a"}B`,
      );
      console.log(`    server frameStats: ${formatServerFrameStats(phase.serverFrameStats)}`);
      console.log(`    containers: ${formatContainers(phase.containers)}`);
    }
  }
  if (result.error) console.log(`[latency] ERROR: ${result.error.message}`);
  console.log(`[latency] wrote ${opts.output}`);
}

// ---- failure artifacts / cleanup ------------------------------------------

async function captureFailureArtifacts(result, opts, state) {
  if (!result.error) result.error = { name: "Error", message: "unknown failure" };
  const directory = path.dirname(opts.output);
  mkdirSync(directory, { recursive: true });
  result.error.debug = {};
  for (const [label, page] of [
    ["employee", state.employeePage],
    ["admin", state.adminPage],
  ]) {
    if (!page) continue;
    try {
      const screenshot = path.join(directory, `failure-${opts.label}-${label}.png`);
      await page.screenshot({ path: screenshot, timeout: 10_000 });
      if (!result.error.screenshots) result.error.screenshots = [];
      result.error.screenshots.push(screenshot);
    } catch {
      // ignore screenshot failures
    }
    result.error.debug[label] = await pageDiagnostics(page);
  }
}

async function cleanup(state) {
  if (state.employeeContext) await state.employeeContext.close().catch(() => undefined);
  if (state.adminContext) await state.adminContext.close().catch(() => undefined);
  if (state.browser) await state.browser.close().catch(() => undefined);
  if (state.employeeApi) await state.employeeApi.dispose().catch(() => undefined);
  if (state.adminApi) await state.adminApi.dispose().catch(() => undefined);
  state.employeeContext = null;
  state.adminContext = null;
  state.browser = null;
  state.employeeApi = null;
  state.adminApi = null;
}

function writeResult(result, opts) {
  result.harness.output = opts.output;
  mkdirSync(path.dirname(opts.output), { recursive: true });
  const json = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(opts.output, json, "utf8");
  result.harness.outputBytes = Buffer.byteLength(json);
}

function playwrightVersion() {
  try {
    const require = createRequire(import.meta.url);
    let directory = path.dirname(require.resolve("playwright"));
    for (let depth = 0; depth < 5; depth += 1) {
      try {
        const pkg = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
        if (pkg.name === "playwright" && pkg.version) return pkg.version;
      } catch {
        // keep walking up
      }
      directory = path.dirname(directory);
    }
  } catch {
    // version is informational only
  }
  return null;
}

// ---- main flow -------------------------------------------------------------

function baseResult(opts) {
  return {
    harness: {
      name: "remote-browser-latency",
      version: 1,
      label: opts.label,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
    },
    environment: {
      host: {
        platform: os.platform(),
        release: os.release(),
        version: os.version(),
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model ?? null,
        totalMemoryBytes: os.totalmem(),
      },
      node: process.version,
      playwright: null,
      docker: null,
      git: null,
      images: null,
      containers: null,
      page: { animatedUrl: opts.animatedUrl, staticUrl: opts.staticUrl },
    },
    settings: {
      repoDir: opts.repoDir,
      baseUrl: opts.baseUrl,
      testPageUrl: opts.testPageUrl,
      quality: opts.quality,
      scenarios: opts.scenarios,
      probes: opts.probes,
      probeIntervalMs: opts.probeIntervalMs,
      warmupProbes: opts.warmupProbes,
      probeTimeoutMs: opts.probeTimeoutMs,
      maxProbeFailures: opts.maxProbeFailures,
      animationWindowMs: opts.animationWindowMs,
      pingCount: opts.pingCount,
      pingGapMs: opts.pingGapMs,
      pingTimeoutMs: opts.pingTimeoutMs,
      httpRttSamples: opts.httpRttSamples,
      httpRttWarmup: opts.httpRttWarmup,
      bufferedSampleMs: opts.bufferedSampleMs,
      containerServices: opts.containerServices,
      containerStats: opts.containerStats,
      viewport: opts.viewport,
      colorTolerance: { initial: COLOR_TOLERANCE.initial, palette: COLOR_TOLERANCE.palette },
      initialColor: INITIAL_COLOR,
      palette: PALETTE,
      pageTitle: PAGE_TITLES,
      probeKeys: KEY_ORDER,
      notes: [
        "input->display = local UI WebSocket send timestamp to first matching JPEG drawImage() or video requestVideoFrameCallback(). Both are rendering proxies, not physical display timestamps.",
        "Frames are matched by the centre pixel of a 42vmin solid centre tile; the remote page is fully deterministic and makes no network requests.",
        "Delivered FPS = binary JPEG frames or WebRTC inbound-rtp framesReceived delta per second. Drawn FPS counts canvas draws or video frame callbacks.",
        "Network separation: HTTP RTT (local browser -> app /healthz) and WS ping/pong RTT (local UI -> app relay -> browser agent -> back) are measured separately.",
        "The static scenario (?anim=0) has no background animation. WebRTC may also send idle frames.",
        "Static readiness is forced with the reset key (r): a static page's first paint frame can be dropped by the 70 ms minimum-interval throttle, leaving no further damage to reveal it.",
      ],
    },
    setup: null,
    transport: { httpRtt: null },
    scenarios: {},
    summary: null,
    error: null,
  };
}

async function execute(result, opts, state) {
  const instrumentation = readFileSync(new URL("./latency-instrumentation.js", import.meta.url), "utf8");
  const initConfig = {
    initialRgb: INITIAL_COLOR,
    initialTolerance: COLOR_TOLERANCE.initial,
    paletteTolerance: COLOR_TOLERANCE.palette,
    bufferedSampleMs: opts.bufferedSampleMs,
  };
  const initScript = `window.__rbLatencyConfig = ${JSON.stringify(initConfig)};\n${instrumentation}`;

  result.environment.git = getGitInfo(opts.repoDir);
  result.environment.docker = getDockerVersions();
  result.environment.images = getImageInfo([
    "remote-browser-app:e2e",
    "remote-browser-agent:e2e",
    "remote-browser-egress:e2e",
  ]);
  console.log(`[latency] repo=${opts.repoDir} commit=${result.environment.git.commit ?? "n/a"}`);

  let containers = null;
  if (opts.containerStats) {
    try {
      containers = await resolveContainers(opts.repoDir, opts.containerServices);
      result.environment.containers = containers;
    } catch (error) {
      result.environment.containerStatsError = error && error.message ? error.message : String(error);
      console.warn(`[latency] container stats unavailable: ${result.environment.containerStatsError}`);
    }
  }

  state.adminApi = await request.newContext({ baseURL: opts.baseUrl });
  state.employeeApi = await request.newContext({ baseURL: opts.baseUrl });
  state.browser = await chromium.launch({ headless: true });
  result.environment.playwright = {
    version: playwrightVersion(),
    chromiumVersion: state.browser.version(),
  };

  const adminSession = await loginAndPreparePassword(
    state.adminApi,
    opts.baseUrl,
    opts.adminUsername,
    opts.adminTempPassword,
    opts.adminPassword,
  );
  console.log(`[latency] admin ${opts.adminUsername} logged in${adminSession.changed ? " (password changed)" : ""}`);

  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const employeeUsername = `latency_worker_${suffix}`;
  const createEmployee = await expectOk(
    await state.adminApi.post("/api/admin/users", {
      headers: csrfHeaders(adminSession.csrf, opts.baseUrl),
      data: {
        username: employeeUsername,
        displayName: "Latency Worker",
        role: "employee",
        password: opts.employeeTempPassword,
      },
    }),
    "create employee",
  );
  const employee = (await createEmployee.json()).user;
  const employeeSession = await loginAndPreparePassword(
    state.employeeApi,
    opts.baseUrl,
    employeeUsername,
    opts.employeeTempPassword,
    opts.employeePassword,
  );
  await expectOk(
    await state.employeeApi.put("/api/workspace/preferences", {
      headers: csrfHeaders(employeeSession.csrf, opts.baseUrl),
      data: { quality: opts.quality },
    }),
    "set employee quality preference",
  );
  console.log(`[latency] employee ${employeeUsername} prepared; quality=${opts.quality}`);

  const preparedResponse = await expectOk(
    await state.adminApi.post(`/api/admin/users/${employee.id}/prepare-workspace`, {
      headers: csrfHeaders(adminSession.csrf, opts.baseUrl),
    }),
    "prepare workspace",
  );
  const prepared = await preparedResponse.json();
  result.setup = {
    adminUsername: opts.adminUsername,
    adminPasswordChanged: adminSession.changed,
    employee: { id: employee.id, username: employeeUsername },
    slotId: prepared.slotId,
    prepareUrl: prepared.prepareUrl,
    quality: opts.quality,
    startedAt: new Date().toISOString(),
  };
  console.log(`[latency] preparing ${prepared.slotId}`);

  // ---- admin preparation: open the slot and navigate the remote page ------
  state.adminContext = await state.browser.newContext({ viewport: opts.viewport });
  await state.adminContext.addInitScript({ content: initScript });
  await state.adminContext.addCookies((await state.adminApi.storageState()).cookies);
  state.adminPage = await state.adminContext.newPage();
  await state.adminPage.goto(`${opts.baseUrl}${prepared.prepareUrl}`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await waitForOnline(state.adminPage, 90_000);
  await assertInstrumentation(state.adminPage, "admin");
  await navigateRemote(state.adminPage, opts.animatedUrl);
  const adminTitleSeen = await waitForTabsTitle(state.adminPage, PAGE_TITLES.animated, 30_000);
  if (!adminTitleSeen) console.warn("[latency] admin: animated page tab title was not observed; waiting for the tile colour");
  await waitForInitial(state.adminPage, 45_000);
  console.log(`[latency] admin navigation to ${opts.animatedUrl} produced the initial tile`);
  await state.adminPage.getByRole("button", { name: "Завершить и передать", exact: true }).click();
  await state.adminPage.waitForURL("**/admin/users", { timeout: 60_000 });
  await state.adminContext.close();
  state.adminContext = null;
  state.adminPage = null;
  console.log("[latency] preparation finished and handed over");

  // ---- employee workspace --------------------------------------------------
  state.employeeContext = await state.browser.newContext({ viewport: opts.viewport });
  await state.employeeContext.addInitScript({ content: initScript });
  state.employeePage = await state.employeeContext.newPage();
  await state.employeePage.goto(`${opts.baseUrl}/login`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await state.employeePage.locator('input[name="username"]').fill(employeeUsername);
  await state.employeePage.locator('input[name="password"]').fill(opts.employeePassword);
  await state.employeePage.locator('button[type="submit"]').click();
  await state.employeePage.waitForURL("**/workspace", { timeout: 60_000 });
  await waitForOnline(state.employeePage, 90_000);
  await assertInstrumentation(state.employeePage, "employee");

  let initialReady = await waitForInitial(state.employeePage, 30_000, true);
  if (!initialReady) {
    console.warn("[latency] employee: latency page not visible after login; navigating explicitly");
    const titleSeen = await waitForTabsTitle(state.employeePage, PAGE_TITLES.animated, 5000);
    if (!titleSeen) {
      await navigateRemote(state.employeePage, opts.animatedUrl);
    }
    await waitForTabsTitle(state.employeePage, PAGE_TITLES.animated, 30_000);
    await waitForInitial(state.employeePage, 45_000);
    initialReady = true;
  }
  const focusInfo = await focusKeyboardCapture(state.employeePage);
  result.setup.focus = focusInfo;
  result.setup.employeeReadyAt = new Date().toISOString();
  console.log(`[latency] employee workspace online; initial tile visible; keyboard focus=${focusInfo.method}`);

  result.transport.httpRtt = await measureHttpRtt(state.employeePage, opts);

  // ---- animated scenario ---------------------------------------------------
  if (opts.scenarios.includes("animated")) {
    await state.employeePage.evaluate(() => window.__rbLatency.resetScenario());
    await waitForInitial(state.employeePage, 30_000);
    await waitForStreaming(state.employeePage, 6, 15_000);
    const scenario = await runScenario({
      page: state.employeePage,
      opts,
      name: "animated",
      animated: true,
      adminApi: state.adminApi,
      employeeId: employee.id,
      containers,
    });
    result.scenarios.animated = scenario;
    console.log(
      `[latency] animated scenario finished: probes ${scenario.probes.done}/${scenario.probes.count} ok, input->display p50=${fmt(scenario.probes.inputToDrawMs.p50)}ms p95=${fmt(scenario.probes.inputToDrawMs.p95)}ms`,
    );
  }

  // ---- static scenario ------------------------------------------------------
  if (opts.scenarios.includes("static")) {
    await state.employeePage.evaluate(() => window.__rbLatency.resetScenario());
    await navigateRemote(state.employeePage, opts.staticUrl);
    const staticTitleSeen = await waitForTabsTitle(state.employeePage, PAGE_TITLES.static, 20_000);
    if (!staticTitleSeen) {
      const diagnostics = await pageDiagnostics(state.employeePage);
      throw new Error(
        `static page title "${PAGE_TITLES.static}" was not observed after navigation; diagnostics=${JSON.stringify(diagnostics)}`,
      );
    }
    // The first paint frame of a static page can be coalesced/dropped by the
    // stream's minimum-interval throttle right after the animated page. Give
    // the old-frame stream time to stop, then drive a known initial-blue frame
    // with the reset key. The visible reset counter changes on every press, so
    // each retry generates fresh damage even though the tile stays blue.
    await sleep(600);
    await focusKeyboardCapture(state.employeePage);
    let staticInitial = await waitForInitial(state.employeePage, 500, true);
    for (let attempt = 1; attempt <= 4 && !staticInitial; attempt += 1) {
      await state.employeePage.keyboard.press(RESET_KEY);
      staticInitial = await waitForInitial(state.employeePage, 2500, true);
      if (!staticInitial) await sleep(250);
    }
    if (!staticInitial) await waitForInitial(state.employeePage, 5000);
    // Keep more than one 70 ms stream interval between the last forced frame
    // and the first warm-up key so that frame is not dropped either.
    await sleep(250);
    await focusKeyboardCapture(state.employeePage);
    const scenario = await runScenario({
      page: state.employeePage,
      opts,
      name: "static",
      animated: false,
      adminApi: state.adminApi,
      employeeId: employee.id,
      containers,
    });
    result.scenarios.static = scenario;
    console.log(
      `[latency] static scenario finished: probes ${scenario.probes.done}/${scenario.probes.count} ok, input->display p50=${fmt(scenario.probes.inputToDrawMs.p50)}ms p95=${fmt(scenario.probes.inputToDrawMs.p95)}ms`,
    );
  }

  result.setup.finishedAt = new Date().toISOString();
}

async function main() {
  const opts = resolveOptions(process.argv.slice(2));
  const result = baseResult(opts);
  const state = {};
  const started = Date.now();
  let exitCode = 0;
  try {
    await execute(result, opts, state);
  } catch (error) {
    exitCode = 1;
    result.error = {
      name: error && error.name ? error.name : "Error",
      message: error && error.message ? error.message : String(error),
      stack: String(error && error.stack ? error.stack : "").split("\n").slice(0, 10),
    };
    console.error(`[latency] FAILED: ${result.error.message}`);
    await captureFailureArtifacts(result, opts, state);
  } finally {
    await cleanup(state);
    result.harness.finishedAt = new Date().toISOString();
    result.harness.durationMs = Date.now() - started;
    try {
      result.summary = buildFinalSummary(result);
    } catch (error) {
      result.summaryError = error && error.message ? error.message : String(error);
    }
    if (!exitCode) {
      if (result.error) {
        exitCode = 1;
      } else {
        for (const scenario of Object.values(result.scenarios)) {
          if (scenario.error) exitCode = 1;
        }
      }
    }
    try {
      writeResult(result, opts);
    } catch (error) {
      exitCode = 1;
      console.error(`[latency] could not write report: ${error && error.message ? error.message : error}`);
    }
    printSummary(result, opts);
  }
  process.exitCode = exitCode;
}

void main();
