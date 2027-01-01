import { test } from "node:test";
import assert from "node:assert/strict";
import { VideoSender, pageCrop } from "../src/media.js";

test("measured X11 geometry never includes address bar, frame or extra window area", () => {
  const window = { width: 1600, height: 1000 };
  const page = { width: 1592, height: 909 };
  const viewport = { width: 1280, height: 800 };
  assert.deepEqual(pageCrop(window, page, viewport), {
    left: 4, top: 87, ...viewport, windowWidth: 1600, windowHeight: 1000,
  });
  assert.throws(() => pageCrop(window, page, { width: 1600, height: 900 }));
  assert.throws(() => pageCrop(window, { ...page, width: 1589 }, viewport));
  assert.throws(() => pageCrop(window, window, viewport));
});

test("a missing Chrome PID fails closed and only requests one fallback", async () => {
  const reasons: string[] = [];
  const sender = new VideoSender(() => assert.fail("unexpected data"), r => reasons.push(r));
  await sender.show({} as never, undefined, { width: 1280, height: 800 }, "balanced");
  sender.handle({ type: "rtc.restart" });
  sender.handle({ type: "rtc.fallback", reason: "timeout" });
  sender.close();
  assert.deepEqual(reasons, ["headed_required"]);
});

test("sender teardown prevents late commands from reopening the stream", () => {
  const sender = new VideoSender(() => assert.fail("late data"), () => assert.fail("late failure"));
  sender.close();
  sender.handle({ type: "rtc.fallback", reason: "timeout" });
  sender.close();
});

test("repeat show of the same target keeps one encoder, a real switch rechecks the crop", async () => {
  const commands: string[] = [];
  let measured = 0;
  const cdp = { send: async (method: string) => {
    const bounds = { width: 1400, height: 900, windowState: "normal" };
    switch (method) {
      case "Browser.getWindowForTarget": measured++; return { windowId: 1, bounds };
      case "Browser.getWindowBounds": return { bounds };
      case "Page.getFrameTree": return { frameTree: { frame: { id: "1" } } };
      case "Page.createIsolatedWorld": return { executionContextId: 1 };
      case "Runtime.evaluate": return { result: { value: [1400,900,1392,808,1] } };
      case "Page.getLayoutMetrics": return { cssLayoutViewport: { clientWidth:1280, clientHeight:720 } };
    }
  } };
  const sender = new VideoSender(() => {}, () => assert.fail("unexpected failure"));
  Object.assign(sender, { child: { stdin: { writable:true, write:(line: string)=>commands.push(JSON.parse(line).cmd) } } });
  const show = (source = cdp, width = 1280) => sender.show(source as never, 42, { width, height:720 }, "balanced");
  await show();
  await show();
  assert.equal(measured, 1);
  sender.pause();
  await show();
  await show(cdp, 1240);
  await show({...cdp}, 1240);
  assert.equal(measured, 4);
  assert.equal(commands.filter(cmd => cmd === "resize").length, 4);
});
