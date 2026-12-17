import type { FastifyBaseLogger } from "fastify";
import type { Store } from "./store.js";

export function redactSensitiveText(input: string): string {
  return input
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[token]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 600);
}

/**
 * Stores sanitized technical errors for the admin panel. Repeated identical
 * errors are throttled so that a broken dependency cannot flood the database.
 */
export class ErrorReporter {
  private readonly lastReported = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly logger: FastifyBaseLogger,
    private readonly throttleMs = 300_000,
  ) {}

  report(input: {
    source: string;
    code: string;
    message: string;
    severity?: "warning" | "error";
    userId?: string | null;
    username?: string | null;
  }): void {
    const message = redactSensitiveText(input.message) || "Техническая ошибка";
    const key = `${input.source}:${input.code}:${input.userId ?? ""}:${message}`;
    const now = Date.now();
    const previous = this.lastReported.get(key) ?? 0;
    if (now - previous < this.throttleMs) return;
    this.lastReported.set(key, now);
    if (this.lastReported.size > 5_000) {
      for (const [storedKey, timestamp] of this.lastReported.entries()) {
        if (now - timestamp > this.throttleMs * 4) this.lastReported.delete(storedKey);
      }
    }
    try {
      this.store.addError({
        source: input.source,
        code: input.code,
        message,
        severity: input.severity ?? "error",
        userId: input.userId ?? null,
        username: input.username ?? null,
      });
    } catch {
      // Do not let an error-reporting failure take down a user connection.
    }
    this.logger.error({ source: input.source, code: input.code }, "technical error recorded");
  }
}
