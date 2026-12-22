import WebSocket from "ws";
import { z } from "zod";
import type { AppConfig, SlotConfig } from "./config.js";
import { HttpError } from "./errors.js";
import { deriveAgentSharedSecret } from "./agentSecrets.js";

export interface AgentStatus {
  reachable: boolean;
  running: boolean;
  browserPid: number | null;
  workspaceId: string | null;
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
  cpuPercent: number | null;
  idle: boolean;
  clients: number;
  startedAt: string | null;
  lastError: string | null;
}

const agentStatusSchema = z.object({
  running: z.boolean(),
  browserPid: z.number().int().nullable().optional(),
  workspaceId: z.string().nullable().optional(),
  memoryBytes: z.number().nonnegative().nullable().optional(),
  memoryLimitBytes: z.number().nonnegative().nullable().optional(),
  cpuPercent: z.number().nullable().optional(),
  idle: z.boolean().optional(),
  clients: z.number().int().nonnegative().optional(),
  startedAt: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
});

export class AgentClient {
  constructor(
    private readonly config: AppConfig,
    private readonly onAgentError?: (slot: SlotConfig, code: string, message: string) => void,
  ) {}

  connect(slot: SlotConfig): WebSocket {
    const base = slot.wsUrl.replace(/\/$/, "");
    return new WebSocket(`${base}/ws`, {
      headers: { Authorization: `Bearer ${deriveAgentSharedSecret(this.config.agentSharedSecret, slot.id)}` },
      handshakeTimeout: 10_000,
      maxPayload: 16 * 1024 * 1024,
      perMessageDeflate: false,
    });
  }

  private headers(slot: SlotConfig, extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${deriveAgentSharedSecret(this.config.agentSharedSecret, slot.id)}`,
      "content-type": "application/json",
      ...extra,
    };
  }

  async control(slot: SlotConfig, action: "restart" | "release"): Promise<unknown> {
    try {
      const response = await fetch(`${slot.httpUrl}/control`, {
        method: "POST",
        headers: this.headers(slot),
        body: JSON.stringify({ action }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        throw new HttpError(502, "agent_control_failed", "Браузер не принял команду управления");
      }
      return await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      this.onAgentError?.(slot, "agent_control_failed", "Не удалось связаться с процессом браузера");
      throw new HttpError(502, "agent_control_failed", "Не удалось связаться с процессом браузера");
    }
  }

  async status(slot: SlotConfig): Promise<AgentStatus> {
    try {
      const response = await fetch(`${slot.httpUrl}/status`, {
        headers: {
          Authorization: `Bearer ${deriveAgentSharedSecret(this.config.agentSharedSecret, slot.id)}`,
        },
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) {
        throw new Error(`agent status ${response.status}`);
      }
      const parsed = agentStatusSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new Error("agent status schema");
      }
      return {
        reachable: true,
        running: parsed.data.running,
        browserPid: parsed.data.browserPid ?? null,
        workspaceId: parsed.data.workspaceId ?? null,
        memoryBytes: parsed.data.memoryBytes ?? null,
        memoryLimitBytes: parsed.data.memoryLimitBytes ?? null,
        cpuPercent: parsed.data.cpuPercent ?? null,
        idle: parsed.data.idle ?? false,
        clients: parsed.data.clients ?? 0,
        startedAt: parsed.data.startedAt ?? null,
        lastError: parsed.data.lastError ?? null,
      };
    } catch {
      this.onAgentError?.(slot, "agent_status_unavailable", "Процесс браузера не ответил на запрос состояния");
      return {
        reachable: false,
        running: false,
        browserPid: null,
        workspaceId: null,
        memoryBytes: null,
        memoryLimitBytes: null,
        cpuPercent: null,
        idle: true,
        clients: 0,
        startedAt: null,
        lastError: "Процесс браузера недоступен",
      };
    }
  }
}
