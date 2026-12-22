import fs from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { HttpError } from "../errors.js";
import { contentDisposition, toFileInfo } from "../files.js";
import { constantTimeEqual } from "../security.js";
import type { Store, UserRecord, WorkspaceRecord } from "../store.js";
import { deriveAgentInternalSecret } from "../agentSecrets.js";

function headerValue(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return typeof value === "string" ? value : null;
}

function authenticateInternal(
  request: FastifyRequest,
  ctx: AppContext,
): { workspace: WorkspaceRecord; user: UserRecord } {
  const workspaceId = headerValue(request, "x-workspace-id");
  const workspaceToken = headerValue(request, "x-workspace-token");
  if (!workspaceId || !workspaceToken) {
    throw new HttpError(401, "internal_unauthorized", "Внутренний запрос не авторизован");
  }
  const workspace = ctx.store.getWorkspaceById(workspaceId);
  if (!workspace) {
    throw new HttpError(401, "internal_unauthorized", "Внутренний запрос не авторизован");
  }
  const expectedSecret = deriveAgentInternalSecret(ctx.config.internalApiSecret, workspace.slot_id);
  const secret = headerValue(request, "x-internal-secret");
  if (!secret || !constantTimeEqual(secret, expectedSecret)) {
    throw new HttpError(401, "internal_unauthorized", "Внутренний запрос не авторизован");
  }
  if (!ctx.workspaces.verifyToken(workspace.id, workspaceToken)) {
    throw new HttpError(403, "internal_forbidden", "Внутренний запрос запрещён");
  }
  const user = ctx.store.findUserById(workspace.user_id);
  if (!user || user.disabled === 1) {
    throw new HttpError(403, "internal_forbidden", "Внутренний запрос запрещён");
  }
  return { workspace, user };
}

function mapMultipartError(error: unknown): never {
  const code = (error as { code?: string } | null)?.code;
  if (code === "FST_REQ_FILE_TOO_LARGE" || code === "FST_FILES_LIMIT") {
    throw new HttpError(413, "file_too_large", "Файл слишком большой");
  }
  throw error;
}

export function registerInternalRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { files, store } = ctx;

  app.get("/internal/files/:id/content", async (request, reply) => {
    const { user } = authenticateInternal(request, ctx);
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) throw new HttpError(404, "file_not_found", "Файл не найден");
    const record = files.getOwnedFile(params.data.id, user.id);
    return reply
      .header("Content-Type", record.mime)
      .header("Content-Length", String(record.size))
      .header("Content-Disposition", contentDisposition("attachment", record.name))
      .header("Cache-Control", "no-store")
      .send(fs.createReadStream(files.filePath(record)));
  });

  app.post("/internal/files", async (request, reply) => {
    const { workspace, user } = authenticateInternal(request, ctx);
    let file;
    try {
      file = await request.file();
    } catch (error) {
      mapMultipartError(error);
    }
    if (!file) {
      throw new HttpError(400, "file_required", "Файл не передан");
    }
    let fileName = "download";
    const encodedName = headerValue(request, "x-file-name-b64");
    if (encodedName) {
      try {
        const decoded = Buffer.from(encodedName, "base64url").toString("utf8");
        if (decoded.length > 0 && decoded.length <= 1000) fileName = decoded;
      } catch {
        // Fall back to a neutral name; the browser chooses the displayed name.
      }
    }
    try {
      const record = await files.save({
        userId: user.id,
        originalName: fileName,
        mime: headerValue(request, "x-file-mime") ?? file.mimetype,
        kind: "download",
        stream: file.file,
      });
      store.audit({
        actorUserId: user.id,
        actorUsername: user.username,
        action: "file_downloaded_from_browser",
        details: { workspaceId: workspace.id },
      });
      reply.code(201).send({ file: toFileInfo(record) });
    } catch (error) {
      mapMultipartError(error);
    }
  });
}
