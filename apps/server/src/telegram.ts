import type { AppConfig } from "./config.js";
import type { ConnectionManager } from "./bridges.js";
import { HttpError } from "./errors.js";
import { SlidingWindowRateLimiter } from "./passwords.js";
import { generateOpaqueToken, hashSessionToken } from "./security.js";
import type { Store, UserRecord } from "./store.js";
import type { WorkspaceService } from "./workspaces.js";
import { WS_CLOSE_SESSION_REVOKED } from "@rb/protocol";

export interface TelegramBotStatus {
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

// The server-configured identity is separate from individual invitations.
// Neither its Telegram ID nor its admin account may be used as a second binding.
export function isServerTelegramAdmin(config: AppConfig, user: Pick<UserRecord, "role" | "username">): boolean {
  return Boolean(config.telegramAdminId) && user.role === "admin" &&
    user.username.toLowerCase() === (config.telegramAdminUsername ?? "admin").toLowerCase();
}

export function canUseLinkedTelegram(config: AppConfig, user: UserRecord): boolean {
  return user.disabled === 0 && user.telegram_login_enabled === 1 &&
    user.telegram_user_id !== null && user.telegram_user_id !== config.telegramAdminId &&
    !isServerTelegramAdmin(config, user);
}

function linkedUserOrThrow(store: Store, telegramUserId: string): UserRecord {
  const user = store.findUserByTelegramId(telegramUserId);
  if (!user) {
    throw new HttpError(404, "telegram_not_linked", "Telegram-аккаунт не привязан к сотруднику");
  }
  return user;
}

function assertEmployeeAccess(config: AppConfig, user: UserRecord): void {
  if (user.role === "admin") {
    throw new HttpError(403, "telegram_admin_disabled", "Для входа администратора откройте меню бота заново");
  }
  if (user.disabled === 1) {
    throw new HttpError(403, "telegram_access_revoked", "Доступ сотрудника отключён");
  }
  if (!canUseLinkedTelegram(config, user)) {
    throw new HttpError(403, "telegram_login_disabled", "Вход через Telegram запрещён администратором");
  }
}

/**
 * Trusted application-side operations for the Telegram bot. The bot supplies
 * a numeric Telegram user ID. Telegram usernames are display metadata only.
 */
export class TelegramService {
  private readonly linkLimiter = new SlidingWindowRateLimiter(60_000, 6);

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly workspaces: WorkspaceService,
    private readonly manager: ConnectionManager,
  ) {}

  getStatus(telegramUserId: string, telegramUsername: string | null): TelegramBotStatus {
    const user = this.store.findUserByTelegramId(telegramUserId);
    if (!user) {
      return {
        linked: false,
        authorized: false,
        loginEnabled: false,
        disabled: false,
        admin: false,
        displayName: null,
        workspaceAssigned: false,
        workspaceAvailable: false,
        connected: false,
        activeSessions: 0,
        lastLoginAt: null,
      };
    }
    if (telegramUsername !== user.telegram_username) {
      this.store.setTelegramUsername(user.id, telegramUsername);
    }
    const activeSessions = this.store
      .listActiveAuthSessions()
      .filter((session) => session.user_id === user.id).length;
    const authorized = canUseLinkedTelegram(this.config, user);
    return {
      linked: true,
      authorized,
      loginEnabled: user.telegram_login_enabled === 1,
      disabled: user.disabled === 1,
      admin: user.role === "admin",
      displayName: user.display_name,
      workspaceAssigned: Boolean(this.store.getWorkspaceByUserId(user.id)),
      workspaceAvailable: authorized && this.manager.capacity.canEnter(user.id) &&
        this.workspaces.hasSlotForUser(user.id),
      connected: this.manager.hasConnections(user.id),
      activeSessions,
      lastLoginAt: user.last_login_at,
    };
  }

  issueLoginLink(input: { telegramUserId: string; telegramUsername: string | null }): {
    url: string;
    expiresAt: string;
    displayName: string;
    ttlMinutes: number;
  } {
    if (this.config.nodeEnv === "production" && !this.config.publicOrigin.startsWith("https://")) {
      throw new HttpError(503, "insecure_origin", "Публичный адрес сервиса должен использовать HTTPS");
    }
    const user = linkedUserOrThrow(this.store, input.telegramUserId);
    assertEmployeeAccess(this.config, user);
    if (input.telegramUsername !== user.telegram_username) {
      this.store.setTelegramUsername(user.id, input.telegramUsername);
    }
    const rate = this.linkLimiter.consume(user.id);
    if (!rate.allowed) {
      throw new HttpError(429, "telegram_rate_limited", "Слишком часто. Попробуйте чуть позже");
    }
    // Check here for immediate bot feedback, and again at actual redemption.
    this.manager.capacity.assertAvailable(user.id);
    const ensured = this.workspaces.ensureForUser(user.id);
    const rawToken = generateOpaqueToken(32);
    const expiresAt = new Date(Date.now() + this.config.magicLinkTtlMs).toISOString();
    this.store.createMagicLink(user.id, hashSessionToken(rawToken), expiresAt);
    this.store.audit({
      actorUsername: "telegram-bot",
      action: "magic_link_issued",
      targetUserId: user.id,
      targetUsername: user.username,
      details: { slotId: ensured.slot.id, expiresAt },
    });
    return {
      url: `${this.config.publicOrigin}/magic#t=${encodeURIComponent(rawToken)}`,
      expiresAt,
      displayName: user.display_name,
      ttlMinutes: Math.max(1, Math.round(this.config.magicLinkTtlMs / 60_000)),
    };
  }

  issueAdminLoginLink(input: {
    telegramUserId: string;
    telegramUsername: string | null;
  }): {
    url: string;
    expiresAt: string;
    displayName: string;
    ttlMinutes: number;
  } {
    if (this.config.nodeEnv === "production" && !this.config.publicOrigin.startsWith("https://")) {
      throw new HttpError(503, "insecure_origin", "Публичный адрес сервиса должен использовать HTTPS");
    }
    const configured = this.config.telegramAdminId === input.telegramUserId;
    const user = configured
      ? this.store.findUserByUsername(this.config.telegramAdminUsername ?? "admin")
      : this.store.findUserByTelegramId(input.telegramUserId);
    if (!user || user.role !== "admin" || user.disabled === 1 ||
        (!configured && !canUseLinkedTelegram(this.config, user))) {
      if (configured) {
        throw new HttpError(503, "admin_login_unavailable", "Администратор для входа через Telegram не настроен");
      }
      throw new HttpError(
        403,
        "telegram_admin_disabled",
        "Вход через Telegram для этого администратора недоступен",
      );
    }
    const rate = this.linkLimiter.consume(user.id);
    if (!rate.allowed) {
      throw new HttpError(429, "telegram_rate_limited", "Слишком часто. Попробуйте чуть позже");
    }
    // The administration panel must remain accessible with all seats busy.
    const rawToken = generateOpaqueToken(32);
    const expiresAt = new Date(Date.now() + this.config.magicLinkTtlMs).toISOString();
    this.store.createMagicLink(user.id, hashSessionToken(rawToken), expiresAt);
    this.store.audit({
      actorUsername: "telegram-bot",
      action: "admin_magic_link_issued",
      targetUserId: user.id,
      targetUsername: user.username,
      details: { expiresAt },
    });
    return {
      url: `${this.config.publicOrigin}/magic#t=${encodeURIComponent(rawToken)}`,
      expiresAt,
      displayName: user.display_name,
      ttlMinutes: Math.max(1, Math.round(this.config.magicLinkTtlMs / 60_000)),
    };
  }

  terminateSessions(telegramUserId: string): void {
    const user = linkedUserOrThrow(this.store, telegramUserId);
    assertEmployeeAccess(this.config, user);
    this.store.revokeAllUserSessions(user.id);
    this.store.revokeMagicLinksForUser(user.id);
    this.manager.terminateUserConnections(user.id, WS_CLOSE_SESSION_REVOKED, "session_revoked_by_telegram");
    this.store.audit({
      actorUsername: "telegram-bot",
      action: "telegram_sessions_terminated",
      targetUserId: user.id,
      targetUsername: user.username,
    });
  }

  claimInvite(input: {
    code: string;
    telegramUserId: string;
    telegramUsername: string | null;
  }): { displayName: string } {
    if (input.telegramUserId === this.config.telegramAdminId) {
      throw new HttpError(409, "telegram_taken", "Этот Telegram-аккаунт закреплён за администратором сервера");
    }
    if (input.code.length < 16 || input.code.length > 256) {
      throw new HttpError(400, "invalid_invite", "Приглашение недействительно или истекло");
    }
    const result = this.store.claimTelegramInvite({
      codeHash: hashSessionToken(input.code),
      telegramUserId: input.telegramUserId,
      telegramUsername: input.telegramUsername,
    });
    if (!result.ok) {
      const messages: Record<typeof result.reason, string> = {
        invalid: "Приглашение недействительно или истекло",
        already_linked: "Telegram-аккаунт сотрудника уже привязан",
        telegram_taken: "Этот Telegram-аккаунт уже привязан к другому сотруднику",
        not_employee: "Привязка Telegram доступна только сотрудникам",
        disabled: "Учётная запись сотрудника отключена",
      };
      const errors: Record<
        typeof result.reason,
        { status: number; code: string }
      > = {
        invalid: { status: 400, code: "invalid_invite" },
        already_linked: { status: 409, code: "telegram_already_linked" },
        telegram_taken: { status: 409, code: "telegram_taken" },
        not_employee: { status: 403, code: "telegram_admin_disabled" },
        disabled: { status: 403, code: "telegram_access_revoked" },
      };
      const mapped = errors[result.reason];
      throw new HttpError(mapped.status, mapped.code, messages[result.reason]);
    }
    this.store.audit({
      actorUsername: "telegram-bot",
      action: "telegram_invite_claimed",
      targetUserId: result.user.id,
      targetUsername: result.user.username,
    });
    return { displayName: result.user.display_name };
  }
}
