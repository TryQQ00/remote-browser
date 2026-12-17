import { useEffect } from "react";
import { Icon } from "./Icon";

export type ToastTone = "neutral" | "success" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastMessage {
  id: number;
  message: string;
  tone?: ToastTone;
  actions?: ToastAction[];
  durationMs?: number;
}

interface ToastProps {
  toast: ToastMessage | null;
  onDismiss: () => void;
}

export function Toast({ toast, onDismiss }: ToastProps) {
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(onDismiss, toast.durationMs ?? 9000);
    return () => window.clearTimeout(timer);
  }, [toast, onDismiss]);

  if (!toast) return null;

  return (
    <div className={`toast ${toast.tone ?? "neutral"}`} role="status" aria-live="polite">
      <span className="toast-message">{toast.message}</span>
      {toast.actions?.map((action) => (
        <button
          key={action.label}
          type="button"
          className="toast-action"
          onClick={() => {
            action.onClick();
          }}
        >
          {action.label}
        </button>
      ))}
      <button type="button" className="toast-close" aria-label="Закрыть уведомление" onClick={onDismiss}>
        <Icon name="close" size={15} />
      </button>
    </div>
  );
}
