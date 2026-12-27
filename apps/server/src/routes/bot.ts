import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { HttpError } from "../errors.js";
import { constantTimeEqual } from "../security.js";

const telegramIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);
const telegramUsernameSchema = z
  .string()
  .max(128)
  .nullable()
  .optional();

function headerValue(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return typeof value === "string" ? value : null;
}

function authenticateBot(request: FastifyRequest, ctx: AppContext): void {
  const secret = ctx.config.botInternalSecret;
  if (!secret) {
    throw new HttpError(503, "bot_not_configured", "Telegram-бот не настроен");
  }
  const supplied = headerValue(request, "x-bot-secret");
  if (!supplied || !constantTimeEqual(supplied, secret)) {
    throw new HttpError(401, "bot_unauthorized", "Внутренний запрос не авторизован");
  }
}

function normalizeUsername(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value.trim().replace(/^@/, "");
  if (!normalized) return null;
  return normalized.replace(/[\u0000-\u001f\u007f]+/g, "").slice(0, 64);
}

export function registerBotRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { telegram } = ctx;

  app.post("/internal/bot/status", async (request) => {
    authenticateBot(request, ctx);
    const parsed = z
      .object({ telegramId: telegramIdSchema, username: telegramUsernameSchema })
      .safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_request", "Некорректный запрос");
    }
    return telegram.getStatus(parsed.data.telegramId, normalizeUsername(parsed.data.username));
  });

  app.post("/internal/bot/login-link", async (request) => {
    authenticateBot(request, ctx);
    const parsed = z
      .object({ telegramId: telegramIdSchema, username: telegramUsernameSchema })
      .safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_request", "Некорректный запрос");
    }
    return telegram.issueLoginLink({
      telegramUserId: parsed.data.telegramId,
      telegramUsername: normalizeUsername(parsed.data.username),
    });
  });

  app.post("/internal/bot/admin-login-link", async (request) => {
    authenticateBot(request, ctx);
    const parsed = z
      .object({ telegramId: telegramIdSchema, username: telegramUsernameSchema })
      .safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_request", "Некорректный запрос");
    }
    return telegram.issueAdminLoginLink({
      telegramUserId: parsed.data.telegramId,
      telegramUsername: normalizeUsername(parsed.data.username),
    });
  });

  app.post("/internal/bot/sessions/terminate", async (request) => {
    authenticateBot(request, ctx);
    const parsed = z.object({ telegramId: telegramIdSchema }).safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_request", "Некорректный запрос");
    }
    telegram.terminateSessions(parsed.data.telegramId);
    return { ok: true };
  });

  app.post("/internal/bot/claim-invite", async (request) => {
    authenticateBot(request, ctx);
    const parsed = z
      .object({
        telegramId: telegramIdSchema,
        username: telegramUsernameSchema,
        code: z.string().min(16).max(256),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_invite", "Приглашение недействительно или истекло");
    }
    return telegram.claimInvite({
      code: parsed.data.code,
      telegramUserId: parsed.data.telegramId,
      telegramUsername: normalizeUsername(parsed.data.username),
    });
  });
}
