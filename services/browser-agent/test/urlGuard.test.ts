import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  isBlockedHostname,
  isSafeDownloadFileName,
  normalizeNavigationUrl,
} from "../src/urlGuard.js";

describe("navigation URL guard", () => {
  test("adds https to host-only input and keeps ports", () => {
    assert.equal(normalizeNavigationUrl("example.com"), "https://example.com/");
    assert.equal(normalizeNavigationUrl("example.com:8080"), "https://example.com:8080/");
    assert.equal(normalizeNavigationUrl("https://example.com/path?q=1"), "https://example.com/path?q=1");
  });

  test("rejects non-http schemes", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<h1>x</h1>",
      "ftp://example.com/",
      "chrome://settings",
    ]) {
      assert.throws(() => normalizeNavigationUrl(url));
    }
  });

  test("rejects local, private, link-local, metadata and single-label hosts", () => {
    for (const host of [
      "localhost",
      "foo.localhost",
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "service",
      "app.internal",
      "printer.local",
    ]) {
      assert.equal(isBlockedHostname(host), true, host);
    }
  });

  test("allows public hosts", () => {
    for (const host of ["example.com", "sub.example.co.uk", "8.8.8.8", "2001:4860:4860::8888"]) {
      assert.equal(isBlockedHostname(host), false, host);
    }
  });

  test("guards download names", () => {
    assert.equal(isSafeDownloadFileName("report.pdf"), true);
    assert.equal(isSafeDownloadFileName(""), false);
    assert.equal(isSafeDownloadFileName("bad\nname"), false);
    assert.equal(isSafeDownloadFileName("x".repeat(513)), false);
  });
});
