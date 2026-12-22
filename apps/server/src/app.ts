import fs from "node:fs";
import path from "node:path";
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import { WS_CLOSE_SESSION_REVOKED } from "@rb/protocol";
import { AgentClient } from "./agents.js";
import { createAuthHook, requireAdmin } from "./auth.js";
import { ConnectionManager } from "./bridges.js";
import type { AppConfig } from "./config.js";
import type { AppContext } from "./context.js";
import { ErrorReporter } from "./errorReporter.js";
import { registerErrorHandler } from "./errors.js";
import { FileService } from "./files.js";
import { LoginRateLimiter, TicketStore } from "./passwords.js";
import { InMemorySessionTouchTracker } from "./auth.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerInternalRoutes } from "./routes/internal.js";
import { registerWorkspaceRoutes } from "./routes/workspace.js";
import { registerWsRoutes } from "./routes/ws.js";
import { registerBotRoutes } from "./routes/bot.js";
import { Store } from "./store.js";
import { TelegramService } from "./telegram.js";
import { TrafficCounter } from "./traffic.js";
import { WorkspaceService } from "./workspaces.js";

export interface BuiltApp {
  app: FastifyInstance;
  ctx: AppContext;
}

export async function buildApp(
  config: AppConfig,
  options: { logger?: boolean } = {},
): Promise<BuiltApp> {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o750 });
  const webAvailable = fs.existsSync(path.join(config.webDistDir, "index.html"));
  const app = Fastify({
    logger: {
      level: options.logger === false ? "silent" : config.logLevel,
      redact: {
        paths: [
          "*.password",
          "*.token",
          "*.ticket",
          "req.headers.authorization",
          "req.headers.cookie",
          "res.headers.set-cookie",
        ],
        censor: "[redacted]",
      },
    },
    trustProxy: config.trustProxy,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 1_000_000,
  });

  const store = new Store(config.databasePath);
  const errorReporter = new ErrorReporter(store, app.log);
  const traffic = new TrafficCounter(store);
  const workspaces = new WorkspaceService(store, config);
  const agents = new AgentClient(config, (_slot, code, message) => {
    errorReporter.report({
      source: "browser-agent",
      code,
      message,
      severity: "warning",
    });
  });
  const ticketStore = new TicketStore();
  const rateLimiter = new LoginRateLimiter(
    config.loginWindowMs,
    config.loginMaxFailures,
    config.ipMaxFailures,
    config.loginLockMs,
  );
  const touchTracker = new InMemorySessionTouchTracker();
  let manager: ConnectionManager | undefined;
  const files = new FileService(store, config, (userId, file) => {
    if (file.scope === "shared") {
      manager?.notifySharedFileAdded(file);
    } else {
      manager?.notifyFileAdded(userId, file);
    }
  });
  manager = new ConnectionManager(
    config,
    store,
    agents,
    files,
    traffic,
    errorReporter,
    app.log,
  );
  const activeManager = manager;
  const telegram = new TelegramService(config, store, workspaces, activeManager);

  const authHook = (hookOptions: { csrf?: boolean; allowPasswordChange?: boolean } = {}) =>
    createAuthHook(store, config, touchTracker, hookOptions);
  const adminHook = (hookOptions: { csrf?: boolean } = {}) => {
    const base = authHook(hookOptions);
    return async (request: FastifyRequest, reply: FastifyReply) => {
      await base(request, reply);
      requireAdmin(request);
    };
  };

  const ctx: AppContext = {
    config,
    store,
    errorReporter,
    traffic,
    workspaces,
    telegram,
    agents,
    files,
    manager: activeManager,
    rateLimiter,
    ticketStore,
    touchTracker,
    logger: app.log,
    authHook,
    adminHook,
  };

  registerErrorHandler(app, (error) => {
    const maybe = error as { code?: string; message?: string };
    errorReporter.report({
      source: "server",
      code: String(maybe.code ?? "internal_error"),
      message: String(maybe.message ?? "Внутренняя ошибка сервера"),
    });
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: config.nodeEnv === "production" ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "same-origin" },
    hsts: config.nodeEnv === "production" ? { maxAge: 15_552_000, includeSubDomains: true } : false,
    referrerPolicy: { policy: "no-referrer" },
    frameguard: { action: "deny" },
  });
  await app.register(websocket, {
    options: {
      maxPayload: 8 * 1024 * 1024,
      perMessageDeflate: false,
    },
  });
  await app.register(multipart, {
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
      fields: 10,
      fieldSize: 1024 * 1024,
    },
  });

  app.get("/healthz", async (_request, reply) => {
    try {
      store.db.prepare("SELECT 1 AS ok").get();
      reply.header("Cache-Control", "no-store");
      return { status: "ok", service: "remote-browser" };
    } catch {
      reply.code(503).send({ status: "degraded" });
    }
  });

  registerAuthRoutes(app, ctx);
  registerWorkspaceRoutes(app, ctx);
  registerWsRoutes(app, ctx);
  registerInternalRoutes(app, ctx);
  registerBotRoutes(app, ctx);
  registerAdminRoutes(app, ctx);

  app.addHook("onSend", async (request, reply, payload) => {
    const url = request.url;
    if (url.startsWith("/api/") || url.startsWith("/internal/")) {
      reply.header("Cache-Control", "no-store");
    }
    return payload;
  });

  if (webAvailable) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: "/",
      index: "index.html",
      cacheControl: false,
      setHeaders: (response, filePath) => {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          response.header("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          response.header("Cache-Control", "no-cache");
        }
      },
    });
  } else {
    app.log.warn("web build not found; serving API only");
  }

  app.setNotFoundHandler((request, reply) => {
    const url = new URL(request.url, "http://localhost");
    const isBackend =
      url.pathname === "/api" ||
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/internal/") ||
      url.pathname === "/ws";
    const wantsPage =
      request.method === "GET" &&
      !isBackend &&
      !path.extname(url.pathname) &&
      webAvailable;
    if (wantsPage) {
      return reply.code(200).type("text/html; charset=utf-8").sendFile("index.html");
    }
    return reply.code(404).send({ error: { code: "not_found", message: "Ресурс не найден" } });
  });

  const cleanupTimer = setInterval(() => {
    try {
      const now = new Date().toISOString();
      for (const connection of activeManager.listConnections()) {
        const session = store.findAuthSessionById(connection.authSessionId);
        if (
          !session ||
          session.revoked_at !== null ||
          new Date(session.expires_at).getTime() <= Date.now() ||
          session.user.disabled === 1
        ) {
          store.revokeAuthSession(connection.authSessionId);
          activeManager.terminateAuthSessionConnections(
            connection.authSessionId,
            WS_CLOSE_SESSION_REVOKED,
            "session_expired",
          );
        }
      }
      store.deleteExpiredAuthSessions(now);
      store.deleteExpiredMagicLinks(now);
      store.deleteExpiredTelegramInvites(now);
    } catch {
      errorReporter.report({
        source: "maintenance",
        code: "session_cleanup_failed",
        message: "Не удалось удалить просроченные сессии",
        severity: "warning",
      });
    }
    void files
      .sweepExpired()
      .then(() => files.sweepOrphanedTemporaryFiles())
      .catch(() => {
        errorReporter.report({
          source: "maintenance",
          code: "file_cleanup_failed",
          message: "Не удалось удалить просроченные файлы",
          severity: "warning",
        });
      });
  }, 10 * 60 * 1000);
  cleanupTimer.unref();

  app.addHook("onClose", async () => {
    clearInterval(cleanupTimer);
    activeManager.closeAll(1001, "server_shutdown");
    traffic.close();
    store.close();
  });

  return { app, ctx };
}
