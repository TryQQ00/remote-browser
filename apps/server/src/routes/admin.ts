import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  WS_CLOSE_PREPARATION_ENDED,
  WS_CLOSE_SESSION_REVOKED,
  WS_CLOSE_TERMINATED,
} from "@rb/protocol";
import type { AppContext } from "../context.js";
import { HttpError } from "../errors.js";
import { getClientIp } from "../auth.js";
import { collectHostMetrics } from "../metrics.js";
import { generateOpaqueToken, hashSessionToken } from "../security.js";
import {
  generateTemporaryPassword,
  hashPassword,
  validatePassword,
} from "../passwords.js";
import { toPublicUser, type Role, type UserRecord } from "../store.js";
import type { SlotConfig } from "../config.js";
import { isServerTelegramAdmin } from "../telegram.js";

const usernamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{2,49}$/;

function normalizeDisplayName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

function validateDisplayName(value: string): string {
  const normalized = normalizeDisplayName(value);
  if (normalized.length < 1 || normalized.length > 100) {
    throw new HttpError(400, "invalid_display_name", "Имя должно быть от 1 до 100 символов");
  }
  return normalized;
}

const createUserBodySchema = z.object({
  username: z.string().min(3).max(50),
  displayName: z.string().min(1).max(200),
  role: z.enum(["admin", "employee"]).default("employee"),
  password: z.string().max(256).optional(),
});

const resetPasswordBodySchema = z.object({
  password: z.string().max(256).optional(),
});

const updateUserBodySchema = z.object({
  disabled: z.boolean().optional(),
  role: z.enum(["admin", "employee"]).optional(),
  displayName: z.string().min(1).max(200).optional(),
  telegramLoginEnabled: z.boolean().optional(),
});

const workspaceStatusBodySchema = z.object({
  status: z.enum(["ready", "reauth_required"]),
});

async function releaseAgentWorkspace(
  ctx: AppContext,
  workspaceId: string,
  slot: SlotConfig,
  actor: { userId: string; username: string },
  bestEffort: boolean,
): Promise<void> {
  try {
    await ctx.agents.control(slot, "release");
  } catch (error) {
    ctx.errorReporter.report({
      source: "workspace-release",
      code: "agent_release_failed",
      message: "Не удалось очистить рабочее пространство в процессе браузера",
      userId: actor.userId,
      username: actor.username,
    });
    if (!bestEffort) throw error;
  }
  ctx.store.deleteWorkspaceById(workspaceId);
}

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { store, manager, agents, config, workspaces } = ctx;

  const revokeTelegramTokens = (userId: string): { magicLinks: number; invites: number } => ({
    magicLinks: store.revokeMagicLinksForUser(userId),
    invites: store.revokeTelegramInvitesForUser(userId),
  });

  const revokeSessionsAndConnections = (userId: string, code: number, reason: string): void => {
    store.revokeAllUserSessions(userId);
    manager.terminateUserConnections(userId, code, reason);
  };

  app.get(
    "/api/admin/users",
    { preHandler: ctx.adminHook() },
    async () => {
      const workspaceByUser = new Map(
        store.listWorkspaces("employee").map((workspace) => [workspace.user_id, workspace]),
      );
      const preparationByUser = new Map(
        store
          .listWorkspaces("preparation")
          .filter((workspace) => workspace.prepared_for_user_id)
          .map((workspace) => [workspace.prepared_for_user_id!, workspace]),
      );
      const pendingInvites = new Map(
        store.listActiveTelegramInvites().map((invite) => [invite.user_id, invite.expires_at]),
      );
      const sessionsByUser = new Map<string, number>();
      for (const session of store.listActiveAuthSessions()) {
        sessionsByUser.set(session.user_id, (sessionsByUser.get(session.user_id) ?? 0) + 1);
      }
      return {
        users: store.listUsers().map((user) => {
          const workspace = workspaceByUser.get(user.id);
          const preparation = preparationByUser.get(user.id);
          return {
            ...toPublicUser(user),
            workspace: workspace
              ? {
                  slotId: workspace.slot_id,
                  lastUsedAt: workspace.last_used_at,
                  lifecycleStatus: workspace.lifecycle_status,
                }
              : null,
            preparation: preparation
              ? {
                  slotId: preparation.slot_id,
                  lifecycleStatus: "preparing" as const,
                  preparedById: preparation.user_id,
                  preparedAt: preparation.created_at,
                }
              : null,
            connected: manager.hasConnections(user.id),
            activeSessions: sessionsByUser.get(user.id) ?? 0,
            telegram: {
              userId: user.telegram_user_id,
              username: user.telegram_username,
              linkedAt: user.telegram_linked_at,
              loginEnabled: user.telegram_login_enabled === 1,
              serverConfigured: isServerTelegramAdmin(config, user),
              pendingInviteExpiresAt: pendingInvites.get(user.id) ?? null,
            },
          };
        }),
      };
    },
  );

  app.post(
    "/api/admin/users",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const parsed = createUserBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new HttpError(400, "invalid_request", "Проверьте логин, имя и роль");
      }
      const username = parsed.data.username.trim();
      if (!usernamePattern.test(username)) {
        throw new HttpError(
          400,
          "invalid_username",
          "Логин: 3–50 латинских букв, цифр, точек, дефисов или подчёркиваний",
        );
      }
      if (store.findUserByUsername(username)) {
        throw new HttpError(409, "username_taken", "Пользователь с таким логином уже существует");
      }
      const displayName = validateDisplayName(parsed.data.displayName);
      const generated = !parsed.data.password;
      const temporaryPassword = parsed.data.password || generateTemporaryPassword();
      const policyError = validatePassword(temporaryPassword);
      if (policyError) {
        throw new HttpError(400, "weak_password", policyError);
      }
      const passwordHash = await hashPassword(temporaryPassword);
      let user: UserRecord;
      try {
        user = store.createUser({
          username,
          displayName,
          passwordHash,
          role: parsed.data.role as Role,
          mustChangePassword: true,
        });
      } catch (error) {
        if (String((error as { message?: string }).message ?? "").includes("UNIQUE")) {
          throw new HttpError(409, "username_taken", "Пользователь с таким логином уже существует");
        }
        throw error;
      }
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "user_created",
        targetUserId: user.id,
        targetUsername: user.username,
        ip: getClientIp(request),
        details: { role: user.role, generatedPassword: generated },
      });
      reply.code(201).send({
        user: toPublicUser(user),
        temporaryPassword,
        generated,
      });
    },
  );

  app.patch(
    "/api/admin/users/:id",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const parsed = updateUserBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new HttpError(400, "invalid_request", "Некорректные данные пользователя");
      }
      const target = store.findUserById(params.data.id);
      if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");

      const nextDisabled = parsed.data.disabled ?? target.disabled === 1;
      const nextRole = (parsed.data.role ?? target.role) as Role;
      const disabling = nextDisabled && target.disabled === 0;
      const roleChanged = nextRole !== target.role;
      const currentTelegramLogin = target.telegram_login_enabled === 1;
      const reserved = isServerTelegramAdmin(config, { username: target.username, role: nextRole }) ||
        (target.telegram_user_id !== null && target.telegram_user_id === config.telegramAdminId);
      if (parsed.data.telegramLoginEnabled !== undefined && reserved) {
        throw new HttpError(409, "telegram_server_configured", "Этот вход настраивается на сервере");
      }
      if (parsed.data.telegramLoginEnabled === true && target.id === actor.user.id) {
        throw new HttpError(409, "self_action", "Вход через Telegram должен разрешить другой администратор");
      }
      if (parsed.data.telegramLoginEnabled === true && target.telegram_user_id === null) {
        throw new HttpError(409, "telegram_not_linked", "Сначала привяжите Telegram-аккаунт");
      }
      if (parsed.data.telegramLoginEnabled === true && nextDisabled) {
        throw new HttpError(409, "user_disabled", "Сначала включите пользователя");
      }
      const nextTelegramLogin =
        reserved || nextDisabled || target.telegram_user_id === null
          ? false
          : (parsed.data.telegramLoginEnabled ?? currentTelegramLogin);
      const telegramLoginDisabling = currentTelegramLogin && !nextTelegramLogin;

      if (disabling && target.id === actor.user.id) {
        throw new HttpError(409, "self_lockout", "Нельзя отключить собственную учётную запись");
      }
      if (roleChanged && target.id === actor.user.id) {
        throw new HttpError(409, "self_lockout", "Нельзя изменить собственную роль");
      }
      if (disabling && target.role === "admin" && target.disabled === 0 && store.countActiveAdmins() <= 1) {
        throw new HttpError(409, "last_admin", "Нельзя отключить последнего активного администратора");
      }
      if (
        roleChanged &&
        target.role === "admin" &&
        target.disabled === 0 &&
        nextRole !== "admin" &&
        store.countActiveAdmins() <= 1
      ) {
        throw new HttpError(409, "last_admin", "Нельзя понизить последнего активного администратора");
      }

      const needsSessionRevocation = disabling || roleChanged || telegramLoginDisabling;
      store.updateUserAccess(target.id, {
        displayName: parsed.data.displayName === undefined
          ? target.display_name : validateDisplayName(parsed.data.displayName),
        role: nextRole,
        disabled: nextDisabled,
        telegramLoginEnabled: nextTelegramLogin,
        revokeSessions: needsSessionRevocation,
      });
      if (needsSessionRevocation) {
        manager.terminateUserConnections(
          target.id,
          WS_CLOSE_SESSION_REVOKED,
          "session_revoked",
        );
      }
      if (disabling) {
        const workspace = store.getWorkspaceByUserId(target.id);
        if (workspace) {
          const slot = workspaces.getSlot(workspace.slot_id);
          if (slot) {
            await releaseAgentWorkspace(
              ctx,
              workspace.id,
              slot,
              { userId: target.id, username: target.username },
              true,
            );
          } else {
            store.deleteWorkspaceById(workspace.id);
          }
        }
        const preparation = store.getPreparationForTarget(target.id);
        if (preparation) {
          manager.terminateWorkspaceConnections(
            preparation.id,
            WS_CLOSE_SESSION_REVOKED,
            "user_disabled",
          );
          const preparationSlot = workspaces.getSlot(preparation.slot_id);
          if (preparationSlot) {
            await releaseAgentWorkspace(
              ctx,
              preparation.id,
              preparationSlot,
              { userId: actor.user.id, username: actor.user.username },
              true,
            );
          } else {
            store.deleteWorkspaceById(preparation.id);
          }
        }
      }
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "user_updated",
        targetUserId: target.id,
        targetUsername: target.username,
        ip: getClientIp(request),
        details: {
          disabled: nextDisabled,
          role: nextRole,
          roleChanged,
          displayNameChanged: parsed.data.displayName !== undefined,
          telegramLoginEnabled: nextTelegramLogin,
          telegramLoginChanged: nextTelegramLogin !== currentTelegramLogin,
        },
      });
      const updated = store.findUserById(target.id);
      if (!updated) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      return { user: toPublicUser(updated) };
    },
  );

  app.post(
    "/api/admin/users/:id/reset-password",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const target = store.findUserById(params.data.id);
      if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const parsed = resetPasswordBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new HttpError(400, "invalid_request", "Некорректный пароль");
      }
      const generated = !parsed.data.password;
      const temporaryPassword = parsed.data.password || generateTemporaryPassword();
      const policyError = validatePassword(temporaryPassword);
      if (policyError) {
        throw new HttpError(400, "weak_password", policyError);
      }
      const passwordHash = await hashPassword(temporaryPassword);
      store.updateUserPassword(target.id, passwordHash, true);
      store.revokeAllUserSessions(target.id);
      manager.terminateUserConnections(target.id, WS_CLOSE_SESSION_REVOKED, "session_revoked");
      revokeTelegramTokens(target.id);
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "password_reset_by_admin",
        targetUserId: target.id,
        targetUsername: target.username,
        ip: getClientIp(request),
        details: { generatedPassword: generated },
      });
      return {
        user: toPublicUser(store.findUserById(target.id) ?? target),
        temporaryPassword,
        generated,
        self: target.id === actor.user.id,
      };
    },
  );

  app.post(
    "/api/admin/users/:id/terminate",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const target = store.findUserById(params.data.id);
      if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      store.revokeAllUserSessions(target.id);
      store.revokeMagicLinksForUser(target.id);
      manager.terminateUserConnections(target.id, WS_CLOSE_SESSION_REVOKED, "session_revoked");
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "user_sessions_terminated",
        targetUserId: target.id,
        targetUsername: target.username,
        ip: getClientIp(request),
      });
      reply.code(204).send();
    },
  );

  app.get(
    "/api/admin/connections",
    { preHandler: ctx.adminHook() },
    async () => ({ connections: manager.listConnections() }),
  );

  app.post(
    "/api/admin/connections/:id/terminate",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().min(1).max(128) }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "connection_not_found", "Подключение не найдено");
      const connection = manager.listConnections().find((entry) => entry.id === params.data.id);
      if (!connection) {
        throw new HttpError(404, "connection_not_found", "Подключение не найдено");
      }
      store.revokeAuthSession(connection.authSessionId);
      manager.terminateConnection(connection.id, WS_CLOSE_TERMINATED, "terminated_by_admin");
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "connection_terminated",
        targetUserId: connection.userId,
        targetUsername: connection.username,
        ip: getClientIp(request),
        details: { slotId: connection.slotId },
      });
      reply.code(204).send();
    },
  );

  app.post(
    "/api/admin/users/:id/restart-workspace",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const target = store.findUserById(params.data.id);
      if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const workspace = store.getWorkspaceByUserId(target.id);
      if (!workspace) throw new HttpError(409, "workspace_absent", "У пользователя нет рабочего пространства");
      const slot = workspaces.getSlot(workspace.slot_id);
      if (!slot) throw new HttpError(409, "slot_absent", "Слот рабочего пространства не настроен");
      await agents.control(slot, "restart");
      manager.terminateUserConnections(target.id, 1012, "workspace_restarted");
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "workspace_restarted",
        targetUserId: target.id,
        targetUsername: target.username,
        ip: getClientIp(request),
        details: { slotId: slot.id },
      });
      reply.code(202).send({ ok: true });
    },
  );

  app.post(
    "/api/admin/users/:id/release-workspace",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const target = store.findUserById(params.data.id);
      if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const workspace = store.getWorkspaceByUserId(target.id);
      if (!workspace) throw new HttpError(409, "workspace_absent", "У пользователя нет рабочего пространства");
      const slot = workspaces.getSlot(workspace.slot_id);
      if (!slot) throw new HttpError(409, "slot_absent", "Слот рабочего пространства не настроен");
      await releaseAgentWorkspace(
        ctx,
        workspace.id,
        slot,
        { userId: actor.user.id, username: actor.user.username },
        false,
      );
      store.revokeAllUserSessions(target.id);
      manager.terminateUserConnections(target.id, WS_CLOSE_TERMINATED, "workspace_released");
      revokeTelegramTokens(target.id);
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "workspace_released",
        targetUserId: target.id,
        targetUsername: target.username,
        ip: getClientIp(request),
        details: { slotId: slot.id },
      });
      reply.code(204).send();
    },
  );

  app.post(
    "/api/admin/users/:id/telegram/invite",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const target = store.findUserById(params.data.id);
      if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      if (target.role === "admin") {
        throw new HttpError(409, "telegram_invite_employee_only", "Приглашение можно выдать только сотруднику до повышения");
      }
      if (target.disabled === 1) {
        throw new HttpError(409, "user_disabled", "Сначала включите пользователя");
      }
      if (target.telegram_user_id !== null) {
        throw new HttpError(409, "telegram_already_linked", "Telegram-аккаунт уже привязан");
      }
      const code = generateOpaqueToken(32);
      const expiresAt = new Date(Date.now() + config.telegramInviteTtlMs).toISOString();
      store.createTelegramInvite(target.id, hashSessionToken(code), expiresAt);
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "telegram_invite_created",
        targetUserId: target.id,
        targetUsername: target.username,
        ip: getClientIp(request),
        details: { expiresAt },
      });
      const invitationUrl =
        config.telegramBotUsername !== null
          ? `https://t.me/${config.telegramBotUsername}?start=${encodeURIComponent(code)}`
          : null;
      reply.code(201).send({
        code,
        invitationUrl,
        expiresAt,
        telegramBotUsername: config.telegramBotUsername,
      });
    },
  );

  app.delete(
    "/api/admin/users/:id/telegram",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const target = store.findUserById(params.data.id);
      if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      if (target.id === actor.user.id) {
        throw new HttpError(409, "self_action", "Нельзя отвязать Telegram у собственной учётной записи");
      }
      store.clearTelegramBinding(target.id);
      revokeTelegramTokens(target.id);
      revokeSessionsAndConnections(target.id, WS_CLOSE_SESSION_REVOKED, "telegram_unlinked");
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "telegram_unbound",
        targetUserId: target.id,
        targetUsername: target.username,
        ip: getClientIp(request),
      });
      reply.code(204).send();
    },
  );

  app.post(
    "/api/admin/users/:id/telegram/revoke-links",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const target = store.findUserById(params.data.id);
      if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const revoked = revokeTelegramTokens(target.id);
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "telegram_links_revoked",
        targetUserId: target.id,
        targetUsername: target.username,
        ip: getClientIp(request),
        details: revoked,
      });
      return revoked;
    },
  );

  app.post(
    "/api/admin/users/:id/prepare-workspace",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const prepared = await workspaces.runExclusive("workspace-admin", async () => {
        manager.capacity.assertAvailable(actor.user.id);
        const result = workspaces.prepareForUser(actor.user.id, params.data.id);
        if (result.created) {
          store.audit({
            actorUserId: actor.user.id,
            actorUsername: actor.user.username,
            action: "workspace_preparation_started",
            targetUserId: params.data.id,
            ip: getClientIp(request),
            details: { slotId: result.slot.id },
          });
        }
        return result;
      });
      reply.code(200).send({
        ok: true,
        slotId: prepared.slot.id,
        prepareUrl: `/admin/prepare/${encodeURIComponent(prepared.slot.id)}`,
        created: prepared.created,
      });
    },
  );

  app.get(
    "/api/admin/slots/:slotId/preparation",
    { preHandler: ctx.adminHook() },
    async (request) => {
      const params = z.object({ slotId: z.string().min(1).max(64) }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "preparation_not_found", "Подготовка не найдена");
      const workspace = store.getWorkspaceBySlot(params.data.slotId);
      if (!workspace || workspace.kind !== "preparation") {
        throw new HttpError(404, "preparation_not_found", "Подготовка не найдена");
      }
      const target = workspace.prepared_for_user_id
        ? store.findUserById(workspace.prepared_for_user_id)
        : undefined;
      return {
        slotId: workspace.slot_id,
        lifecycleStatus: "preparing" as const,
        preparedById: workspace.user_id,
        preparedAt: workspace.created_at,
        target: target
          ? {
              id: target.id,
              username: target.username,
              displayName: target.display_name,
            }
          : null,
      };
    },
  );

  app.post(
    "/api/admin/slots/:slotId/preparation/finish",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ slotId: z.string().min(1).max(64) }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "preparation_not_found", "Подготовка не найдена");
      const completed = await workspaces.runExclusive("workspace-admin", async () => {
        const result = workspaces.completePreparation(params.data.slotId, actor.user.id);
        manager.terminateWorkspaceConnections(
          result.workspace.id,
          WS_CLOSE_PREPARATION_ENDED,
          "preparation_completed",
        );
        const target = store.findUserById(result.targetUserId);
        store.audit({
          actorUserId: actor.user.id,
          actorUsername: actor.user.username,
          action: "workspace_preparation_completed",
          targetUserId: result.targetUserId,
          targetUsername: target?.username,
          ip: getClientIp(request),
          details: { slotId: result.slot.id },
        });
        return result;
      });
      reply.code(200).send({
        ok: true,
        slotId: completed.slot.id,
        userId: completed.targetUserId,
        lifecycleStatus: "ready",
      });
    },
  );

  app.delete(
    "/api/admin/slots/:slotId/preparation",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ slotId: z.string().min(1).max(64) }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "preparation_not_found", "Подготовка не найдена");
      await workspaces.runExclusive("workspace-admin", async () => {
        const workspace = store.getWorkspaceBySlot(params.data.slotId);
        if (!workspace || workspace.kind !== "preparation") {
          throw new HttpError(404, "preparation_not_found", "Подготовка не найдена");
        }
        manager.terminateWorkspaceConnections(
          workspace.id,
          WS_CLOSE_PREPARATION_ENDED,
          "preparation_cancelled",
        );
        const slot = workspaces.getSlot(workspace.slot_id);
        if (slot) {
          await releaseAgentWorkspace(
            ctx,
            workspace.id,
            slot,
            { userId: actor.user.id, username: actor.user.username },
            false,
          );
        } else {
          store.deleteWorkspaceById(workspace.id);
        }
        store.audit({
          actorUserId: actor.user.id,
          actorUsername: actor.user.username,
          action: "workspace_preparation_cancelled",
          targetUserId: workspace.prepared_for_user_id ?? undefined,
          ip: getClientIp(request),
          details: { slotId: workspace.slot_id },
        });
      });
      reply.code(204).send();
    },
  );

  app.patch(
    "/api/admin/users/:id/workspace-status",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      const body = workspaceStatusBodySchema.safeParse(request.body);
      if (!params.success || !body.success) {
        throw new HttpError(400, "invalid_request", "Некорректный статус рабочего места");
      }
      const updated = await workspaces.runExclusive("workspace-admin", async () => {
        const target = store.findUserById(params.data.id);
        if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
        const workspace = store.getWorkspaceByUserId(target.id);
        if (!workspace) {
          throw new HttpError(404, "workspace_not_found", "Рабочее место не назначено");
        }
        if (manager.hasWorkspaceConnections(workspace.id)) {
          throw new HttpError(409, "workspace_occupied", "Рабочее место сейчас используется");
        }
        const result = store.setWorkspaceLifecycleStatus(workspace.id, body.data.status);
        if (!result) throw new HttpError(404, "workspace_not_found", "Рабочее место не найдено");
        store.audit({
          actorUserId: actor.user.id,
          actorUsername: actor.user.username,
          action: "workspace_status_updated",
          targetUserId: target.id,
          targetUsername: target.username,
          ip: getClientIp(request),
          details: { slotId: workspace.slot_id, status: body.data.status },
        });
        return result;
      });
      reply.code(200).send({ lifecycleStatus: updated.lifecycle_status });
    },
  );

  app.post(
    "/api/admin/users/:id/reassign-workspace",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      const target = store.findUserById(params.data.id);
      if (!target) throw new HttpError(404, "user_not_found", "Пользователь не найден");
      if (target.id === actor.user.id) {
        throw new HttpError(409, "self_action", "Нельзя переназначить рабочее место собственной учётной записи");
      }
      if (target.disabled === 1) {
        throw new HttpError(409, "user_disabled", "Сначала включите пользователя");
      }
      const result = await workspaces.runExclusive("workspace-admin", async () => {
        const previous = store.getWorkspaceByUserId(target.id);
        if (previous) {
          const previousSlot = workspaces.getSlot(previous.slot_id);
          if (previousSlot) {
            await releaseAgentWorkspace(
              ctx,
              previous.id,
              previousSlot,
              { userId: actor.user.id, username: actor.user.username },
              false,
            );
          } else {
            store.deleteWorkspaceById(previous.id);
          }
          revokeTelegramTokens(target.id);
          revokeSessionsAndConnections(target.id, WS_CLOSE_TERMINATED, "workspace_reassigned");
        }
        const ensured = workspaces.ensureForUser(target.id, previous?.slot_id);
        store.audit({
          actorUserId: actor.user.id,
          actorUsername: actor.user.username,
          action: "workspace_reassigned",
          targetUserId: target.id,
          targetUsername: target.username,
          ip: getClientIp(request),
          details: { previousSlotId: previous?.slot_id ?? null, slotId: ensured.slot.id },
        });
        return { previous, ensured };
      });
      reply.code(200).send({
        ok: true,
        slotId: result.ensured.slot.id,
        workspaceRecreated: result.previous !== undefined,
      });
    },
  );

  app.get(
    "/api/admin/errors",
    { preHandler: ctx.adminHook() },
    async (request) => {
      const query = z
        .object({ limit: z.coerce.number().int().min(1).max(500).default(100) })
        .safeParse(request.query);
      return { errors: store.listErrors(query.success ? query.data.limit : 100) };
    },
  );

  app.delete(
    "/api/admin/errors",
    { preHandler: ctx.adminHook({ csrf: true }) },
    async (request, reply) => {
      const actor = request.auth;
      if (!actor) throw new HttpError(401, "unauthorized", "Требуется вход");
      const removed = store.clearErrors();
      store.audit({
        actorUserId: actor.user.id,
        actorUsername: actor.user.username,
        action: "errors_cleared",
        ip: getClientIp(request),
        details: { removed },
      });
      reply.code(204).send();
    },
  );

  app.get(
    "/api/admin/audit",
    { preHandler: ctx.adminHook() },
    async (request) => {
      const query = z
        .object({ limit: z.coerce.number().int().min(1).max(500).default(100) })
        .safeParse(request.query);
      return { entries: store.listAudit(query.success ? query.data.limit : 100) };
    },
  );

  app.get(
    "/api/admin/status",
    { preHandler: ctx.adminHook() },
    async () => {
      const workspaceBySlot = new Map(
        store.listWorkspaces().map((workspace) => [workspace.slot_id, workspace]),
      );
      const statuses = await Promise.all(config.slots.map((slot) => agents.status(slot)));
      const slots = config.slots.map((slot, index) => {
        const status = statuses[index]!;
        const workspace = workspaceBySlot.get(slot.id);
        const owner = workspace ? store.findUserById(workspace.user_id) : undefined;
        const preparedFor =
          workspace?.kind === "preparation" && workspace.prepared_for_user_id
            ? store.findUserById(workspace.prepared_for_user_id)
            : undefined;
        const workspaceStatus: "not_configured" | "ready" | "occupied" | "requires_reauth" =
          !workspace
            ? "not_configured"
            : workspace.kind === "preparation"
              ? "not_configured"
              : manager.hasWorkspaceConnections(workspace.id)
                ? "occupied"
                : workspace.lifecycle_status === "reauth_required"
                  ? "requires_reauth"
                  : "ready";
        return {
          id: slot.id,
          assignment: workspace && owner
            ? {
                userId: owner.id,
                username: owner.username,
                displayName: owner.display_name,
                workspaceId: workspace.id,
                lastUsedAt: workspace.last_used_at,
                kind: workspace.kind,
                lifecycleStatus: workspace.lifecycle_status,
                preparedFor: preparedFor
                  ? {
                      id: preparedFor.id,
                      username: preparedFor.username,
                      displayName: preparedFor.display_name,
                    }
                  : null,
              }
            : null,
          workspaceStatus,
          ...status,
        };
      });
      const now = new Date();
      const monthPrefix = now.toISOString().slice(0, 7);
      const errors = store.listErrors(20);
      const allUsers = store.listUsers();
      return {
        generatedAt: now.toISOString(),
        service: {
          version: "0.1.0",
          node: process.version,
          uptimeSeconds: Math.floor(process.uptime()),
          slotsConfigured: config.slots.length,
          slotsAssigned: store.listWorkspaces().length,
          capacity: manager.capacity.snapshot(),
          connections: manager.listConnections().length,
          activeAuthSessions: store.listActiveAuthSessions().length,
          files: {
            count: store.countFiles(),
            totalBytes: store.totalFileBytes(),
          },
          users: {
            total: allUsers.length,
            active: allUsers.filter((user) => user.disabled === 0).length,
            admins: allUsers.filter((user) => user.role === "admin" && user.disabled === 0).length,
          },
          errors,
        },
        host: collectHostMetrics(config),
        traffic: {
          month: monthPrefix,
          ...ctx.traffic.snapshot(monthPrefix),
        },
        slots,
      };
    },
  );
}
