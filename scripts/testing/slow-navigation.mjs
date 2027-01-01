// Isolated media stack, seeded by media-load. Run inside the receiver.
import { request } from "playwright";
import WebSocket from "ws";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { DEFAULTS } from "./latency/constants.mjs";
const origin = DEFAULTS.baseUrl;
const api = await request.newContext({ baseURL:origin });
const post = async (path, data, csrf) => {
  const r = await api.post("/api/"+path,{data,headers:{origin,...csrf && {"x-csrf-token":csrf}}});
  assert.ok(r.ok(), path+" "+r.status());
  return r.json();
};
const {csrfToken} = await post("auth/login",{username:"rb_load_1",password:DEFAULTS.employeePassword});
const {ticket} = await post("workspace/ws-ticket",undefined,csrfToken);
const cookie = (await api.storageState()).cookies.map(c=>c.name+"="+c.value).join("; ");
const socket = new WebSocket(origin.replace("http","ws")+"/ws",{origin,headers:{cookie}});
const send = data => socket.send(JSON.stringify(data));
let tabs=[], errors=0;
socket.on("open",()=>send({type:"auth",ticket}));
socket.on("message",(data,binary)=>{
  if(binary)return;
  const event=JSON.parse(data);
  if(event.type==="tabs")tabs=event.tabs;
  if(event.type==="error")errors++;
  if(event.type==="rtc.config")send({type:"rtc.fallback",reason:"unsupported"}); // v2
});
const check = async path => (await fetch("http://rb-delay:8099/nav-test/"+path)).json();
const wait = async fn=>{
  for(let i=0;i<600;i++){
    if(await fn())return;
    if(socket.readyState>=2)throw Error("socket closed");
    await sleep(25);
  }
  throw Error("timeout "+fn);
};
try {
  await wait(()=>tabs.some(t=>t.active));
  for (const slow of [false,true]) {
    await check("reset");
    send({type:"tab.new",url:"http://page.test/nav-test/b"});
    await wait(()=>tabs.find(t=>t.active)?.title==="nav-ready");
    const b=tabs.find(t=>t.active).id;
    send({type:"tab.new"});
    await wait(()=>tabs.some(t=>t.active&&t.id!==b));
    const a=tabs.find(t=>t.active).id;
    if(slow) {
      send({type:"navigate",url:"http://page.test/nav-test/slow"});
      await wait(async()=> (await check("status")).started);
    }
    const start=performance.now();
    send({type:"tab.switch",tabId:b});
    const key={type:"key",key:"Shift",code:"ShiftLeft",keyCode:16,modifiers:{alt:false,ctrl:false,shift:false,meta:false}};
    send({...key,action:"down"});
    send({...key,action:"up"});
    send({type:"insertText",text:"Проверка"});
    for(const action of ["down","up"])send({type:"mouse",action,x:100,y:100,button:"left",clickCount:1});
    send({type:"tab.close",tabId:a});
    await wait(async()=>{const r=await check("status");return r.textOk&&r.clicks&&r.keyups&&!tabs.find(t=>t.id===a)});
    const ms=Math.round(performance.now()-start);
    const result=await check("status");
    console.log(JSON.stringify({slow,ms,errors,...result}));
    if(slow)await sleep(Math.max(100,10500-ms));
    assert.equal(tabs.some(t=>t.id===a),false);
    assert.equal(tabs.find(t=>t.active).id,b);
    assert.equal((await check("status")).clicks,1);
    assert.equal(result.keyups,1);
    assert.equal(errors,0);
    assert.ok(!result.committed&&ms<2000);
    send({type:"tab.close",tabId:b});
    await wait(()=>!tabs.some(t=>t.id===b));
  }
} finally { socket.close(); await api.dispose(); }
