import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fsp from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright";

export interface ExternalChromeOptions {
  executablePath: string;
  profileDir: string;
  args: string[];
  env: Record<string, string>;
  startupTimeoutMs?: number;
}

export interface ExternalChromeHandle {
  browser: Browser;
  context: BrowserContext;
  process: ChildProcess;
}

export interface ExternalChromeArgOptions {
  egressProxy?: string;
  locale?: string;
}

/**
 * Minimal, normal-user launch flags. This intentionally does not use the
 * headless-oriented flags from the Chromium launch path: Cloudflare challenges
 * the Playwright Chromium build even when it is headed, while a normally
 * launched Google Chrome passes with this smaller set of flags.
 */
export function buildExternalChromeArgs(options: ExternalChromeArgOptions): string[] {
  const args = [
    "--no-first-run",
    "--no-default-browser-check",
    "--password-store=basic",
    "--disable-dev-shm-usage",
  ];
  if (options.egressProxy) {
    args.push(
      `--proxy-server=${options.egressProxy}`,
      "--proxy-bypass-list=<-loopback>",
    );
  }
  if (options.locale) {
    args.push(`--lang=${options.locale}`);
  }
  return args;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (processExited(child)) return true;
  const exitPromise = once(child, "exit").then(() => true);
  return Promise.race([
    exitPromise,
    delay(timeoutMs).then(() => processExited(child)),
  ]);
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (processExited(child)) return;
  child.kill("SIGTERM");
  if (await waitForExit(child, 5_000)) return;
  if (!processExited(child)) {
    child.kill("SIGKILL");
    await waitForExit(child, 2_000);
  }
}

async function waitForDevtoolsPort(
  profileDir: string,
  child: ChildProcess,
  timeoutMs: number,
): Promise<number> {
  const portFile = path.join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (processExited(child)) {
      throw new Error("Chrome exited before its DevTools port became available");
    }
    try {
      const contents = await fsp.readFile(portFile, "utf8");
      const firstLine = contents.split(/\r?\n/, 1)[0]?.trim() ?? "";
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return port;
      }
    } catch {
      // Chrome has not written the port file yet.
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for Chrome DevToolsActivePort");
}

async function waitForCdp(
  port: number,
  child: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (processExited(child)) {
      throw new Error("Chrome exited before the DevTools endpoint became available");
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return;
    } catch {
      // DevTools endpoint is not ready yet.
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for Chrome DevTools endpoint");
}

export async function launchExternalChrome(
  options: ExternalChromeOptions,
): Promise<ExternalChromeHandle> {
  await fsp.rm(path.join(options.profileDir, "DevToolsActivePort"), { force: true });
  const args = [
    `--user-data-dir=${options.profileDir}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    "--window-position=0,0",
    "--window-size=1600,1000",
    ...options.args,
    "about:blank",
  ];
  let stderrTail = "";
  const child = spawn(options.executablePath, args, {
    env: options.env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  const spawnState: { error: Error | null } = { error: null };
  child.on("error", (error) => {
    spawnState.error = error;
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrTail = `${stderrTail}${String(chunk)}`.slice(-4_000);
  });

  let browser: Browser | null = null;
  try {
    if (child.pid === undefined) {
      await delay(50);
      throw new Error(spawnState.error?.message ?? "Chrome process could not be started");
    }
    const port = await waitForDevtoolsPort(
      options.profileDir,
      child,
      options.startupTimeoutMs ?? 30_000,
    );
    await waitForCdp(port, child, options.startupTimeoutMs ?? 30_000);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
      timeout: options.startupTimeoutMs ?? 30_000,
    });
    const context = browser.contexts()[0];
    if (!context) {
      throw new Error("Chrome did not expose a default browser context");
    }
    return { browser, context, process: child };
  } catch (error) {
    if (browser) {
      await Promise.race([
        browser.close().catch(() => undefined),
        delay(2_000),
      ]);
    }
    await terminateChild(child);
    const detail = stderrTail.trim();
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(detail ? `${message}: ${detail}` : message);
  }
}

export async function stopExternalChrome(handle: ExternalChromeHandle): Promise<void> {
  await terminateChild(handle.process);
  await Promise.race([
    handle.browser.close().catch(() => undefined),
    delay(2_000),
  ]);
}
