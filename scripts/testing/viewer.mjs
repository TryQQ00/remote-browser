/**
 * Isolated Linux receiver: run in a dedicated container on the E2E edge
 * network, never on a production network. TCP forward keeps the localhost
 * origin and WS upgrade intact. The browser has no microphone or camera.
 */
import net from "node:net";
import { once } from "node:events";
import { lookup } from "node:dns/promises";
import { spawn } from "node:child_process";

const target = (await lookup("app", { family:4 })).address;
if (!/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(target)) throw Error("E2E network required");
const listener = net.createServer(socket => {
  const remote = net.createConnection(3000, target);
  socket.on("error", () => remote.destroy());
  remote.on("error", () => socket.destroy());
  socket.pipe(remote).pipe(socket);
});
listener.listen(3100);
await once(listener, "listening");
const child = spawn(process.execPath, [process.env.LOAD_NAV === "1" ? "scripts/testing/slow-navigation.mjs" : "scripts/testing/media-load.mjs"], {
  stdio: "inherit", env: { ...process.env, E2E_BROWSER_CHANNEL: "chrome", LOAD_EDGE: target },
});
child.on("exit", code => {
  listener.close();
  process.exitCode = code ?? 1;
});
