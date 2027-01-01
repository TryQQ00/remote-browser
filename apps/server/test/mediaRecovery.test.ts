import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createSocket } from "node:dgram";
import { setImmediate } from "node:timers/promises";
import { ConnectionManager } from "../src/bridges.js";
import { WS_CLOSE_SESSION_REVOKED } from "@rb/protocol";

class Endpoint extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  received: any[] = [];
  closed = 0;
  close(code:number) { this.readyState=3; this.closed=code; this.emit("close",code); }
  send(data:string) { this.received.push(JSON.parse(data)); }
  message(data:object) { this.emit("message",Buffer.from(JSON.stringify(data)),false); }
}

test("media generations follow the active grant, never a cached or reassigned slot", async t => {
  const prior = process.env.STREAM_TRANSPORT_SLOT_32;
  process.env.STREAM_TRANSPORT_SLOT_32 = "webrtc";
  t.after(() => {
    if (prior === undefined) delete process.env.STREAM_TRANSPORT_SLOT_32;
    else process.env.STREAM_TRANSPORT_SLOT_32 = prior;
  });
  const slot = { id:"slot-32", wsUrl:"ws://127.0.0.1:7001" };
  const start = () => {
    const client = new Endpoint(), agent = new Endpoint();
    const user = { id:"u", disabled:0, role:"employee", must_change_password:1 };
    const session = { id:"s", user, user_id:user.id, revoked_at:"", auth_method:"telegram",
      expires_at:new Date(Date.now()+60_000).toISOString() };
    const workspace = { id:"w", slot_id:slot.id, user_id:user.id, kind:"employee" };
    const store = {
      audit() {}, markWorkspaceReadyIfNotConfigured() {}, touchUserActivity() {}, touchWorkspace() {},
      getWorkspaceBySlot: () => workspace, findAuthSessionById: () => session,
    };
    const manager = new ConnectionManager(
      {slots:[slot], maxActiveWorkspaces:1, internalApiSecret:"a".repeat(32)} as never, store as never,
      {connect:()=>agent} as never, {} as never, {addIn(){}, addOut(){}} as never, {} as never, {} as never,
    );
    t.after(()=> manager.closeAll());
    manager.start(client as never,{user,session} as never,{workspace:{...workspace},slot} as never,"test");
    agent.emit("open");
    agent.message({type:"ready"});
    assert.equal(client.received.at(-1).generation,1);
    return {agent, client, session, workspace, manager};
  };
  const {client, agent, manager, session} = start();
  await setImmediate();
  const expires = session.expires_at;
  const activity = manager.listConnections()[0]!.lastActivityAt;
  // Old client and old agent send no generation on WSS bootstrap.
  const answer = {type:"rtc.answer",sdp:"v=0\r\na=test:12345"};
  client.message(answer);
  assert.equal(agent.received.at(-1).type,"rtc.answer");
  agent.message({type:"rtc.fallback",reason:"not-an-allowed-code"});
  assert.equal(client.received.at(-1).reason,"client_fallback");
  client.message({type:"rtc.retry",generation:1});
  await setImmediate();
  assert.equal(client.received.at(-1).generation,2);
  assert.deepEqual(agent.received.at(-1),{type:"rtc.retry",generation:2});
  const counts=[client.received.length,agent.received.length];
  client.message({type:"rtc.retry",generation:2});
  client.message(answer);
  client.message({type:"rtc.candidate",candidate:{candidate:"stale"},generation:1});
  agent.message({type:"rtc.offer",sdp:answer.sdp,generation:1});
  agent.message({type:"rtc.fallback",reason:"late",generation:1});
  assert.deepEqual([client.received.length,agent.received.length],counts);
  client.message({type:"rtc.playing",generation:2});
  assert.equal(agent.received.at(-1).type,"rtc.playing");
  assert.equal(manager.listConnections()[0]!.lastActivityAt,activity);
  assert.equal(session.expires_at,expires);
  client.message({type:"rtc.fallback",reason:"no_rtp",generation:2});
  assert.equal(agent.received.at(-1).reason,"no_rtp");
  session.revoked_at="now";
  client.message({type:"rtc.retry",generation:2});
  assert.equal(client.closed,WS_CLOSE_SESSION_REVOKED);
  assert.equal(manager.listConnections().length,0);
  for (const reason of ["expired","slot","role","password","disabled"]) {
    const next = start();
    await setImmediate();
    next.client.message({type:"rtc.fallback",reason:"ice_failed"});
    if (reason==="expired") next.session.expires_at=new Date(0).toISOString();
    if (reason==="slot") next.workspace.user_id="other";
    if (reason==="role") next.session.user.role="admin";
    if (reason==="password") next.session.auth_method="password";
    if (reason==="disabled") next.session.user.disabled=1;
    next.client.message({type:"rtc.retry",generation:1});
    assert.equal(next.client.closed,WS_CLOSE_SESSION_REVOKED,reason);
    assert.equal(next.agent.closed,1000);
  }
  const fresh = start();
  await setImmediate();
  fresh.agent.message({type:"rtc.fallback",reason:"sender_closed",generation:1});
  fresh.client.message({type:"rtc.retry",generation:1});
  await setImmediate();
  fresh.agent.message({type:"rtc.fallback",reason:"sender_unavailable",generation:2});
  assert.equal(fresh.client.received.at(-1).reason,"sender_unavailable");
  assert.equal(fresh.client.closed,0);
  fresh.manager.closeAll();
  const probe=createSocket("udp4");
  probe.bind(42032,"0.0.0.0");
  await once(probe,"listening");
  probe.close();
});
