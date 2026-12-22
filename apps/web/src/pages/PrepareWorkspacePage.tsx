import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ApiError, apiRequest } from "../api";
import { WorkspacePage } from "./WorkspacePage";

interface PreparationInfo {
  slotId: string;
  target: { id: string; username: string; displayName: string } | null;
}

export function PrepareWorkspacePage() {
  const { slotId = "" } = useParams<{ slotId: string }>();
  const navigate = useNavigate();
  const [info, setInfo] = useState<PreparationInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!slotId) return;
    let cancelled = false;
    apiRequest<PreparationInfo>(`/api/admin/slots/${encodeURIComponent(slotId)}/preparation`)
      .then((data) => {
        if (!cancelled) setInfo(data);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : "Подготовка не найдена");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [slotId]);

  const finish = useCallback(async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await apiRequest(`/api/admin/slots/${encodeURIComponent(slotId)}/preparation/finish`, {
        method: "POST",
      });
      navigate("/admin/users");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Не удалось завершить подготовку");
    } finally {
      setBusy(false);
    }
  }, [busy, navigate, slotId]);

  const cancel = useCallback(async (): Promise<void> => {
    if (busy) return;
    if (!window.confirm("Отменить подготовку? Профиль подготовки будет удалён.")) return;
    setBusy(true);
    try {
      await apiRequest(`/api/admin/slots/${encodeURIComponent(slotId)}/preparation`, {
        method: "DELETE",
      });
      navigate("/admin/users");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Не удалось отменить подготовку");
    } finally {
      setBusy(false);
    }
  }, [busy, navigate, slotId]);

  if (error && !info) {
    return (
      <div className="app-shell">
        <main className="page">
          <div className="inline-error" role="alert">
            <span>{error}</span>
            <button type="button" className="text-button" onClick={() => navigate("/admin/users")}>
              К пользователям
            </button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <WorkspacePage
      preparationSlotId={slotId}
      preparationBar={
        <div className="preparation-bar" role="status">
          <div>
            <strong>Подготовка рабочего места{info?.target ? ` для ${info.target.displayName}` : ""}</strong>
            <span>
              Слот {slotId}. Войдите в сервисы вручную — извлекать или копировать сессионные токены не
              нужно.
            </span>
            {error ? <span className="form-error">{error}</span> : null}
          </div>
          <div className="preparation-bar-actions">
            <button type="button" className="button secondary" disabled={busy} onClick={() => void cancel()}>
              Отменить
            </button>
            <button type="button" className="button primary" disabled={busy} onClick={() => void finish()}>
              {busy ? "Сохранение…" : "Завершить и передать"}
            </button>
          </div>
        </div>
      }
    />
  );
}
