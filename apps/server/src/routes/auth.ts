import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { toPublicUser, toPublicUserForSession } from "../store.js";
import {
  clearSessionCookie,
  createCsrfToken,
  createSessionToken,
  getClientIp,
  setSessionCookie,
} from "../auth.js";
import type { AppContext } from "../context.js";
import { HttpError } from "../errors.js";
import {
  getDummyHash,
  hashPassword,
  validatePassword,
  verifyPassword,
} from "../passwords.js";
import { SlidingWindowRateLimiter } from "../passwords.js";
import { hashSessionToken } from "../security.js";
import { WS_CLOSE_SESSION_REVOKED } from "@rb/protocol";

const loginBodySchema = z.object({
  username: z.string().min(1).max(100),
  password: z.string().min(1).max(512),
});

const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(512),
  newPassword: z.string().min(1).max(256),
});

const magicLinkBodySchema = z.object({
  token: z.string().min(32).max(256),
});

function safeAuditUsername(value: string): string {
  return value.slice(0, 64).replace(/[\u0000-\u001f\u007f]/g, "");
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, store, manager, rateLimiter, ticketStore } = ctx;
  const magicLinkLimiter = new SlidingWindowRateLimiter(10 * 60 * 1000, 60);

  const issueSession = (
    request: { headers: Record<string, string | string[] | undefined>; ip: string },
    user: NonNullable<ReturnType<typeof store.findUserById>>,
    authMethod: "password" | "telegram",
  ) => {
    const { token, tokenHash } = createSessionToken();
    const csrfToken = createCsrfToken();
    const expiresAt = new Date(Date.now() + config.sessionTtlMs).toISOString();
    const sessionId = store.createAuthSession({
      userId: user.id,
      tokenHash,
      csrfToken,
      expiresAt,
      ip: request.ip,
      userAgent: (request.headers["user-agent"] ?? "").toString().slice(0, 300),
      authMethod,
    });
    store.recordLogin(user.id);
    return { csrfToken, token, sessionId };
  };

  app.post("/api/auth/login", async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && !config.allowedOrigins.has(origin)) {
      throw new HttpError(403, "invalid_origin", "Запрос с недопустимого источника");
    }
    const parsed = loginBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_request", "Укажите логин и пароль");
    }
    const username = parsed.data.username.trim();
    const password = parsed.data.password;
    const ip = getClientIp(request);
    const limit = rateLimiter.check(ip, username);
    if (limit.blocked) {
      reply.header("Retry-After", String(limit.retryAfterSeconds));
      throw new HttpError(
        429,
        "too_many_attempts",
        "Слишком много попыток входа. Повторите попытку позже.",
      );
    }

    const user = store.findUserByUsername(username);
    let passwordValid = false;
    if (user) {
      passwordValid = await verifyPassword(user.password_hash, password);
    } else {
      const dummy = await getDummyHash();
      await verifyPassword(dummy, password);
    }

    if (!user || !passwordValid || user.disabled === 1) {
      rateLimiter.recordFailure(ip, username);
      store.audit({
        action: "login_failed",
        actorUsername: safeAuditUsername(username),
        ip,
      });
      throw new HttpError(401, "invalid_credentials", "Неверный логин или пароль");
    }

    rateLimiter.recordSuccess(ip, user.username);
    const { csrfToken, token } = issueSession(request, user, "password");
    setSessionCookie(reply, config, token);
    store.audit({
      actorUserId: user.id,
      actorUsername: user.username,
      action: "login_succeeded",
      ip,
    });
    request.log.info({ userId: user.id }, "user signed in");
    return {
      user: toPublicUser(user),
      csrfToken,
    };
  });

  app.get(
    "/api/auth/me",
    { preHandler: ctx.authHook({ allowPasswordChange: true, optional: true }) },
    async (request) => {
      const auth = request.auth;
      if (!auth) return { user: null, csrfToken: null, telegramBotUsername: config.telegramBotUsername };
      return {
        user: toPublicUserForSession(auth.user, auth.session),
        csrfToken: auth.csrfToken,
        telegramBotUsername: config.telegramBotUsername,
      };
    },
  );

  app.post("/api/auth/magic-link/consume", async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && !config.allowedOrigins.has(origin)) {
      throw new HttpError(403, "invalid_origin", "Запрос с недопустимого источника");
    }
    const ip = getClientIp(request);
    const limit = magicLinkLimiter.consume(ip);
    if (!limit.allowed) {
      reply.header("Retry-After", String(limit.retryAfterSeconds));
      throw new HttpError(
        429,
        "too_many_attempts",
        "Слишком много попыток. Повторите попытку позже.",
      );
    }
    const parsed = magicLinkBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_magic_link", "Ссылка недействительна или истекла");
    }
    // Keep redemption, admission and the reservation synchronous. The limit
    // can change between issuing and opening a link, or before WS auth.
    const { user, workspace, session } = store.redeemMagicLink(
      hashSessionToken(parsed.data.token),
      (user) => {
        const allowed = user?.role === "admin"
          ? Boolean(config.telegramAdminId) && user.username === (config.telegramAdminUsername ?? "admin")
          : user?.telegram_login_enabled === 1 && user.telegram_user_id !== null;
        if (!user || user.disabled === 1 || !allowed) {
          throw new HttpError(400, "invalid_magic_link", "Ссылка недействительна или истекла");
        }
        if (user.role === "employee") manager.capacity.assertAvailable(user.id);
        const workspace = user.role === "employee" ? ctx.workspaces.ensureForUser(user.id).workspace : null;
        return { user, workspace, session: issueSession(request, user, "telegram") };
      },
    );
    if (workspace) manager.capacity.reserve(user.id, session.sessionId, workspace.id, 30_000);
    setSessionCookie(reply, config, session.token);
    store.audit({
      actorUserId: user.id,
      actorUsername: user.username,
      action: "login_succeeded",
      ip,
      details: { method: "telegram" },
    });
    request.log.info({ userId: user.id }, "user signed in via telegram");
    return {
      user: toPublicUserForSession(user, { auth_method: "telegram" }),
      csrfToken: session.csrfToken,
      openAdminStatus: user.role === "admin" &&
        (!manager.capacity.canEnter(user.id) || !ctx.workspaces.hasSlotForUser(user.id)),
    };
  });

  app.post(
    "/api/auth/logout",
    { preHandler: ctx.authHook({ csrf: true, allowPasswordChange: true }) },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      store.revokeAuthSession(auth.session.id);
      ticketStore.deleteForSession(auth.session.id);
      manager.terminateAuthSessionConnections(
        auth.session.id,
        WS_CLOSE_SESSION_REVOKED,
        "session_revoked",
      );
      clearSessionCookie(reply, config);
      store.audit({
        actorUserId: auth.user.id,
        actorUsername: auth.user.username,
        action: "logout",
        ip: getClientIp(request),
      });
      reply.code(204).send();
    },
  );

  app.post(
    "/api/auth/change-password",
    { preHandler: ctx.authHook({ csrf: true, allowPasswordChange: true }) },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      const parsed = changePasswordBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new HttpError(400, "invalid_request", "Укажите текущий и новый пароль");
      }
      const currentValid = await verifyPassword(auth.user.password_hash, parsed.data.currentPassword);
      if (!currentValid) {
        throw new HttpError(400, "invalid_current_password", "Текущий пароль указан неверно");
      }
      const policyError = validatePassword(parsed.data.newPassword);
      if (policyError) {
        throw new HttpError(400, "weak_password", policyError);
      }
      const same = await verifyPassword(auth.user.password_hash, parsed.data.newPassword);
      if (same) {
        throw new HttpError(400, "password_reused", "Новый пароль не должен совпадать с текущим");
      }
      const passwordHash = await hashPassword(parsed.data.newPassword);
      store.updateUserPassword(auth.user.id, passwordHash, false);
      store.revokeOtherUserSessions(auth.user.id, auth.session.id);
      manager.terminateOtherSessionConnections(
        auth.user.id,
        auth.session.id,
        WS_CLOSE_SESSION_REVOKED,
        "session_revoked",
      );
      store.audit({
        actorUserId: auth.user.id,
        actorUsername: auth.user.username,
        action: "password_changed",
        ip: getClientIp(request),
      });
      request.log.info({ userId: auth.user.id }, "password changed");
      reply.code(204).send();
    },
  );

}
