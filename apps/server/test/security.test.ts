import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  LoginRateLimiter,
  TicketStore,
  generateTemporaryPassword,
  hashPassword,
  validatePassword,
  verifyPassword,
} from "../src/passwords.js";

describe("password policy", () => {
  test("requires at least three character classes and twelve characters", () => {
    assert.ok(validatePassword("shortAa1!"));
    assert.ok(validatePassword("alllowercaseletters12"));
    assert.equal(validatePassword("LongPassword12"), null);
    assert.equal(validatePassword("LongPassword1!"), null);
  });

  test("generated temporary passwords satisfy the policy", () => {
    for (let index = 0; index < 20; index += 1) {
      const password = generateTemporaryPassword();
      assert.equal(password.length, 18);
      assert.equal(validatePassword(password), null);
      assert.match(password, /[a-z]/);
      assert.match(password, /[A-Z]/);
      assert.match(password, /[0-9]/);
      assert.match(password, /[^A-Za-z0-9]/);
    }
  });

  test("password hashes are Argon2id and verify correctly", async () => {
    const hash = await hashPassword("LongPassword1!");
    assert.match(hash, /^\$argon2id\$/);
    assert.equal(await verifyPassword(hash, "LongPassword1!"), true);
    assert.equal(await verifyPassword(hash, "WrongPassword1!"), false);
  });
});

describe("login rate limiter", () => {
  test("locks a username after its failure limit", () => {
    const limiter = new LoginRateLimiter(60_000, 3, 20, 60_000);
    assert.equal(limiter.check("203.0.113.1", "alice").blocked, false);
    for (let index = 0; index < 3; index += 1) limiter.recordFailure("203.0.113.1", "alice");
    assert.equal(limiter.check("203.0.113.1", "alice").blocked, true);
    assert.equal(limiter.check("203.0.113.2", "alice").blocked, true);
    assert.equal(limiter.check("203.0.113.1", "bob").blocked, false);
  });

  test("a successful login clears the username bucket but not the shared IP bucket", () => {
    const limiter = new LoginRateLimiter(60_000, 3, 5, 60_000);
    for (let index = 0; index < 2; index += 1) limiter.recordFailure("203.0.113.1", "alice");
    limiter.recordSuccess("203.0.113.1", "alice");
    limiter.recordFailure("203.0.113.1", "alice");
    assert.equal(limiter.check("203.0.113.1", "alice").blocked, false);
    for (const username of ["bob", "carol", "dave", "erin"]) {
      limiter.recordFailure("203.0.113.1", username);
    }
    assert.equal(limiter.check("203.0.113.1", "frank").blocked, true);
  });

  test("locks expire", async () => {
    const limiter = new LoginRateLimiter(60_000, 1, 20, 25);
    limiter.recordFailure("203.0.113.1", "alice");
    assert.equal(limiter.check("203.0.113.1", "alice").blocked, true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(limiter.check("203.0.113.1", "alice").blocked, false);
  });
});

describe("WebSocket tickets", () => {
  test("tickets are single-use", () => {
    const store = new TicketStore(30_000);
    const { ticket } = store.create("user-1", "session-1");
    const consumed = store.consume(ticket);
    assert.equal(consumed?.userId, "user-1");
    assert.equal(consumed?.authSessionId, "session-1");
    assert.equal(typeof consumed?.expiresAt, "number");
    assert.equal(store.consume(ticket), null);
  });

  test("expired and revoked tickets are rejected", async () => {
    const store = new TicketStore(10);
    const { ticket } = store.create("user-1", "session-1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.consume(ticket), null);

    const second = new TicketStore(30_000);
    const firstTicket = second.create("user-1", "session-1").ticket;
    const secondTicket = second.create("user-1", "session-1").ticket;
    second.deleteForSession("session-1");
    assert.equal(second.consume(firstTicket), null);
    assert.equal(second.consume(secondTicket), null);
  });
});
