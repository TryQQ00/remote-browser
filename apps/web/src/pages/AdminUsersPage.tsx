import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../AuthContext";
import {
  ApiError,
  apiRequest,
  type AdminCreateUserResponse,
  type AdminResetPasswordResponse,
  type AdminUser,
  type Role,
  type TelegramInviteResponse,
} from "../api";
import { AppHeader } from "../components/AppHeader";
import { Icon } from "../components/Icon";
import { Modal } from "../components/Modal";
import { PageLoading } from "../components/PageLoading";
import { Toast, type ToastMessage } from "../components/Toast";
import { copyTextToClipboard, formatDateTime, formatRelative } from "../utils";

interface CredentialsState {
  title: string;
  login: string;
  password: string;
}

const WORKSPACE_STATUS_LABELS: Record<string, string> = {
  not_configured: "Не настроено",
  ready: "Готово",
  reauth_required: "Требует повторной авторизации",
};

function CredentialsDialog({
  credentials,
  onClose,
}: {
  credentials: CredentialsState;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  const copyPassword = async (): Promise<void> => {
    const ok = await copyTextToClipboard(credentials.password);
    setCopied(ok);
    setCopyFailed(!ok);
  };

  return (
    <Modal
      open
      title={credentials.title}
      onClose={onClose}
      closeOnBackdrop={false}
      footer={
        <button type="button" className="button primary" onClick={onClose}>
          Готово
        </button>
      }
    >
      <p className="modal-lead">
        Временный пароль показывается один раз. Передайте его сотруднику по защищённому каналу.
        При первом входе сотрудник должен будет сменить пароль.
      </p>
      <dl className="credential-details">
        <div>
          <dt>Логин</dt>
          <dd>{credentials.login}</dd>
        </div>
        <div>
          <dt>Временный пароль</dt>
          <dd>
            <code className="password-code">{credentials.password}</code>
          </dd>
        </div>
      </dl>
      <div className="credential-actions">
        <button type="button" className="button secondary" onClick={() => void copyPassword()}>
          <Icon name={copied ? "check" : "copy"} size={16} />
          {copied ? "Скопировано" : "Скопировать пароль"}
        </button>
        {copyFailed ? (
          <span className="field-hint">Браузер не разрешил копирование — выделите пароль вручную.</span>
        ) : null}
      </div>
    </Modal>
  );
}

function InviteDialog({
  invite,
  onClose,
}: {
  invite: TelegramInviteResponse;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<"link" | "code" | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);

  const copyValue = async (kind: "link" | "code", value: string): Promise<void> => {
    const ok = await copyTextToClipboard(value);
    setCopied(ok ? kind : null);
    setCopyFailed(!ok);
  };

  return (
    <Modal
      open
      title="Приглашение в Telegram"
      onClose={onClose}
      closeOnBackdrop={false}
      footer={
        <button type="button" className="button primary" onClick={onClose}>
          Готово
        </button>
      }
    >
      <p className="modal-lead">
        Отправьте сотруднику эту ссылку или код. Приглашение одноразовое и действует до{" "}
        {formatDateTime(invite.expiresAt)}. После привязки разрешите вход через Telegram в карточке
        сотрудника, если он ещё запрещён.
      </p>
      <dl className="credential-details">
        <div>
          <dt>Ссылка для привязки</dt>
          <dd>
            {invite.invitationUrl ? (
              <code className="password-code">{invite.invitationUrl}</code>
            ) : (
              <span className="field-hint">
                Имя Telegram-бота не настроено. Передайте сотруднику код и попросите отправить
                боту команду <code>/start {invite.code}</code>.
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Код приглашения</dt>
          <dd>
            <code className="password-code">{invite.code}</code>
          </dd>
        </div>
      </dl>
      <div className="credential-actions">
        {invite.invitationUrl ? (
          <button
            type="button"
            className="button secondary"
            onClick={() => void copyValue("link", invite.invitationUrl as string)}
          >
            <Icon name={copied === "link" ? "check" : "copy"} size={16} />
            {copied === "link" ? "Ссылка скопирована" : "Скопировать ссылку"}
          </button>
        ) : null}
        <button
          type="button"
          className="button secondary"
          onClick={() => void copyValue("code", invite.code)}
        >
          <Icon name={copied === "code" ? "check" : "copy"} size={16} />
          {copied === "code" ? "Код скопирован" : "Скопировать код"}
        </button>
      </div>
      {copyFailed ? (
        <p className="field-hint">Браузер не разрешил копирование — выделите значение вручную.</p>
      ) : null}
      <p className="auth-note">
        Не пересылайте приглашение третьим лицам: код даёт право привязать Telegram-аккаунт.
      </p>
    </Modal>
  );
}

export function AdminUsersPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastIdRef = useRef(0);
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createUsername, setCreateUsername] = useState("");
  const [createDisplayName, setCreateDisplayName] = useState("");
  const [createRole, setCreateRole] = useState<Role>("employee");
  const [createPassword, setCreatePassword] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [credentials, setCredentials] = useState<CredentialsState | null>(null);
  const [invite, setInvite] = useState<TelegramInviteResponse | null>(null);

  const showToast = useCallback((message: string, tone: "neutral" | "success" | "error" = "neutral"): void => {
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, message, tone });
  }, []);

  const loadUsers = useCallback(async (quiet = false): Promise<void> => {
    if (!quiet) setLoading(true);
    try {
      const data = await apiRequest<{ users: AdminUser[] }>("/api/admin/users");
      setUsers(data.users);
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof ApiError ? error.message : "Не удалось загрузить пользователей");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUsers(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadUsers(true);
      }
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [loadUsers]);

  useEffect(() => {
    if (selectedUserId && !users.some((user) => user.id === selectedUserId)) {
      setSelectedUserId(null);
    }
  }, [users, selectedUserId]);

  const selectedUser = users.find((user) => user.id === selectedUserId) ?? null;
  const selfId = auth.user?.id ?? null;

  const openCreate = (): void => {
    setCreateUsername("");
    setCreateDisplayName("");
    setCreateRole("employee");
    setCreatePassword("");
    setCreateError(null);
    setCreateOpen(true);
  };

  const submitCreate = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const body: { username: string; displayName: string; role: Role; password?: string } = {
        username: createUsername.trim(),
        displayName: createDisplayName.trim(),
        role: createRole,
      };
      if (createPassword) body.password = createPassword;
      const response = await apiRequest<AdminCreateUserResponse>("/api/admin/users", {
        method: "POST",
        body,
      });
      setCreateOpen(false);
      setCredentials({
        title: "Пользователь создан",
        login: response.user.username,
        password: response.temporaryPassword,
      });
      await loadUsers(true);
    } catch (error) {
      setCreateError(error instanceof ApiError ? error.message : "Не удалось создать пользователя");
    } finally {
      setCreating(false);
    }
  };

  const runAction = async (label: string, action: () => Promise<void>): Promise<void> => {
    if (busyAction) return;
    setBusyAction(label);
    try {
      await action();
    } catch (error) {
      showToast(error instanceof ApiError ? error.message : "Действие не выполнено", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const resetPassword = async (user: AdminUser): Promise<void> => {
    if (!window.confirm(`Сбросить пароль пользователю ${user.displayName}? Все его сеансы будут завершены.`)) {
      return;
    }
    await runAction("reset-password", async () => {
      const response = await apiRequest<AdminResetPasswordResponse>(
        `/api/admin/users/${encodeURIComponent(user.id)}/reset-password`,
        { method: "POST", body: {} },
      );
      setSelectedUserId(null);
      setCredentials({
        title: "Пароль сброшен",
        login: response.user.username,
        password: response.temporaryPassword,
      });
      await loadUsers(true);
    });
  };

  const terminateSessions = async (user: AdminUser): Promise<void> => {
    if (!window.confirm(`Завершить все сеансы пользователя ${user.displayName}?`)) return;
    await runAction("terminate", async () => {
      await apiRequest<void>(`/api/admin/users/${encodeURIComponent(user.id)}/terminate`, {
        method: "POST",
      });
      showToast("Сеансы завершены", "success");
      await loadUsers(true);
    });
  };

  const toggleDisabled = async (user: AdminUser): Promise<void> => {
    const disabled = !user.disabled;
    if (
      disabled &&
      !window.confirm(
        `Отключить пользователя ${user.displayName}? Его сеансы будут завершены, рабочее место освобождено.`,
      )
    ) {
      return;
    }
    await runAction("toggle-disabled", async () => {
      await apiRequest<{ user: AdminUser }>(`/api/admin/users/${encodeURIComponent(user.id)}`, {
        method: "PATCH",
        body: { disabled },
      });
      showToast(disabled ? "Пользователь отключён" : "Пользователь включён", "success");
      await loadUsers(true);
    });
  };

  const toggleRole = async (user: AdminUser): Promise<void> => {
    const role: Role = user.role === "admin" ? "employee" : "admin";
    const telegramNotice = user.telegram.loginEnabled && user.telegram.userId
      ? ` Вход через Telegram сохранится для ID ${user.telegram.userId}.`
      : "";
    if (
      !window.confirm(
        (role === "admin"
          ? `Назначить ${user.displayName} администратором?`
          : `Снять права администратора у ${user.displayName}?`) +
          telegramNotice + " Текущие сеансы завершатся, старые ссылки перестанут действовать.",
      )
    ) {
      return;
    }
    await runAction("toggle-role", async () => {
      await apiRequest<{ user: AdminUser }>(`/api/admin/users/${encodeURIComponent(user.id)}`, {
        method: "PATCH",
        body: { role },
      });
      showToast(role === "admin" ? "Права администратора назначены" : "Права администратора сняты", "success");
      setSelectedUserId(null);
      await loadUsers(true);
    });
  };

  const restartWorkspace = async (user: AdminUser): Promise<void> => {
    if (!window.confirm(`Перезапустить браузер пользователя ${user.displayName}? Вкладки будут закрыты.`)) {
      return;
    }
    await runAction("restart-workspace", async () => {
      await apiRequest<void>(`/api/admin/users/${encodeURIComponent(user.id)}/restart-workspace`, {
        method: "POST",
      });
      showToast("Рабочее место перезапускается", "success");
      await loadUsers(true);
    });
  };

  const releaseWorkspace = async (user: AdminUser): Promise<void> => {
    if (
      !window.confirm(
        `Освободить рабочее место пользователя ${user.displayName}? Профиль браузера и входы будут удалены, пользователь будет разлогинен.`,
      )
    ) {
      return;
    }
    await runAction("release-workspace", async () => {
      await apiRequest<void>(`/api/admin/users/${encodeURIComponent(user.id)}/release-workspace`, {
        method: "POST",
      });
      showToast("Рабочее место освобождено", "success");
      setSelectedUserId(null);
      await loadUsers(true);
    });
  };

  const prepareWorkspace = async (user: AdminUser): Promise<void> => {
    await runAction("prepare-workspace", async () => {
      const response = await apiRequest<{ slotId: string; prepareUrl: string; created: boolean }>(
        `/api/admin/users/${encodeURIComponent(user.id)}/prepare-workspace`,
        { method: "POST" },
      );
      showToast(
        response.created ? "Подготовка рабочего места начата" : "Продолжение подготовки",
        "success",
      );
      navigate(response.prepareUrl);
    });
  };

  const finishPreparation = async (user: AdminUser): Promise<void> => {
    if (!user.preparation) return;
    if (
      !window.confirm(
        `Завершить подготовку и передать рабочее место ${user.displayName}? Профиль и входы сохранятся.`,
      )
    ) {
      return;
    }
    await runAction("finish-preparation", async () => {
      await apiRequest(`/api/admin/slots/${encodeURIComponent(user.preparation!.slotId)}/preparation/finish`, {
        method: "POST",
      });
      showToast("Рабочее место передано сотруднику", "success");
      await loadUsers(true);
    });
  };

  const cancelPreparation = async (user: AdminUser): Promise<void> => {
    if (!user.preparation) return;
    if (
      !window.confirm(
        `Отменить подготовку рабочего места ${user.displayName}? Профиль подготовки будет удалён.`,
      )
    ) {
      return;
    }
    await runAction("cancel-preparation", async () => {
      await apiRequest(
        `/api/admin/slots/${encodeURIComponent(user.preparation!.slotId)}/preparation`,
        { method: "DELETE" },
      );
      showToast("Подготовка отменена", "success");
      await loadUsers(true);
    });
  };

  const setWorkspaceStatus = async (
    user: AdminUser,
    status: "ready" | "reauth_required",
  ): Promise<void> => {
    await runAction("workspace-status", async () => {
      await apiRequest(`/api/admin/users/${encodeURIComponent(user.id)}/workspace-status`, {
        method: "PATCH",
        body: { status },
      });
      showToast(
        status === "ready" ? "Рабочее место отмечено готовым" : "Отмечено требование повторной авторизации",
        "success",
      );
      await loadUsers(true);
    });
  };

  const inviteTelegram = async (user: AdminUser): Promise<void> => {
    await runAction("telegram-invite", async () => {
      const response = await apiRequest<TelegramInviteResponse>(
        `/api/admin/users/${encodeURIComponent(user.id)}/telegram/invite`,
        { method: "POST" },
      );
      setInvite(response);
      showToast("Приглашение создано", "success");
      await loadUsers(true);
    });
  };

  const unlinkTelegram = async (user: AdminUser): Promise<void> => {
    if (
      !window.confirm(
        `Отвязать Telegram от пользователя ${user.displayName}? Все сеансы и активные подключения будут завершены.`,
      )
    ) {
      return;
    }
    await runAction("telegram-unlink", async () => {
      await apiRequest<void>(`/api/admin/users/${encodeURIComponent(user.id)}/telegram`, {
        method: "DELETE",
      });
      showToast("Telegram отвязан", "success");
      await loadUsers(true);
    });
  };

  const toggleTelegramLogin = async (user: AdminUser): Promise<void> => {
    const enabled = !user.telegram.loginEnabled;
    if (enabled && user.role === "admin" && !window.confirm(
      `Разрешить вход с правами администратора для ${user.displayName} через Telegram ID ${user.telegram.userId}?`,
    )) return;
    if (
      !enabled &&
      !window.confirm(
        `Запретить вход через Telegram для ${user.displayName}? Все активные сеансы и подключения будут завершены.`,
      )
    ) {
      return;
    }
    await runAction("telegram-login", async () => {
      await apiRequest<{ user: AdminUser }>(`/api/admin/users/${encodeURIComponent(user.id)}`, {
        method: "PATCH",
        body: { telegramLoginEnabled: enabled },
      });
      showToast(
        enabled ? "Вход через Telegram разрешён" : "Вход через Telegram запрещён",
        "success",
      );
      await loadUsers(true);
    });
  };

  const revokeTelegramLinks = async (user: AdminUser): Promise<void> => {
    if (!window.confirm(`Аннулировать непогашенные ссылки и приглашения для ${user.displayName}?`)) {
      return;
    }
    await runAction("telegram-revoke", async () => {
      const result = await apiRequest<{ magicLinks: number; invites: number }>(
        `/api/admin/users/${encodeURIComponent(user.id)}/telegram/revoke-links`,
        { method: "POST" },
      );
      showToast(
        result.magicLinks + result.invites > 0
          ? `Аннулировано ссылок: ${result.magicLinks}, приглашений: ${result.invites}`
          : "Непогашенных ссылок и приглашений нет",
        "success",
      );
      await loadUsers(true);
    });
  };

  const reassignWorkspace = async (user: AdminUser): Promise<void> => {
    if (
      user.workspace &&
      !window.confirm(
        `Переназначить рабочее место пользователя ${user.displayName}? Браузер будет остановлен, профиль и входы в сторонние сайты удалены, текущие сеансы завершены.`,
      )
    ) {
      return;
    }
    await runAction("reassign-workspace", async () => {
      const response = await apiRequest<{ slotId: string; workspaceRecreated: boolean }>(
        `/api/admin/users/${encodeURIComponent(user.id)}/reassign-workspace`,
        { method: "POST" },
      );
      showToast(`Рабочее место назначено: ${response.slotId}`, "success");
      await loadUsers(true);
    });
  };

  return (
    <div className="app-shell">
      <AppHeader />
      <main className="page">
        <div className="page-heading">
          <div>
            <h1>Пользователи</h1>
            <p className="page-sub">Учётные записи, доступы и рабочие пространства сотрудников.</p>
          </div>
          <button type="button" className="button primary" onClick={openCreate}>
            <Icon name="plus" size={16} />
            Создать пользователя
          </button>
        </div>
        {loadError ? (
          <div className="inline-error" role="alert">
            <span>{loadError}</span>
            <button type="button" className="text-button" onClick={() => void loadUsers(false)}>
              Повторить
            </button>
          </div>
        ) : null}
        {loading && users.length === 0 ? (
          <PageLoading />
        ) : (
          <div className="table-panel">
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Сотрудник</th>
                    <th>Роль</th>
                    <th>Статус</th>
                    <th>Рабочее место</th>
                    <th>Telegram</th>
                    <th>Последний вход</th>
                    <th aria-label="Действия" />
                  </tr>
                </thead>
                <tbody>
                  {users.map((user) => (
                    <tr key={user.id}>
                      <td>
                        <span className="user-name">{user.displayName}</span>
                        <span className="user-login">@{user.username}</span>
                      </td>
                      <td>
                        <span className={`badge ${user.role === "admin" ? "accent" : ""}`}>
                          {user.role === "admin" ? "Администратор" : "Сотрудник"}
                        </span>
                      </td>
                      <td>
                        <span className={`status-line ${user.disabled ? "muted" : "ok"}`}>
                          <span className="status-dot" aria-hidden="true" />
                          {user.disabled ? "Отключён" : user.connected ? "Онлайн" : "Активен"}
                        </span>
                      </td>
                      <td>
                        {user.workspace
                          ? user.workspace.slotId
                          : user.preparation
                            ? `Подготовка · ${user.preparation.slotId}`
                            : "—"}
                      </td>
                      <td>
                        {user.telegram.serverConfigured ? (
                          <span className="user-login">Настроен на сервере</span>
                        ) : user.telegram.userId ? (
                          <>
                            <span className="user-name">
                              {user.telegram.username
                                ? `@${user.telegram.username}`
                                : `ID ${user.telegram.userId}`}
                            </span>
                            <span className="user-login">
                              ID {user.telegram.userId}
                              {user.telegram.loginEnabled ? " · вход разрешён" : " · вход запрещён"}
                            </span>
                          </>
                        ) : (
                          <span className="user-login">
                            {user.role === "admin"
                              ? "Только пароль"
                              : user.telegram.pendingInviteExpiresAt
                                ? "Приглашение отправлено"
                                : "Не привязан"}
                          </span>
                        )}
                      </td>
                      <td title={formatDateTime(user.lastLoginAt)}>
                        {formatRelative(user.lastLoginAt)}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => setSelectedUserId(user.id)}
                        >
                          Управление
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>

      <Modal
        open={createOpen}
        title="Новый пользователь"
        onClose={() => setCreateOpen(false)}
        closeOnBackdrop={false}
      >
        <form className="form-stack" onSubmit={(event) => void submitCreate(event)}>
          <div className="field">
            <label htmlFor="create-username">Логин</label>
            <input
              id="create-username"
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              pattern="[A-Za-z0-9][A-Za-z0-9._-]{2,49}"
              title="3–50 латинских букв, цифр, точек, дефисов или подчёркиваний"
              required
              value={createUsername}
              onChange={(event) => setCreateUsername(event.target.value)}
              disabled={creating}
            />
          </div>
          <div className="field">
            <label htmlFor="create-name">Имя</label>
            <input
              id="create-name"
              type="text"
              required
              maxLength={100}
              value={createDisplayName}
              onChange={(event) => setCreateDisplayName(event.target.value)}
              disabled={creating}
            />
          </div>
          <div className="field">
            <label htmlFor="create-role">Роль</label>
            <select
              id="create-role"
              value={createRole}
              onChange={(event) => setCreateRole(event.target.value as Role)}
              disabled={creating}
            >
              <option value="employee">Сотрудник</option>
              <option value="admin">Администратор</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="create-password">Временный пароль</label>
            <input
              id="create-password"
              type="password"
              autoComplete="new-password"
              value={createPassword}
              onChange={(event) => setCreatePassword(event.target.value)}
              disabled={creating}
            />
            <p className="field-hint">
              Оставьте поле пустым, чтобы сервер сгенерировал надёжный пароль. Он будет показан один
              раз после создания.
            </p>
          </div>
          {createError ? (
            <div className="form-error" role="alert">
              {createError}
            </div>
          ) : null}
          <div className="form-actions">
            <button type="button" className="button secondary" onClick={() => setCreateOpen(false)}>
              Отмена
            </button>
            <button type="submit" className="button primary" disabled={creating}>
              {creating ? "Создание…" : "Создать"}
            </button>
          </div>
        </form>
      </Modal>

      {credentials ? (
        <CredentialsDialog credentials={credentials} onClose={() => setCredentials(null)} />
      ) : null}

      <Modal
        open={selectedUser !== null}
        title="Управление пользователем"
        onClose={() => setSelectedUserId(null)}
        variant="drawer"
      >
        {selectedUser ? (
          <>
            <div className="user-summary">
              <div className="user-summary-name">{selectedUser.displayName}</div>
              <div className="user-login">@{selectedUser.username}</div>
              <div className="badge-row">
                <span className={`badge ${selectedUser.role === "admin" ? "accent" : ""}`}>
                  {selectedUser.role === "admin" ? "Администратор" : "Сотрудник"}
                </span>
                <span className={`badge ${selectedUser.disabled ? "danger" : "success"}`}>
                  {selectedUser.disabled ? "Отключён" : "Активен"}
                </span>
                {selectedUser.connected ? <span className="badge success">Онлайн</span> : null}
              </div>
            </div>
            <dl className="details-grid">
              <div>
                <dt>Создан</dt>
                <dd>{formatDateTime(selectedUser.createdAt)}</dd>
              </div>
              <div>
                <dt>Последний вход</dt>
                <dd>{formatDateTime(selectedUser.lastLoginAt)}</dd>
              </div>
              <div>
                <dt>Последняя активность</dt>
                <dd>{formatDateTime(selectedUser.lastActiveAt)}</dd>
              </div>
              <div>
                <dt>Рабочее место</dt>
                <dd>
                  {selectedUser.workspace
                    ? `${selectedUser.workspace.slotId} · ${
                        WORKSPACE_STATUS_LABELS[selectedUser.workspace.lifecycleStatus] ??
                        selectedUser.workspace.lifecycleStatus
                      }`
                    : selectedUser.preparation
                      ? `Подготовка · ${selectedUser.preparation.slotId}`
                      : "Не назначено"}
                </dd>
              </div>
              <div>
                <dt>Активные сессии</dt>
                <dd>{selectedUser.activeSessions}</dd>
              </div>
              <div>
                <dt>Браузер</dt>
                <dd>
                  {selectedUser.connected
                    ? "Онлайн"
                    : selectedUser.workspace
                      ? "Не открыт"
                      : "Не назначен"}
                </dd>
              </div>
              <div>
                <dt>Telegram ID</dt>
                <dd>{selectedUser.telegram.userId ? <code>{selectedUser.telegram.userId}</code> : "—"}</dd>
              </div>
              <div>
                <dt>Telegram username</dt>
                <dd>
                  {selectedUser.telegram.username ? `@${selectedUser.telegram.username}` : "—"}
                </dd>
              </div>
              <div>
                <dt>Привязка Telegram</dt>
                <dd>
                  {selectedUser.telegram.userId
                    ? `Привязан ${formatDateTime(selectedUser.telegram.linkedAt)}`
                    : selectedUser.telegram.pendingInviteExpiresAt
                      ? `Ожидает подтверждения до ${formatDateTime(selectedUser.telegram.pendingInviteExpiresAt)}`
                      : "Не привязана"}
                </dd>
              </div>
              <div>
                <dt>Вход через Telegram</dt>
                <dd>
                  {selectedUser.telegram.serverConfigured
                    ? "Настроен на сервере"
                    : selectedUser.telegram.userId === null
                      ? "Недоступен без привязки"
                      : selectedUser.telegram.loginEnabled
                        ? "Разрешён"
                        : "Запрещён"}
                </dd>
              </div>
            </dl>
            <div className="action-list">
              {selectedUser.id !== selfId ? (
                <button
                  type="button"
                  className="action-row"
                  disabled={busyAction !== null}
                  onClick={() => void resetPassword(selectedUser)}
                >
                  <span>Сбросить пароль</span>
                  <small>Выдать новый временный пароль и завершить все сеансы</small>
                </button>
              ) : (
                <button
                  type="button"
                  className="action-row"
                  onClick={() => {
                    navigate("/change-password");
                  }}
                >
                  <span>Сменить свой пароль</span>
                  <small>Изменить пароль текущей учётной записи</small>
                </button>
              )}
              {selectedUser.id !== selfId ? (
                <button
                  type="button"
                  className="action-row"
                  disabled={busyAction !== null}
                  onClick={() => void terminateSessions(selectedUser)}
                >
                  <span>Завершить сеансы</span>
                  <small>Выйти на всех устройствах пользователя</small>
                </button>
              ) : null}
              {selectedUser.id !== selfId &&
              selectedUser.role !== "admin" &&
              selectedUser.telegram.userId === null ? (
                <button
                  type="button"
                  className="action-row"
                  disabled={busyAction !== null || selectedUser.disabled}
                  onClick={() => void inviteTelegram(selectedUser)}
                >
                  <span>
                    {selectedUser.telegram.pendingInviteExpiresAt
                      ? "Создать новое приглашение"
                      : "Пригласить в Telegram"}
                  </span>
                  <small>
                    {selectedUser.telegram.pendingInviteExpiresAt
                      ? "Предыдущее приглашение будет аннулировано"
                      : "Одноразовая ссылка для привязки Telegram-аккаунта"}
                  </small>
                </button>
              ) : null}
              {selectedUser.id !== selfId &&
              !selectedUser.telegram.serverConfigured &&
              selectedUser.telegram.userId !== null &&
              !selectedUser.disabled ? (
                <button
                  type="button"
                  className={`action-row ${selectedUser.telegram.loginEnabled ? "danger" : ""}`}
                  disabled={busyAction !== null}
                  onClick={() => void toggleTelegramLogin(selectedUser)}
                >
                  <span>
                    {selectedUser.telegram.loginEnabled
                      ? "Запретить вход через Telegram"
                      : "Разрешить вход через Telegram"}
                  </span>
                  <small>
                    {selectedUser.telegram.loginEnabled
                      ? "Завершить все его сеансы и активные подключения"
                      : "Сотрудник сможет получать ссылки в боте"}
                  </small>
                </button>
              ) : null}
              {selectedUser.id !== selfId && selectedUser.telegram.userId !== null ? (
                <button
                  type="button"
                  className="action-row"
                  disabled={busyAction !== null}
                  onClick={() => void unlinkTelegram(selectedUser)}
                >
                  <span>Отвязать Telegram</span>
                  <small>Завершить все сеансы и удалить привязку Telegram</small>
                </button>
              ) : null}
              {selectedUser.id !== selfId ? (
                <button
                  type="button"
                  className="action-row"
                  disabled={busyAction !== null}
                  onClick={() => void revokeTelegramLinks(selectedUser)}
                >
                  <span>Отозвать выданные ссылки</span>
                  <small>Аннулировать непогашенные Magic Link и приглашения</small>
                </button>
              ) : null}
              {selectedUser.id !== selfId ? (
                <button
                  type="button"
                  className="action-row"
                  disabled={busyAction !== null}
                  onClick={() => void toggleRole(selectedUser)}
                >
                  <span>
                    {selectedUser.role === "admin"
                      ? "Снять права администратора"
                      : "Назначить администратором"}
                  </span>
                  <small>Изменение роли завершит текущие сеансы пользователя</small>
                </button>
              ) : null}
              {selectedUser.id !== selfId ? (
                <button
                  type="button"
                  className={`action-row ${selectedUser.disabled ? "" : "danger"}`}
                  disabled={busyAction !== null}
                  onClick={() => void toggleDisabled(selectedUser)}
                >
                  <span>{selectedUser.disabled ? "Включить пользователя" : "Отключить пользователя"}</span>
                  <small>
                    {selectedUser.disabled
                      ? "Снова разрешить вход"
                      : "Завершить сеансы и освободить рабочее место"}
                  </small>
                </button>
              ) : null}
              {selectedUser.id !== selfId &&
              selectedUser.role === "employee" &&
              !selectedUser.disabled &&
              !selectedUser.workspace &&
              !selectedUser.preparation ? (
                <button
                  type="button"
                  className="action-row"
                  disabled={busyAction !== null}
                  onClick={() => void prepareWorkspace(selectedUser)}
                >
                  <span>Подготовить рабочее место</span>
                  <small>
                    Открыть браузер в режиме настройки и вручную войти в сервисы под сотрудника
                  </small>
                </button>
              ) : null}
              {selectedUser.preparation ? (
                <>
                  <button
                    type="button"
                    className="action-row"
                    disabled={busyAction !== null}
                    onClick={() =>
                      navigate(
                        `/admin/prepare/${encodeURIComponent(selectedUser.preparation!.slotId)}`,
                      )
                    }
                  >
                    <span>Продолжить подготовку</span>
                    <small>
                      Слот {selectedUser.preparation.slotId}. Профиль и входы сохраняются
                    </small>
                  </button>
                  {!selectedUser.disabled ? (
                    <button
                      type="button"
                      className="action-row"
                      disabled={busyAction !== null}
                      onClick={() => void finishPreparation(selectedUser)}
                    >
                      <span>Завершить подготовку и передать место</span>
                      <small>Сохранить профиль и назначить слот сотруднику</small>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="action-row danger"
                    disabled={busyAction !== null}
                    onClick={() => void cancelPreparation(selectedUser)}
                  >
                    <span>Отменить подготовку</span>
                    <small>Остановить браузер и удалить профиль подготовки</small>
                  </button>
                </>
              ) : null}
              {selectedUser.workspace && !selectedUser.connected ? (
                <>
                  {selectedUser.workspace.lifecycleStatus !== "reauth_required" ? (
                    <button
                      type="button"
                      className="action-row"
                      disabled={busyAction !== null}
                      onClick={() => void setWorkspaceStatus(selectedUser, "reauth_required")}
                    >
                      <span>Требует повторной авторизации</span>
                      <small>Отметить, что в сторонних сервисах нужно войти заново</small>
                    </button>
                  ) : null}
                  {selectedUser.workspace.lifecycleStatus !== "ready" ? (
                    <button
                      type="button"
                      className="action-row"
                      disabled={busyAction !== null}
                      onClick={() => void setWorkspaceStatus(selectedUser, "ready")}
                    >
                      <span>Отметить рабочее место готовым</span>
                      <small>Профиль настроен и готов к работе сотрудника</small>
                    </button>
                  ) : null}
                </>
              ) : null}
              {selectedUser.id !== selfId &&
              !selectedUser.disabled &&
              !selectedUser.preparation ? (
                <button
                  type="button"
                  className={`action-row ${selectedUser.workspace ? "danger" : ""}`}
                  disabled={busyAction !== null}
                  onClick={() => void reassignWorkspace(selectedUser)}
                >
                  <span>
                    {selectedUser.workspace
                      ? "Переназначить рабочее место"
                      : "Назначить рабочее место"}
                  </span>
                  <small>
                    {selectedUser.workspace
                      ? "Остановить браузер, очистить профиль и назначить слот заново"
                      : "Закрепить свободный браузерный слот"}
                  </small>
                </button>
              ) : null}
              {selectedUser.workspace ? (
                <button
                  type="button"
                  className="action-row"
                  disabled={busyAction !== null}
                  onClick={() => void restartWorkspace(selectedUser)}
                >
                  <span>Перезапустить браузер</span>
                  <small>Вкладки закроются, сохранённые входы останутся</small>
                </button>
              ) : null}
              {selectedUser.workspace && selectedUser.id !== selfId ? (
                <button
                  type="button"
                  className="action-row danger"
                  disabled={busyAction !== null}
                  onClick={() => void releaseWorkspace(selectedUser)}
                >
                  <span>Освободить рабочее место</span>
                  <small>Удалить профиль браузера и завершить сеансы</small>
                </button>
              ) : null}
            </div>
            {busyAction ? <p className="field-hint">Выполняется действие…</p> : null}
          </>
        ) : null}
      </Modal>

      {invite ? <InviteDialog invite={invite} onClose={() => setInvite(null)} /> : null}
      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
