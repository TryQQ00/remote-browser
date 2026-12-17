import { useRef } from "react";
import type { FileInfo } from "@rb/protocol";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import { formatBytes, formatDateTime } from "../utils";

interface FileChooserModalProps {
  chooser: { chooserId: string; multiple: boolean } | null;
  files: FileInfo[];
  loading: boolean;
  uploading: boolean;
  onSelect: (fileId: string | null) => void;
  onUpload: (file: File) => void;
  onCancel: () => void;
}

export function FileChooserModal({
  chooser,
  files,
  loading,
  uploading,
  onSelect,
  onUpload,
  onCancel,
}: FileChooserModalProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <Modal
      open={chooser !== null}
      title="Страница запрашивает файл"
      onClose={onCancel}
      footer={
        <button type="button" className="button secondary" onClick={onCancel}>
          Отмена
        </button>
      }
    >
      <p className="modal-lead">
        Выберите файл, который нужно передать странице. Файл доступен только в вашем рабочем
        пространстве.
      </p>
      {chooser?.multiple ? (
        <p className="field-hint">Сейчас можно выбрать один файл.</p>
      ) : null}
      <div className="drawer-toolbar">
        <button
          type="button"
          className="button secondary"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
        >
          <Icon name="upload" size={16} />
          {uploading ? "Загрузка…" : "Загрузить новый файл"}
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
      </div>
      {loading && files.length === 0 ? (
        <p className="empty-state">Загрузка списка файлов…</p>
      ) : files.length === 0 ? (
        <p className="empty-state">У вас пока нет файлов. Загрузите файл, чтобы выбрать его.</p>
      ) : (
        <ul className="file-choice-list">
          {files.map((file) => (
            <li key={file.id}>
              <button type="button" className="file-choice" onClick={() => onSelect(file.id)}>
                <span className="file-choice-name">{file.name}</span>
                <span className="file-choice-meta">
                  {file.kind === "download" ? "Из браузера" : "Загружен"} · {formatBytes(file.size)} ·{" "}
                  {formatDateTime(file.createdAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
