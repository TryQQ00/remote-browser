import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, test } from "node:test";
import { buildApp, type BuiltApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { hashPassword } from "../src/passwords.js";
import { deriveAgentInternalSecret } from "../src/agentSecrets.js";

const ORIGIN = "https://example.test";
const BOT_SECRET = "b".repeat(32);

function testConfig(root: string): AppConfig {
  return {
    nodeEnv: "test",
    port: 0,
    host: "127.0.0.1",
    dataDir: root,
    databasePath: path.join(root, "remote-browser.db"),
    webDistDir: path.join(root, "web"),
    publicOrigin: ORIGIN,
    allowedOrigins: new Set([ORIGIN]),
    cookieSecure: false,
    maxActiveWorkspaces: 3,
    workspaceReconnectGraceMs: 30_000,
    sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
    agentSharedSecret: "a".repeat(32),
    internalApiSecret: "c".repeat(32),
    botInternalSecret: BOT_SECRET,
    telegramBotUsername: "test_bot",
    telegramAdminId: "777000999",
    telegramAdminUsername: "root",
    magicLinkTtlMs: 5 * 60 * 1000,
    telegramInviteTtlMs: 24 * 60 * 60 * 1000,
    slots: [
      { id: "slot-1", wsUrl: "ws://browser-1:7001", httpUrl: "http://browser-1:7001" },
      { id: "slot-2", wsUrl: "ws://browser-2:7001", httpUrl: "http://browser-2:7001" },
    ],
    appInternalUrl: "http://app:3000",
    startUrl: "https://example.com/",
    maxUploadBytes: 100_000_000,
    userQuotaBytes: 500_000_000,
    sharedQuotaBytes: 1_000_000_000,
    fileRetentionDays: 7,
    sharedFileRetentionDays: 365,
    loginWindowMs: 10 * 60 * 1000,
    loginMaxFailures: 5,
    loginLockMs: 15 * 60 * 1000,
    ipMaxFailures: 30,
    logLevel: "silent",
    trustProxy: false,
  };
}

function cookieFromSetCookie(header: string | string[] | undefined): string {
  const raw = Array.isArray(header) ? header[0] : header;
  assert.ok(raw, "set-cookie header is required");
  return raw.split(";")[0] ?? "";
}

async function json<T>(response: { json: () => unknown }): Promise<T> {
  return response.json() as T;
}

function tokenFromMagicUrl(url: string): string {
  const token = new URLSearchParams(new URL(url).hash.replace(/^#/, "")).get("t");
  assert.ok(token);
  return token;
}

describe("Magic Link HTTP flow", () => {
  let root: string;
  let built: BuiltApp;
  let adminCookie: string;
  let adminCsrf: string;
  let employeeId: string;
  let adminId: string;

  before(async () => {
    root = mkdtempSync(path.join(tmpdir(), "remote-browser-magic-"));
    built = await buildApp(testConfig(root), { logger: false });
    const passwordHash = await hashPassword("AdminPassword1!");
    const admin = built.ctx.store.createUser({
      username: "root",
      displayName: "Admin",
      passwordHash,
      role: "admin",
      mustChangePassword: false,
    });
    adminId = admin.id;
    const employee = built.ctx.store.createUser({
      username: "employee",
      displayName: "Employee",
      passwordHash: await hashPassword("EmployeePassword1!"),
      role: "employee",
      mustChangePassword: true,
    });
    employeeId = employee.id;

    const login = await built.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { origin: ORIGIN },
      payload: { username: "root", password: "AdminPassword1!" },
    });
    assert.equal(login.statusCode, 200);
    const body = await json<{ csrfToken: string; user: { role: string } }>(login);
    assert.equal(body.user.role, "admin");
    adminCsrf = body.csrfToken;
    adminCookie = cookieFromSetCookie(login.headers["set-cookie"]);
  });

  after(async () => {
    await built.app.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("invitations are one-time, hash-stored, and cannot be created for administrators", async () => {
    const adminInvite = await built.app.inject({
      method: "POST",
      url: `/api/admin/users/${adminId}/telegram/invite`,
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
    });
    assert.equal(adminInvite.statusCode, 409);

    const first = await built.app.inject({
      method: "POST",
      url: `/api/admin/users/${employeeId}/telegram/invite`,
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
    });
    assert.equal(first.statusCode, 201);
    const firstBody = await json<{ code: string; invitationUrl: string | null }>(first);
    assert.match(firstBody.invitationUrl ?? "", /^https:\/\/t\.me\/test_bot\?start=/);

    const second = await built.app.inject({
      method: "POST",
      url: `/api/admin/users/${employeeId}/telegram/invite`,
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
    });
    assert.equal(second.statusCode, 201);
    const secondBody = await json<{ code: string }>(second);

    const oldClaim = await built.app.inject({
      method: "POST",
      url: "/internal/bot/claim-invite",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: {
        telegramId: "777000111",
        username: "employee_tg",
        code: firstBody.code,
      },
    });
    assert.equal(oldClaim.statusCode, 400);

    const claim = await built.app.inject({
      method: "POST",
      url: "/internal/bot/claim-invite",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: {
        telegramId: "777000111",
        username: "employee_tg",
        code: secondBody.code,
      },
    });
    assert.equal(claim.statusCode, 200);

    const status = await built.app.inject({
      method: "POST",
      url: "/internal/bot/status",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: { telegramId: "777000111", username: "employee_tg" },
    });
    assert.equal(status.statusCode, 200);
    const statusBody = await json<{
      linked: boolean;
      authorized: boolean;
      loginEnabled: boolean;
    }>(status);
    assert.equal(statusBody.linked, true);
    assert.equal(statusBody.authorized, false);
    assert.equal(statusBody.loginEnabled, false);

    const deniedLink = await built.app.inject({
      method: "POST",
      url: "/internal/bot/login-link",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: { telegramId: "777000111" },
    });
    assert.equal(deniedLink.statusCode, 403);
  });

  test("enabling Telegram login and redeeming a link creates a normal, non-forced session", async () => {
    const enable = await built.app.inject({
      method: "PATCH",
      url: `/api/admin/users/${employeeId}`,
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      payload: { telegramLoginEnabled: true },
    });
    assert.equal(enable.statusCode, 200);

    const firstLink = await built.app.inject({
      method: "POST",
      url: "/internal/bot/login-link",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: { telegramId: "777000111" },
    });
    assert.equal(firstLink.statusCode, 200);
    const first = await json<{ url: string; ttlMinutes: number }>(firstLink);
    const firstToken = tokenFromMagicUrl(first.url);
    assert.equal(first.ttlMinutes, 5);

    const secondLink = await built.app.inject({
      method: "POST",
      url: "/internal/bot/login-link",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: { telegramId: "777000111" },
    });
    assert.equal(secondLink.statusCode, 200);
    const second = await json<{ url: string }>(secondLink);
    const secondToken = tokenFromMagicUrl(second.url);

    const oldTokenUse = await built.app.inject({
      method: "POST",
      url: "/api/auth/magic-link/consume",
      headers: { origin: ORIGIN },
      payload: { token: firstToken },
    });
    assert.equal(oldTokenUse.statusCode, 400);

    const consume = await built.app.inject({
      method: "POST",
      url: "/api/auth/magic-link/consume",
      headers: { origin: ORIGIN },
      payload: { token: secondToken },
    });
    assert.equal(consume.statusCode, 200);
    const consumeBody = await json<{
      csrfToken: string;
      user: { username: string; mustChangePassword: boolean };
    }>(consume);
    assert.equal(consumeBody.user.username, "employee");
    assert.equal(consumeBody.user.mustChangePassword, false);
    assert.ok(consumeBody.csrfToken);
    const magicCookie = cookieFromSetCookie(consume.headers["set-cookie"]);

    const replay = await built.app.inject({
      method: "POST",
      url: "/api/auth/magic-link/consume",
      headers: { origin: ORIGIN },
      payload: { token: secondToken },
    });
    assert.equal(replay.statusCode, 400);

    const me = await built.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: magicCookie },
    });
    assert.equal(me.statusCode, 200);
    const meBody = await json<{
      user: { username: string; mustChangePassword: boolean } | null;
      telegramBotUsername: string | null;
    }>(me);
    assert.equal(meBody.user?.username, "employee");
    assert.equal(meBody.user?.mustChangePassword, false);
    assert.equal(meBody.telegramBotUsername, "test_bot");

    const sessions = built.ctx.store
      .listActiveAuthSessions()
      .filter((session) => session.user_id === employeeId);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.auth_method, "telegram");
  });

  test("the agent file API requires this slot's derived internal secret", async () => {
    const workspace = built.ctx.store.getWorkspaceByUserId(employeeId);
    assert.ok(workspace);
    const record = await built.ctx.files.save({
      userId: employeeId,
      originalName: "note.txt",
      mime: "text/plain",
      kind: "upload",
      stream: Readable.from("hello"),
    });
    const workspaceToken = built.ctx.workspaces.tokenFor(workspace.id);
    const correctSecret = deriveAgentInternalSecret("c".repeat(32), workspace.slot_id);
    const headers = {
      "x-internal-secret": correctSecret,
      "x-workspace-id": workspace.id,
      "x-workspace-token": workspaceToken,
    };
    const ok = await built.app.inject({
      method: "GET",
      url: `/internal/files/${record.id}/content`,
      headers,
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body, "hello");

    const wrongSlot = await built.app.inject({
      method: "GET",
      url: `/internal/files/${record.id}/content`,
      headers: {
        ...headers,
        "x-internal-secret": deriveAgentInternalSecret("c".repeat(32), "slot-2"),
      },
    });
    assert.equal(wrongSlot.statusCode, 401);

    const wrongToken = await built.app.inject({
      method: "GET",
      url: `/internal/files/${record.id}/content`,
      headers: { ...headers, "x-workspace-token": "wrong-workspace-token" },
    });
    assert.equal(wrongToken.statusCode, 403);
  });

  test("concurrent redemption of the same link creates only one session", async () => {
    const linkResponse = await built.app.inject({
      method: "POST",
      url: "/internal/bot/login-link",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: { telegramId: "777000111" },
    });
    assert.equal(linkResponse.statusCode, 200);
    const { url } = await json<{ url: string }>(linkResponse);
    const token = tokenFromMagicUrl(url);
    const consume = () =>
      built.app.inject({
        method: "POST",
        url: "/api/auth/magic-link/consume",
        headers: { origin: ORIGIN },
        payload: { token },
      });
    const results = await Promise.all([consume(), consume()]);
    assert.deepEqual(results.map((result) => result.statusCode).sort(), [200, 400]);
    const sessions = built.ctx.store
      .listActiveAuthSessions()
      .filter((session) => session.user_id === employeeId);
    assert.equal(sessions.length, 2);
  });

  test("an administrator can revoke pending links without ending active sessions", async () => {
    const linkResponse = await built.app.inject({
      method: "POST",
      url: "/internal/bot/login-link",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: { telegramId: "777000111" },
    });
    assert.equal(linkResponse.statusCode, 200);
    const token = tokenFromMagicUrl((await json<{ url: string }>(linkResponse)).url);
    const revoke = await built.app.inject({
      method: "POST",
      url: `/api/admin/users/${employeeId}/telegram/revoke-links`,
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
    });
    assert.equal(revoke.statusCode, 200);
    const revoked = await json<{ magicLinks: number; invites: number }>(revoke);
    assert.ok(revoked.magicLinks >= 1);
    const consume = await built.app.inject({
      method: "POST",
      url: "/api/auth/magic-link/consume",
      headers: { origin: ORIGIN },
      payload: { token },
    });
    assert.equal(consume.statusCode, 400);
    const sessions = built.ctx.store
      .listActiveAuthSessions()
      .filter((session) => session.user_id === employeeId);
    assert.equal(sessions.length, 2);
  });

  test("reassigning a workspace releases its browser and prefers another free slot", async () => {
    assert.equal(built.ctx.store.getWorkspaceByUserId(employeeId)?.slot_id, "slot-1");
    const controlCalls: Array<{ slot: string; action: string }> = [];
    const originalControl = built.ctx.agents.control;
    built.ctx.agents.control = async (slot, action) => {
      controlCalls.push({ slot: slot.id, action });
      return { ok: true };
    };
    try {
      const response = await built.app.inject({
        method: "POST",
        url: `/api/admin/users/${employeeId}/reassign-workspace`,
        headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      });
      assert.equal(response.statusCode, 200);
      const body = await json<{ slotId: string; workspaceRecreated: boolean }>(response);
      assert.equal(body.slotId, "slot-2");
      assert.equal(body.workspaceRecreated, true);
      assert.equal(built.ctx.store.getWorkspaceByUserId(employeeId)?.slot_id, "slot-2");
      assert.deepEqual(controlCalls, [{ slot: "slot-1", action: "release" }]);
      const sessions = built.ctx.store
        .listActiveAuthSessions()
        .filter((session) => session.user_id === employeeId);
      assert.equal(sessions.length, 0);
    } finally {
      built.ctx.agents.control = originalControl;
    }
  });

  test("admin session termination also revokes unused Magic Links", async () => {
    const issueLink = async (): Promise<string> => {
      const response = await built.app.inject({
        method: "POST",
        url: "/internal/bot/login-link",
        headers: { "x-bot-secret": BOT_SECRET },
        payload: { telegramId: "777000111" },
      });
      assert.equal(response.statusCode, 200);
      return tokenFromMagicUrl((await json<{ url: string }>(response)).url);
    };
    const firstToken = await issueLink();
    const firstUse = await built.app.inject({
      method: "POST",
      url: "/api/auth/magic-link/consume",
      headers: { origin: ORIGIN },
      payload: { token: firstToken },
    });
    assert.equal(firstUse.statusCode, 200);
    const pendingToken = await issueLink();
    const terminate = await built.app.inject({
      method: "POST",
      url: `/api/admin/users/${employeeId}/terminate`,
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
    });
    assert.equal(terminate.statusCode, 204);
    const sessions = built.ctx.store
      .listActiveAuthSessions()
      .filter((session) => session.user_id === employeeId);
    assert.equal(sessions.length, 0);
    const pendingUse = await built.app.inject({
      method: "POST",
      url: "/api/auth/magic-link/consume",
      headers: { origin: ORIGIN },
      payload: { token: pendingToken },
    });
    assert.equal(pendingUse.statusCode, 400);
  });

  test("disabling Telegram login revokes the employee session immediately", async () => {
    const disable = await built.app.inject({
      method: "PATCH",
      url: `/api/admin/users/${employeeId}`,
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      payload: { telegramLoginEnabled: false },
    });
    assert.equal(disable.statusCode, 200);
    const sessions = built.ctx.store
      .listActiveAuthSessions()
      .filter((session) => session.user_id === employeeId);
    assert.equal(sessions.length, 0);

    const denied = await built.app.inject({
      method: "POST",
      url: "/internal/bot/login-link",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: { telegramId: "777000111" },
    });
    assert.equal(denied.statusCode, 403);
  });

  test("only the configured administrator Telegram ID can obtain an admin Magic Link", async () => {
    const denied = await built.app.inject({
      method: "POST",
      url: "/internal/bot/admin-login-link",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: { telegramId: "777000111", username: "employee_tg" },
    });
    assert.equal(denied.statusCode, 403);

    const issued = await built.app.inject({
      method: "POST",
      url: "/internal/bot/admin-login-link",
      headers: { "x-bot-secret": BOT_SECRET },
      payload: { telegramId: "777000999", username: "root_tg" },
    });
    assert.equal(issued.statusCode, 200);
    const { url } = await json<{ url: string }>(issued);
    const consume = await built.app.inject({
      method: "POST",
      url: "/api/auth/magic-link/consume",
      headers: { origin: ORIGIN },
      payload: { token: tokenFromMagicUrl(url) },
    });
    assert.equal(consume.statusCode, 200);
    const body = await json<{ user: { role: string } }>(consume);
    assert.equal(body.user.role, "admin");
  });
});
