import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { LatestFramePump } from "../src/framePump.js";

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
  send(frame: Buffer): void {
    if (!this.open) throw new Error("closed");
    this.frames.push(frame);
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("browser-agent latest-frame-wins pump", () => {
  test("replaces queued frames while the WebSocket is congested", async () => {
    const sender = new FakeSender();
    sender.buffered = 1_000_000;
    const pump = new LatestFramePump(sender, { retryMs: 1, minBudgetBytes: 64 * 1024 });
    const first = Buffer.from("first");
    const second = Buffer.from("second");
    const latest = Buffer.from("latest");
    pump.push(first);
    pump.push(second);
    pump.push(latest);
    assert.equal(sender.frames.length, 0);
    assert.equal(pump.getStats().coalesced, 2);
    sender.buffered = 0;
    await wait(20);
    assert.deepEqual(sender.frames, [latest]);
    assert.equal(pump.getStats().sent, 1);
  });

  test("does not queue when there is no socket backlog", () => {
    const sender = new FakeSender();
    const pump = new LatestFramePump(sender, { minBudgetBytes: 0 });
    pump.push(Buffer.from("one"));
    pump.push(Buffer.from("two"));
    assert.deepEqual(
      sender.frames.map((frame) => frame.toString()),
      ["one", "two"],
    );
  });

  test("does not raise the sustained rate: a later qualifying frame replaces the skipped one", async () => {
    const sender = new FakeSender();
    const pump = new LatestFramePump(sender, {
      minIntervalMs: 20,
      quietMs: 200,
      retryMs: 1,
      minBudgetBytes: 0,
    });
    pump.push(Buffer.from("first"));
    assert.equal(sender.frames.length, 1);
    pump.push(Buffer.from("second"));
    await wait(30);
    assert.equal(sender.frames.length, 1);
    pump.push(Buffer.from("third"));
    assert.equal(sender.frames.length, 2);
    assert.deepEqual(
      sender.frames.map((frame) => frame.toString()),
      ["first", "third"],
    );
    assert.equal(pump.getStats().sent, 2);
  });

  test("sends the last skipped frame after the stream becomes quiet", async () => {
    const sender = new FakeSender();
    const pump = new LatestFramePump(sender, {
      minIntervalMs: 20,
      quietMs: 80,
      retryMs: 1,
      minBudgetBytes: 0,
    });
    pump.push(Buffer.from("first"));
    pump.push(Buffer.from("second"));
    await wait(35);
    assert.deepEqual(
      sender.frames.map((frame) => frame.toString()),
      ["first"],
    );
    await wait(80);
    assert.deepEqual(
      sender.frames.map((frame) => frame.toString()),
      ["first", "second"],
    );
  });

  test("discards a trailing frame when the tab is hidden", async () => {
    const sender = new FakeSender();
    const pump = new LatestFramePump(sender, {
      minIntervalMs: 30,
      retryMs: 1,
      minBudgetBytes: 0,
    });
    pump.push(Buffer.from("visible"));
    pump.push(Buffer.from("stale"));
    pump.clearPending();
    await wait(40);
    assert.deepEqual(
      sender.frames.map((frame) => frame.toString()),
      ["visible"],
    );
    assert.equal(pump.getStats().dropped, 1);
  });
});
