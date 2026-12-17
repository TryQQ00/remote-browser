import { Modal } from "./Modal";

interface TextDrawerProps {
  open: boolean;
  onClose: () => void;
  text: string;
  onTextChange: (value: string) => void;
  onInsert: () => void;
  onCopySelection: () => void;
  onReadClipboard: () => void;
  copyBusy: boolean;
}

export function TextDrawer({
  open,
  onClose,
  text,
  onTextChange,
  onInsert,
  onCopySelection,
  onReadClipboard,
  copyBusy,
}: TextDrawerProps) {
  return (
    <Modal open={open} title="Текст и буфер" onClose={onClose} variant="drawer">
      <p className="modal-lead">
        Наберите или вставьте текст в поле и перенесите его в удалённую страницу. Этот способ
        удобен для больших фрагментов и текста, скопированного с сайта.
      </p>
      <textarea
        className="text-area"
        value={text}
        onChange={(event) => onTextChange(event.target.value)}
        placeholder="Вставьте или наберите текст…"
        rows={12}
        spellCheck={false}
        aria-label="Текст для удалённой страницы"
      />
      <div className="text-actions">
        <button type="button" className="button primary" onClick={onInsert} disabled={!text}>
          Вставить в страницу
        </button>
        <button
          type="button"
          className="button secondary"
          onClick={onCopySelection}
          disabled={copyBusy}
        >
          {copyBusy ? "Копирование…" : "Скопировать выделенное"}
        </button>
        <button type="button" className="button secondary" onClick={onReadClipboard}>
          Вставить из буфера
        </button>
      </div>
      <p className="field-hint">
        Пока фокус находится на странице, работают Ctrl/Cmd+C, Ctrl/Cmd+V и Ctrl/Cmd+X. Большой
        текст можно вставить через поле выше.
      </p>
    </Modal>
  );
}
