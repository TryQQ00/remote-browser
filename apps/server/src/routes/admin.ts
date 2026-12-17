import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  WS_CLOSE_SESSION_REVOKED,
  WS_CLOSE_TERMINATED,
} from "@rb/protocol";
import type { AppContext } from "../context.js";
import { HttpError } from "../errors.js";
import { getClientIp } from "../auth.js";
import { collectHostMetrics } from "../metrics.js";
import {
  generateTemporaryPassword,
  hashPassword,
  validatePassword,
} from "../passwords.js";
import { toPublicUser, type Role, type UserRecord } from "../store.js";
import type { SlotConfig } from "../config.js";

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

  app.get(
    "/api/admin/users",
    { preHandler: ctx.adminHook() },
    async () => {
      const workspaceByUser = new Map(store.listWorkspaces().map((workspace) => [workspace.user_id, workspace]));
      return {
        users: store.listUsers().map((user) => {
          const workspace = workspaceByUser.get(user.id);
          return {
            ...toPublicUser(user),
            workspace: workspace
              ? {
                  slotId: workspace.slot_id,
                  lastUsedAt: workspace.last_used_at,
                }
              : null,
            connected: manager.hasConnections(user.id),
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

      if (parsed.data.displayName !== undefined) {
        store.setUserDisplayName(target.id, validateDisplayName(parsed.data.displayName));
      }
      if (roleChanged) {
        store.setUserRole(target.id, nextRole);
      }
      if (nextDisabled !== (target.disabled === 1)) {
        store.setUserDisabled(target.id, nextDisabled);
      }

      const needsSessionRevocation = disabling || roleChanged;
      if (needsSessionRevocation) {
        store.revokeAllUserSessions(target.id);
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
      const workspaceBySlot = new Map(store.listWorkspaces().map((workspace) => [workspace.slot_id, workspace]));
      const statuses = await Promise.all(config.slots.map((slot) => agents.status(slot)));
      const slots = config.slots.map((slot, index) => {
        const status = statuses[index]!;
        const workspace = workspaceBySlot.get(slot.id);
        const owner = workspace ? store.findUserById(workspace.user_id) : undefined;
        return {
          id: slot.id,
          assignment: workspace && owner
            ? {
                userId: owner.id,
                username: owner.username,
                displayName: owner.display_name,
                workspaceId: workspace.id,
                lastUsedAt: workspace.last_used_at,
              }
            : null,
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
