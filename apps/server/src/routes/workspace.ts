import fs from "node:fs";
import fsp from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { streamQualitySchema } from "@rb/protocol";
import type { AppContext } from "../context.js";
import { HttpError } from "../errors.js";
import { contentDisposition, toFileInfo } from "../files.js";
import { getClientIp } from "../auth.js";

const preferencesBodySchema = z.object({
  quality: streamQualitySchema,
});

function mapMultipartError(error: unknown): never {
  const code = (error as { code?: string } | null)?.code;
  if (code === "FST_REQ_FILE_TOO_LARGE" || code === "FST_FILES_LIMIT") {
    throw new HttpError(413, "file_too_large", "Файл слишком большой");
  }
  throw error;
}

export function registerWorkspaceRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { store, files, config, traffic } = ctx;

  app.get(
    "/api/workspace/preferences",
    { preHandler: ctx.authHook() },
    async (request) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      return { preferences: auth.user.preferences_json ? JSON.parse(auth.user.preferences_json) : { quality: "balanced" } };
    },
  );

  app.put(
    "/api/workspace/preferences",
    { preHandler: ctx.authHook({ csrf: true }) },
    async (request) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      const parsed = preferencesBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new HttpError(400, "invalid_request", "Некорректные настройки");
      }
      store.setUserPreferences(auth.user.id, { quality: parsed.data.quality });
      return { preferences: { quality: parsed.data.quality } };
    },
  );

  app.get(
    "/api/files",
    { preHandler: ctx.authHook() },
    async (request) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      const records = store.listFilesForUser(auth.user.id);
      const used = store.sumFileBytesForUser(auth.user.id);
      return {
        files: records.map((record) => toFileInfo(record)),
        quota: {
          usedBytes: used,
          limitBytes: config.userQuotaBytes,
          retentionDays: config.fileRetentionDays,
        },
      };
    },
  );

  app.post(
    "/api/files",
    { preHandler: ctx.authHook({ csrf: true }) },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      let file;
      try {
        file = await request.file();
      } catch (error) {
        mapMultipartError(error);
      }
      if (!file) {
        throw new HttpError(400, "file_required", "Файл не передан");
      }
      try {
        const record = await files.save({
          userId: auth.user.id,
          originalName: file.filename,
          mime: file.mimetype,
          kind: "upload",
          stream: file.file,
        });
        reply.code(201).send({ file: toFileInfo(record) });
      } catch (error) {
        mapMultipartError(error);
      }
    },
  );

  app.delete(
    "/api/files/:id",
    { preHandler: ctx.authHook({ csrf: true }) },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "file_not_found", "Файл не найден");
      await files.deleteOwnedFile(params.data.id, auth.user.id);
      store.audit({
        actorUserId: auth.user.id,
        actorUsername: auth.user.username,
        action: "file_deleted",
        ip: getClientIp(request),
      });
      reply.code(204).send();
    },
  );

  app.get(
    "/api/files/:id/content",
    { preHandler: ctx.authHook() },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "file_not_found", "Файл не найден");
      const record = files.getOwnedFile(params.data.id, auth.user.id);
      const target = files.filePath(record);
      try {
        await fsp.access(target, fs.constants.R_OK);
        const stats = await fsp.stat(target);
        if (!stats.isFile()) throw new Error("not a file");
      } catch {
        store.deleteFile(record.id);
        throw new HttpError(404, "file_missing", "Файл отсутствует на сервере");
      }
      store.touchFileAccess(record.id);
      traffic.addOut(record.size);
      return reply
        .header("Content-Type", record.mime)
        .header("Content-Length", String(record.size))
        .header("Content-Disposition", contentDisposition("attachment", record.name))
        .header("Cache-Control", "private, no-store")
        .send(fs.createReadStream(target));
    },
  );

  app.get(
    "/api/shared-files",
    { preHandler: ctx.authHook() },
    async (request) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      const records = store.listSharedFiles();
      return {
        files: records.map((record) =>
          toFileInfo(record, { id: record.user_id, displayName: record.owner_display_name }),
        ),
        quota: {
          usedBytes: store.sumSharedFileBytes(),
          limitBytes: config.sharedQuotaBytes,
          retentionDays: config.sharedFileRetentionDays,
        },
      };
    },
  );

  app.post(
    "/api/shared-files",
    { preHandler: ctx.authHook({ csrf: true }) },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      let file;
      try {
        file = await request.file();
      } catch (error) {
        mapMultipartError(error);
      }
      if (!file) {
        throw new HttpError(400, "file_required", "Файл не передан");
      }
      try {
        const record = await files.save({
          userId: auth.user.id,
          originalName: file.filename,
          mime: file.mimetype,
          kind: "upload",
          scope: "shared",
          stream: file.file,
        });
        store.audit({
          actorUserId: auth.user.id,
          actorUsername: auth.user.username,
          action: "shared_file_uploaded",
          ip: getClientIp(request),
          details: { fileId: record.id, size: record.size },
        });
        reply.code(201).send({
          file: toFileInfo(record, { id: auth.user.id, displayName: auth.user.display_name }),
        });
      } catch (error) {
        mapMultipartError(error);
      }
    },
  );

  app.delete(
    "/api/shared-files/:id",
    { preHandler: ctx.authHook({ csrf: true }) },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "file_not_found", "Файл не найден");
      await files.deleteSharedFile(params.data.id, { id: auth.user.id, role: auth.user.role });
      store.audit({
        actorUserId: auth.user.id,
        actorUsername: auth.user.username,
        action: "shared_file_deleted",
        ip: getClientIp(request),
        details: { fileId: params.data.id },
      });
      reply.code(204).send();
    },
  );

  app.get(
    "/api/shared-files/:id/content",
    { preHandler: ctx.authHook() },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw new HttpError(401, "unauthorized", "Требуется вход");
      const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
      if (!params.success) throw new HttpError(404, "file_not_found", "Файл не найден");
      const record = files.getSharedFile(params.data.id);
      const target = files.filePath(record);
      try {
        await fsp.access(target, fs.constants.R_OK);
        const stats = await fsp.stat(target);
        if (!stats.isFile()) throw new Error("not a file");
      } catch {
        store.deleteFile(record.id);
        throw new HttpError(404, "file_missing", "Файл отсутствует на сервере");
      }
      store.touchFileAccess(record.id);
      traffic.addOut(record.size);
      return reply
        .header("Content-Type", record.mime)
        .header("Content-Length", String(record.size))
        .header("Content-Disposition", contentDisposition("attachment", record.name))
        .header("Cache-Control", "private, no-store")
        .send(fs.createReadStream(target));
    },
  );
}
