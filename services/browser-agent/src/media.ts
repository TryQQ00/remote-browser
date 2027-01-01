import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { CDPSession } from "playwright";
import { agentEventSchema, type AgentEvent, type ClientMessage, type StreamQuality } from "@rb/protocol";

type Size = { width: number; height: number };
export type Geometry = Size & { left: number; top: number; windowWidth: number; windowHeight: number };

// Measure the page in the undecorated client XID. In headed Chrome the side
// and bottom frame widths are equal. Unknown decorations must fail closed.
export function pageCrop(outer: Size, inner: Size, viewport: Size): Geometry {
  const left = (outer.width - inner.width) / 2;
  const top = outer.height - inner.height - left;
  if (!Number.isInteger(left) || left < 0 || left > 16 || top < 32 || top > 240 ||
      !Number.isInteger(top) || viewport.width > inner.width || viewport.height > inner.height) {
    throw Error("unsafe_crop");
  }
  return { ...viewport, left, top, windowWidth: outer.width, windowHeight: outer.height };
}

export async function measureWindow(cdp: CDPSession, viewport: Size): Promise<Geometry> {
  const { windowId, bounds } = await cdp.send("Browser.getWindowForTarget");
  if (bounds.windowState !== "normal") throw Error("window_state");
  // Only grow an existing window. No Chrome flags, profile settings or zoom
  // changes. Clear overrides briefly while capture is paused, on resize only.
  const width = Math.max(bounds.width ?? 0, viewport.width + 16);
  const height = Math.max(bounds.height ?? 0, viewport.height + 144);
  if (width !== bounds.width || height !== bounds.height) {
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { width, height } });
  }
  await cdp.send("Emulation.clearDeviceMetricsOverride");
  try {
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id, worldName: "rb-capture",
    });
    for (let attempt = 0; attempt < 12; attempt++) {
      const current = (await cdp.send("Browser.getWindowBounds", { windowId })).bounds;
      const { result } = await cdp.send("Runtime.evaluate", {
        contextId: executionContextId, returnByValue: true,
        expression: "[outerWidth,outerHeight,innerWidth,innerHeight,devicePixelRatio]",
      });
      const [ow, oh, iw, ih, dpr] = result.value as number[];
      if (current.width === width && current.height === height && ow === width && oh === height &&
          dpr === 1 && iw && ih && iw >= viewport.width && ih >= viewport.height) {
        try { return pageCrop({ width, height }, { width: iw, height: ih }, viewport); }
        catch { /* wait for Chrome's asynchronous resize */ }
      }
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw Error("window_geometry");
  } finally {
    await cdp.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: false });
  }
}

export class VideoSender {
  private child: ChildProcessWithoutNullStreams | null = null;
  private closed = false;
  private lastActivity = 0;
  private lastRestart = 0;
  private timer: NodeJS.Timeout | null = null;
  private generation = 0;
  private source?: Size & { cdp: CDPSession; pid: number };

  constructor(
    private readonly send: (event: AgentEvent) => void,
    private readonly fail: (reason: string) => void,
  ) {}

  private write(cmd: string, fields: object = {}) {
    const stdin = this.child?.stdin;
    if (this.closed || !stdin?.writable) return;
    if (stdin.writableLength > 65536) return this.failure("sender_blocked");
    stdin.write(JSON.stringify({ ...fields, cmd }) + "\n");
  }

  private failure(reason: string) {
    if (this.closed) return;
    this.close();
    this.fail(reason);
  }

  private deadline(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.failure("media_timeout"), ms);
    this.timer.unref();
  }

  private launch() {
    // Drop agent authentication keys and unrelated environment variables.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      key.startsWith("WEBRTC_") || ["PATH", "DISPLAY", "HOME", "XDG_RUNTIME_DIR", "TMPDIR"].includes(key)));
    const child = spawn("/usr/local/bin/rb-media", [], { env });
    this.child = child;
    this.deadline(25_000);
    child.stderr.resume();
    child.stdin.on("error", () => this.failure("sender_closed"));
    child.on("error", () => this.failure("sender_unavailable"));
    child.on("exit", () => this.failure("sender_exited"));
    createInterface({ input: child.stdout }).on("line", line => {
      if (this.closed) return;
      try {
        const { event, ...fields } = JSON.parse(line);
        if (event === "state") {
          if (fields.state === "connected" && this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
          }
          return;
        }
        if (event === "error") {
          const code = /^[a-z_]{1,48}$/.test(fields.reason) ? fields.reason : "sender_failure";
          return this.failure(code);
        }
        const parsed = agentEventSchema.safeParse({ ...fields, type: "rtc." + event });
        if (parsed.success) this.send(parsed.data);
      } catch { this.failure("sender_protocol"); }
    });
  }

  pause() {
    this.source = undefined;
    this.generation++;
    this.write("pause");
  }

  async show(cdp: CDPSession, pid: number | undefined, viewport: Size, quality: StreamQuality) {
    if (this.closed) return;
    const source = this.source;
    if (source && source.cdp === cdp && source.pid === pid &&
        source.width === viewport.width && source.height === viewport.height) return;
    this.pause();
    const current = this.generation;
    try {
      if (!pid) return this.failure("headed_required");
      const geometry = await measureWindow(cdp, viewport);
      const metrics = await cdp.send("Page.getLayoutMetrics");
      if (this.closed || current !== this.generation) return;
      if (!metrics.cssLayoutViewport.clientWidth || !metrics.cssLayoutViewport.clientHeight) throw Error();
      const start = !this.child;
      if (start) this.launch();
      this.source = { cdp, pid, ...viewport };
      this.write(start ? "start" : "resize", { pid, ...geometry, quality });
    } catch {
      if (current === this.generation) this.failure("window_geometry");
    }
  }

  handle(message: ClientMessage) {
    switch (message.type) {
      case "rtc.answer": this.write("answer", { sdp: message.sdp }); break;
      case "rtc.candidate": this.write("candidate", { candidate: message.candidate }); break;
      case "rtc.network": this.write("network", message); break;
      case "rtc.restart":
        if (Date.now() - this.lastRestart < 5000) return;
        this.lastRestart = Date.now();
        this.deadline(15_000);
        this.write("restart");
        break;
      case "rtc.fallback": this.failure(message.reason); break;
      case "stream": this.write("quality", { quality: message.quality }); break;
      default:
        if (Date.now() - this.lastActivity > 120) {
          this.lastActivity = Date.now();
          this.write("activity");
        }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    const child = this.child;
    if (!child) return;
    child.stdin.end('{"cmd":"stop"}\n');
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 750);
    kill.unref();
    child.once("exit", () => clearTimeout(kill));
    this.child = null;
  }
}
