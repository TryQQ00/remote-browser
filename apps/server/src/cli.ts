import { mkdirSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import {
  generateTemporaryPassword,
  hashPassword,
  validatePassword,
} from "./passwords.js";
import { Store } from "./store.js";

function printUsage(): void {
  process.stdout.write(
    [
      "Remote Browser CLI",
      "",
      "Команды:",
      "  create-admin --username <login> [--display-name <name>] [--password-stdin]",
      "      Создаёт администратора. Без --password-stdin генерирует временный пароль и печатает его один раз.",
      "  reset-password --username <login> [--password-stdin]",
      "      Сбрасывает пароль пользователю и отзывает его сессии.",
      "  backup --out <file>",
      "      Создаёт согласованный снимок базы данных (VACUUM INTO).",
      "",
      "Пароль никогда не передаётся аргументом командной строки.",
      "",
    ].join("\n"),
  );
}

function parseArguments(argv: string[]): { command: string; values: Map<string, string | true> } {
  const command = argv[0];
  if (!command) {
    printUsage();
    process.exit(1);
  }
  const values = new Map<string, string | true>();
  for (let index = 1; index < argv.length; index += 1) {
    const key = argv[index] as string;
    if (!key.startsWith("--")) {
      throw new Error(`Неожиданный аргумент: ${key}`);
    }
    if (key === "--password-stdin" || key === "--help") {
      values.set(key, true);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Не указано значение для ${key}`);
    values.set(key, value);
    index += 1;
  }
  return { command, values };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

async function main(): Promise<void> {
  process.umask(0o077);
  const { command, values } = parseArguments(process.argv.slice(2));
  if (values.has("--help")) {
    printUsage();
    return;
  }
  const config = loadConfig();
  if (command === "backup") {
    const out = values.get("--out");
    if (typeof out !== "string" || !out) throw new Error("Укажите --out <file>");
    mkdirSync(path.dirname(path.resolve(out)), { recursive: true, mode: 0o700 });
    const store = new Store(config.databasePath);
    try {
      store.vacuumInto(path.resolve(out));
    } finally {
      store.close();
    }
    process.stdout.write(`Снимок базы создан: ${path.resolve(out)}\n`);
    return;
  }
  if (command === "create-admin") {
    const username = values.get("--username");
    if (typeof username !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,49}$/.test(username)) {
      throw new Error("Укажите корректный --username");
    }
    const displayName =
      typeof values.get("--display-name") === "string"
        ? (values.get("--display-name") as string)
        : username;
    const store = new Store(config.databasePath);
    try {
      if (store.findUserByUsername(username)) {
        throw new Error(`Пользователь ${username} уже существует`);
      }
      const generated = !values.has("--password-stdin");
      const password = generated ? generateTemporaryPassword() : await readStdin();
      const policy = validatePassword(password);
      if (policy) throw new Error(policy);
      const user = store.createUser({
        username,
        displayName: displayName.slice(0, 100),
        passwordHash: await hashPassword(password),
        role: "admin",
        mustChangePassword: true,
      });
      store.audit({
        actorUserId: null,
        actorUsername: "cli",
        action: "admin_created",
        targetUserId: user.id,
        targetUsername: user.username,
        details: { generatedPassword: generated },
      });
      process.stdout.write(`Администратор создан: ${user.username} (${user.id})\n`);
      if (generated) {
        process.stdout.write(`Временный пароль (показывается один раз): ${password}\n`);
      }
      process.stdout.write("При первом входе потребуется сменить пароль.\n");
    } finally {
      store.close();
    }
    return;
  }
  if (command === "reset-password") {
    const username = values.get("--username");
    if (typeof username !== "string") throw new Error("Укажите --username");
    const store = new Store(config.databasePath);
    try {
      const user = store.findUserByUsername(username);
      if (!user) throw new Error("Пользователь не найден");
      const generated = !values.has("--password-stdin");
      const password = generated ? generateTemporaryPassword() : await readStdin();
      const policy = validatePassword(password);
      if (policy) throw new Error(policy);
      store.updateUserPassword(user.id, await hashPassword(password), true);
      store.revokeAllUserSessions(user.id);
      store.audit({
        actorUserId: null,
        actorUsername: "cli",
        action: "password_reset_by_cli",
        targetUserId: user.id,
        targetUsername: user.username,
        details: { generatedPassword: generated },
      });
      process.stdout.write(`Пароль сброшен: ${user.username}\n`);
      if (generated) {
        process.stdout.write(`Временный пароль (показывается один раз): ${password}\n`);
      }
      process.stdout.write("Все активные сессии будут завершены при следующей проверке.\n");
    } finally {
      store.close();
    }
    return;
  }
  printUsage();
  process.exit(1);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
