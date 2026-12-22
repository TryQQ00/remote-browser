import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, test } from "node:test";
import {
  deriveAgentInternalSecret,
  deriveAgentSharedSecret,
} from "../src/agentSecrets.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { WorkspaceService } from "../src/workspaces.js";

describe("per-slot browser agent secrets", () => {
  test("different slots receive different shared and internal secrets", () => {
    const sharedMaster = "s".repeat(32);
    const internalMaster = "i".repeat(32);
    assert.notEqual(
      deriveAgentSharedSecret(sharedMaster, "slot-1"),
      deriveAgentSharedSecret(sharedMaster, "slot-2"),
    );
    assert.notEqual(
      deriveAgentInternalSecret(internalMaster, "slot-1"),
      deriveAgentInternalSecret(internalMaster, "slot-2"),
    );
    assert.notEqual(
      deriveAgentSharedSecret(sharedMaster, "slot-1"),
      deriveAgentInternalSecret(internalMaster, "slot-1"),
    );
  });

  test("a workspace capability token from one slot is rejected on another slot", () => {
    const store = new Store(":memory:");
    const config = loadConfig({
      PUBLIC_ORIGIN: "https://203.0.113.10",
      AGENT_SHARED_SECRET: "a".repeat(32),
      INTERNAL_API_SECRET: "c".repeat(32),
      BROWSER_SLOTS:
        "slot-1=ws://browser-1:7001,slot-2=ws://browser-2:7001",
      APP_INTERNAL_URL: "http://app:3000",
    });
    const workspaces = new WorkspaceService(store, config);
    const alice = store.createUser({
      username: "alice",
      displayName: "Alice",
      passwordHash: "x",
      role: "employee",
      mustChangePassword: true,
    });
    const bob = store.createUser({
      username: "bob",
      displayName: "Bob",
      passwordHash: "x",
      role: "employee",
      mustChangePassword: true,
    });
    const aliceWorkspace = workspaces.ensureForUser(alice.id).workspace;
    const bobWorkspace = workspaces.ensureForUser(bob.id).workspace;
    const aliceToken = workspaces.tokenFor(aliceWorkspace.id);
    assert.equal(workspaces.verifyToken(aliceWorkspace.id, aliceToken), true);
    const wrongSlotToken = createHmac(
      "sha256",
      deriveAgentInternalSecret(config.internalApiSecret, "slot-2"),
    )
      .update(`workspace:${aliceWorkspace.id}`)
      .digest("base64url");
    assert.equal(workspaces.verifyToken(aliceWorkspace.id, wrongSlotToken), false);
    assert.equal(workspaces.verifyToken(bobWorkspace.id, aliceToken), false);
    store.close();
  });
});
