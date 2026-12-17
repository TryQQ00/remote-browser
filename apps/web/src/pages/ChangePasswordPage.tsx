import { useEffect, useId, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../AuthContext";
import { ApiError } from "../api";
import { PageLoading } from "../components/PageLoading";

export function ChangePasswordPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const currentId = useId();
  const nextId = useId();
  const repeatId = useId();
  const hintId = useId();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [repeatPassword, setRepeatPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    document.title = "Смена пароля — Удалённый браузер";
  }, []);

  if (auth.status === "loading") return <PageLoading />;
  if (!auth.user) return <Link to="/login" />;

  const mustChange = auth.user.mustChangePassword;

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) return;
    if (newPassword !== repeatPassword) {
      setError("Пароли не совпадают");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await auth.changePassword(currentPassword, newPassword);
      navigate("/workspace", { replace: true });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Не удалось сменить пароль");
    } finally {
      setSubmitting(false);
    }
  };

  const onLogout = async (): Promise<void> => {
    await auth.logout();
    navigate("/login", { replace: true });
  };

  return (
    <div className="auth-page">
      <main className="auth-panel" aria-labelledby="change-title">
        <div className="auth-brand">Удалённый браузер</div>
        <h1 id="change-title">Смена пароля</h1>
        {mustChange ? (
          <p className="auth-lead">
            Сейчас используется временный пароль. Задайте новый, чтобы продолжить работу.
          </p>
        ) : (
          <p className="auth-lead">Новый пароль должен отличаться от текущего.</p>
        )}
        <form className="form-stack" onSubmit={(event) => void onSubmit(event)}>
          <div className="field">
            <label htmlFor={currentId}>Текущий пароль</label>
            <input
              id={currentId}
              type="password"
              autoComplete="current-password"
              required
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              disabled={submitting}
            />
          </div>
          <div className="field">
            <label htmlFor={nextId}>Новый пароль</label>
            <input
              id={nextId}
              type="password"
              autoComplete="new-password"
              required
              aria-describedby={hintId}
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              disabled={submitting}
            />
            <p id={hintId} className="field-hint">
              Не короче 12 символов; используйте минимум три группы: строчные и заглавные буквы,
              цифры, символы.
            </p>
          </div>
          <div className="field">
            <label htmlFor={repeatId}>Повторите новый пароль</label>
            <input
              id={repeatId}
              type="password"
              autoComplete="new-password"
              required
              value={repeatPassword}
              onChange={(event) => setRepeatPassword(event.target.value)}
              disabled={submitting}
            />
          </div>
          {error ? (
            <div className="form-error" role="alert">
              {error}
            </div>
          ) : null}
          <button type="submit" className="button primary wide" disabled={submitting}>
            {submitting ? "Сохранение…" : "Сменить пароль"}
          </button>
        </form>
        <div className="auth-actions">
          {!mustChange ? (
            <Link to="/workspace" className="text-button">
              Назад к браузеру
            </Link>
          ) : null}
          <button type="button" className="text-button" onClick={() => void onLogout()}>
            Выйти
          </button>
        </div>
      </main>
    </div>
  );
}
