import { createServer, type Server } from "node:http";
import { Bot } from "grammy";
import { AppApi, AppApiError } from "./api.js";
import { loadConfig, type BotConfig } from "./config.js";
import { registerHandlers } from "./handlers.js";
import { createLogger, type BotLogger } from "./logger.js";
import { retryDelayMs } from "./retry.js";

type RuntimeState = "starting" | "ok" | "unconfigured" | "error" | "stopped";

function logFailure(logger: BotLogger, event: string, error: unknown): void {
  if (error instanceof AppApiError) {
    logger.error(event, { status: error.status, code: error.code, detail: error.message });
  } else if (error instanceof Error) {
    logger.error(event, { name: error.name, detail: error.message });
  } else {
    logger.error(event, { detail: String(error) });
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function startHealthServer(config: BotConfig, getState: () => RuntimeState): Promise<Server> {
  const server = createServer((request, response) => {
    if (request.method === "GET" && (request.url === "/healthz" || request.url === "/health")) {
      const status = getState();
      const ok = status === "ok";
      response.writeHead(ok ? 200 : 503, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(
        JSON.stringify({
          status,
          configured: config.token !== null,
        }),
      );
      return;
    }
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.healthPort, config.healthHost, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

async function main(): Promise<void> {
  let config: BotConfig;
  try {
    config = loadConfig();
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: "error",
        event: "telegram_bot_configuration_failed",
        detail: error instanceof Error ? error.message : "unknown configuration error",
      })}\n`,
    );
    process.exit(1);
  }
  const logger = createLogger(config.logLevel, [config.token ?? "", config.internalSecret]);
  let state: RuntimeState = "starting";
  let bot: Bot | null = null;
  let stopping = false;
  const abortController = new AbortController();
  const healthServer = await startHealthServer(config, () => state);
  logger.info("telegram_bot_starting", { configured: config.token !== null });

  let resolveFinished: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    state = "stopped";
    abortController.abort();
    logger.info("telegram_bot_stopping", { signal });
    try {
      if (bot) await bot.stop();
    } catch (error) {
      logFailure(logger, "telegram_bot_stop_failed", error);
    }
    await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    resolveFinished();
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  if (!config.token) {
    state = "unconfigured";
    logger.warn("telegram_bot_unconfigured", { reason: "TELEGRAM_BOT_TOKEN is not set" });
    await finished;
    return;
  }

  const token = config.token;
  const api = new AppApi(config);
  void (async () => {
    let attempt = 0;
    while (!stopping) {
      const instance = new Bot(token, { client: { apiRoot: config.apiRoot } });
      registerHandlers(instance, config, api, logger);
      bot = instance;
      state = "starting";
      try {
        await instance.init();
        if (stopping) break;
        if (config.expectedUsername && instance.botInfo.username !== config.expectedUsername) {
          logger.warn("telegram_username_mismatch", {
            expected: config.expectedUsername,
            actual: instance.botInfo.username,
          });
        }
        await instance.api
          .setMyCommands([
            { command: "start", description: "Открыть меню" },
            { command: "help", description: "Помощь" },
          ])
          .catch((error) => logFailure(logger, "telegram_set_commands_failed", error));
        await instance.start({
          allowed_updates: ["message", "callback_query"],
          onStart: (info) => {
            attempt = 0;
            state = "ok";
            logger.info("telegram_polling_started", { username: info.username });
          },
        });
        if (!stopping) {
          state = "error";
          logger.error("telegram_polling_stopped_unexpectedly");
        }
      } catch (error) {
        if (!stopping) {
          state = "error";
          logFailure(logger, "telegram_bot_polling_failed", error);
        }
      } finally {
        if (bot === instance) bot = null;
      }
      if (stopping) break;
      attempt = Math.min(attempt + 1, 10);
      const delay = retryDelayMs(attempt);
      logger.warn("telegram_bot_retry", { attempt, delayMs: delay });
      await sleep(delay, abortController.signal);
    }
  })().catch((error) => {
    if (!stopping) {
      state = "error";
      logFailure(logger, "telegram_bot_supervisor_failed", error);
    }
  });

  await finished;
}

void main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      event: "telegram_bot_fatal",
      detail: error instanceof Error ? error.message : "unknown error",
    })}\n`,
  );
  process.exit(1);
});
