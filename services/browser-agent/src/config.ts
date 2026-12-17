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
  IDLE_SUSPEND_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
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
  idleSuspendMs: number;
  maxFileBytes: number;
  logLevel: string;
}

export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const parsed = rawConfigSchema.safeParse(env);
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
    idleSuspendMs: raw.IDLE_SUSPEND_MINUTES * 60_000,
    maxFileBytes: raw.MAX_FILE_BYTES,
    logLevel: raw.LOG_LEVEL,
  };
}
