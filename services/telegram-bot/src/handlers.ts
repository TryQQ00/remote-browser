import { InlineKeyboard, type Bot, type Context } from "grammy";
import { AppApi, AppApiError, type BotStatus } from "./api.js";
import type { BotConfig } from "./config.js";
import type { BotLogger } from "./logger.js";

interface Identity {
  id: string;
  username: string | null;
}

type Answer = (text?: string) => Promise<void>;

const OPEN_COOLDOWN_MS = 1_500;
const BUSY_MESSAGE = "Все рабочие места временно заняты. Попробуйте чуть позже.";

export function unauthorizedMessage(status: BotStatus): string {
  if (status.admin) {
    return "Для администраторов вход через Telegram недоступен. Используйте логин и пароль в веб-интерфейсе.";
  }
  if (status.disabled) return "Доступ сотрудника отключён. Обратитесь к администратору.";
  if (!status.linked) {
    return "Доступ к удалённому браузеру не настроен. Обратитесь к администратору — он выдаст приглашение.";
  }
  if (!status.loginEnabled) {
    return "Telegram привязан, но вход через него пока не разрешён. Обратитесь к администратору.";
  }
  return "Доступ не активен.";
}

export function welcomeMessage(status: BotStatus): string {
  if (status.workspaceAvailable === false) return BUSY_MESSAGE;
  const ready = status.workspaceAssigned
    ? "Ваше рабочее место готово."
    : "Рабочее место будет подготовлено при открытии браузера.";
  return `Добро пожаловать, ${status.displayName ?? "сотрудник"}!\n${ready}`;
}

export function statusMessage(status: BotStatus): string {
  if (!status.authorized) return unauthorizedMessage(status);
  return [
    "Доступ активен.",
    status.workspaceAvailable === false
      ? BUSY_MESSAGE
      : `Рабочее место: ${status.workspaceAssigned ? "готово" : "не назначено"}.`,
    `Браузер: ${status.connected ? "открыт" : "не открыт"}.`,
    `Активных сеансов: ${status.activeSessions}.`,
  ].join("\n");
}

export function adminHomeMessage(): string {
  return "Вы распознаны как администратор. Получите одноразовую ссылку для входа в веб-интерфейс.";
}

function helpMessage(adminId: string | null): string {
  const lines = [
    "Этот бот открывает ваше рабочее пространство в удалённом браузере.",
    "Ссылка одноразовая. Если она не открылась или истекла, нажмите «Открыть браузер» ещё раз — предыдущая ссылка будет отменена.",
    "Если вход не разрешён или возникла ошибка, обратитесь к администратору.",
  ];
  if (adminId) {
    lines.push(`<a href="tg://user?id=${adminId}">Написать администратору</a>`);
  }
  return lines.join("\n\n");
}

function identityOf(ctx: Context): Identity | null {
  if (!ctx.from || ctx.chat?.type !== "private") return null;
  return { id: String(ctx.from.id), username: ctx.from.username ?? null };
}

function isConfiguredAdmin(config: BotConfig, identity: Identity): boolean {
  return config.adminId !== null && identity.id === config.adminId;
}

function mainKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Открыть браузер", "open")
    .row()
    .text("Статус доступа", "status")
    .text("Завершить сеанс", "end")
    .row()
    .text("Помощь", "help");
}

function adminKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Получить ссылку", "admin_open")
    .row()
    .text("Помощь", "help");
}

function backKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("Назад", "menu");
}

function statusKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("Обновить", "status").text("Назад", "menu");
}

function checkAccessKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("Проверить доступ", "refresh").row().text("Помощь", "help");
}

function deniedKeyboard(status: BotStatus): InlineKeyboard {
  if (status.linked && !status.loginEnabled && !status.admin && !status.disabled) {
    return checkAccessKeyboard();
  }
  return new InlineKeyboard().text("Помощь", "help");
}

function humanError(error: unknown): string {
  if (error instanceof AppApiError) return error.message;
  return "Сервис временно недоступен. Попробуйте позже.";
}

function isAccessError(error: unknown): boolean {
  return (
    error instanceof AppApiError &&
    (error.status === 403 || error.status === 404 || error.code === "telegram_not_linked")
  );
}

function logFailure(logger: BotLogger, event: string, error: unknown): void {
  if (error instanceof AppApiError) {
    logger.error(event, { status: error.status, code: error.code, detail: error.message });
  } else if (error instanceof Error) {
    logger.error(event, { name: error.name, detail: error.message });
  } else {
    logger.error(event, { detail: String(error) });
  }
}

export function registerHandlers(bot: Bot, config: BotConfig, api: AppApi, logger: BotLogger): void {
  const openCooldown = new Map<string, number>();

  async function editOrReply(
    ctx: Context,
    text: string,
    keyboard: InlineKeyboard,
    parseMode?: "HTML",
  ): Promise<void> {
    const extra = {
      reply_markup: keyboard,
      ...(parseMode ? { parse_mode: parseMode } : {}),
    };
    try {
      await ctx.editMessageText(text, extra);
    } catch (error) {
      if (error instanceof Error && /message is not modified/i.test(error.message)) return;
      try {
        await ctx.reply(text, extra);
      } catch (replyError) {
        logFailure(logger, "telegram_reply_failed", replyError);
      }
    }
  }

  async function renderHomeInMessage(
    ctx: Context,
    status: BotStatus,
    identity: Identity,
  ): Promise<void> {
    if (isConfiguredAdmin(config, identity)) {
      await editOrReply(ctx, adminHomeMessage(), adminKeyboard());
      return;
    }
    if (status.authorized) {
      await editOrReply(ctx, welcomeMessage(status), mainKeyboard());
    } else {
      await editOrReply(ctx, unauthorizedMessage(status), deniedKeyboard(status));
    }
  }

  async function fetchStatus(identity: Identity): Promise<BotStatus> {
    return api.status(identity.id, identity.username);
  }

  async function handleOpen(
    ctx: Context,
    identity: Identity,
    answer: Answer,
    adminRequested = false,
  ): Promise<void> {
    const isAdmin = isConfiguredAdmin(config, identity);
    if (adminRequested && !isAdmin) {
      await answer("Недоступно");
      return;
    }
    const now = Date.now();
    const last = openCooldown.get(identity.id) ?? 0;
    if (now - last < OPEN_COOLDOWN_MS) {
      await answer("Подождите секунду");
      return;
    }
    openCooldown.set(identity.id, now);
    try {
      const link = isAdmin
        ? await api.adminLoginLink(identity.id, identity.username)
        : await api.loginLink(identity.id, identity.username);
      if (!link.url.startsWith("https://")) {
        logger.error("telegram_insecure_login_url");
        await answer("Публичный адрес настроен неверно");
        return;
      }
      const keyboard = new InlineKeyboard()
        .url(isAdmin ? "Открыть веб-интерфейс" : "Открыть браузер", link.url)
        .row()
        .text("Новая ссылка", isAdmin ? "admin_open" : "open")
        .row()
        .text("Назад", "menu");
      await editOrReply(
        ctx,
        isAdmin
          ? `Ссылка для входа администратора готова. Она действует ${link.ttlMinutes} мин. и может быть использована один раз.`
          : `Ссылка для входа готова. Она действует ${link.ttlMinutes} мин. и может быть использована один раз.`,
        keyboard,
      );
      await answer();
    } catch (error) {
      if (error instanceof AppApiError && error.code === "no_capacity") {
        await answer();
        await editOrReply(ctx, error.message, mainKeyboard());
        return;
      }
      logFailure(logger, "telegram_login_link_failed", error);
      if (isAccessError(error)) {
        await answer(humanError(error));
        try {
          const status = await fetchStatus(identity);
          await renderHomeInMessage(ctx, status, identity);
        } catch (statusError) {
          logFailure(logger, "telegram_status_failed", statusError);
        }
        return;
      }
      await answer(humanError(error));
    }
  }

  async function handleStatus(ctx: Context, identity: Identity, answer: Answer): Promise<void> {
    try {
      if (isConfiguredAdmin(config, identity)) {
        await editOrReply(ctx, adminHomeMessage(), adminKeyboard());
        await answer();
        return;
      }
      const status = await fetchStatus(identity);
      if (status.authorized) {
        await editOrReply(ctx, statusMessage(status), statusKeyboard());
      } else {
        await editOrReply(ctx, unauthorizedMessage(status), deniedKeyboard(status));
      }
      await answer();
    } catch (error) {
      logFailure(logger, "telegram_status_failed", error);
      await answer(humanError(error));
    }
  }

  async function handleHome(ctx: Context, identity: Identity, answer: Answer): Promise<void> {
    try {
      const status = await fetchStatus(identity);
      await renderHomeInMessage(ctx, status, identity);
      await answer();
    } catch (error) {
      logFailure(logger, "telegram_home_failed", error);
      await answer(humanError(error));
    }
  }

  async function handleEndConfirmation(ctx: Context, identity: Identity, answer: Answer): Promise<void> {
    try {
      const status = await fetchStatus(identity);
      if (!status.authorized) {
        await editOrReply(ctx, unauthorizedMessage(status), deniedKeyboard(status));
        await answer();
        return;
      }
      const keyboard = new InlineKeyboard()
        .text("Да, завершить", "end_yes")
        .row()
        .text("Отмена", "end_cancel");
      await editOrReply(
        ctx,
        "Завершить все активные сеансы?\nРабочее место и сохранённые входы останутся, но браузер будет закрыт.",
        keyboard,
      );
      await answer();
    } catch (error) {
      logFailure(logger, "telegram_end_check_failed", error);
      await answer(humanError(error));
    }
  }

  async function handleEnd(ctx: Context, identity: Identity, answer: Answer): Promise<void> {
    try {
      await api.terminateSessions(identity.id);
      await editOrReply(
        ctx,
        "Сеансы завершены. Рабочее место и сохранённые входы остались.",
        new InlineKeyboard().text("В меню", "menu"),
      );
      await answer();
    } catch (error) {
      logFailure(logger, "telegram_terminate_failed", error);
      await answer(humanError(error));
      if (isAccessError(error)) {
        try {
          const status = await fetchStatus(identity);
          await renderHomeInMessage(ctx, status, identity);
        } catch (statusError) {
          logFailure(logger, "telegram_status_failed", statusError);
        }
      }
    }
  }

  async function handleHelp(ctx: Context, answer: Answer): Promise<void> {
    await editOrReply(ctx, helpMessage(config.adminId), backKeyboard(), "HTML");
    await answer();
  }

  async function handleCallback(
    ctx: Context,
    identity: Identity,
    data: string,
    answer: Answer,
  ): Promise<void> {
    switch (data) {
      case "open":
        await handleOpen(ctx, identity, answer);
        return;
      case "admin_open":
        await handleOpen(ctx, identity, answer, true);
        return;
      case "status":
        await handleStatus(ctx, identity, answer);
        return;
      case "end":
        await handleEndConfirmation(ctx, identity, answer);
        return;
      case "end_yes":
        await handleEnd(ctx, identity, answer);
        return;
      case "end_cancel":
      case "menu":
        await handleHome(ctx, identity, answer);
        return;
      case "refresh":
        await handleHome(ctx, identity, answer);
        return;
      case "help":
        await handleHelp(ctx, answer);
        return;
      default:
        await answer("Неизвестное действие");
    }
  }

  async function sendHomeReply(ctx: Context, identity: Identity): Promise<void> {
    try {
      if (isConfiguredAdmin(config, identity)) {
        await ctx.reply(adminHomeMessage(), { reply_markup: adminKeyboard() });
        return;
      }
      const status = await fetchStatus(identity);
      if (status.authorized) {
        await ctx.reply(welcomeMessage(status), { reply_markup: mainKeyboard() });
      } else {
        await ctx.reply(unauthorizedMessage(status), { reply_markup: deniedKeyboard(status) });
      }
    } catch (error) {
      logFailure(logger, "telegram_home_failed", error);
      await ctx.reply("Сервис временно недоступен. Попробуйте позже.").catch((replyError) => {
        logFailure(logger, "telegram_reply_failed", replyError);
      });
    }
  }

  bot.command("start", async (ctx) => {
    const identity = identityOf(ctx);
    if (!identity || !ctx.chat || ctx.chat.type !== "private") return;
    if (isConfiguredAdmin(config, identity)) {
      await sendHomeReply(ctx, identity);
      return;
    }
    const payload = typeof ctx.match === "string" ? ctx.match.trim() : "";
    if (payload) {
      try {
        await api.claimInvite(identity.id, identity.username, payload);
      } catch (error) {
        logFailure(logger, "telegram_invite_claim_failed", error);
        if (!(error instanceof AppApiError && error.code === "telegram_already_linked")) {
          await ctx
            .reply(
              error instanceof AppApiError
                ? error.message
                : "Сервис временно недоступен. Попробуйте позже.",
            )
            .catch((replyError) => logFailure(logger, "telegram_reply_failed", replyError));
          return;
        }
      }
    }
    await sendHomeReply(ctx, identity);
  });

  bot.command("help", async (ctx) => {
    if (!identityOf(ctx)) return;
    await ctx
      .reply(helpMessage(config.adminId), {
        parse_mode: "HTML",
        reply_markup: backKeyboard(),
      })
      .catch((error) => logFailure(logger, "telegram_reply_failed", error));
  });

  bot.on("callback_query:data", async (ctx) => {
    const identity = identityOf(ctx);
    if (!identity) {
      await ctx.answerCallbackQuery().catch(() => undefined);
      return;
    }
    let answered = false;
    const answer: Answer = async (text) => {
      if (answered) return;
      answered = true;
      try {
        await ctx.answerCallbackQuery(text ? { text } : undefined);
      } catch {
        // Telegram may reject answers to old callback queries; the message
        // still gets edited/answered and no sensitive data is involved.
      }
    };
    try {
      await handleCallback(ctx, identity, ctx.callbackQuery.data, answer);
    } catch (error) {
      logFailure(logger, "telegram_callback_failed", error);
      await answer("Сервис временно недоступен. Попробуйте позже.");
    } finally {
      await answer();
    }
  });

  bot.on("message:text", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    if (ctx.message.text.startsWith("/")) return;
    await ctx
      .reply("Нажмите /start, чтобы открыть меню.")
      .catch((error) => logFailure(logger, "telegram_reply_failed", error));
  });

  bot.catch((error) => {
    logFailure(logger, "telegram_update_failed", error.error);
  });
}
