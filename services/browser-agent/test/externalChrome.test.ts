import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildExternalChromeArgs } from "../src/externalChrome.js";

describe("headed Google Chrome launch arguments", () => {
  test("uses normal-user flags without headless or Chromium-only policy flags", () => {
    const args = buildExternalChromeArgs({
      egressProxy: "http://egress-proxy:3128",
      locale: "ru-RU",
    });
    assert.ok(args.includes("--no-first-run"));
    assert.ok(args.includes("--no-default-browser-check"));
    assert.ok(args.includes("--password-store=basic"));
    assert.ok(args.includes("--disable-dev-shm-usage"));
    assert.ok(args.includes("--proxy-server=http://egress-proxy:3128"));
    assert.ok(args.includes("--proxy-bypass-list=<-loopback>"));
    assert.ok(args.includes("--lang=ru-RU"));
    for (const forbidden of [
      "--headless",
      "--disable-gpu",
      "--disable-extensions",
      "--disable-sync",
      "--disable-background-timer-throttling",
    ]) {
      assert.ok(!args.some((arg) => arg === forbidden || arg.startsWith(`${forbidden}=`)));
    }
  });

  test("does not add proxy arguments when no egress proxy is configured", () => {
    const args = buildExternalChromeArgs({});
    assert.ok(!args.some((arg) => arg.startsWith("--proxy-")));
    assert.ok(!args.some((arg) => arg.startsWith("--lang=")));
  });
});
