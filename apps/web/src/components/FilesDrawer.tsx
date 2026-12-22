import { useRef, useState } from "react";
import type { FileInfo } from "@rb/protocol";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import { formatBytes, formatDateTime } from "../utils";

interface FilesDrawerProps {
  open: boolean;
  onClose: () => void;
  files: FileInfo[];
  quota: { usedBytes: number; limitBytes: number; retentionDays: number } | null;
  sharedFiles: FileInfo[];
  sharedQuota: { usedBytes: number; limitBytes: number; retentionDays: number } | null;
  currentUserId: string | null;
  isAdmin: boolean;
  loading: boolean;
  uploading: boolean;
  onUpload: (file: File, scope: "private" | "shared") => void;
  onDelete: (file: FileInfo) => void;
}

export function FilesDrawer({
  open,
  onClose,
  files,
  quota,
  sharedFiles,
  sharedQuota,
  currentUserId,
  isAdmin,
  loading,
  uploading,
  onUpload,
  onDelete,
}: FilesDrawerProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [scope, setScope] = useState<"private" | "shared">("private");
  const visibleFiles = scope === "shared" ? sharedFiles : files;
  const visibleQuota = scope === "shared" ? sharedQuota : quota;

  return (
    <Modal open={open} title="Файлы" onClose={onClose} variant="drawer">
      <div className="file-scope-tabs" role="tablist" aria-label="Папка файлов">
        <button
          type="button"
          role="tab"
          aria-selected={scope === "private"}
          className={`button small ${scope === "private" ? "primary" : "secondary"}`}
          onClick={() => setScope("private")}
        >
          Мои файлы
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={scope === "shared"}
          className={`button small ${scope === "shared" ? "primary" : "secondary"}`}
          onClick={() => setScope("shared")}
        >
          Общая папка
        </button>
      </div>
      <div className="drawer-toolbar">
        <button
          type="button"
          className="button primary"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
        >
          <Icon name="upload" size={16} />
          {uploading ? "Загрузка…" : scope === "shared" ? "Загрузить в общую папку" : "Загрузить файл"}
        </button>
        <input
          ref={inputRef}
          type="file"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) onUpload(file, scope);
          }}
        />
        {visibleQuota ? (
          <span className="drawer-meta">
            {formatBytes(visibleQuota.usedBytes)} из {formatBytes(visibleQuota.limitBytes)}
          </span>
        ) : null}
      </div>
      {visibleQuota ? (
        <p className="drawer-note">
          {scope === "shared"
            ? `Файлы общей папки видны всем сотрудникам и хранятся ${visibleQuota.retentionDays} дн. Удалить файл может автор или администратор.`
            : `Личные файлы хранятся ${visibleQuota.retentionDays} ${visibleQuota.retentionDays === 1 ? "день" : "дн."} и затем удаляются автоматически.`}
        </p>
      ) : null}
      {loading && visibleFiles.length === 0 ? (
        <p className="empty-state">Загрузка списка файлов…</p>
      ) : visibleFiles.length === 0 ? (
        <p className="empty-state">
          {scope === "shared"
            ? "В общей папке пока нет файлов."
            : "Файлов пока нет. Загрузите файл или скачайте его из удалённого браузера."}
        </p>
      ) : (
        <ul className="file-list">
          {visibleFiles.map((file) => (
            <li key={file.id} className="file-item">
              <div className="file-info">
                <span className="file-name" title={file.name}>
                  {file.name}
                </span>
                <span className="file-meta">
                  {file.scope === "shared"
                    ? `Общий · ${file.ownerDisplayName ?? "сотрудник"}`
                    : file.kind === "download"
                      ? "Из браузера"
                      : "Загружен"}{" "}
                  · {formatBytes(file.size)} ·{" "}
                  {formatDateTime(file.createdAt)}
                </span>
              </div>
              <div className="file-actions">
                <a
                  className="icon-button"
                  href={`/api/files/${encodeURIComponent(file.id)}/content`}
                  aria-label={`Скачать ${file.name}`}
                  title="Скачать"
                  download={file.name}
                >
                  <Icon name="download" size={17} />
                </a>
                {file.scope !== "shared" || isAdmin || file.ownerId === currentUserId ? (
                  <button
                    type="button"
                    className="icon-button danger"
                    aria-label={`Удалить ${file.name}`}
                    title="Удалить"
                    onClick={() => onDelete(file)}
                  >
                    <Icon name="trash" size={17} />
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
