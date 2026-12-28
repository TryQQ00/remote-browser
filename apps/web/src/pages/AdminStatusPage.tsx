import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  apiRequest,
  type AdminConnection,
  type AdminStatusResponse,
  type AgentSlotStatus,
} from "../api";
import { AppHeader } from "../components/AppHeader";
import { Icon } from "../components/Icon";
import { PageLoading } from "../components/PageLoading";
import { Toast, type ToastMessage } from "../components/Toast";
import {
  formatBytes,
  formatDateTime,
  formatNumber,
  formatPercent,
  formatRelative,
  formatUptime,
} from "../utils";

function slotState(slot: AgentSlotStatus): { label: string; tone: string } {
  if (slot.workspaceStatus === "occupied") return { label: "Занято", tone: "ok" };
  if (slot.workspaceStatus === "requires_reauth") {
    return { label: "Требует повторной авторизации", tone: "warning" };
  }
  if (slot.assignment?.kind === "preparation") return { label: "Подготовка", tone: "warning" };
  if (slot.workspaceStatus === "ready") return { label: "Готово", tone: "ok" };
  return { label: "Не настроено", tone: "muted" };
}

function agentState(slot: AgentSlotStatus): string {
  if (!slot.reachable) return "агент недоступен";
  if (!slot.running) return "браузер выгружен";
  return slot.idle ? "ожидает клиента" : "браузер запущен";
}

export function AdminStatusPage() {
  const [status, setStatus] = useState<AdminStatusResponse | null>(null);
  const [connections, setConnections] = useState<AdminConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [busyConnectionId, setBusyConnectionId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const toastIdRef = useRef(0);

  const showToast = useCallback(
    (message: string, tone: "neutral" | "success" | "error" = "neutral"): void => {
      toastIdRef.current += 1;
      setToast({ id: toastIdRef.current, message, tone });
    },
    [],
  );

  const loadStatus = useCallback(async (quiet = false): Promise<void> => {
    if (!quiet) setLoading(true);
    try {
      const [nextStatus, nextConnections] = await Promise.all([
        apiRequest<AdminStatusResponse>("/api/admin/status"),
        apiRequest<{ connections: AdminConnection[] }>("/api/admin/connections"),
      ]);
      setStatus(nextStatus);
      setConnections(nextConnections.connections);
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof ApiError ? error.message : "Не удалось получить состояние сервиса");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadStatus(true);
      }
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [loadStatus]);

  const clearErrors = async (): Promise<void> => {
    if (!window.confirm("Очистить список технических ошибок?")) return;
    setClearing(true);
    try {
      await apiRequest<void>("/api/admin/errors", { method: "DELETE" });
      showToast("Список ошибок очищен", "success");
      await loadStatus(true);
    } catch (error) {
      showToast(error instanceof ApiError ? error.message : "Не удалось очистить ошибки", "error");
    } finally {
      setClearing(false);
    }
  };

  const terminateConnection = async (connection: AdminConnection): Promise<void> => {
    if (
      !window.confirm(
        `Завершить подключение ${connection.displayName}? Пользователю потребуется войти снова.`,
      )
    ) {
      return;
    }
    setBusyConnectionId(connection.id);
    try {
      await apiRequest<void>(`/api/admin/connections/${encodeURIComponent(connection.id)}/terminate`, {
        method: "POST",
      });
      showToast("Подключение завершено", "success");
      await loadStatus(true);
    } catch (error) {
      showToast(error instanceof ApiError ? error.message : "Не удалось завершить подключение", "error");
    } finally {
      setBusyConnectionId(null);
    }
  };

  return (
    <div className="app-shell">
      <AppHeader />
      <main className="page">
        <div className="page-heading">
          <div>
            <h1>Состояние</h1>
            <p className="page-sub">
              Ресурсы сервера, процессы браузеров и активные подключения.
              {status ? ` Обновлено ${formatDateTime(status.generatedAt)}.` : ""}
            </p>
          </div>
          <button
            type="button"
            className="button secondary"
            onClick={() => void loadStatus(true)}
            aria-label="Обновить состояние"
          >
            <Icon name="reload" size={16} />
            Обновить
          </button>
        </div>
        {loadError ? (
          <div className="inline-error" role="alert">
            <span>{loadError}</span>
            <button type="button" className="text-button" onClick={() => void loadStatus(false)}>
              Повторить
            </button>
          </div>
        ) : null}

        {!status ? (
          loading ? (
            <PageLoading />
          ) : (
            <p className="empty-state">Данные о состоянии сервиса пока недоступны.</p>
          )
        ) : (
          <>
            <section className="panel" aria-labelledby="server-metrics-title">
              <div className="panel-head">
                <h2 id="server-metrics-title">Сервер</h2>
                <span className="panel-meta">
                  {status.host.cpuCount} vCPU · Node {status.service.node} · версия {status.service.version}
                </span>
              </div>
              <dl className="metrics">
                <div className="metric">
                  <dt>Процессор</dt>
                  <dd>{formatPercent(status.host.cpuPercent, 1)}</dd>
                  <p>
                    Load average:{" "}
                    {status.host.loadAverage.map((value) => value.toFixed(2)).join(" · ")}
                  </p>
                </div>
                <div className="metric">
                  <dt>Память</dt>
                  <dd>{formatPercent(status.host.memoryPercent)}</dd>
                  <p>
                    {formatBytes(status.host.memoryUsedBytes)} из{" "}
                    {formatBytes(status.host.memoryTotalBytes)}
                  </p>
                  <div
                    className="meter"
                    role="img"
                    aria-label={`Занято памяти: ${formatPercent(status.host.memoryPercent)}`}
                  >
                    <span style={{ width: `${Math.min(100, status.host.memoryPercent)}%` }} />
                  </div>
                </div>
                <div className="metric">
                  <dt>Диск</dt>
                  <dd>{formatPercent(status.host.diskPercent)}</dd>
                  <p>
                    {status.host.diskUsedBytes !== null
                      ? `${formatBytes(status.host.diskUsedBytes)} из ${formatBytes(status.host.diskTotalBytes)}`
                      : "Нет данных"}
                  </p>
                  {status.host.diskPercent !== null ? (
                    <div
                      className="meter"
                      role="img"
                      aria-label={`Занято диска: ${formatPercent(status.host.diskPercent)}`}
                    >
                      <span style={{ width: `${Math.min(100, status.host.diskPercent)}%` }} />
                    </div>
                  ) : null}
                </div>
                <div className="metric">
                  <dt>Сервер работает</dt>
                  <dd>{formatUptime(status.host.uptimeSeconds)}</dd>
                  <p>Приложение: {formatUptime(status.service.uptimeSeconds)}</p>
                </div>
                <div className="metric">
                  <dt>Трафик за месяц</dt>
                  <dd>{formatBytes(status.traffic.monthOut + status.traffic.monthIn)}</dd>
                  <p>
                    Исходящий {formatBytes(status.traffic.monthOut)} · входящий{" "}
                    {formatBytes(status.traffic.monthIn)}
                  </p>
                </div>
                <div className="metric">
                  <dt>Пользователи</dt>
                  <dd>
                    {status.service.users.active} / {status.service.users.total}
                  </dd>
                  <p>
                    Активных сеансов: {status.service.connections} · администраторов:{" "}
                    {status.service.users.admins}
                  </p>
                </div>
              </dl>
              <dl className="facts">
                <div>
                  <dt>Рабочие места</dt>
                  <dd>
                    назначено {status.service.slotsAssigned} из{" "}
                    {status.service.slotsConfigured}
                  </dd>
                </div>
                <div>
                  <dt>Лимит подключений</dt>
                  <dd>
                    Подключено {status.service.capacity.active} из {status.service.capacity.limit}.
                    {" "}В резерве {status.service.capacity.reserved}.
                    {" "}{status.service.capacity.available > 0
                      ? `Свободно ${status.service.capacity.available}.`
                      : "Все места временно заняты."}
                  </dd>
                </div>
                <div>
                  <dt>Файлы</dt>
                  <dd>
                    {formatNumber(status.service.files.count)} ·{" "}
                    {formatBytes(status.service.files.totalBytes)}
                  </dd>
                </div>
                <div>
                  <dt>RSS приложения</dt>
                  <dd>{formatBytes(status.host.appRssBytes)}</dd>
                </div>
              </dl>
            </section>

            <section className="panel" aria-labelledby="slots-title">
              <div className="panel-head">
                <h2 id="slots-title">Браузеры</h2>
                <span className="panel-meta">Процессы рабочих мест и потребление ресурсов</span>
              </div>
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Слот</th>
                      <th>Сотрудник</th>
                      <th>Состояние</th>
                      <th>Память</th>
                      <th>CPU</th>
                      <th>Ошибка</th>
                    </tr>
                  </thead>
                  <tbody>
                    {status.slots.map((slot) => {
                      const state = slotState(slot);
                      return (
                        <tr key={slot.id}>
                          <td>
                            <span className="mono">{slot.id}</span>
                            {slot.browserPid ? (
                              <span className="cell-sub">PID {slot.browserPid}</span>
                            ) : null}
                          </td>
                          <td>
                            {slot.assignment ? (
                              <>
                                {slot.assignment.kind === "preparation" ? (
                                  <>
                                    <span className="user-name">
                                      {slot.assignment.preparedFor?.displayName ?? "Подготовка"}
                                    </span>
                                    <span className="user-login">
                                      готовит @{slot.assignment.username}
                                    </span>
                                  </>
                                ) : (
                                  <>
                                    <span className="user-name">{slot.assignment.displayName}</span>
                                    <span className="user-login">@{slot.assignment.username}</span>
                                  </>
                                )}
                              </>
                            ) : (
                              <span className="muted">Свободен</span>
                            )}
                          </td>
                          <td>
                            <span className={`status-line ${state.tone}`}>
                              <span className="status-dot" aria-hidden="true" />
                              {state.label}
                            </span>
                            <span className="cell-sub">{agentState(slot)}</span>
                          </td>
                          <td>
                            {slot.memoryBytes !== null ? formatBytes(slot.memoryBytes) : "—"}
                            {slot.memoryLimitBytes !== null ? (
                              <span className="cell-sub">лимит {formatBytes(slot.memoryLimitBytes)}</span>
                            ) : null}
                          </td>
                          <td>{formatPercent(slot.cpuPercent, 1)}</td>
                          <td className="cell-error">{slot.lastError ?? "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="panel" aria-labelledby="connections-title">
              <div className="panel-head">
                <h2 id="connections-title">Активные подключения</h2>
                <span className="panel-meta">{connections.length} сейчас</span>
              </div>
              {connections.length === 0 ? (
                <p className="empty-state">Сейчас никто не подключён.</p>
              ) : (
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Сотрудник</th>
                        <th>Слот</th>
                        <th>Подключён</th>
                        <th>Последняя активность</th>
                        <th>IP</th>
                        <th>Поток</th>
                        <th aria-label="Действия" />
                      </tr>
                    </thead>
                    <tbody>
                      {connections.map((connection) => (
                        <tr key={connection.id}>
                          <td>
                            <span className="user-name">{connection.displayName}</span>
                            <span className="user-login">@{connection.username}</span>
                          </td>
                          <td className="mono">{connection.slotId}</td>
                          <td>{formatDateTime(connection.connectedAt)}</td>
                          <td title={formatDateTime(connection.lastActivityAt)}>
                            {formatRelative(connection.lastActivityAt)}
                          </td>
                          <td className="mono">{connection.remoteAddress}</td>
                          <td
                            className="mono"
                            title={
                              connection.frameStats
                                ? `принято ${connection.frameStats.received}, отправлено ${connection.frameStats.sent}, заменено ${connection.frameStats.coalesced}, отброшено ${connection.frameStats.dropped}, буфер ${formatBytes(connection.frameStats.bufferedBytes)}`
                                : undefined
                            }
                          >
                            {connection.frameStats
                              ? `${formatNumber(connection.frameStats.sent)} / ${formatNumber(connection.frameStats.coalesced)} / ${formatBytes(connection.frameStats.bufferedBytes)}`
                              : "—"}
                          </td>
                          <td>
                            <button
                              type="button"
                              className={`button small danger-outline ${busyConnectionId === connection.id ? "busy" : ""}`}
                              disabled={busyConnectionId !== null}
                              onClick={() => void terminateConnection(connection)}
                            >
                              {busyConnectionId === connection.id ? "Завершение…" : "Завершить"}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="panel" aria-labelledby="errors-title">
              <div className="panel-head">
                <h2 id="errors-title">Технические ошибки</h2>
                {status.service.errors.length > 0 ? (
                  <button
                    type="button"
                    className="text-button"
                    disabled={clearing}
                    onClick={() => void clearErrors()}
                  >
                    {clearing ? "Очистка…" : "Очистить"}
                  </button>
                ) : null}
              </div>
              {status.service.errors.length === 0 ? (
                <p className="empty-state">Ошибок нет.</p>
              ) : (
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Время</th>
                        <th>Источник</th>
                        <th>Пользователь</th>
                        <th>Сообщение</th>
                      </tr>
                    </thead>
                    <tbody>
                      {status.service.errors.map((error) => (
                        <tr key={error.id}>
                          <td>{formatDateTime(error.created_at)}</td>
                          <td>
                            <span className={`status-line ${error.severity === "error" ? "error" : "warning"}`}>
                              <span className="status-dot" aria-hidden="true" />
                              {error.source}
                            </span>
                            <span className="cell-sub">{error.code}</span>
                          </td>
                          <td>{error.username ? `@${error.username}` : "—"}</td>
                          <td className="cell-error">{error.message}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </main>
      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
