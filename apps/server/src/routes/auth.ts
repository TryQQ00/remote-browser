import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { toPublicUser } from "../store.js";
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
import { WS_CLOSE_SESSION_REVOKED } from "@rb/protocol";

const loginBodySchema = z.object({
  username: z.string().min(1).max(100),
  password: z.string().min(1).max(512),
});

const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(512),
  newPassword: z.string().min(1).max(256),
});

function safeAuditUsername(value: string): string {
  return value.slice(0, 64).replace(/[\u0000-\u001f\u007f]/g, "");
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, store, manager, rateLimiter, ticketStore } = ctx;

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
    const { token, tokenHash } = createSessionToken();
    const csrfToken = createCsrfToken();
    const expiresAt = new Date(Date.now() + config.sessionTtlMs).toISOString();
    store.createAuthSession({
      userId: user.id,
      tokenHash,
      csrfToken,
      expiresAt,
      ip,
      userAgent: (request.headers["user-agent"] ?? "").slice(0, 300),
    });
    store.recordLogin(user.id);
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
      if (!auth) return { user: null, csrfToken: null };
      return {
        user: toPublicUser(auth.user),
        csrfToken: auth.csrfToken,
      };
    },
  );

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
