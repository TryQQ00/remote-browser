import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { watchFrames } from "../src/media/resumedFrame.js";

function setup(t: TestContext) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const document = { hidden: false };
  Object.defineProperty(globalThis, "document", { configurable: true, value: document });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "document", descriptor);
    else Reflect.deleteProperty(globalThis, "document");
  });
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const video = {
    paused: false, srcObject: {}, videoWidth: 800, videoHeight: 450, currentTime: 0.1, readyState: 4,
  };
  const presented: number[] = [];
  let frame: VideoFrameRequestCallback | undefined;
  const callbacks = {
    requestVideoFrameCallback(cb: VideoFrameRequestCallback) { frame = cb; return 1; },
    cancelVideoFrameCallback() { frame = undefined; },
  };
  return {
    document, video, callbacks, presented,
    callback: () => frame!,
    present(metadata: Partial<VideoFrameCallbackMetadata>) {
      const current = frame!;
      frame = undefined;
      current(now += 50, metadata as VideoFrameCallbackMetadata);
    },
    observe: () => watchFrames(video as unknown as HTMLVideoElement, () => presented.push(now)),
  };
}

test("timeOrigin and epoch receiveTime reject buffered images, including stale callbacks after cancellation", t => {
  const { video, callbacks, callback, present, observe, presented, document } = setup(t);
  Object.assign(video, callbacks);
  const first = observe();
  const late = callback();
  first.stop();
  const current = observe();
  const active = callback();
  late(150, { receiveTime: 110 } as VideoFrameCallbackMetadata);
  assert.equal(callback(), active);
  present({ receiveTime: 80 });
  present({ receiveTime: performance.timeOrigin + 80 });
  assert.deepEqual(presented, []);
  present({ receiveTime: performance.timeOrigin + 200 });
  assert.deepEqual(presented, [250]);
  document.hidden = true;
  present({ receiveTime: 300 });
  assert.deepEqual(presented, [250]);
  current.stop();
  assert.equal(callback(), undefined);
});

test("unknown clocks and missing receiveTime require two distinct presentations", t => {
  const { video, callbacks, present, observe, presented } = setup(t);
  Object.assign(video, callbacks);
  const observer = observe();
  present({ receiveTime: 99_999_999, mediaTime: 0.2 });
  present({ mediaTime: 0.2 });
  assert.deepEqual(presented, []);
  present({ mediaTime: 0.3 });
  assert.deepEqual(presented, [250]);
  observer.stop();
});

test("without video callbacks both new decodes and video playout must progress", t => {
  const { video, observe, presented } = setup(t);
  let composed = 10;
  Object.assign(video, {
    getVideoPlaybackQuality: () => ({ totalVideoFrames: composed + 3, droppedVideoFrames: 3 }),
  });
  const observer = observe();
  observer.sample("stream", 10);
  observer.sample("stream", 11);
  video.currentTime = 0.5;
  observer.sample("stream", 12);
  assert.deepEqual(presented, []);
  composed++;
  observer.sample("stream", 12);
  assert.deepEqual(presented, [100]);
  composed++;
  observer.sample("new", 80);
  assert.deepEqual(presented, [100]);
  observer.stop();
  composed++;
  observer.sample("new", 81);
  assert.deepEqual(presented, [100]);
});

test("older Safari without playout counters requires advancing media time and receiver samples", t => {
  const { video, observe, presented } = setup(t);
  const observer = observe();
  observer.sample("stream", 31);
  observer.sample("stream", 34);
  assert.deepEqual(presented, []);
  video.currentTime = 0.5;
  observer.sample("stream", 35);
  assert.deepEqual(presented, [100]);
  observer.stop();
});
