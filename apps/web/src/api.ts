import type { FileInfo, StreamQuality } from "@rb/protocol";

export type Role = "admin" | "employee";

export interface UserPreferences {
  quality: StreamQuality;
}

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  disabled: boolean;
  mustChangePassword: boolean;
  preferences: UserPreferences;
  createdAt: string;
  lastLoginAt: string | null;
  lastActiveAt: string | null;
}

export interface AuthResponse {
  user: User;
  csrfToken: string;
  openAdminStatus?: boolean;
}

export interface MeResponse {
  user: User | null;
  csrfToken: string | null;
  telegramBotUsername: string | null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

let csrfToken = "";

export function setCsrfToken(value: string): void {
  csrfToken = value;
}

export function getCsrfToken(): string {
  return csrfToken;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  formData?: FormData;
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET" && method !== "HEAD" && csrfToken) {
    headers["X-CSRF-Token"] = csrfToken;
  }
  let body: BodyInit | undefined;
  if (options.formData) {
    body = options.formData;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body,
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new ApiError(0, "network_error", "Сервер недоступен. Проверьте подключение к сети.");
  }
  if (response.status === 204) return undefined as T;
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
    const code = payload?.error?.code ?? `http_${response.status}`;
    const message = payload?.error?.message ?? "Не удалось выполнить запрос";
    if (response.status === 401 && path !== "/api/auth/login") {
      try {
        window.sessionStorage.setItem(
          "rb:loginNotice",
          "Сессия истекла. Войдите снова или получите новую персональную ссылку в Telegram-боте.",
        );
      } catch {
        // Storage can be unavailable in strict privacy modes.
      }
      window.dispatchEvent(new Event("rb:unauthorized"));
    }
    throw new ApiError(response.status, code, message);
  }
  return data as T;
}

export interface AdminUser extends User {
  workspace: {
    slotId: string;
    lastUsedAt: string;
    lifecycleStatus: "not_configured" | "ready" | "reauth_required";
  } | null;
  preparation: {
    slotId: string;
    lifecycleStatus: "preparing";
    preparedById: string;
    preparedAt: string;
  } | null;
  connected: boolean;
  activeSessions: number;
  telegram: {
    userId: string | null;
    username: string | null;
    linkedAt: string | null;
    loginEnabled: boolean;
    serverConfigured: boolean;
    pendingInviteExpiresAt: string | null;
  };
}

export interface AdminConnection {
  id: string;
  userId: string;
  username: string;
  displayName: string;
  authSessionId: string;
  workspaceId: string;
  slotId: string;
  connectedAt: number;
  lastActivityAt: number;
  remoteAddress: string;
  agentReady: boolean;
  frameStats: {
    received: number;
    sent: number;
    coalesced: number;
    dropped: number;
    bytesReceived: number;
    bytesSent: number;
    lastFrameBytes: number;
    lastSentAt: number | null;
    bufferedBytes: number;
  } | null;
}

export interface AdminErrorRecord {
  id: number;
  created_at: string;
  source: string;
  code: string;
  message: string;
  severity: "warning" | "error";
  user_id: string | null;
  username: string | null;
}

export interface AgentSlotStatus {
  id: string;
  assignment: {
    userId: string;
    username: string;
    displayName: string;
    workspaceId: string;
    lastUsedAt: string;
    kind: "employee" | "preparation";
    lifecycleStatus: "not_configured" | "ready" | "reauth_required";
    preparedFor: {
      id: string;
      username: string;
      displayName: string;
    } | null;
  } | null;
  workspaceStatus: "not_configured" | "ready" | "occupied" | "requires_reauth";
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

export interface AdminStatusResponse {
  generatedAt: string;
  service: {
    version: string;
    node: string;
    uptimeSeconds: number;
    slotsConfigured: number;
    slotsAssigned: number;
    capacity: { active: number; reserved: number; available: number; limit: number };
    connections: number;
    activeAuthSessions: number;
    files: { count: number; totalBytes: number };
    users: { total: number; active: number; admins: number };
    errors: AdminErrorRecord[];
  };
  host: {
    cpuCount: number;
    cpuPercent: number | null;
    loadAverage: number[];
    memoryTotalBytes: number;
    memoryAvailableBytes: number;
    memoryUsedBytes: number;
    memoryPercent: number;
    diskTotalBytes: number | null;
    diskUsedBytes: number | null;
    diskFreeBytes: number | null;
    diskPercent: number | null;
    uptimeSeconds: number;
    appRssBytes: number;
    appHeapUsedBytes: number;
    collectedAt: string;
  };
  traffic: {
    month: string;
    monthOut: number;
    monthIn: number;
    pendingOut: number;
    pendingIn: number;
  };
  slots: AgentSlotStatus[];
}

export interface FilesResponse {
  files: FileInfo[];
  quota: { usedBytes: number; limitBytes: number; retentionDays: number };
}

export interface AdminCreateUserResponse {
  user: User;
  temporaryPassword: string;
  generated: boolean;
}

export interface AdminResetPasswordResponse {
  user: User;
  temporaryPassword: string;
  generated: boolean;
  self: boolean;
}

export interface TelegramInviteResponse {
  code: string;
  invitationUrl: string | null;
  expiresAt: string;
  telegramBotUsername: string | null;
}

export type { FileInfo, StreamQuality };
