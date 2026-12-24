import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { clientMessageSchema } from "@rb/protocol";
import {
  buildTabSession,
  isRestorableTabUrl,
  normalizeStartupTabUrl,
  readTabSession,
  writeTabSession,
} from "../src/tabSession.js";

describe("tab session persistence", () => {
  test("keeps only web URLs and remaps the active tab", () => {
    assert.equal(isRestorableTabUrl("https://example.com/path"), true);
    assert.equal(isRestorableTabUrl("http://example.com"), true);
    assert.equal(isRestorableTabUrl("about:blank"), false);
    assert.equal(isRestorableTabUrl("file:///etc/passwd"), false);
    assert.equal(isRestorableTabUrl("chrome://settings"), false);
    const session = buildTabSession(
      [
        { url: "about:blank" },
        { url: "https://example.com/one" },
        { url: "file:///tmp/a" },
        { url: "https://example.com/two" },
      ],
      3,
    );
    assert.deepEqual(session?.tabs, [
      { url: "https://example.com/one" },
      { url: "https://example.com/two" },
    ]);
    assert.equal(session?.activeIndex, 1);
    assert.equal(buildTabSession([{ url: "about:blank" }], 0), null);
  });

  test("round-trips a manifest and ignores malformed files", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "rb-tabs-"));
    const file = path.join(directory, ".remote-browser-tabs.json");
    try {
      const session = buildTabSession([{ url: "https://example.com/a" }], 0);
      assert.ok(session);
      await writeTabSession(file, session);
      const read = await readTabSession(file);
      assert.deepEqual(read?.tabs, session.tabs);
      assert.equal(read?.activeIndex, 0);
      await writeTabSession(file, null);
      assert.equal(await readTabSession(file), null);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("starts restored login tabs at the origin root", () => {
    assert.equal(
      normalizeStartupTabUrl("https://claude.ai/login", "https://claude.ai/"),
      "https://claude.ai/",
    );
    assert.equal(
      normalizeStartupTabUrl("https://claude.ai/login?redirect=1", "https://claude.ai/"),
      "https://claude.ai/",
    );
    assert.equal(
      normalizeStartupTabUrl("https://example.com/login", "https://example.com/home"),
      "https://example.com/home",
    );
    assert.equal(
      normalizeStartupTabUrl("https://example.com/other", "https://example.com/home"),
      "https://example.com/other",
    );
    assert.equal(normalizeStartupTabUrl("not a url", "https://claude.ai/"), "not a url");
  });
});

describe("visibility stream control", () => {
  test("the protocol accepts visibility changes for the active tab", () => {
    assert.equal(clientMessageSchema.safeParse({ type: "visibility", hidden: true }).success, true);
    assert.equal(clientMessageSchema.safeParse({ type: "visibility", hidden: false }).success, true);
    assert.equal(clientMessageSchema.safeParse({ type: "visibility" }).success, false);
  });
});
