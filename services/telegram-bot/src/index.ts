import { createServer, type Server } from "node:http";
import { Bot } from "grammy";
import { AppApi, AppApiError } from "./api.js";
import { loadConfig, type BotConfig } from "./config.js";
import { registerHandlers } from "./handlers.js";
import { createLogger, type BotLogger } from "./logger.js";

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

  const healthServer = await startHealthServer(config, () => state);
  logger.info("telegram_bot_starting", { configured: config.token !== null });

  if (!config.token) {
    state = "unconfigured";
    logger.warn("telegram_bot_unconfigured", { reason: "TELEGRAM_BOT_TOKEN is not set" });
  } else {
    const api = new AppApi(config);
    bot = new Bot(config.token, { client: { apiRoot: config.apiRoot } });
    registerHandlers(bot, config, api, logger);
    try {
      await bot.init();
      if (config.expectedUsername && bot.botInfo.username !== config.expectedUsername) {
        logger.warn("telegram_username_mismatch", {
          expected: config.expectedUsername,
          actual: bot.botInfo.username,
        });
      }
      await bot.api
        .setMyCommands([
          { command: "start", description: "Открыть меню" },
          { command: "help", description: "Помощь" },
        ])
        .catch((error) => logFailure(logger, "telegram_set_commands_failed", error));
      const polling = bot.start({
        allowed_updates: ["message", "callback_query"],
        onStart: (info) => {
          state = "ok";
          logger.info("telegram_polling_started", { username: info.username });
        },
      });
      void polling.catch((error) => {
        state = "error";
        logFailure(logger, "telegram_polling_failed", error);
      });
    } catch (error) {
      state = "error";
      logFailure(logger, "telegram_bot_start_failed", error);
    }
  }

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    state = "stopped";
    logger.info("telegram_bot_stopping", { signal });
    try {
      if (bot) await bot.stop();
    } catch (error) {
      logFailure(logger, "telegram_bot_stop_failed", error);
    }
    await new Promise<void>((resolve) => healthServer.close(() => resolve()));
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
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
