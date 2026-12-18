#!/usr/bin/env node
/**
 * Small Telegram Bot API stand-in for offline end-to-end tests.
 *
 * It implements just the methods used by the Telegram bot:
 * getMe, getUpdates, sendMessage, editMessageText, answerCallbackQuery and
 * setMyCommands. The /control/* endpoints enqueue updates and expose the
 * calls the bot made to the API.
 */
import http from "node:http";

const port = Number(process.env.MOCK_TELEGRAM_PORT ?? "8082");
const botUsername = process.env.MOCK_TELEGRAM_USERNAME ?? "rb_test_bot";
const bot = {
  id: 424242,
  is_bot: true,
  first_name: "Remote Browser Test Bot",
  username: botUsername,
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

let nextUpdateId = 0;
let nextMessageId = 1000;
let updates = [];
let calls = [];

function send(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) {
        reject(new Error("request too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("invalid json"));
      }
    });
    request.on("error", reject);
  });
}

function messageRecord(body) {
  const chatId = body.chat_id;
  const chat =
    typeof chatId === "object" && chatId !== null
      ? chatId
      : { id: Number.isFinite(Number(chatId)) ? Number(chatId) : chatId, type: "private" };
  return {
    message_id: Number(body.message_id ?? nextMessageId++),
    from: bot,
    chat,
    date: Math.floor(Date.now() / 1000),
    text: typeof body.text === "string" ? body.text : undefined,
    reply_markup: body.reply_markup,
  };
}

function record(method, body) {
  calls.push({ method, body, receivedAt: new Date().toISOString() });
}

function privateChat(chatId) {
  return { id: Number(chatId), type: "private" };
}

function privateUser(body) {
  const user = {
    id: Number(body.userId),
    is_bot: false,
    first_name: typeof body.firstName === "string" && body.firstName ? body.firstName : "Test User",
  };
  if (typeof body.username === "string" && body.username) user.username = body.username;
  return user;
}

async function handleControl(request, response) {
  if (request.method === "POST" && request.url === "/control/reset") {
    nextUpdateId = 0;
    nextMessageId = 1000;
    updates = [];
    calls = [];
    send(response, 200, { ok: true });
    return true;
  }
  if (request.method === "POST" && request.url === "/control/message") {
    const body = await readBody(request);
    nextUpdateId += 1;
    const text = String(body.text ?? "");
    const entities = /^\//.test(text)
      ? [{ type: "bot_command", offset: 0, length: (/^\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]+)?/.exec(text)?.[0] ?? "").length }]
      : undefined;
    const message = {
      message_id: nextMessageId++,
      from: privateUser(body),
      chat: privateChat(body.chatId),
      date: Math.floor(Date.now() / 1000),
      text,
      ...(entities ? { entities } : {}),
    };
    updates.push({ update_id: nextUpdateId, message });
    send(response, 200, { ok: true, update_id: nextUpdateId, message_id: message.message_id });
    return true;
  }
  if (request.method === "POST" && request.url === "/control/callback") {
    const body = await readBody(request);
    nextUpdateId += 1;
    const message = {
      message_id: Number(body.messageId ?? nextMessageId++),
      from: bot,
      chat: privateChat(body.chatId),
      date: Math.floor(Date.now() / 1000),
      text: typeof body.text === "string" ? body.text : "",
    };
    updates.push({
      update_id: nextUpdateId,
      callback_query: {
        id: `mock-callback-${nextUpdateId}`,
        from: privateUser(body),
        message,
        chat_instance: "mock-chat-instance",
        data: String(body.data ?? ""),
      },
    });
    send(response, 200, { ok: true, update_id: nextUpdateId, message_id: message.message_id });
    return true;
  }
  if (request.method === "GET" && request.url === "/control/calls") {
    send(response, 200, { ok: true, calls });
    return true;
  }
  if (request.method === "GET" && request.url === "/control/health") {
    send(response, 200, { ok: true, bot_username: bot.username, pending_updates: updates.length });
    return true;
  }
  return false;
}

async function getUpdates(body) {
  const offset = Number(body.offset ?? 0);
  const timeout = Math.max(0, Math.min(Number(body.timeout ?? 0), 2));
  if (offset > 0) updates = updates.filter((update) => update.update_id >= offset);
  const deadline = Date.now() + timeout * 1000;
  while (true) {
    if (updates.length > 0) {
      const limit = Math.max(1, Math.min(Number(body.limit ?? 100), 100));
      return updates.slice(0, limit);
    }
    if (Date.now() >= deadline) return [];
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function handleBotApi(request, response, method) {
  const body = request.method === "GET" ? {} : await readBody(request);
  switch (method) {
    case "getMe":
      send(response, 200, { ok: true, result: bot });
      return;
    case "getUpdates":
      send(response, 200, { ok: true, result: await getUpdates(body) });
      return;
    case "sendMessage": {
      const message = messageRecord(body);
      calls.push({ method, body, response: message, receivedAt: new Date().toISOString() });
      send(response, 200, { ok: true, result: message });
      return;
    }
    case "editMessageText": {
      const message = messageRecord(body);
      calls.push({ method, body, response: message, receivedAt: new Date().toISOString() });
      send(response, 200, { ok: true, result: message });
      return;
    }
    case "answerCallbackQuery": {
      record(method, body);
      send(response, 200, { ok: true, result: true });
      return;
    }
    case "setMyCommands": {
      send(response, 200, { ok: true, result: true });
      return;
    }
    case "deleteWebhook":
      send(response, 200, { ok: true, result: true });
      return;
    default:
      record(method, body);
      send(response, 200, { ok: true, result: true });
  }
}

const server = http.createServer(async (request, response) => {
  try {
    if (request.url?.startsWith("/control/")) {
      if (await handleControl(request, response)) return;
      send(response, 404, { ok: false, description: "unknown control endpoint" });
      return;
    }
    const match = /^\/bot[^/]+\/([A-Za-z0-9_]+)$/.exec(request.url ?? "");
    if (request.method === "POST" && match) {
      await handleBotApi(request, response, match[1] ?? "");
      return;
    }
    send(response, 404, { ok: false, error_code: 404, description: "not found" });
  } catch (error) {
    send(response, 500, {
      ok: false,
      error_code: 500,
      description: error instanceof Error ? error.message : "mock failure",
    });
  }
});

server.listen(port, "0.0.0.0", () => {
  process.stdout.write(`mock Telegram API listening on :${port}\n`);
});
