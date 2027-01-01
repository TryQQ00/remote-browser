import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClientMessage } from "@rb/protocol";
import { BrowserManager } from "../src/browserManager.js";

// Keep parsing, command ordering, tab activation and the mutation queue real.
// Only the browser, socket and media endpoints are in memory.
function fixture() {
  const agent = new BrowserManager({ profileDir: "/tmp" } as never, {
    debug() {}, warn() {},
  } as never) as any;
  const calls: string[] = [];
  const replies: { type: string; ok?: boolean; text?: string | null }[] = [];
  const tab = (id: string) => ({
    id, active: id === "a", removed: false, document: 0, navigation: 0, screencastActive: false,
    title: id, url: "about:blank",
    page: {
      closed: false,
      isClosed() { return this.closed; },
      async bringToFront() { calls.push("front:" + id); },
      async close() { this.closed = true; },
      frames: (): Array<{ evaluate(): Promise<string> }> => [],
    },
    cdp: {
      id,
      async send(method: string, args: { text?: string; type?: string }) {
        if (method === "Input.insertText") calls.push(id + ":" + args.text);
        if (method === "Input.dispatchKeyEvent") calls.push(id + ":" + args.type);
        if (method === "Emulation.setDeviceMetricsOverride") calls.push("viewport:" + id);
      },
    },
  });
  const a = tab("a"), b = tab("b");
  agent.context = {};
  agent.tabs = new Map([["a", a], ["b", b]]);
  agent.tabsByPage = new Map([[a.page, a], [b.page, b]]);
  agent.activeTabId = "a";
  agent.scheduleFocusRefresh = agent.schedulePersistTabs = () => {};
  const session = agent.client = {
    ready: true, hidden: false, recovering: false, generation: 1, queue: Promise.resolve(),
    heldKeys: new Map(), pendingTarget: null, quality: "balanced",
    ws: { readyState: 1, send: (data: string) => replies.push(JSON.parse(data)) },
    video: {
      handle() {}, pause() {},
      async show(cdp: { id: string }) { calls.push("show:" + cdp.id); },
    },
  };
  return {
    agent, a, b, calls, replies,
    send(message: ClientMessage) {
      agent.handleClientData(session, Buffer.from(JSON.stringify(message)), false);
    },
    async drain() {
      await session.queue;
      await agent.mutationQueue;
      assert.equal(session.pendingTarget, null);
    },
  };
}

test("a closing destination restores the previous confirmed tab without redirecting queued input", async () => {
  const { agent, b, calls, send, drain } = fixture();
  b.page.bringToFront = async () => {
    b.page.closed = true;
    // The Playwright close event queues removal behind the activation in progress.
    void agent.enqueueMutation(() => agent.removeTabInternal(b, true));
    throw Error("closed");
  };
  send({ type: "tab.switch", tabId: "b" });
  send({ type: "insertText", text: "for-b" });
  await drain();
  assert.equal(agent.tabs.has("b"), false);
  assert.equal(agent.activeTabInternal()?.id, "a");
  assert.deepEqual(calls, ["front:a", "viewport:a", "show:a"]);
});

test("a new page that cannot attach never redirects its queued input to the old tab", async () => {
  const { agent, calls, send, drain } = fixture();
  agent.context.newPage = async () => ({ isClosed: () => false });
  agent.context.newCDPSession = async () => { throw Error("target detached"); };
  send({ type: "tab.new" });
  send({ type: "insertText", text: "for-new" });
  await drain();
  send({ type: "insertText", text: "fresh" });
  await drain();
  assert.deepEqual(calls, ["a:fresh"]);
});

for (const navigated of [true, false]) {
  test(`input queued behind an inactive close respects the original document (commit=${navigated})`, async () => {
    const { a, b, calls, send, drain } = fixture();
    b.page.close = async () => {
      if (navigated) a.document++;
      b.page.closed = true;
    };
    send({ type: "tab.close", tabId: "b" });
    send({ type: "insertText", text: "queued" });
    await drain();
    assert.ok(b.page.closed);
    send({ type: "insertText", text: "fresh" });
    await drain();
    assert.deepEqual(calls, navigated ? ["a:fresh"] : ["a:queued", "a:fresh"]);
  });
}

test("a commit during clipboard preparation cannot cut or read the replacement document", async () => {
  const { a, calls, replies, send, drain } = fixture();
  a.page.frames = () => [{
    async evaluate() {
      a.document++;
      return "new selection";
    },
  }];
  send({ type: "clipboard.cut", requestId: "cut-test" });
  await drain();
  assert.ok(a.document > 0);
  assert.deepEqual(calls, ["front:a"]);
  assert.equal(replies.some(r => r.type === "clipboardResult" && (r.ok || r.text)), false);
});
