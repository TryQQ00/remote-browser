import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../src/config.js";
import { SlidingWindowRateLimiter } from "../src/passwords.js";
import { MIGRATIONS, Store, toPublicUserForSession } from "../src/store.js";
import { WorkspaceService } from "../src/workspaces.js";

function futureIso(minutes = 5): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function createEmployee(store: Store, username = "alice"): ReturnType<Store["createUser"]> {
  return store.createUser({
    username,
    displayName: username,
    passwordHash: "test-password-hash",
    role: "employee",
    mustChangePassword: true,
  });
}

describe("magic links", () => {
  test("a token is single-use and expired tokens are rejected", () => {
    const store = new Store(":memory:");
    const user = createEmployee(store);
    store.createMagicLink(user.id, "token-once", futureIso());
    assert.equal(store.consumeMagicLink("token-once")?.userId, user.id);
    assert.equal(store.consumeMagicLink("token-once"), undefined);

    store.createMagicLink(user.id, "token-expired", new Date(Date.now() - 1_000).toISOString());
    assert.equal(store.consumeMagicLink("token-expired"), undefined);
    store.close();
  });

  test("issuing a new link invalidates the previous unused link", () => {
    const store = new Store(":memory:");
    const user = createEmployee(store);
    store.createMagicLink(user.id, "first", futureIso());
    store.createMagicLink(user.id, "second", futureIso());
    assert.equal(store.consumeMagicLink("first"), undefined);
    assert.equal(store.consumeMagicLink("second")?.userId, user.id);
    store.close();
  });

  test("revoking links does not affect already used history or the account", () => {
    const store = new Store(":memory:");
    const user = createEmployee(store);
    store.createMagicLink(user.id, "revoked", futureIso());
    assert.equal(store.revokeMagicLinksForUser(user.id), 1);
    assert.equal(store.consumeMagicLink("revoked"), undefined);
    assert.ok(store.findUserById(user.id));
    store.close();
  });
});

describe("Telegram invitations", () => {
  test("a one-time invitation binds a Telegram id and stores the username as a reference", () => {
    const store = new Store(":memory:");
    const user = createEmployee(store);
    store.createTelegramInvite(user.id, "invite-hash", futureIso());
    const result = store.claimTelegramInvite({
      codeHash: "invite-hash",
      telegramUserId: "777000111",
      telegramUsername: "alice_tg",
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.user.telegram_user_id, "777000111");
    assert.equal(result.user.telegram_username, "alice_tg");
    assert.equal(result.user.telegram_login_enabled, 0);
    assert.ok(result.user.telegram_linked_at);
    const repeated = store.claimTelegramInvite({
      codeHash: "invite-hash",
      telegramUserId: "777000111",
      telegramUsername: "alice_tg",
    });
    assert.deepEqual(repeated, { ok: false, reason: "invalid" });
    store.close();
  });

  test("one Telegram account cannot be bound to two employees", () => {
    const store = new Store(":memory:");
    const alice = createEmployee(store, "alice");
    const bob = createEmployee(store, "bob");
    store.createTelegramInvite(alice.id, "alice-invite", futureIso());
    store.createTelegramInvite(bob.id, "bob-invite", futureIso());
    assert.equal(
      store.claimTelegramInvite({
        codeHash: "alice-invite",
        telegramUserId: "777000111",
        telegramUsername: null,
      }).ok,
      true,
    );
    const second = store.claimTelegramInvite({
      codeHash: "bob-invite",
      telegramUserId: "777000111",
      telegramUsername: null,
    });
    assert.deepEqual(second, { ok: false, reason: "telegram_taken" });
    store.close();
  });

  test("administrators and disabled employees are not bindable through invitations", () => {
    const store = new Store(":memory:");
    const admin = store.createUser({
      username: "root",
      displayName: "Root",
      passwordHash: "x",
      role: "admin",
      mustChangePassword: false,
    });
    store.createTelegramInvite(admin.id, "admin-invite", futureIso());
    assert.deepEqual(
      store.claimTelegramInvite({
        codeHash: "admin-invite",
        telegramUserId: "777000222",
        telegramUsername: null,
      }),
      { ok: false, reason: "not_employee" },
    );

    const disabled = createEmployee(store, "disabled");
    store.setUserDisabled(disabled.id, true);
    store.createTelegramInvite(disabled.id, "disabled-invite", futureIso());
    assert.deepEqual(
      store.claimTelegramInvite({
        codeHash: "disabled-invite",
        telegramUserId: "777000333",
        telegramUsername: null,
      }),
      { ok: false, reason: "disabled" },
    );
    store.close();
  });
});

describe("authentication methods", () => {
  test("Telegram sessions bypass the forced password-change screen", () => {
    const store = new Store(":memory:");
    const user = createEmployee(store);
    assert.equal(toPublicUserForSession(user, { auth_method: "password" }).mustChangePassword, true);
    assert.equal(toPublicUserForSession(user, { auth_method: "telegram" }).mustChangePassword, false);
    const admin = store.createUser({
      username: "telegram-admin",
      displayName: "Telegram Admin",
      passwordHash: "x",
      role: "admin",
      mustChangePassword: true,
    });
    assert.equal(
      toPublicUserForSession(admin, { auth_method: "telegram" }).mustChangePassword,
      true,
    );
    store.createAuthSession({
      userId: user.id,
      tokenHash: "telegram-session",
      csrfToken: "csrf",
      expiresAt: futureIso(),
      ip: null,
      userAgent: null,
      authMethod: "telegram",
    });
    assert.equal(store.findAuthSessionByTokenHash("telegram-session")?.auth_method, "telegram");
    store.close();
  });

  test("an existing version 1 database is upgraded without losing users or sessions", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "remote-browser-migration-"));
    const databasePath = path.join(directory, "remote-browser.db");
    try {
      const legacy = new DatabaseSync(databasePath);
      legacy.exec(MIGRATIONS[0] ?? "");
      legacy.exec("PRAGMA user_version = 1");
      legacy
        .prepare(
          `INSERT INTO users
            (id, username, display_name, password_hash, role, must_change_password, created_at, updated_at)
           VALUES ('legacy-user', 'legacy', 'Legacy User', 'legacy-hash', 'employee', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run();
      legacy
        .prepare(
          `INSERT INTO auth_sessions
            (id, user_id, token_hash, csrf_token, created_at, last_seen_at, expires_at)
           VALUES ('legacy-session', 'legacy-user', 'legacy-token', 'legacy-csrf', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z')`,
        )
        .run();
      legacy.close();

      const store = new Store(databasePath);
      const user = store.findUserById("legacy-user");
      assert.equal(user?.username, "legacy");
      assert.equal(user?.telegram_user_id, null);
      assert.equal(user?.telegram_login_enabled, 0);
      assert.equal(store.findAuthSessionByTokenHash("legacy-token")?.auth_method, "password");
      assert.equal(
        (store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        MIGRATIONS.length,
      );
      store.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("sliding-window rate limiter", () => {
  test("counts requests in a window and reports a retry delay", () => {
    const limiter = new SlidingWindowRateLimiter(60_000, 2);
    assert.equal(limiter.consume("203.0.113.1").allowed, true);
    assert.equal(limiter.consume("203.0.113.1").allowed, true);
    const limited = limiter.consume("203.0.113.1");
    assert.equal(limited.allowed, false);
    assert.ok(limited.retryAfterSeconds >= 1);
    assert.equal(limiter.consume("203.0.113.2").allowed, true);
  });
});

describe("Telegram and session defaults", () => {
  test("defaults to five-minute links and seven-day sessions", () => {
    const config = loadConfig({
      PUBLIC_ORIGIN: "https://203.0.113.10",
      AGENT_SHARED_SECRET: "a".repeat(32),
      INTERNAL_API_SECRET: "b".repeat(32),
      BROWSER_SLOTS: "slot-1=ws://browser-1:7001",
      APP_INTERNAL_URL: "http://app:3000",
    });
    assert.equal(config.sessionTtlMs, 168 * 60 * 60 * 1000);
    assert.equal(config.magicLinkTtlMs, 5 * 60 * 1000);
    assert.equal(config.telegramInviteTtlMs, 1440 * 60 * 1000);
    assert.equal(config.botInternalSecret, null);
  });
});

describe("workspace reassignment", () => {
  test("prefers a different free slot when one is available", () => {
    const store = new Store(":memory:");
    const config = loadConfig({
      PUBLIC_ORIGIN: "https://203.0.113.10",
      AGENT_SHARED_SECRET: "a".repeat(32),
      INTERNAL_API_SECRET: "b".repeat(32),
      BROWSER_SLOTS:
        "slot-1=ws://browser-1:7001,slot-2=ws://browser-2:7001,slot-3=ws://browser-3:7001",
      APP_INTERNAL_URL: "http://app:3000",
    });
    const workspaces = new WorkspaceService(store, config);
    const first = createEmployee(store, "first");
    const second = createEmployee(store, "second");
    const firstWorkspace = workspaces.ensureForUser(first.id);
    assert.equal(firstWorkspace.slot.id, "slot-1");
    assert.equal(workspaces.ensureForUser(second.id).slot.id, "slot-2");
    workspaces.releaseLocal(firstWorkspace.workspace.id);
    const reassigned = workspaces.ensureForUser(first.id, "slot-1");
    assert.equal(reassigned.slot.id, "slot-3");
    store.close();
  });
});
