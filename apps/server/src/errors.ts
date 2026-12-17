import type { FastifyError, FastifyInstance } from "fastify";

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function isHttpError(error: unknown): error is HttpError {
  return error instanceof HttpError;
}

export function registerErrorHandler(app: FastifyInstance, onServerError: (error: unknown) => void): void {
  app.setErrorHandler((error, request, reply) => {
    if (isHttpError(error)) {
      request.log.info({ code: error.code, statusCode: error.statusCode }, "request rejected");
      reply
        .code(error.statusCode)
        .send({ error: { code: error.code, message: error.message } });
      return;
    }
    const fastifyError = error as FastifyError;
    const statusCode = Number(fastifyError.statusCode ?? 500);
    if (statusCode >= 400 && statusCode < 500) {
      const code = fastifyError.code ?? "bad_request";
      request.log.info({ code, statusCode }, "client request error");
      reply.code(statusCode).send({ error: { code, message: "Некорректный запрос" } });
      return;
    }
    onServerError(error);
    request.log.error({ code: fastifyError.code ?? "internal_error" }, "unhandled server error");
    reply.code(500).send({ error: { code: "internal_error", message: "Внутренняя ошибка сервера" } });
  });
}
