import { useEffect, useId, useState, type FormEvent } from "react";
import { Navigate } from "react-router-dom";
import { useAuth } from "../AuthContext";
import { ApiError } from "../api";
import { PageLoading } from "../components/PageLoading";

export function LoginPage() {
  const auth = useAuth();
  const usernameId = useId();
  const passwordId = useId();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    document.title = "Вход — Удалённый браузер";
  }, []);

  if (auth.status === "loading") return <PageLoading />;
  if (auth.status === "authenticated" && auth.user) {
    return <Navigate to={auth.user.mustChangePassword ? "/change-password" : "/workspace"} replace />;
  }

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!username.trim() || !password || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await auth.login(username.trim(), password);
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : "Не удалось войти. Попробуйте ещё раз.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-page">
      <main className="auth-panel" aria-labelledby="login-title">
        <div className="auth-brand">Удалённый браузер</div>
        <h1 id="login-title">Вход</h1>
        <p className="auth-lead">Доступ к рабочему браузеру для сотрудников.</p>
        <form className="form-stack" onSubmit={(event) => void onSubmit(event)}>
          <div className="field">
            <label htmlFor={usernameId}>Логин</label>
            <input
              id={usernameId}
              name="username"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              required
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              disabled={submitting}
            />
          </div>
          <div className="field">
            <label htmlFor={passwordId}>Пароль</label>
            <input
              id={passwordId}
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={submitting}
            />
          </div>
          {error ? (
            <div className="form-error" role="alert">
              {error}
            </div>
          ) : null}
          <button type="submit" className="button primary wide" disabled={submitting}>
            {submitting ? "Вход…" : "Войти"}
          </button>
        </form>
        <p className="auth-note">Учётную запись и временный пароль выдаёт администратор.</p>
      </main>
    </div>
  );
}
