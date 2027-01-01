// Run only on the synthetic page.test network. Proxy /nav-test/ here.
import { createServer } from "node:http";
let started, committed, clicks, keyups, textOk;
createServer((req, res) => {
  const end = body => { res.setHeader("Cache-Control", "no-store"); res.end(body); };
  if (req.url === "/nav-test/slow") {
    started = Date.now();
    return setTimeout(() => { committed = true; end("late"); }, 10000);
  }
  if (req.url === "/nav-test/reset") {
    clicks = keyups = 0;
    started = committed = textOk = false;
  }
  if (req.url === "/nav-test/click") clicks++;
  if (req.url === "/nav-test/up") keyups++;
  if (req.url === "/nav-test/text") textOk = true;
  if (req.url === "/nav-test/b") {
    res.setHeader("Content-Type","text/html; charset=utf-8");
    return end(`<title>nav-ready</title><input id="edit" autofocus>
      <button style="position:fixed;left:40px;top:50px;width:200px;height:120px"
        onclick="fetch('/nav-test/click')">click</button>
      <script>
      edit.oninput=()=>{if(edit.value==='Проверка')fetch('/nav-test/text')};
      onkeyup=()=>fetch('/nav-test/up');
      </script>`);
  }
  end(JSON.stringify({started:!!started, committed, clicks, keyups, textOk}));
}).listen(8099);
