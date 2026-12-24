import path from "node:path";
import { z } from "zod";

const rawConfigSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("production"),
  AGENT_ID: z.string().default("browser-agent"),
  AGENT_HOST: z.string().default("0.0.0.0"),
  AGENT_PORT: z.coerce.number().int().min(1).max(65535).default(7001),
  AGENT_SHARED_SECRET: z.string().min(32),
  INTERNAL_API_SECRET: z.string().min(32),
  APP_INTERNAL_URL: z.string().url(),
  PROFILE_DIR: z.string().default("/profile"),
  EGRESS_PROXY: z
    .string()
    .optional()
    .transform((value) => (value && value.trim() ? value.trim() : undefined)),
  BROWSER_ENGINE: z.enum(["chromium", "chrome-headed"]).default("chromium"),
  BROWSER_EXECUTABLE_PATH: z
    .string()
    .optional()
    .transform((value) => (value && value.trim() ? value.trim() : undefined)),
  // Minutes without a connected client before the browser is unloaded. Zero
  // disables automatic unloading. Input activity is intentionally irrelevant:
  // long-running calculations keep the browser and its connection alive.
  IDLE_UNLOAD_MINUTES: z.coerce.number().min(0).max(10080).default(120),
  MAX_FILE_BYTES: z.coerce.number().int().min(1_000_000).max(1_073_741_824).default(104_857_600),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error", "silent"]).default("info"),
});

export interface AgentConfig {
  nodeEnv: "development" | "production" | "test";
  agentId: string;
  host: string;
  port: number;
  sharedSecret: string;
  internalApiSecret: string;
  appInternalUrl: string;
  profileDir: string;
  egressProxy: string | undefined;
  browserEngine: "chromium" | "chrome-headed";
  browserExecutablePath: string | undefined;
  idleUnloadMs: number | null;
  maxFileBytes: number;
  logLevel: string;
}

export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const normalizedEnv: NodeJS.ProcessEnv = { ...env };
  if (normalizedEnv.IDLE_UNLOAD_MINUTES === undefined && normalizedEnv.IDLE_SUSPEND_MINUTES !== undefined) {
    normalizedEnv.IDLE_UNLOAD_MINUTES = normalizedEnv.IDLE_SUSPEND_MINUTES;
  }
  const parsed = rawConfigSchema.safeParse(normalizedEnv);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(env)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Некорректная конфигурация browser-agent: ${issues}`);
  }
  const raw = parsed.data;
  const profileDir = path.resolve(raw.PROFILE_DIR);
  if (profileDir === path.parse(profileDir).root) {
    throw new Error("PROFILE_DIR не должен быть корнем файловой системы");
  }
  if (raw.EGRESS_PROXY) {
    const proxyUrl = new URL(raw.EGRESS_PROXY);
    if (proxyUrl.protocol !== "http:" && proxyUrl.protocol !== "https:") {
      throw new Error("EGRESS_PROXY должен быть http:// или https:// URL");
    }
  }
  return {
    nodeEnv: raw.NODE_ENV,
    agentId: raw.AGENT_ID,
    host: raw.AGENT_HOST,
    port: raw.AGENT_PORT,
    sharedSecret: raw.AGENT_SHARED_SECRET,
    internalApiSecret: raw.INTERNAL_API_SECRET,
    appInternalUrl: raw.APP_INTERNAL_URL.replace(/\/$/, ""),
    profileDir,
    egressProxy: raw.EGRESS_PROXY,
    browserEngine: raw.BROWSER_ENGINE,
    browserExecutablePath: raw.BROWSER_EXECUTABLE_PATH,
    idleUnloadMs: raw.IDLE_UNLOAD_MINUTES === 0 ? null : raw.IDLE_UNLOAD_MINUTES * 60_000,
    maxFileBytes: raw.MAX_FILE_BYTES,
    logLevel: raw.LOG_LEVEL,
  };
}
