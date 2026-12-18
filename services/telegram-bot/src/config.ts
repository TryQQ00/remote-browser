export interface BotConfig {
  token: string | null;
  expectedUsername: string | null;
  adminId: string | null;
  appInternalUrl: string;
  internalSecret: string;
  apiRoot: string;
  healthPort: number;
  healthHost: string;
  logLevel: string;
}

function required(value: string | undefined, name: string, minLength = 1): string {
  const normalized = value?.trim() ?? "";
  if (normalized.length < minLength) {
    throw new Error(`${name} не задан или слишком короткий`);
  }
  return normalized;
}

function optionalUsername(value: string | undefined): string | null {
  if (!value) return null;
  const normalized = value.trim().replace(/^@/, "");
  if (!normalized) return null;
  if (!/^[A-Za-z0-9_]{4,32}$/.test(normalized)) {
    throw new Error("TELEGRAM_BOT_USERNAME должен быть именем бота без @");
  }
  return normalized;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const appInternalUrl = required(env.APP_INTERNAL_URL, "APP_INTERNAL_URL");
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(appInternalUrl);
  } catch {
    throw new Error("APP_INTERNAL_URL должен быть корректным URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("APP_INTERNAL_URL должен использовать http:// или https://");
  }
  const apiRoot = (env.TELEGRAM_API_ROOT?.trim() || "https://api.telegram.org").replace(/\/$/, "");
  if (!/^https?:\/\//.test(apiRoot)) {
    throw new Error("TELEGRAM_API_ROOT должен быть корректным URL");
  }
  const adminId = env.TELEGRAM_ADMIN_ID?.trim() || null;
  if (adminId !== null && !/^[1-9][0-9]{0,19}$/.test(adminId)) {
    throw new Error("TELEGRAM_ADMIN_ID должен быть числовым Telegram User ID");
  }
  const healthPort = Number(env.BOT_HEALTH_PORT ?? "8081");
  if (!Number.isInteger(healthPort) || healthPort < 1 || healthPort > 65535) {
    throw new Error("BOT_HEALTH_PORT должен быть целым числом от 1 до 65535");
  }
  return {
    token: env.TELEGRAM_BOT_TOKEN?.trim() || null,
    expectedUsername: optionalUsername(env.TELEGRAM_BOT_USERNAME),
    adminId,
    appInternalUrl: appInternalUrl.replace(/\/$/, ""),
    internalSecret: required(env.BOT_INTERNAL_SECRET, "BOT_INTERNAL_SECRET", 32),
    apiRoot,
    healthPort,
    healthHost: env.BOT_HEALTH_HOST?.trim() || "127.0.0.1",
    logLevel: env.LOG_LEVEL?.trim() || "info",
  };
}
