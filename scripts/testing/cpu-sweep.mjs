import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
const base = 'http://page.test:8172/';
http.createServer((req,res)=>{
  res.setHeader('content-type','text/html');
  res.end(req.url === '/motion' ? fs.readFileSync('/site/latency.html') :
    `<!doctype html><meta charset="utf-8"><textarea autofocus></textarea><p id="reply"></p>
    <script>document.body.insertAdjacentHTML('beforeend','<p>Text · 0123456789 · example</p>'.repeat(1500));
    if(location.pathname==='/reply') setInterval(()=>reply.textContent+=' New word',85)</script>`);
}).listen(8172);
const ws=new WebSocket('ws://127.0.0.1:7001/ws',{headers:{authorization:'Bearer '+process.env.AGENT_SHARED_SECRET}});
const send = obj => ws.send(JSON.stringify(obj));
let count = 0, bytes = 0, ready = false;
ws.on('message',(buf,bin)=>{
  if(bin){ count++; bytes+=buf.length; return; }
  const msg = JSON.parse(buf);
  if(msg.type==='ready') ready=true;
  if(msg.type==='error') throw Error(msg.code);
});
await once(ws,'open');
send({type:'init',userId:crypto.randomUUID(),workspaceId:crypto.randomUUID(),workspaceToken:crypto.randomUUID(),wipeProfile:false,startUrl:base});
for(let i=0;!ready && i<100;i++) await sleep(100);
if (!ready) throw Error('agent not ready');
await sleep(1300);
send({type:'resize',width:1440,height:804});
function stats(){
  const raw=fs.readFileSync('/sys/fs/cgroup/cpu.stat','utf8');
  return Object.fromEntries(raw.trim().split('\n').map(s=>s.split(' ')));
}
for(const mode of ['read','type','scroll','reply','motion']){
  send({type:'navigate',url:base+mode});
  await sleep(1200);
  count=bytes=0;
  let timer;
  if(mode==='type') timer=setInterval(()=>send({type:'insertText',text:'a'}),100);
  if(mode==='scroll') timer=setInterval(()=>send({type:'mouse',action:'wheel',x:400,y:400,deltaY:75}),70);
  const a=stats(), start=performance.now();
  await sleep(mode==='motion'?12000:6000);
  const b=stats(), secs=(performance.now()-start)/1000;
  clearInterval(timer);
  const diff=k=>b[k]-a[k], round=n=>+n.toFixed(2);
  console.log(JSON.stringify({quota:process.env.QUOTA,mode,seconds:round(secs),cpu:round(diff('usage_usec')/1e6/secs),
    throttle:round(100*diff('nr_throttled')/Math.max(1,diff('nr_periods'))),fps:round(count/secs),Mbps:round(8*bytes/1e6/secs)}));
}
process.exit(0);
