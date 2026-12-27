/**
 * Constants shared by the latency harness scripts.
 *
 * KEEP IN SYNC with scripts/testing/test-site/latency.html:
 *  - INITIAL_COLOR is the centre tile colour before any key is pressed;
 *  - PALETTE maps keys a..h to the tile colour shown after that keydown.
 * A mismatch is detected during the warm-up probes (see measure-latency.mjs).
 */

export const INITIAL_COLOR = Object.freeze([30, 58, 138]); // #1e3a8a
export const COLOR_TOLERANCE = Object.freeze({
  /** Look for the initial tile colour only in setup, so it can be tight. */
  initial: 45,
  /** Minimum RGB distance between two palette colours is ~99. */
  palette: 60,
});

export const PALETTE = Object.freeze([
  Object.freeze({ key: "a", hex: "#e6194b", rgb: Object.freeze([230, 25, 75]) }),
  Object.freeze({ key: "b", hex: "#3cb44b", rgb: Object.freeze([60, 180, 75]) }),
  Object.freeze({ key: "c", hex: "#ffe119", rgb: Object.freeze([255, 225, 25]) }),
  Object.freeze({ key: "d", hex: "#4363d8", rgb: Object.freeze([67, 99, 216]) }),
  Object.freeze({ key: "e", hex: "#f58231", rgb: Object.freeze([245, 130, 49]) }),
  Object.freeze({ key: "f", hex: "#911eb4", rgb: Object.freeze([145, 30, 180]) }),
  Object.freeze({ key: "g", hex: "#46f0f0", rgb: Object.freeze([70, 240, 240]) }),
  Object.freeze({ key: "h", hex: "#f032e6", rgb: Object.freeze([240, 50, 230]) }),
]);

export const KEY_ORDER = Object.freeze(PALETTE.map((entry) => entry.key));

/**
 * Reset key handled by latency.html: repaints the initial tile and bumps a
 * visible reset counter (so it always produces damage). The harness presses it
 * to force a known initial-blue frame on the static page, where the first
 * paint frame may be dropped by the stream's minimum-interval throttle.
 */
export const RESET_KEY = "r";

/** Tab titles set by latency.html; used to confirm which page is loaded. */
export const PAGE_TITLES = Object.freeze({
  animated: "rb-latency-anim",
  static: "rb-latency-static",
});

export const DEFAULTS = Object.freeze({
  baseUrl: "http://localhost:3100",
  testPageUrl: "http://page.test/",
  adminUsername: "e2e_admin",
  adminTempPassword: "E2eAdminTemp1!",
  adminPassword: "E2eAdminFinal1!",
  employeeTempPassword: "E2eWorkerTemp1!",
  employeePassword: "E2eWorkerFinal1!",
  quality: "balanced",
  scenarios: Object.freeze(["animated", "static"]),
  probes: 50,
  probeIntervalMs: 750,
  warmupProbes: 3,
  probeTimeoutMs: 8000,
  maxProbeFailures: 3,
  animationWindowMs: 10000,
  pingCount: 16,
  pingGapMs: 250,
  pingTimeoutMs: 5000,
  httpRttSamples: 20,
  httpRttWarmup: 3,
  bufferedSampleMs: 100,
  containerServices: Object.freeze(["app", "browser-1", "egress-proxy"]),
  viewport: Object.freeze({ width: 1440, height: 900 }),
});
