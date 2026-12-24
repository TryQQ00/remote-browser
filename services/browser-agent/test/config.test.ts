import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { loadAgentConfig } from "../src/config.js";

const base = {
  AGENT_SHARED_SECRET: "a".repeat(32),
  INTERNAL_API_SECRET: "b".repeat(32),
  APP_INTERNAL_URL: "http://app:3000",
  PROFILE_DIR: "/profile",
};

describe("browser unload configuration", () => {
  test("defaults to two hours and accepts zero as disabled", () => {
    const defaults = loadAgentConfig(base);
    assert.equal(defaults.idleUnloadMs, 120 * 60_000);
    const disabled = loadAgentConfig({ ...base, IDLE_UNLOAD_MINUTES: "0" });
    assert.equal(disabled.idleUnloadMs, null);
    const legacy = loadAgentConfig({ ...base, IDLE_SUSPEND_MINUTES: "45" });
    assert.equal(legacy.idleUnloadMs, 45 * 60_000);
  });
});

describe("browser engine configuration", () => {
  test("defaults to the existing headless Chromium engine", () => {
    const config = loadAgentConfig(base);
    assert.equal(config.browserEngine, "chromium");
    assert.equal(config.browserExecutablePath, undefined);
  });

  test("accepts the headed Google Chrome engine and executable override", () => {
    const config = loadAgentConfig({
      ...base,
      BROWSER_ENGINE: "chrome-headed",
      BROWSER_EXECUTABLE_PATH: "/usr/bin/google-chrome-stable",
    });
    assert.equal(config.browserEngine, "chrome-headed");
    assert.equal(config.browserExecutablePath, "/usr/bin/google-chrome-stable");
  });

  test("rejects an unknown engine", () => {
    assert.throws(() => loadAgentConfig({ ...base, BROWSER_ENGINE: "chromium-headless" }));
  });
});
