import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  wsAuthMessageSchema,
  WS_CLOSE_FORBIDDEN,
  WS_CLOSE_NO_CAPACITY,
} from "@rb/protocol";
import type WebSocket from "ws";
import type { AppContext } from "../context.js";
import { HttpError, isHttpError } from "../errors.js";
import type { AuthContext } from "../store.js";
import type { EnsuredWorkspace } from "../workspaces.js";

const ticketBodySchema = z
  .object({
    preparationSlotId: z.string().min(1).max(64).optional(),
  })
  .strict();

export function registerWsRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, store, ticketStore, workspaces, manager } = ctx;

  app.post(
    "/api/workspace/ws-ticket",
    { preHandler: ctx.authHook({ csrf: true }) },
    async (request) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      const parsedBody = ticketBodySchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        throw new HttpError(400, "invalid_request", "Некорректный запрос");
      }
      if (parsedBody.data.preparationSlotId) {
        if (auth.user.role !== "admin") {
          throw new HttpError(403, "forbidden", "Подготовка доступна только администратору");
        }
        const workspace = store.getWorkspaceBySlot(parsedBody.data.preparationSlotId);
        if (
          !workspace ||
          workspace.kind !== "preparation" ||
          workspace.user_id !== auth.user.id ||
          !workspace.prepared_for_user_id ||
          !workspaces.getSlot(workspace.slot_id)
        ) {
          throw new HttpError(
            403,
            "preparation_unavailable",
            "Подготовка рабочего места недоступна",
          );
        }
        const ticket = ticketStore.create(auth.user.id, auth.session.id, {
          workspaceId: workspace.id,
          preparation: true,
        });
        return { ticket: ticket.ticket, expiresInMs: ticket.expiresInMs };
      }
      workspaces.ensureForUser(auth.user.id);
      const ticket = ticketStore.create(auth.user.id, auth.session.id);
      return {
        ticket: ticket.ticket,
        expiresInMs: ticket.expiresInMs,
      };
    },
  );

  const preValidation = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const origin = request.headers.origin;
    if (!origin || !config.allowedOrigins.has(origin)) {
      throw new HttpError(403, "invalid_origin", "WebSocket-подключение с недопустимого источника");
    }
    const auth = ctx.authHook();
    await auth(request, reply);
  };

  app.get(
    "/ws",
    { websocket: true, preValidation },
    (socket: WebSocket, request: FastifyRequest) => {
      const initialAuth = request.auth;
      if (!initialAuth) {
        socket.close(WS_CLOSE_FORBIDDEN, "unauthorized");
        return;
      }
      let started = false;
      let timer: NodeJS.Timeout | null = setTimeout(() => {
        if (!started) {
          socket.close(1008, "auth_timeout");
        }
      }, 5_000);

      const cleanupInitialListener = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        socket.off("message", onFirstMessage);
        socket.off("close", onCloseBeforeAuth);
      };

      const onCloseBeforeAuth = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };

      const onFirstMessage = (data: WebSocket.RawData, isBinary: boolean): void => {
        if (started) return;
        started = true;
        cleanupInitialListener();
        if (isBinary) {
          socket.close(1003, "binary_not_supported");
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString());
        } catch {
          socket.close(1008, "invalid_auth");
          return;
        }
        const authMessage = wsAuthMessageSchema.safeParse(parsed);
        if (!authMessage.success) {
          socket.close(1008, "invalid_auth");
          return;
        }
        const ticket = ticketStore.consume(authMessage.data.ticket);
        if (
          !ticket ||
          ticket.userId !== initialAuth.user.id ||
          ticket.authSessionId !== initialAuth.session.id
        ) {
          socket.close(1008, "invalid_ticket");
          return;
        }
        const session = store.findAuthSessionById(ticket.authSessionId);
        if (
          !session ||
          session.revoked_at ||
          new Date(session.expires_at).getTime() <= Date.now() ||
          session.user.disabled === 1 ||
          (session.user.must_change_password === 1 && session.auth_method === "password")
        ) {
          socket.close(1008, "session_invalid");
          return;
        }
        const freshAuth: AuthContext = {
          session,
          user: session.user,
          csrfToken: session.csrf_token,
        };
        let ensured: EnsuredWorkspace;
        try {
          if (ticket.preparation) {
            const workspace = ticket.workspaceId ? store.getWorkspaceById(ticket.workspaceId) : undefined;
            const slot = workspace ? workspaces.getSlot(workspace.slot_id) : undefined;
            if (
              freshAuth.user.role !== "admin" ||
              !workspace ||
              !slot ||
              workspace.kind !== "preparation" ||
              workspace.user_id !== freshAuth.user.id ||
              !workspace.prepared_for_user_id
            ) {
              throw new HttpError(403, "forbidden", "Подготовка рабочего места недоступна");
            }
            ensured = { workspace, slot, wipeProfile: false };
          } else {
            ensured = workspaces.ensureForUser(freshAuth.user.id);
          }
        } catch (error) {
          const code = isHttpError(error) ? error.code : "workspace_error";
          const message = isHttpError(error)
            ? error.message
            : "Не удалось подготовить рабочее пространство";
          try {
            socket.send(JSON.stringify({ type: "error", code, message }));
          } catch {
            // The socket may already be closed.
          }
          if (code === "no_capacity") {
            socket.close(WS_CLOSE_NO_CAPACITY, "no_capacity");
          } else if (code === "forbidden" || code === "preparation_unavailable") {
            socket.close(WS_CLOSE_FORBIDDEN, code);
          } else {
            socket.close(1011, "workspace_error");
          }
          return;
        }
        manager.start(socket, freshAuth, ensured, request.ip);
      };

      socket.on("message", onFirstMessage);
      socket.on("close", onCloseBeforeAuth);
    },
  );
}
