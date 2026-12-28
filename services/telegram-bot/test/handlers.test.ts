import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { loadConfig } from "../src/config.js";
import {
  adminHomeMessage,
  statusMessage,
  unauthorizedMessage,
  welcomeMessage,
} from "../src/handlers.js";
import type { BotStatus } from "../src/api.js";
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
