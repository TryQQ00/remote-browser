import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ClientMessage } from "@rb/protocol";
import { BrowserConnection } from "../src/browserConnection.js";

const flush = () => new Promise(resolve => setImmediate(resolve));
const config = { type: "rtc.config", generation: 1, fallback: true, relayOnly: false, iceServers: [] };
const failure = { type: "rtc.fallback", generation: 1, reason: "sender_exited" };

async function setup(t: TestContext, hidden = false) {
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    sent: ClientMessage[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: unknown }) => void;
    onclose?: (event: { code: number }) => void;
    constructor() { sockets.push(this); }
    deliver(message: unknown) {
      this.onmessage?.({ data: message instanceof ArrayBuffer ? message : JSON.stringify(message) });
    }
    ready() { this.onopen?.(); this.deliver({ type: "ready" }); }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  }
  const peers: Peer[] = [];
  class Peer {
    closed = false;
    constructor() { peers.push(this); }
    close() { this.closed = true; }
  }
  let counter = 0;
  let expired = 0;
  let frames = 0;
  let tickets = 0;
  const timers = new Map<number, () => void>();
  const schedule = (f: () => void) => { timers.set(++counter, f); return counter; };
  const cancel = (id: number) => timers.delete(id);
  const window = Object.assign(new EventTarget(), {
    location: { protocol: "https:", host: "test.invalid" },
    setTimeout: schedule, clearTimeout: cancel, setInterval: schedule, clearInterval: cancel,
  });
  const document = Object.assign(new EventTarget(), { hidden });
  const fetch = async () => Response.json({ ticket: "dummy-" + ++tickets });
  for (const [key, value] of Object.entries({ window, document, fetch, WebSocket: Socket, RTCPeerConnection: Peer })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const connection = new BrowserConnection({
    onEvent() {}, onFrame() { ++frames; }, onPlayback() {}, onStatus() {},
    onAuthExpired() { ++expired; }, onAuthRefresh() {},
  }, { video: {} as HTMLVideoElement });
  connection.start();
  await flush();
  const ws = sockets[0]!;
  ws.ready();
  return {
    connection, sockets, peers, timers, ws, window,
    counts: () => ({ expired, frames, tickets }),
    visibility(value: boolean) {
      document.hidden = value;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    fire() {
      const [id, callback] = [...timers][0]!;
      timers.delete(id);
      callback();
    },
  };
}

test("visible ready sends no redundant show or identical resize, hidden ready pauses once", async t => {
  for (const hidden of [false, true]) {
    const { connection, ws, visibility, timers } = await setup(t, hidden);
    visibility(hidden);
    visibility(!hidden);
    visibility(!hidden);
    const resize = { type: "resize", width: 1280, height: 720 } as const;
    connection.send(resize);
    connection.send(resize);
    connection.send({ ...resize, width: 1320 });
    assert.deepEqual(ws.sent.slice(1), [
      ...(hidden ? [{ type: "visibility", hidden: true }] : []),
      { type: "visibility", hidden: !hidden },
      resize,
      { ...resize, width: 1320 },
    ]);
    connection.stop();
    assert.equal(timers.size, 0);
  }
});

test("WSS loss cancels a pending media retry and reauthenticates without replaying input", async t => {
  const { connection, ws, sockets, peers, counts, timers, fire } = await setup(t);
  ws.deliver(config);
  connection.send({ type: "insertText", text: "пример" });
  ws.deliver(failure);
  ws.deliver(new ArrayBuffer(16));
  fire();
  assert.equal(ws.sent.at(-1)?.type, "rtc.retry");
  const oldTimeout = [...timers.values()][0]!;
  ws.close();
  assert.equal(timers.size, 1);
  fire();
  await flush();
  const fresh = sockets.at(-1)!;
  fresh.ready();
  fresh.deliver(config);
  ws.deliver({ ...config, generation: 2 });
  ws.deliver(failure);
  ws.deliver(new ArrayBuffer(32));
  oldTimeout();
  assert.deepEqual(fresh.sent.map(m => m.type), ["auth"]);
  assert.deepEqual(counts(), { expired: 0, frames: 1, tickets: 2 });
  assert.equal(peers.filter(p => !p.closed).length, 1);
  connection.stop();
  assert.equal(timers.size, 0);
  assert.ok(peers.every(p => p.closed));
});

for (const code of [4001, 4002, 4003, 4004]) {
  test(`close ${code} during media retry releases everything and prevents automatic reconnect`, async t => {
    const { connection, ws, counts, timers, peers, fire, window, visibility } = await setup(t);
    ws.deliver(config);
    ws.deliver(failure);
    fire();
    const before = ws.sent.length;
    ws.close(code);
    visibility(true);
    visibility(false);
    window.dispatchEvent(new Event("online"));
    await flush();
    assert.equal(timers.size, 0);
    assert.deepEqual(counts(), { expired: code === 4001 ? 0 : 1, frames: 0, tickets: 1 });
    assert.equal(ws.sent.length, before);
    assert.ok(peers.every(p => p.closed));
    connection.stop();
  });
}
