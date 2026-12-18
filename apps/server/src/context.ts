import type { FastifyBaseLogger } from "fastify";
import type { AppConfig } from "./config.js";
import type { AgentClient } from "./agents.js";
import type { ConnectionManager } from "./bridges.js";
import type { ErrorReporter } from "./errorReporter.js";
import type { FileService } from "./files.js";
import type { LoginRateLimiter, TicketStore } from "./passwords.js";
import type { AuthHook, SessionTouchTracker } from "./auth.js";
import type { Store } from "./store.js";
import type { TrafficCounter } from "./traffic.js";
import type { WorkspaceService } from "./workspaces.js";
import type { TelegramService } from "./telegram.js";

export interface AppContext {
  config: AppConfig;
  store: Store;
  errorReporter: ErrorReporter;
  traffic: TrafficCounter;
  workspaces: WorkspaceService;
  telegram: TelegramService;
  agents: AgentClient;
  files: FileService;
  manager: ConnectionManager;
  rateLimiter: LoginRateLimiter;
  ticketStore: TicketStore;
  touchTracker: SessionTouchTracker;
  logger: FastifyBaseLogger;
  authHook: (options?: { csrf?: boolean; allowPasswordChange?: boolean; optional?: boolean }) => AuthHook;
  adminHook: (options?: { csrf?: boolean }) => AuthHook;
}
