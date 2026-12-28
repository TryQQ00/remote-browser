import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { buildApp, type BuiltApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import { hashPassword } from "../src/passwords.js";

const ORIGIN = "https://example.test";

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
    botInternalSecret: "b".repeat(32),
    telegramBotUsername: "test_bot",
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
    sharedQuotaBytes: 10,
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

describe("admin workspace preparation and shared files", () => {
  let root: string;
  let built: BuiltApp;
  let releaseShouldFail = false;
  const admin = { cookie: "", csrf: "" };
  const alice = { id: "", cookie: "", csrf: "" };
  const bob = { id: "", cookie: "", csrf: "" };
  const carol = { id: "" };
  let adminId = "";
  let aliceWorkspaceId = "";

  async function login(username: string, password: string): Promise<{ cookie: string; csrf: string }> {
    const response = await built.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { origin: ORIGIN },
      payload: { username, password },
    });
    assert.equal(response.statusCode, 200);
    const body = await json<{ csrfToken: string }>(response);
    return { cookie: cookieFromSetCookie(response.headers["set-cookie"]), csrf: body.csrfToken };
  }

  async function upload(
    route: string,
    auth: { cookie: string; csrf: string },
    filename: string,
    content: string,
  ) {
    const boundary = `----rb${randomUUID()}`;
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`,
      ),
      Buffer.from(content),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return built.app.inject({
      method: "POST",
      url: route,
      headers: {
        cookie: auth.cookie,
        "x-csrf-token": auth.csrf,
        origin: ORIGIN,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
  }

  before(async () => {
    root = mkdtempSync(path.join(tmpdir(), "remote-browser-admin-"));
    built = await buildApp(testConfig(root), { logger: false });
    const adminPassword = await hashPassword("AdminPassword1!");
    const adminUser = built.ctx.store.createUser({
      username: "root",
      displayName: "Admin",
      passwordHash: adminPassword,
      role: "admin",
      mustChangePassword: false,
    });
    adminId = adminUser.id;
    const a = built.ctx.store.createUser({
      username: "alice",
      displayName: "Employee A",
      passwordHash: await hashPassword("EmployeePassword1!"),
      role: "employee",
      mustChangePassword: false,
    });
    alice.id = a.id;
    const b = built.ctx.store.createUser({
      username: "bob",
      displayName: "Employee B",
      passwordHash: await hashPassword("EmployeePassword1!"),
      role: "employee",
      mustChangePassword: false,
    });
    bob.id = b.id;
    carol.id = built.ctx.store.createUser({
      username: "carol",
      displayName: "Employee C",
      passwordHash: await hashPassword("EmployeePassword1!"),
      role: "employee",
      mustChangePassword: false,
    }).id;
    Object.assign(admin, await login("root", "AdminPassword1!"));
    Object.assign(alice, await login("alice", "EmployeePassword1!"));
    Object.assign(bob, await login("bob", "EmployeePassword1!"));
    built.ctx.agents.control = async (_slot, action) => {
      if (action === "release" && releaseShouldFail) {
        throw new HttpError(502, "agent_control_failed", "Тестовый сбой очистки профиля");
      }
      return { ok: true };
    };
  });

  after(async () => {
    await built.app.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("admin starts a preparation and the audit trail records it", async () => {
    const response = await built.app.inject({
      method: "POST",
      url: `/api/admin/users/${alice.id}/prepare-workspace`,
      headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
    });
    assert.equal(response.statusCode, 200);
    const body = await json<{ slotId: string; created: boolean }>(response);
    assert.equal(body.slotId, "slot-1");
    assert.equal(body.created, true);
    const workspace = built.ctx.store.getPreparationForTarget(alice.id);
    assert.equal(workspace?.kind, "preparation");
    assert.equal(workspace?.prepared_by, adminId);
    assert.equal(workspace?.prepared_for_user_id, alice.id);
    assert.ok(
      built.ctx.store.listAudit(50).some((entry) => entry.action === "workspace_preparation_started"),
    );
  });

  test("an employee cannot claim the admin preparation ticket", async () => {
    const response = await built.app.inject({
      method: "POST",
      url: "/api/workspace/ws-ticket",
      headers: { cookie: alice.cookie, "x-csrf-token": alice.csrf },
      payload: { preparationSlotId: "slot-1" },
    });
    assert.equal(response.statusCode, 403);
  });

  test("the preparation ticket is bound to the owning administrator and workspace", async () => {
    const response = await built.app.inject({
      method: "POST",
      url: "/api/workspace/ws-ticket",
      headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
      payload: { preparationSlotId: "slot-1" },
    });
    assert.equal(response.statusCode, 200);
    const { ticket } = await json<{ ticket: string }>(response);
    const consumed = built.ctx.ticketStore.consume(ticket);
    assert.equal(consumed?.preparation, true);
    assert.equal(consumed?.workspaceId, built.ctx.store.getPreparationForTarget(alice.id)?.id);
    const info = await built.app.inject({
      method: "GET",
      url: "/api/admin/slots/slot-1/preparation",
      headers: { cookie: admin.cookie },
    });
    assert.equal(info.statusCode, 200);
    assert.equal((await json<{ target: { id: string } }>(info)).target.id, alice.id);
    const status = await built.app.inject({
      method: "GET",
      url: "/api/admin/status",
      headers: { cookie: admin.cookie },
    });
    const slot = (await json<{ slots: Array<{ id: string; assignment: { kind: string } }> }>(status))
      .slots.find((entry) => entry.id === "slot-1");
    assert.equal(slot?.assignment.kind, "preparation");
  });

  test("finishing preparation transfers the same workspace and preserves the profile marker", async () => {
    const before = built.ctx.store.getPreparationForTarget(alice.id);
    assert.ok(before);
    aliceWorkspaceId = before.id;
    const response = await built.app.inject({
      method: "POST",
      url: "/api/admin/slots/slot-1/preparation/finish",
      headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
    });
    assert.equal(response.statusCode, 200);
    const workspace = built.ctx.store.getWorkspaceByUserId(alice.id);
    assert.equal(workspace?.id, aliceWorkspaceId);
    assert.equal(workspace?.kind, "employee");
    assert.equal(workspace?.lifecycle_status, "ready");
    assert.equal(workspace?.prepared_by, adminId);
    assert.equal(built.ctx.store.getPreparationForTarget(alice.id), undefined);
    const ticket = await built.app.inject({
      method: "POST",
      url: "/api/workspace/ws-ticket",
      headers: { cookie: alice.cookie, "x-csrf-token": alice.csrf },
    });
    assert.equal(ticket.statusCode, 200);
    // A new login must reuse the same prepared workspace/profile rather than
    // forcing the employee to configure the browser again.
    Object.assign(alice, await login("alice", "EmployeePassword1!"));
    const reloginTicket = await built.app.inject({
      method: "POST",
      url: "/api/workspace/ws-ticket",
      headers: { cookie: alice.cookie, "x-csrf-token": alice.csrf },
    });
    assert.equal(reloginTicket.statusCode, 200);
    assert.equal(built.ctx.store.getWorkspaceByUserId(alice.id)?.id, aliceWorkspaceId);
    assert.ok(
      built.ctx.store.listAudit(50).some((entry) => entry.action === "workspace_preparation_completed"),
    );
  });

  test("there is no capacity after both slots are reserved and cancellation releases one", async () => {
    const second = await built.app.inject({
      method: "POST",
      url: `/api/admin/users/${bob.id}/prepare-workspace`,
      headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
    });
    assert.equal(second.statusCode, 200);
    assert.equal((await json<{ slotId: string }>(second)).slotId, "slot-2");
    const full = await built.app.inject({
      method: "POST",
      url: `/api/admin/users/${carol.id}/prepare-workspace`,
      headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
    });
    assert.equal(full.statusCode, 503);
    const cancel = await built.app.inject({
      method: "DELETE",
      url: "/api/admin/slots/slot-2/preparation",
      headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
    });
    assert.equal(cancel.statusCode, 204);
    assert.equal(built.ctx.store.getPreparationForTarget(bob.id), undefined);
  });

  test("concurrent reassignment leaves exactly one workspace and a valid slot", async () => {
    const headers = { cookie: admin.cookie, "x-csrf-token": admin.csrf };
    const [first, second] = await Promise.all([
      built.app.inject({
        method: "POST",
        url: `/api/admin/users/${alice.id}/reassign-workspace`,
        headers,
      }),
      built.app.inject({
        method: "POST",
        url: `/api/admin/users/${alice.id}/reassign-workspace`,
        headers,
      }),
    ]);
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    const assigned = built.ctx.store
      .listWorkspaces("employee")
      .filter((workspace) => workspace.user_id === alice.id);
    assert.equal(assigned.length, 1);
    assert.ok(assigned[0]?.slot_id === "slot-1" || assigned[0]?.slot_id === "slot-2");
    assert.ok(built.ctx.store.getWorkspaceByUserId(alice.id));
  });

  test("a failed profile cleanup is reported without losing the previous assignment", async () => {
    const before = built.ctx.store.getWorkspaceByUserId(alice.id);
    assert.ok(before);
    releaseShouldFail = true;
    try {
      const response = await built.app.inject({
        method: "POST",
        url: `/api/admin/users/${alice.id}/reassign-workspace`,
        headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
      });
      assert.equal(response.statusCode, 502);
      const afterFailure = built.ctx.store.getWorkspaceByUserId(alice.id);
      assert.equal(afterFailure?.id, before.id);
      assert.equal(afterFailure?.slot_id, before.slot_id);
    } finally {
      releaseShouldFail = false;
    }
  });

  test("an administrator can flag re-authentication and then mark the workspace ready", async () => {
    const flag = await built.app.inject({
      method: "PATCH",
      url: `/api/admin/users/${alice.id}/workspace-status`,
      headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
      payload: { status: "reauth_required" },
    });
    assert.equal(flag.statusCode, 200);
    assert.equal(
      built.ctx.store.getWorkspaceByUserId(alice.id)?.lifecycle_status,
      "reauth_required",
    );
    const ready = await built.app.inject({
      method: "PATCH",
      url: `/api/admin/users/${alice.id}/workspace-status`,
      headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf },
      payload: { status: "ready" },
    });
    assert.equal(ready.statusCode, 200);
    assert.equal(built.ctx.store.getWorkspaceByUserId(alice.id)?.lifecycle_status, "ready");
  });

  test("the shared folder is readable by other employees but not deletable by them", async () => {
    // Reassignment revokes the employee's old sessions by design.
    Object.assign(alice, await login("alice", "EmployeePassword1!"));
    const uploaded = await upload("/api/shared-files", alice, "hello.txt", "hello");
    assert.equal(uploaded.statusCode, 201);
    const uploadedBody = await json<{ file: { id: string; ownerDisplayName: string } }>(uploaded);
    const sharedId = uploadedBody.file.id;
    assert.equal(uploadedBody.file.ownerDisplayName, "Employee A");

    const listed = await built.app.inject({
      method: "GET",
      url: "/api/shared-files",
      headers: { cookie: bob.cookie },
    });
    assert.equal(listed.statusCode, 200);
    const listBody = await json<{ files: Array<{ id: string; scope: string; ownerDisplayName: string }> }>(
      listed,
    );
    const shared = listBody.files.find((file) => file.id === sharedId);
    assert.equal(shared?.scope, "shared");
    assert.equal(shared?.ownerDisplayName, "Employee A");

    const download = await built.app.inject({
      method: "GET",
      url: `/api/shared-files/${sharedId}/content`,
      headers: { cookie: bob.cookie },
    });
    assert.equal(download.statusCode, 200);
    assert.equal(download.body, "hello");

    const foreignDelete = await built.app.inject({
      method: "DELETE",
      url: `/api/shared-files/${sharedId}`,
      headers: { cookie: bob.cookie, "x-csrf-token": bob.csrf },
    });
    assert.equal(foreignDelete.statusCode, 403);

    const overQuota = await upload("/api/shared-files", bob, "world.txt", "world!");
    assert.equal(overQuota.statusCode, 413);

    const ownerDelete = await built.app.inject({
      method: "DELETE",
      url: `/api/shared-files/${sharedId}`,
      headers: { cookie: alice.cookie, "x-csrf-token": alice.csrf },
    });
    assert.equal(ownerDelete.statusCode, 204);
  });

  test("private files stay private and shared files cannot be reached through the private route", async () => {
    const uploaded = await upload("/api/files", alice, "private.txt", "secret");
    assert.equal(uploaded.statusCode, 201);
    const fileId = (await json<{ file: { id: string } }>(uploaded)).file.id;
    const foreignRead = await built.app.inject({
      method: "GET",
      url: `/api/files/${fileId}/content`,
      headers: { cookie: bob.cookie },
    });
    assert.equal(foreignRead.statusCode, 404);
    const bobList = await built.app.inject({
      method: "GET",
      url: "/api/files",
      headers: { cookie: bob.cookie },
    });
    const bobFiles = (await json<{ files: Array<{ id: string }> }>(bobList)).files;
    assert.equal(bobFiles.some((file) => file.id === fileId), false);

    const shared = await upload("/api/shared-files", alice, "shared.txt", "public");
    assert.equal(shared.statusCode, 201);
    const sharedId = (await json<{ file: { id: string } }>(shared)).file.id;
    const sharedViaPrivate = await built.app.inject({
      method: "GET",
      url: `/api/files/${sharedId}/content`,
      headers: { cookie: bob.cookie },
    });
    assert.equal(sharedViaPrivate.statusCode, 404);
  });
});
