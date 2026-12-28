import type { BotConfig } from "./config.js";

export interface BotStatus {
  linked: boolean;
  authorized: boolean;
  loginEnabled: boolean;
  disabled: boolean;
  admin: boolean;
  displayName: string | null;
  workspaceAssigned: boolean;
  workspaceAvailable: boolean;
  connected: boolean;
  activeSessions: number;
  lastLoginAt: string | null;
}

export interface LoginLink {
  url: string;
  expiresAt: string;
  displayName: string;
  ttlMinutes: number;
}

export class AppApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "AppApiError";
    this.status = status;
    this.code = code;
  }
}

export class AppApi {
  constructor(private readonly config: BotConfig) {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.config.appInternalUrl}${path}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "x-bot-secret": this.config.internalSecret,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new AppApiError(0, "app_unreachable", "Сервис временно недоступен");
    }
    const text = await response.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      const payload = data as { error?: { code?: string; message?: string } } | null;
      throw new AppApiError(
        response.status,
        payload?.error?.code ?? `http_${response.status}`,
        payload?.error?.message ?? "Сервис временно недоступен",
      );
    }
    return data as T;
  }

  status(telegramId: string, username: string | null): Promise<BotStatus> {
    return this.post<BotStatus>("/internal/bot/status", { telegramId, username });
  }

  loginLink(telegramId: string, username: string | null): Promise<LoginLink> {
    return this.post<LoginLink>("/internal/bot/login-link", { telegramId, username });
  }

  adminLoginLink(telegramId: string, username: string | null): Promise<LoginLink> {
    return this.post<LoginLink>("/internal/bot/admin-login-link", { telegramId, username });
  }

  terminateSessions(telegramId: string): Promise<{ ok: true }> {
    return this.post<{ ok: true }>("/internal/bot/sessions/terminate", { telegramId });
  }

  claimInvite(telegramId: string, username: string | null, code: string): Promise<{ displayName: string }> {
    return this.post<{ displayName: string }>("/internal/bot/claim-invite", {
      telegramId,
      username,
      code,
    });
  }
}
