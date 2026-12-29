import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Bot } from "grammy";
import { loadConfig } from "../src/config.js";
import {
  adminHomeMessage,
  registerHandlers,
  statusMessage,
  unauthorizedMessage,
  welcomeMessage,
} from "../src/handlers.js";
import { AppApi, type BotStatus } from "../src/api.js";
import { createLogger } from "../src/logger.js";
import { retryDelayMs } from "../src/retry.js";

function status(overrides: Partial<BotStatus> = {}): BotStatus {
  return {
    linked: true,
    authorized: true,
    loginEnabled: true,
    disabled: false,
    admin: false,
    displayName: "Алиса",
    workspaceAssigned: true,
    workspaceAvailable: true,
    connected: false,
    activeSessions: 1,
    lastLoginAt: null,
    ...overrides,
  };
}

describe("Telegram bot messages", () => {
  test("a persistent profile does not imply a free seat", () => {
    const busy = status({ workspaceAssigned: true, workspaceAvailable: false });
    assert.match(welcomeMessage(busy), /временно заняты/);
    assert.match(statusMessage(busy), /временно заняты/);
    assert.doesNotMatch(statusMessage(busy), /готово/);
  });

  test("authorized employees see a concise status without technical identifiers", () => {
    const text = statusMessage(status());
    assert.match(text, /Доступ активен/);
    assert.match(text, /Активных сеансов: 1/);
    assert.doesNotMatch(text, /Telegram ID/i);
  });

  test("unlinked users are never offered a workspace menu", () => {
    const text = unauthorizedMessage(status({ linked: false, authorized: false }));
    assert.match(text, /не настроен/);
    assert.match(text, /приглашение/);
  });

  test("bound but not yet enabled users get an explicit waiting message", () => {
    const text = unauthorizedMessage(status({ authorized: false, loginEnabled: false }));
    assert.match(text, /пока не разрешён/);
  });

  test("welcome text adapts when the workspace has not been prepared yet", () => {
    assert.match(welcomeMessage(status()), /Ваше рабочее место готово/);
    assert.match(welcomeMessage(status({ workspaceAssigned: false })), /будет подготовлено/);
  });

  test("the configured administrator gets a dedicated one-time link prompt", () => {
    const text = adminHomeMessage();
    assert.match(text, /администратор/i);
    assert.match(text, /одноразовую ссылку/i);
  });
});

// Drive real grammY command and callback handlers without contacting Telegram.
function privateChat(initial: BotStatus, id = 42) {
  const config = loadConfig({
    APP_INTERNAL_URL: "http://app:3000",
    BOT_INTERNAL_SECRET: "x".repeat(32),
    TELEGRAM_ADMIN_ID: "100",
  });
  const bot = new Bot("test", {
    botInfo: { id: 1, is_bot: true, first_name: "Test", username: "test_bot" } as Bot["botInfo"],
  });
  const api = new AppApi(config);
  const calls: string[] = [];
  const state = { access: initial, lastMessage: "" };
  const link = { displayName: "Алиса", url: "https://example.test/magic", expiresAt: "", ttlMinutes: 5 };
  api.status = async () => {
    calls.push("status");
    return state.access;
  };
  api.adminLoginLink = async (userId, username) => {
    calls.push(`admin:${userId}:${username}`);
    return link;
  };
  api.loginLink = async (userId) => {
    calls.push(`employee:${userId}`);
    return link;
  };
  api.terminateSessions = async () => {
    calls.push("terminate");
    return { ok: true };
  };
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage" || method === "editMessageText") state.lastMessage = JSON.stringify(payload);
    return { ok: true, result: true as never };
  });
  registerHandlers(bot, config, api, createLogger("error"));
  const from = { first_name: "Test", id, is_bot: false, username: "alice" };
  const message = { from, chat: { id, type: "private" as const, first_name: "Test" }, date: 1, message_id: 1 };
  async function send(action: string) {
    state.lastMessage = "";
    if (action === "/start") {
      await bot.handleUpdate({
        update_id: 1,
        message: { ...message, text: action, entities: [{ type: "bot_command", offset: 0, length: 6 }] },
      });
    } else {
      await bot.handleUpdate({
        update_id: 2,
        callback_query: { message, id: "cb", from, chat_instance: "test", data: action },
      });
    }
    return state.lastMessage;
  }
  return { calls, state, send };
}

describe("Telegram role changes", () => {
  test("promotion updates existing menus and an old employee button opens the sender's admin account", async () => {
    const { state, calls, send } = privateChat(status());
    assert.match(await send("/start"), /Открыть браузер/);
    state.access = status({ admin: true, workspaceAvailable: false });
    for (const action of ["/start", "menu", "refresh", "status", "end", "end_yes"]) {
      const message = await send(action);
      assert.match(message, /admin_open/);
      assert.doesNotMatch(message, /Открыть браузер|временно заняты/);
    }
    assert.match(await send("open"), /Открыть веб-интерфейс/);
    assert.deepEqual(calls.filter((call) => call !== "status"), ["admin:42:alice"]);
  });

  test("admin links use the linked or configured administrator identity", async () => {
    const linked = privateChat(status({ admin: true }));
    assert.match(await linked.send("admin_open"), /Открыть веб-интерфейс/);
    assert.deepEqual(linked.calls, ["status", "admin:42:alice"]);
    const owner = privateChat(status({ linked: false, authorized: false, loginEnabled: false }), 100);
    assert.match(await owner.send("/start"), /admin_open/);
    assert.match(await owner.send("admin_open"), /Открыть веб-интерфейс/);
    assert.deepEqual(owner.calls, ["admin:100:alice"]);
  });

  test("old admin buttons cannot issue links after losing access or being demoted", async () => {
    for (const change of [
      { linked: false }, { loginEnabled: false }, { disabled: true }, { authorized: false }, { admin: false },
    ]) {
      const { state, calls, send } = privateChat(status({ admin: true }));
      assert.match(await send("/start"), /admin_open/);
      state.access = status({ admin: true, ...change });
      assert.doesNotMatch(await send("admin_open"), /admin_open|https:/);
      assert.deepEqual(calls, ["status", "status"]);
    }
  });

  test("employee buttons still request employee links and end only their sessions", async () => {
    const { calls, send } = privateChat(status());
    assert.match(await send("open"), /Открыть браузер/);
    assert.match(await send("end_yes"), /Сеансы завершены/);
    assert.deepEqual(calls, ["status", "employee:42", "status", "terminate"]);
  });
});

describe("Telegram bot configuration", () => {
  test("the token is optional at boot but the internal secret is required", () => {
    const config = loadConfig({
      APP_INTERNAL_URL: "http://app:3000",
      BOT_INTERNAL_SECRET: "x".repeat(32),
    });
    assert.equal(config.token, null);
    assert.equal(config.healthHost, "127.0.0.1");
    assert.throws(() =>
      loadConfig({ APP_INTERNAL_URL: "http://app:3000", BOT_INTERNAL_SECRET: "short" }),
    );
  });

  test("accepts the configured administrator Telegram ID", () => {
    const config = loadConfig({
      APP_INTERNAL_URL: "http://app:3000",
      BOT_INTERNAL_SECRET: "x".repeat(32),
      TELEGRAM_ADMIN_ID: "7073600003",
    });
    assert.equal(config.adminId, "7073600003");
  });
});

describe("Telegram bot retry policy", () => {
  test("backs off exponentially and is capped", () => {
    assert.equal(retryDelayMs(1), 5_000);
    assert.equal(retryDelayMs(2), 10_000);
    assert.equal(retryDelayMs(3), 20_000);
    assert.equal(retryDelayMs(20), 60_000);
  });
});
