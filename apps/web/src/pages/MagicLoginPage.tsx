import { useEffect, useId, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../AuthContext";
import { ApiError } from "../api";
import { PageLoading } from "../components/PageLoading";

function readTokenFromFragment(): string | null {
  const hash = window.location.hash.replace(/^#/, "");
  if (!hash) return null;
  const token = new URLSearchParams(hash).get("t");
  return token && token.length >= 32 && token.length <= 256 ? token : null;
}

export function MagicLoginPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const titleId = useId();
  const [token] = useState<string | null>(() => readTokenFromFragment());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Вход по ссылке — Удалённый браузер";
    // The token is a bearer secret. Keep it in memory only; remove it from the
    // address bar and history before the user confirms the sign-in.
    if (window.location.hash) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }, []);

  if (auth.status === "loading") return <PageLoading />;

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!token || busy) return;
    setBusy(true);
    setError(null);
    try {
      const destination = await auth.loginWithMagicToken(token);
      navigate(destination, { replace: true });
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : "Не удалось войти по ссылке. Получите новую ссылку в Telegram-боте.",
      );
    } finally {
      setBusy(false);
    }
  };

  const botLink = auth.telegramBotUsername ? `https://t.me/${auth.telegramBotUsername}` : null;

  return (
    <div className="auth-page">
      <main className="auth-panel" aria-labelledby={titleId}>
        <div className="auth-brand">Удалённый браузер</div>
        <h1 id={titleId}>{token ? "Вход по ссылке" : "Ссылка недействительна"}</h1>
        {token ? (
          <>
            <p className="auth-lead">
              Это персональная одноразовая ссылка. Нажмите «Войти», чтобы открыть своё рабочее
              пространство.
            </p>
            <form className="form-stack" onSubmit={(event) => void onSubmit(event)}>
              {error ? (
                <div className="form-error" role="alert">
                  {error}
                </div>
              ) : null}
              <button type="submit" className="button primary wide" disabled={busy}>
                {busy ? "Вход…" : "Войти"}
              </button>
            </form>
          </>
        ) : (
          <p className="auth-lead">
            Ссылка устарела или уже использована. Получите новую в Telegram-боте.
          </p>
        )}
        <div className="auth-links">
          {botLink ? (
            <a className="button secondary wide" href={botLink} target="_blank" rel="noreferrer">
              Открыть Telegram-бота
            </a>
          ) : null}
          <Link className="auth-text-link" to="/login">
            Войти по логину и паролю
          </Link>
        </div>
      </main>
    </div>
  );
}
