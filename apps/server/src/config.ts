import path from "node:path";
import { z } from "zod";

const secretSchema = z.string().min(32, "секрет должен быть не короче 32 символов");

const rawConfigSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("production"),
  APP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_HOST: z.string().default("0.0.0.0"),
  DATA_DIR: z.string().default("/app/data"),
  DATABASE_PATH: z.string().optional(),
  WEB_DIST_DIR: z.string().default("/app/web"),
  PUBLIC_ORIGIN: z.string().url(),
  ALLOWED_ORIGINS: z.string().optional(),
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(2160).default(168),
  AGENT_SHARED_SECRET: secretSchema,
  INTERNAL_API_SECRET: secretSchema,
  BOT_INTERNAL_SECRET: secretSchema.optional(),
  TELEGRAM_BOT_USERNAME: z.string().max(64).optional(),
  TELEGRAM_ADMIN_ID: z
    .string()
    .regex(/^[1-9][0-9]{0,19}$/)
    .optional()
    .or(z.literal("")),
  TELEGRAM_ADMIN_USERNAME: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{2,49}$/)
    .default("admin"),
  MAGIC_LINK_TTL_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
  TELEGRAM_INVITE_TTL_MINUTES: z.coerce.number().int().min(1).max(43_200).default(1_440),
  BROWSER_SLOTS: z.string().min(1),
  MAX_ACTIVE_WORKSPACES: z.coerce.number().int().min(1).max(32).default(3),
  WORKSPACE_RECONNECT_GRACE_SECONDS: z.coerce.number().int().min(0).max(600).default(30),
  APP_INTERNAL_URL: z.string().url(),
  START_URL: z
    .string()
    .url()
    .refine(
      (value) => value.startsWith("http://") || value.startsWith("https://"),
      "START_URL должен начинаться с http:// или https://",
    )
    .default("https://example.com/"),
  MAX_UPLOAD_BYTES: z.coerce.number().int().min(1_000_000).max(1_073_741_824).default(104_857_600),
  USER_QUOTA_BYTES: z.coerce.number().int().min(10_000_000).default(524_288_000),
  SHARED_QUOTA_BYTES: z.coerce.number().int().min(10_000_000).default(1_073_741_824),
  FILE_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(7),
  SHARED_FILE_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(365),
  LOGIN_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1440).default(10),
  LOGIN_MAX_FAILURES: z.coerce.number().int().min(1).max(100).default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  IP_MAX_FAILURES: z.coerce.number().int().min(1).max(1000).default(30),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  TRUST_PROXY: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
});

export interface SlotConfig {
  id: string;
  wsUrl: string;
  httpUrl: string;
}

export interface AppConfig {
  nodeEnv: "development" | "production" | "test";
  port: number;
  host: string;
  dataDir: string;
  databasePath: string;
  webDistDir: string;
  publicOrigin: string;
  allowedOrigins: Set<string>;
  cookieSecure: boolean;
  sessionTtlMs: number;
  agentSharedSecret: string;
  internalApiSecret: string;
  botInternalSecret: string | null;
  telegramBotUsername: string | null;
  telegramAdminId?: string | null;
  telegramAdminUsername?: string | null;
  magicLinkTtlMs: number;
  telegramInviteTtlMs: number;
  slots: SlotConfig[];
  maxActiveWorkspaces: number;
  workspaceReconnectGraceMs: number;
  appInternalUrl: string;
  startUrl: string;
  maxUploadBytes: number;
  userQuotaBytes: number;
  sharedQuotaBytes: number;
  fileRetentionDays: number;
  sharedFileRetentionDays: number;
  loginWindowMs: number;
  loginMaxFailures: number;
  loginLockMs: number;
  ipMaxFailures: number;
  logLevel: string;
  trustProxy: boolean;
}

function normalizeOrigin(value: string): string {
  return new URL(value).origin;
}

function normalizeBotUsername(value: string | undefined): string | null {
  if (!value) return null;
  const normalized = value.trim().replace(/^@/, "");
  if (!/^[A-Za-z0-9_]{4,32}$/.test(normalized)) {
    throw new Error("TELEGRAM_BOT_USERNAME: ожидается имя бота без @ (4–32 символа)");
  }
  return normalized;
}

export function parseSlots(raw: string): SlotConfig[] {
  const slots = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf("=");
      if (separator === -1) {
        throw new Error(`BROWSER_SLOTS: ожидается формат slot-id=ws://host:port, получено "${entry}"`);
      }
      const id = entry.slice(0, separator).trim();
      const wsUrl = entry.slice(separator + 1).trim();
      if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(id)) {
        throw new Error(`BROWSER_SLOTS: недопустимый идентификатор слота "${id}"`);
      }
      const parsed = new URL(wsUrl);
      if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
        throw new Error(`BROWSER_SLOTS: слот ${id} должен использовать ws:// или wss://`);
      }
      const httpUrl = new URL(wsUrl);
      httpUrl.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
      return { id, wsUrl, httpUrl: httpUrl.toString().replace(/\/$/, "") };
    });

  if (slots.length > 32) {
    throw new Error("BROWSER_SLOTS: поддерживается не более 32 слотов");
  }
  const ids = new Set<string>();
  const urls = new Set<string>();
  for (const slot of slots) {
    if (ids.has(slot.id)) {
      throw new Error(`BROWSER_SLOTS: идентификатор слота "${slot.id}" указан дважды`);
    }
    if (urls.has(slot.wsUrl)) {
      throw new Error(`BROWSER_SLOTS: адрес слота "${slot.wsUrl}" указан дважды`);
    }
    ids.add(slot.id);
    urls.add(slot.wsUrl);
  }
  return slots;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = rawConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(env)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Некорректная конфигурация: ${issues}`);
  }
  const raw = parsed.data;
  const allowedOrigins = new Set<string>([normalizeOrigin(raw.PUBLIC_ORIGIN)]);
  if (raw.ALLOWED_ORIGINS) {
    for (const origin of raw.ALLOWED_ORIGINS.split(",")) {
      const trimmed = origin.trim();
      if (trimmed) {
        allowedOrigins.add(normalizeOrigin(trimmed));
      }
    }
  }

  return {
    nodeEnv: raw.NODE_ENV,
    port: raw.APP_PORT,
    host: raw.APP_HOST,
    dataDir: raw.DATA_DIR,
    databasePath: raw.DATABASE_PATH ?? path.join(raw.DATA_DIR, "remote-browser.db"),
    webDistDir: raw.WEB_DIST_DIR,
    publicOrigin: normalizeOrigin(raw.PUBLIC_ORIGIN),
    allowedOrigins,
    cookieSecure: raw.COOKIE_SECURE,
    sessionTtlMs: raw.SESSION_TTL_HOURS * 60 * 60 * 1000,
    agentSharedSecret: raw.AGENT_SHARED_SECRET,
    internalApiSecret: raw.INTERNAL_API_SECRET,
    botInternalSecret: raw.BOT_INTERNAL_SECRET ?? null,
    telegramBotUsername: normalizeBotUsername(raw.TELEGRAM_BOT_USERNAME),
    telegramAdminId: raw.TELEGRAM_ADMIN_ID ? raw.TELEGRAM_ADMIN_ID : null,
    telegramAdminUsername: raw.TELEGRAM_ADMIN_USERNAME,
    magicLinkTtlMs: raw.MAGIC_LINK_TTL_MINUTES * 60 * 1000,
    telegramInviteTtlMs: raw.TELEGRAM_INVITE_TTL_MINUTES * 60 * 1000,
    slots: parseSlots(raw.BROWSER_SLOTS),
    maxActiveWorkspaces: raw.MAX_ACTIVE_WORKSPACES,
    workspaceReconnectGraceMs: raw.WORKSPACE_RECONNECT_GRACE_SECONDS * 1000,
    appInternalUrl: raw.APP_INTERNAL_URL.replace(/\/$/, ""),
    startUrl: raw.START_URL,
    maxUploadBytes: raw.MAX_UPLOAD_BYTES,
    userQuotaBytes: raw.USER_QUOTA_BYTES,
    sharedQuotaBytes: raw.SHARED_QUOTA_BYTES,
    fileRetentionDays: raw.FILE_RETENTION_DAYS,
    sharedFileRetentionDays: raw.SHARED_FILE_RETENTION_DAYS,
    loginWindowMs: raw.LOGIN_WINDOW_MINUTES * 60 * 1000,
    loginMaxFailures: raw.LOGIN_MAX_FAILURES,
    loginLockMs: raw.LOGIN_LOCK_MINUTES * 60 * 1000,
    ipMaxFailures: raw.IP_MAX_FAILURES,
    logLevel: raw.LOG_LEVEL,
    trustProxy: raw.TRUST_PROXY,
  };
}
