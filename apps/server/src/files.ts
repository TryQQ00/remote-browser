import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import type { FileInfo, FileKind } from "@rb/protocol";
import type { AppConfig } from "./config.js";
import { HttpError } from "./errors.js";
import type { FileRecord, Store } from "./store.js";

export function sanitizeFileName(input: string): string {
  let name = input.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "");
  name = name.replace(/\\/g, "/");
  name = name.split("/").pop() ?? "";
  name = name.trim().replace(/^\.+/, "");
  if (name.length > 200) {
    const extension = path.extname(name).slice(0, 20);
    name = name.slice(0, 200 - extension.length) + extension;
  }
  return name || "file";
}

function sanitizeMime(mime: string | undefined | null): string {
  if (!mime || !/^[\w.+-]+\/[\w.+-]+(?:\s*;\s*charset=[\w-]+)?$/i.test(mime)) {
    return "application/octet-stream";
  }
  return mime.slice(0, 127);
}

export function toFileInfo(file: FileRecord): FileInfo {
  return {
    id: file.id,
    name: file.name,
    size: Number(file.size),
    kind: file.kind,
    createdAt: file.created_at,
    expiresAt: file.expires_at,
  };
}

export function contentDisposition(disposition: "attachment" | "inline", fileName: string): string {
  const fallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export class FileService {
  constructor(
    private readonly store: Store,
    private readonly config: AppConfig,
    private readonly onFileAdded?: (userId: string, file: FileInfo) => void,
  ) {}

  userDirectory(userId: string): string {
    return path.join(this.config.dataDir, "files", userId);
  }

  filePath(record: Pick<FileRecord, "id" | "user_id">): string {
    return path.join(this.userDirectory(record.user_id), record.id);
  }

  async save(input: {
    userId: string;
    originalName: string;
    mime?: string | null;
    kind: FileKind;
    stream: Readable;
  }): Promise<FileRecord> {
    const id = randomUUID();
    const directory = this.userDirectory(input.userId);
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    const finalPath = path.join(directory, id);
    const temporaryPath = path.join(directory, `.tmp-${id}`);
    let size = 0;
    const limiter = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        size += chunk.length;
        if (size > this.config.maxUploadBytes) {
          callback(new HttpError(413, "file_too_large", "Файл слишком большой"));
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(input.stream, limiter, fs.createWriteStream(temporaryPath, { mode: 0o600 }));
      const used = this.store.sumFileBytesForUser(input.userId);
      if (used + size > this.config.userQuotaBytes) {
        throw new HttpError(413, "quota_exceeded", "Превышена квота файлов пользователя");
      }
      await fsp.rename(temporaryPath, finalPath);
      const createdAt = new Date();
      const expiresAt = new Date(createdAt.getTime() + this.config.fileRetentionDays * 86_400_000);
      const record: FileRecord = {
        id,
        user_id: input.userId,
        name: sanitizeFileName(input.originalName),
        size,
        mime: sanitizeMime(input.mime),
        kind: input.kind,
        created_at: createdAt.toISOString(),
        expires_at: expiresAt.toISOString(),
        last_accessed_at: null,
      };
      try {
        this.store.insertFile({
          id: record.id,
          userId: record.user_id,
          name: record.name,
          size: record.size,
          mime: record.mime,
          kind: record.kind,
          createdAt: record.created_at,
          expiresAt: record.expires_at,
        });
      } catch (error) {
        await fsp.rm(finalPath, { force: true });
        throw error;
      }
      this.onFileAdded?.(input.userId, toFileInfo(record));
      return record;
    } catch (error) {
      await fsp.rm(temporaryPath, { force: true });
      await fsp.rm(finalPath, { force: true });
      throw error;
    }
  }

  getOwnedFile(fileId: string, userId: string): FileRecord {
    const record = this.store.getFileForUser(fileId, userId);
    if (!record) {
      throw new HttpError(404, "file_not_found", "Файл не найден");
    }
    if (new Date(record.expires_at).getTime() <= Date.now()) {
      this.store.deleteFile(record.id);
      void fsp.rm(this.filePath(record), { force: true });
      throw new HttpError(404, "file_expired", "Срок хранения файла истёк");
    }
    return record;
  }

  async deleteOwnedFile(fileId: string, userId: string): Promise<void> {
    const record = this.getOwnedFile(fileId, userId);
    this.store.deleteFile(record.id);
    await fsp.rm(this.filePath(record), { force: true });
  }

  async sweepExpired(now = new Date()): Promise<number> {
    const expired = this.store.listExpiredFiles(now.toISOString());
    let removed = 0;
    for (const record of expired) {
      this.store.deleteFile(record.id);
      await fsp.rm(this.filePath(record), { force: true });
      removed += 1;
    }
    return removed;
  }

  async sweepOrphanedTemporaryFiles(): Promise<number> {
    const root = path.join(this.config.dataDir, "files");
    let removed = 0;
    let userDirs: fs.Dirent[];
    try {
      userDirs = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      return 0;
    }
    const cutoff = Date.now() - 86_400_000;
    for (const userDir of userDirs) {
      if (!userDir.isDirectory()) continue;
      let files: fs.Dirent[];
      try {
        files = await fsp.readdir(path.join(root, userDir.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.isFile() || !file.name.startsWith(".tmp-")) continue;
        const target = path.join(root, userDir.name, file.name);
        try {
          const info = await fsp.stat(target);
          if (info.mtimeMs < cutoff) {
            await fsp.rm(target, { force: true });
            removed += 1;
          }
        } catch {
          // Ignore files that vanished concurrently.
        }
      }
    }
    return removed;
  }
}
