type Level = "debug" | "info" | "warn" | "error";

const LEVELS: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SECRET_FIELD = /token|secret|cookie|password|clipboard|authorization|ticket/i;

function cleanFields(fields: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SECRET_FIELD.test(key)) continue;
    if (typeof value === "string") {
      result[key] = value.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 300);
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      result[key] = value;
    }
  }
  return result;
}

export interface AgentLogger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export function createLogger(level: string): AgentLogger {
  const threshold = LEVELS[(level as Level) in LEVELS ? (level as Level) : "info"];
  const emit = (severity: Level, event: string, fields?: Record<string, unknown>): void => {
    if (LEVELS[severity] < threshold) return;
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: severity,
        event,
        ...(fields ? cleanFields(fields) : {}),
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
