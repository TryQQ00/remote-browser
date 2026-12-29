import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { WorkspaceCapacity } from "../src/capacity.js";
import { loadConfig } from "../src/config.js";

test("active seats ignore input silence, abandoned tickets and disconnect reservations expire", (t) => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const capacity = new WorkspaceCapacity(1, 15_000);
  capacity.reserve("a", "sa", "wa", 30_000);
  assert.throws(() => capacity.connect("b", "sb", "wb"), { code: "no_capacity" });
  now += 30_000;
  capacity.connect("b", "sb", "wb");
  capacity.reserve("b", "other", "wb", 30_000);
  capacity.releaseSession("other");
  now += 8 * 60 * 60 * 1000;
  assert.deepEqual(capacity.snapshot(), { active: 1, reserved: 0, limit: 1, available: 0 });
  capacity.disconnect("b");
  now += 14_999;
  assert.equal(capacity.canEnter("a"), false);
  assert.equal(capacity.canEnter("b"), true);
  now++;
  assert.equal(capacity.canEnter("a"), true);
});

test("five concurrent Magic Links admit three, preserve assignments and support owner reconnect", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "rb-capacity-"));
  const origin = "https://example.test";
  const env = {
    NODE_ENV: "test",
    DATA_DIR: root,
    PUBLIC_ORIGIN: origin,
    APP_INTERNAL_URL: "http://app:3000",
    AGENT_SHARED_SECRET: "a".repeat(32),
    INTERNAL_API_SECRET: "c".repeat(32),
    BOT_INTERNAL_SECRET: "b".repeat(32),
    TELEGRAM_ADMIN_ID: "799999999",
    BROWSER_SLOTS: [1, 2, 3, 4, 5].map((i) => `slot-${i}=ws://browser-${i}:7001`).join(","),
    MAX_ACTIVE_WORKSPACES: "3",
  };
  assert.throws(() => loadConfig({ ...env, MAX_ACTIVE_WORKSPACES: "0" }), /MAX_ACTIVE_WORKSPACES/);
  const { app, ctx } = await buildApp(loadConfig(env), { logger: false });
  t.after(async () => {
    for (const socket of app.websocketServer.clients) socket.terminate();
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  // Use Fastify's real upgrade, ticket, session, bridge and close paths. Do
  // not open a Chrome process or network connection for the agent.
  ctx.agents.connect = () => {
    const agent = new EventEmitter();
    return Object.assign(agent, { close: () => agent.emit("close", 1000) }) as unknown as WebSocket;
  };
  const ids = ["700000001", "700000002", "700000003", "700000004", "700000005"];
  const people = ids.map((telegramUserId, index) => {
    const username = `employee${index}`;
    const user = ctx.store.createUser({
      username, displayName: username, passwordHash: "unused", role: "employee", mustChangePassword: false,
    });
    const codeHash = `invite${index}`;
    ctx.store.createTelegramInvite(user.id, codeHash, new Date(Date.now() + 60_000).toISOString());
    assert.ok(ctx.store.claimTelegramInvite({ codeHash, telegramUserId, telegramUsername: null }).ok);
    ctx.store.setTelegramLoginEnabled(user.id, true);
    return user;
  });
  ctx.store.createUser({
    username: "admin", displayName: "Admin", passwordHash: "unused", role: "admin", mustChangePassword: false,
  });
  const bot = (telegramId: string, action = "login-link") => app.inject({
    method: "POST", url: `/internal/bot/${action}`, payload: { telegramId },
    headers: { "x-bot-secret": env.BOT_INTERNAL_SECRET },
  });
  const redeem = (url: string) => app.inject({
    method: "POST", url: "/api/auth/magic-link/consume", headers: { origin },
    payload: { token: new URLSearchParams(new URL(url).hash.slice(1)).get("t") },
  });
  const links = await Promise.all(ids.map((id) => bot(id)));
  assert.ok(links.every((link) => link.statusCode === 200));
  const results = await Promise.all(links.map((link) => redeem(link.json().url)));
  assert.deepEqual(results.map((result) => result.statusCode).sort(), [200, 200, 200, 503, 503]);
  assert.equal(ctx.store.listActiveAuthSessions().length, 3);
  assert.equal(ctx.manager.capacity.snapshot().reserved, 3);
  const busy = results.findIndex((response) => response.statusCode === 503);
  assert.equal(results[busy]!.json().error.code, "no_capacity");
  assert.equal(results[busy]!.headers["set-cookie"], undefined);
  assert.equal((await bot(ids[busy]!)).statusCode, 503);
  assert.equal((await bot(ids[busy]!, "status")).json().workspaceAvailable, false);
  const adminLink = await bot(env.TELEGRAM_ADMIN_ID, "admin-login-link");
  assert.equal(adminLink.statusCode, 200);
  const adminLogin = await redeem(adminLink.json().url);
  assert.equal(adminLogin.json().openAdminStatus, true);
  const headers = (response: typeof adminLogin) => ({
    origin, cookie: String(response.headers["set-cookie"]).split(";")[0]!,
    "x-csrf-token": String(response.json().csrfToken),
  });
  const ticketFor = (response: typeof adminLogin) => app.inject({
    method: "POST", url: "/api/workspace/ws-ticket", headers: headers(response),
  });
  assert.equal((await ticketFor(adminLogin)).statusCode, 503);
  // Promote the other waiting user. Admin access must not take a fourth seat.
  const waiting = results.findIndex((r, i) => r.statusCode === 503 && i !== busy);
  const promotion = await app.inject({
    method: "PATCH", url: `/api/admin/users/${people[waiting]!.id}`,
    headers: headers(adminLogin), payload: { role: "admin" },
  });
  assert.equal(promotion.statusCode, 200);
  assert.equal((await redeem(links[waiting]!.json().url)).statusCode, 400);
  const promotedLogin = await redeem((await bot(ids[waiting]!, "admin-login-link")).json().url);
  assert.equal(promotedLogin.json().user.id, people[waiting]!.id);
  assert.equal(promotedLogin.json().openAdminStatus, true);
  assert.equal((await ticketFor(promotedLogin)).statusCode, 503);
  assert.equal(ctx.manager.capacity.snapshot().reserved, 3);
  const active = results.filter((result) => result.statusCode === 200);
  const serverSockets = new Map<string, WebSocket>();
  app.websocketServer.on("connection", (peer, request) => serverSockets.set(request.headers.cookie!, peer));
  const connect = async (result: typeof adminLogin) => {
    const ticket = await ticketFor(result);
    assert.equal(ticket.statusCode, 200);
    const socket = await app.injectWS("/ws", { headers: headers(result), socket: new Socket() });
    // The pair of PassThrough streams in injectWS does not propagate TCP FIN.
    const peer = serverSockets.get(headers(result).cookie)!;
    socket.once("close", () => peer.terminate());
    socket.send(JSON.stringify({ type: "auth", ticket: ticket.json().ticket }));
    await t.waitFor(() => assert.ok(ctx.manager.hasConnections(result.json().user.id)));
    return socket;
  };
  const sockets = await Promise.all(active.map(connect));
  assert.equal(ctx.manager.capacity.snapshot().active, 3);
  const connections = ctx.manager.listConnections();
  assert.equal(new Set(connections.map((c) => c.slotId)).size, 3);
  for (const connection of connections) {
    assert.equal(ctx.store.getWorkspaceBySlot(connection.slotId)?.user_id, connection.userId);
  }
  const first = active[0]!;
  const firstIndex = people.findIndex((person) => person.id === first.json().user.id);
  const oldId = ctx.store.getWorkspaceByUserId(people[firstIndex]!.id)?.id;
  const closed = once(sockets[0]!, "close");
  sockets[0]!.close();
  await closed;
  await t.waitFor(() => assert.equal(ctx.manager.listConnections().length, 2));
  assert.equal(ctx.manager.capacity.snapshot().reserved, 1);
  assert.equal((await redeem(links[busy]!.json().url)).statusCode, 503);
  const resumed = await redeem((await bot(ids[firstIndex]!)).json().url);
  assert.equal(resumed.statusCode, 200);
  const replacement = await connect(resumed);
  assert.equal(ctx.manager.capacity.snapshot().active, 3);
  assert.equal(ctx.store.getWorkspaceByUserId(people[firstIndex]!.id)?.id, oldId);
  const revoked = once(replacement, "close");
  const logout = await app.inject({ method: "POST", url: "/api/auth/logout", headers: headers(resumed) });
  assert.equal(logout.statusCode, 204);
  assert.equal((await revoked)[0], 4002);
  assert.equal(ctx.manager.capacity.snapshot().available, 1);
  // Capacity rejection rolled back redemption. A successful retry is one-use.
  assert.equal((await redeem(links[busy]!.json().url)).statusCode, 200);
  assert.equal((await redeem(links[busy]!.json().url)).statusCode, 400);
  assert.equal(ctx.manager.listConnections().length, 2);
  const secondIndex = people.findIndex((person) => person.id === active[1]!.json().user.id);
  const terminated = once(sockets[1]!, "close");
  assert.equal((await bot(ids[secondIndex]!, "sessions/terminate")).statusCode, 200);
  assert.equal((await terminated)[0], 4002);
  assert.equal(ctx.manager.listConnections().length, 1);
  assert.equal(ctx.store.listWorkspaces().length, 5);
  sockets[2]!.close();
  await t.waitFor(() => assert.equal(ctx.manager.listConnections().length, 0));
});
