import { timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import { WebSocketServer } from "ws";
import type { AgentConfig } from "./config.js";
import type { AgentLogger } from "./logger.js";
import { BrowserManager } from "./browserManager.js";

const controlBodySchema = z.object({
  action: z.enum(["restart", "release"]),
});

function secureEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

function isAuthorized(request: IncomingMessage, secret: string): boolean {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return false;
  return secureEqual(header.slice(7), secret);
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

async function readJsonBody(request: IncomingMessage, limitBytes = 16_384): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limitBytes) {
      throw new Error("body_too_large");
    }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export interface RunningAgent {
  close(): Promise<void>;
}

export async function startAgent(config: AgentConfig, logger: AgentLogger): Promise<RunningAgent> {
  const manager = new BrowserManager(config, logger);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    perMessageDeflate: false,
  });

  const server = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url ?? "/", "http://agent.local").pathname;
      if (request.method === "GET" && pathname === "/healthz") {
        sendJson(response, 200, { status: "ok", service: "browser-agent" });
        return;
      }
      if (request.method === "GET" && pathname === "/status") {
        if (!isAuthorized(request, config.sharedSecret)) {
          sendJson(response, 401, { error: "unauthorized" });
          return;
        }
        sendJson(response, 200, manager.status());
        return;
      }
      if (request.method === "POST" && pathname === "/control") {
        if (!isAuthorized(request, config.sharedSecret)) {
          sendJson(response, 401, { error: "unauthorized" });
          return;
        }
        let parsedBody: z.infer<typeof controlBodySchema>;
        try {
          const body = await readJsonBody(request);
          parsedBody = controlBodySchema.parse(body);
        } catch {
          sendJson(response, 400, { error: "invalid_request" });
          return;
        }
        await manager.control(parsedBody.action);
        sendJson(response, 200, { ok: true, action: parsedBody.action });
        return;
      }
      sendJson(response, 404, { error: "not_found" });
    } catch {
      logger.error("http_handler_failed");
      if (!response.headersSent) {
        sendJson(response, 500, { error: "internal_error" });
      } else {
        response.destroy();
      }
    }
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;

  server.on("upgrade", (request, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(request.url ?? "/", "http://agent.local").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== "/ws" || !isAuthorized(request, config.sharedSecret)) {
      const body = "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
      socket.write(body);
      socket.destroy();
      return;
    }
    socket.on("error", () => undefined);
    wss.handleUpgrade(request, socket, head, (ws) => {
      manager.attachSocket(ws);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  logger.info("agent_listening", {
    port: config.port,
    agentId: config.agentId,
    egressProxy: config.egressProxy ? true : false,
  });

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await manager.shutdown();
    for (const client of wss.clients) {
      try {
        client.close(1001, "server_shutdown");
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  const onSignal = (): void => {
    void close()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  return { close };
}
