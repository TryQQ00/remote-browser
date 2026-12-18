type Level = "debug" | "info" | "warn" | "error";

const LEVELS: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SECRET_FIELD = /token|secret|cookie|password|authorization|invite|magic/i;

function redactText(value: string, secrets: string[]): string {
  let result = value;
  for (const secret of secrets) {
    if (secret && secret.length >= 8) result = result.split(secret).join("[redacted]");
  }
  result = result.replace(/https?:\/\/\S+/gi, "[url]");
  result = result.replace(/bot\d+:[A-Za-z0-9_-]+/gi, "bot[redacted]");
  result = result.replace(/[\u0000-\u001f\u007f]+/g, " ");
  return result.slice(0, 400);
}

export interface BotLogger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export function createLogger(level: string, secrets: string[] = []): BotLogger {
  const threshold = LEVELS[(level as Level) in LEVELS ? (level as Level) : "info"];
  const emit = (severity: Level, event: string, fields?: Record<string, unknown>): void => {
    if (LEVELS[severity] < threshold) return;
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields ?? {})) {
      if (SECRET_FIELD.test(key)) continue;
      if (typeof value === "string") clean[key] = redactText(value, secrets);
      else if (typeof value === "number" || typeof value === "boolean" || value === null) {
        clean[key] = value;
      }
    }
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: severity,
        event,
        ...clean,
      })}\n`,
    );
  };
  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}
