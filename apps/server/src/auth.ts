import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import { HttpError } from "./errors.js";
import { constantTimeEqual, generateOpaqueToken, hashSessionToken } from "./security.js";
import type { AuthContext, Store, UserRecord } from "./store.js";

export const SESSION_COOKIE_SECURE = "__Host-rb_session";
export const SESSION_COOKIE_INSECURE = "rb_session";

export function sessionCookieName(config: AppConfig): string {
  return config.cookieSecure ? SESSION_COOKIE_SECURE : SESSION_COOKIE_INSECURE;
}

export function createSessionToken(): { token: string; tokenHash: string } {
  const token = generateOpaqueToken(32);
  return { token, tokenHash: hashSessionToken(token) };
}

export function createCsrfToken(): string {
  return generateOpaqueToken(32);
}

export function setSessionCookie(reply: FastifyReply, config: AppConfig, token: string): void {
  reply.setCookie(sessionCookieName(config), token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "strict",
    path: "/",
    maxAge: Math.floor(config.sessionTtlMs / 1000),
  });
}

export function clearSessionCookie(reply: FastifyReply, config: AppConfig): void {
  reply.clearCookie(sessionCookieName(config), {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "strict",
    path: "/",
  });
}

export interface SessionTouchTracker {
  shouldTouch(sessionId: string, intervalMs: number): boolean;
}

export class InMemorySessionTouchTracker implements SessionTouchTracker {
  private readonly lastTouch = new Map<string, number>();

  shouldTouch(sessionId: string, intervalMs: number): boolean {
    const now = Date.now();
    const last = this.lastTouch.get(sessionId) ?? 0;
    if (now - last < intervalMs) return false;
    this.lastTouch.set(sessionId, now);
    if (this.lastTouch.size > 10_000) {
      for (const [key, timestamp] of this.lastTouch.entries()) {
        if (now - timestamp > intervalMs * 4) this.lastTouch.delete(key);
      }
    }
    return true;
  }
}

export function readSessionCookie(request: FastifyRequest, config: AppConfig): string | null {
  const value = request.cookies[sessionCookieName(config)];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function authenticateFromToken(
  store: Store,
  config: AppConfig,
  token: string | null,
  touchTracker: SessionTouchTracker,
): AuthContext | null {
  if (!token) return null;
  const found = store.findAuthSessionByTokenHash(hashSessionToken(token));
  if (!found) return null;
  const now = Date.now();
  if (found.revoked_at) return null;
  if (new Date(found.expires_at).getTime() <= now) return null;
  if (found.user.disabled === 1) return null;
  if (touchTracker.shouldTouch(found.id, 60_000)) {
    store.touchAuthSession(found.id);
  }
  return {
    session: found,
    user: found.user,
    csrfToken: found.csrf_token,
  };
}

export interface AuthHookOptions {
  csrf?: boolean;
  allowPasswordChange?: boolean;
  /** Let an unauthenticated request through for endpoints that serve anonymous state. */
  optional?: boolean;
}

export type AuthHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

export function createAuthHook(
  store: Store,
  config: AppConfig,
  touchTracker: SessionTouchTracker,
  options: AuthHookOptions = {},
): AuthHook {
  return async (request, reply) => {
    const token = readSessionCookie(request, config);
    const auth = authenticateFromToken(store, config, token, touchTracker);
    if (!auth) {
      if (options.optional) return;
      throw new HttpError(401, "unauthorized", "Требуется вход");
    }
    if (
      auth.user.must_change_password === 1 &&
      auth.session.auth_method === "password" &&
      !options.allowPasswordChange
    ) {
      throw new HttpError(403, "password_change_required", "Необходимо сменить временный пароль");
    }
    if (options.csrf) {
      const header = request.headers["x-csrf-token"];
      const value = Array.isArray(header) ? header[0] : header;
      if (!value || !constantTimeEqual(value, auth.csrfToken)) {
        throw new HttpError(403, "csrf_failed", "Неверный CSRF-токен");
      }
    }
    request.auth = auth;
    void reply;
  };
}

export function requireAdmin(request: FastifyRequest): void {
  if (request.auth?.user.role !== "admin") {
    throw new HttpError(403, "forbidden", "Недостаточно прав");
  }
}

export function getClientIp(request: FastifyRequest): string {
  return request.ip || "unknown";
}

export function userDisplay(user: UserRecord): { id: string; username: string; displayName: string; role: string } {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    role: user.role,
  };
}

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}
