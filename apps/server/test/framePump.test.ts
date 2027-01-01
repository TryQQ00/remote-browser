import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { LatestFramePump } from "../src/framePump.js";

function frame(size: number, marker = 0): Buffer {
  const value = Buffer.alloc(size, marker);
  value[0] = 1;
  value[1] = 0xff;
  value[2] = 0xd8;
  return value;
}

class FakeSender {
  open = true;
  buffered = 0;
  frames: Buffer[] = [];
  isOpen(): boolean {
    return this.open;
  }
  bufferedAmount(): number {
    return this.buffered;
  }
  send(value: Buffer): void {
    if (!this.open) throw new Error("closed");
    this.frames.push(value);
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("latest-frame-wins frame pump", () => {
  test("sends frames immediately when the socket has no backlog", () => {
    const sender = new FakeSender();
    const pump = new LatestFramePump(sender, { minBudgetBytes: 0 });
    const first = frame(100);
    const second = frame(100);
    pump.push(first);
    pump.push(second);
    assert.deepEqual(sender.frames, [first, second]);
    assert.deepEqual(pump.getStats(), {
      received: 2,
      sent: 2,
      coalesced: 0,
      dropped: 0,
      bytesReceived: 200,
      bytesSent: 200,
      lastFrameBytes: 100,
      lastSentAt: pump.getStats().lastSentAt,
      bufferedBytes: 0,
      pendingFrames: 0,
      pendingMs: 0,
    });
  });

  test("keeps only the newest pending frame and flushes after the socket drains", async () => {
    const sender = new FakeSender();
    sender.buffered = 1_000_000;
    let now = 0;
    const pump = new LatestFramePump(sender, { retryMs: 1, minBudgetBytes: 64 * 1024, now:() => now });
    const stale = frame(200, 1);
    const middle = frame(200, 2);
    const latest = frame(200, 3);
    pump.push(stale);
    pump.push(middle);
    now += 20;
    pump.push(latest);
    now += 4;
    assert.equal(pump.getStats().pendingFrames, 1);
    assert.equal(pump.getStats().pendingMs, 4);
    assert.equal(sender.frames.length, 0);
    assert.equal(pump.getStats().coalesced, 2);
    assert.equal(pump.getStats().dropped, 0);
    sender.buffered = 0;
    await wait(20);
    assert.deepEqual(sender.frames, [latest]);
    assert.equal(pump.getStats().sent, 1);
  });

  test("drops a pending frame when the client disconnects", async () => {
    const sender = new FakeSender();
    sender.buffered = 1_000_000;
    const pump = new LatestFramePump(sender, { retryMs: 1, minBudgetBytes: 64 * 1024 });
    pump.push(frame(100));
    sender.open = false;
    pump.close();
    assert.equal(pump.getStats().dropped, 1);
    await wait(5);
    assert.equal(sender.frames.length, 0);
  });
});
