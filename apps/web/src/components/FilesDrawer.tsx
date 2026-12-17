import { useRef } from "react";
import type { FileInfo } from "@rb/protocol";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import { formatBytes, formatDateTime } from "../utils";

interface FilesDrawerProps {
  open: boolean;
  onClose: () => void;
  files: FileInfo[];
  quota: { usedBytes: number; limitBytes: number; retentionDays: number } | null;
  loading: boolean;
  uploading: boolean;
  onUpload: (file: File) => void;
  onDelete: (file: FileInfo) => void;
}

export function FilesDrawer({
  open,
  onClose,
  files,
  quota,
  loading,
  uploading,
  onUpload,
  onDelete,
}: FilesDrawerProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <Modal open={open} title="Файлы" onClose={onClose} variant="drawer">
      <div className="drawer-toolbar">
        <button
          type="button"
          className="button primary"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
        >
          <Icon name="upload" size={16} />
          {uploading ? "Загрузка…" : "Загрузить файл"}
        </button>
        <input
          ref={inputRef}
          type="file"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) onUpload(file);
          }}
        />
        {quota ? (
          <span className="drawer-meta">
            {formatBytes(quota.usedBytes)} из {formatBytes(quota.limitBytes)}
          </span>
        ) : null}
      </div>
      {quota ? (
        <p className="drawer-note">
          Файлы хранятся {quota.retentionDays} {quota.retentionDays === 1 ? "день" : "дн."} и затем
          удаляются автоматически.
        </p>
      ) : null}
      {loading && files.length === 0 ? (
        <p className="empty-state">Загрузка списка файлов…</p>
      ) : files.length === 0 ? (
        <p className="empty-state">
          Файлов пока нет. Загрузите файл или скачайте его из удалённого браузера.
        </p>
      ) : (
        <ul className="file-list">
          {files.map((file) => (
            <li key={file.id} className="file-item">
              <div className="file-info">
                <span className="file-name" title={file.name}>
                  {file.name}
                </span>
                <span className="file-meta">
                  {file.kind === "download" ? "Из браузера" : "Загружен"} · {formatBytes(file.size)} ·{" "}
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
                <button
                  type="button"
                  className="icon-button danger"
                  aria-label={`Удалить ${file.name}`}
                  title="Удалить"
                  onClick={() => onDelete(file)}
                >
                  <Icon name="trash" size={17} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
