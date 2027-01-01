import { test } from "node:test";
import assert from "node:assert/strict";
import { BrowserManager } from "../src/browserManager.js";

function fixture() {
  const agent = new BrowserManager({profileDir:"/tmp"} as never, {debug() {}} as never) as any;
  const calls: string[] = [];
  const tab = (id: string) => ({
    id, document: 0, cdp: { send: async (method:string, msg:any) => calls.push(id + ":" + (msg.type ?? method)) },
  });
  const a = tab("a"), b = tab("b");
  agent.context = {};
  agent.activeTabId = "a";
  agent.tabs = new Map([["a",a], ["b",b]]);
  agent.activateTabInternal = async (id:string) => { agent.activeTabId = id; };
  const session = agent.client = { ready:true, queue:Promise.resolve(), heldKeys:new Map() };
  return { agent, session, a, b, calls, send:(message:object) => agent.queueCommand(session,message) };
}
test("bind queued input to the requested document, including pending switches", async () => {
  const {send, session, calls, b} = fixture();
  send({type:"tab.switch",tabId:"b"});
  send({type:"insertText",text:"ok"});
  await session.queue;
  send({type:"insertText",text:"stale"});
  b.document++;
  await session.queue;
  send({type:"tab.switch",tabId:"a"});
  send({type:"tab.switch",tabId:"gone"});
  send({type:"insertText",text:"wrong tab"});
  await session.queue;
  assert.deepEqual(calls, ["b:Input.insertText"]);
});
test("keyUp follows the original keyDown across an activation, once only", async () => {
  const {send,session,calls} = fixture();
  const key={type:"key",key:"Shift",code:"ShiftLeft",keyCode:16,modifiers:{}};
  send({...key,action:"down"});
  send({type:"tab.switch",tabId:"b"});
  send({...key,action:"up"});
  send({...key,action:"up"});
  await session.queue;
  assert.deepEqual(calls, ["a:rawKeyDown","a:keyUp"]);
});
test("only adjacent pending resizes may coalesce", async () => {
  const {agent,send,session,calls} = fixture();
  agent.handleCommand = async (_:unknown, m:any) => calls.push(m.width ?? m.type);
  for (const width of [400,410,420]) send({type:"resize",width,height:720});
  send({type:"mouse",action:"down"});
  send({type:"resize",width:800,height:720});
  await session.queue;
  assert.deepEqual(calls,[420,"mouse",800]);
});

test("failed Chrome activation leaves no capturable tab in the shared X11 window", async () => {
  const {agent,session,b} = fixture();
  delete agent.activateTabInternal;
  agent.logger.warn=()=>{};
  agent.emitTabs=()=>{};
  let pauses=0, shows=0;
  session.video={pause(){pauses++},show(){shows++}};
  b.page={bringToFront:async()=>{throw Error("closed");}};
  await agent.activateTabInternal("b");
  assert.equal(agent.activeTabInternal(),null);
  assert.equal(pauses,1);
  assert.equal(shows,0);
});

test("hidden during JPEG teardown prevents an obsolete show", async () => {
  const {agent,session,a} = fixture();
  let shows=0;
  session.video={show(){shows++}};
  session.recovering=true;
  a.screencastActive=true;
  agent.stopScreencastInternal=async()=>{session.hidden=true;};
  await agent.startScreencastInternal(a);
  assert.equal(shows,0);
});
