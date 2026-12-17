# API и WebSocket-протокол

Базовый URL — `https://<домен>`. Все ответы — JSON, кроме бинарных кадров и
скачивания файлов. CORS не включён: UI работает с того же origin.

Ошибки:

```json
{
  "error": {
    "code": "csrf_failed",
    "message": "Неверный CSRF-токен"
  }
}
```

Типичные статусы: `400` — неверные данные, `401` — нет входа, `403` — недостаточно
прав/CSRF/запрещённый Origin, `404` — объект не найден или чужой, `409` — конфликт
(занятый логин, нет свободного слота), `413` — файл слишком велик, `429` — лимит
входа. Сообщения об ошибках могут быть намеренно обобщёнными.

## Аутентификация

После входа сервер ставит cookie сессии (`HttpOnly`, `SameSite=Strict`; в production
— `Secure`, `__Host-rb_session`). В local HTTP-режиме имя cookie другое. Дальше
нужно:

- передавать cookie;
- для изменяющих запросов (POST/PATCH/PUT/DELETE) присылать `X-CSRF-Token`;
- для WebSocket — cookie и заголовок `Origin`.

CSRF-токен возвращается в ответе входа и `/api/auth/me` и хранится UI в памяти.

### `POST /api/auth/login`

```json
{ "username": "alice", "password": "..." }
```

Ответ:

```json
{
  "user": { "id": "...", "username": "alice", "role": "employee", "...": "..." },
  "csrfToken": "..."
}
```

При неправильном пароле/логине — единый `401 invalid_credentials`. Если пользователь
должен сменить временный пароль, нужен переход на смену пароля.

### `GET /api/auth/me`

Доступен без входа и возвращает:

```json
{ "user": null, "csrfToken": null }
```

Для активной сессии — объект пользователя и CSRF. Это позволяет странице входа не
получать 401 при первой загрузке.

### `POST /api/auth/logout`

Требует сессию и CSRF. Отзывает текущую сессию, возвращает `204`.

### `POST /api/auth/change-password`

```json
{ "currentPassword": "...", "newPassword": "..." }
```

Требует сессию и CSRF. Проверяет текущий пароль, политику и запрет повторного
использования; отзывает остальные сессии. Возвращает `204`. Текущая сессия остаётся.

## Рабочее место и WebSocket

### `POST /api/workspace/ws-ticket`

Требует сессию и CSRF. При необходимости закрепляет пользователю слот; если нет
свободного — `503 no_capacity`. Возвращает:

```json
{ "ticket": "opaque-one-time-ticket", "expiresInMs": 30000 }
```

Тикет одноразовый, живёт 30 секунд и привязан к текущей сессии и пользователю.

### `GET /ws`

Требует:

- действующую cookie сессии;
- `Origin`, совпадающий с `PUBLIC_ORIGIN`;
- первое сообщение:

```json
{ "type": "auth", "ticket": "..." }
```

Тикет не передаётся в query string. Далее сервер выдаёт `ready`, `tabs` и кадры.
Новое соединение того же пользователя заменяет старое.

Специальные close-коды:

| Код | Значение |
|---:|---|
| 1008 | неверный/просроченный/чужой тикет, таймаут аутентификации |
| 4001 | подключение заменено новым |
| 4002 | сессия отозвана |
| 4003 | доступ прекращён |
| 4004 | нет прав |
| 4005 | нет свободных мест |
| 4006 | внутренняя ошибка |

### Клиентские сообщения (JSON)

| Тип | Основные поля | Назначение |
|---|---|---|
| `resize` | `width`, `height` | Изменить viewport (320×240 … 1920×1200) |
| `mouse` | `action` (`move/down/up/wheel`), `x`, `y`, `button`, `buttons`, `clickCount`, `deltaX/Y`, `modifiers` | Мышь/колесо |
| `key` | `action` (`down/up`), `key`, `code`, `keyCode`, `text`, `modifiers` | Клавиатура |
| `touch` | `action` (`start/move/end/cancel`), `x`, `y`, `modifiers` | Касание |
| `insertText` | `text` до 2 000 000 символов | Вставка текста без эмуляции клавиш |
| `navigate` | `url` до 4096 символов | Переход по адресу |
| `history` | `action` (`back/forward/reload`) | История |
| `tab.new` | `url?` | Новая вкладка |
| `tab.close` | `tabId` | Закрыть вкладку |
| `tab.switch` | `tabId` | Активировать вкладку |
| `clipboard.copy` / `clipboard.cut` | `requestId` | Запросить выделенный текст |
| `clipboard.paste` | `text`, `mode` (`native`\|`insert`) | Вставить текст |
| `filechooser.select` | `chooserId`, `fileId`, `fileName?` | Выбрать/отменить файл |
| `stream` | `quality` (`low`\|`balanced`\|`high`) | Качество потока |
| `ping` | `nonce` | Проверка соединения |

`fileName` для выбора файла заполняет доверенный app, а не UI. UI не может подменить
внутренний workspace token.

### События сервера

| Тип | Поля | Назначение |
|---|---|---|
| `ready` | — | Агент готов, браузер запущен |
| `tabs` | `tabs: [{id,title,url,active}]` | Список вкладок |
| `viewport` | `width`, `height` | Применённый viewport |
| `clipboardResult` | `requestId`, `action`, `ok`, `text` | Результат копирования/вырезания |
| `clipboardPush` | `text` | Страница скопировала текст; UI предлагает положить его в локальный буфер |
| `filechooser` | `chooserId`, `multiple` | Страница запросила файл |
| `pong` | `nonce` | Ответ на ping |
| `error` | `code`, `message` | Ошибка команды/агента |
| `fileAdded` | `file: FileInfo` | App сохранил файл (upload/download); UI обновляет список |

Бинарные сообщения — кадры JPEG. Первый байт — тип кадра (`0x01` — JPEG), далее идут
данные изображения. Бинарные сообщения от UI не принимаются.

### Потоковый сценарий

```text
UI                         app                       browser-N
 │  POST ws-ticket          │                            │
 │─────────────────────────▶│                            │
 │  ticket                  │                            │
 │◀─────────────────────────│                            │
 │  WS /ws + auth(ticket)   │                            │
 │─────────────────────────▶│  ws + init (secret)        │
 │                          │───────────────────────────▶│
 │                          │     ready/tabs             │
 │  ready/tabs              │◀───────────────────────────│
 │◀─────────────────────────│                            │
 │  resize/stream/navigate  │                            │
 │─────────────────────────▶│───────────────────────────▶│
 │  JPEG frames             │◀───────────────────────────│
 │◀─────────────────────────│                            │
```

## Файлы

Все запросы требуют сессию. Ответы не содержат содержимое файла, кроме `/content`.

### `GET /api/files`

Возвращает список файлов текущего пользователя:

```json
{ "files": [ { "id": "...", "name": "report.pdf", "size": 1234, "kind": "upload", "createdAt": "...", "expiresAt": "..." } ] }
```

### `POST /api/files`

`multipart/form-data`, поле `file`; требуется CSRF. Ограничения:

- один файл до `MAX_UPLOAD_BYTES` (по умолчанию 100 MB);
- общая квота пользователя `USER_QUOTA_BYTES` (по умолчанию 500 MB);
- срок хранения `FILE_RETENTION_DAYS` (по умолчанию 7 дней).

Ответ `201`:

```json
{ "file": { "id": "...", "name": "...", "size": 1234, "kind": "upload", "createdAt": "...", "expiresAt": "..." } }
```

### `GET /api/files/:id/content`

Отдаёт файл только его владельцу; для чужого/несуществующего id — `404`.
`Content-Disposition: attachment`, `Cache-Control: private, no-store`.

### `DELETE /api/files/:id`

Удаляет собственный файл; возвращает `204`.

### Внутренние файловые маршруты (не публичные)

- `GET /internal/files/:id/content`
- `POST /internal/files`

Требуют `x-internal-secret`, `x-workspace-id`, `x-workspace-token`; предназначены
только для агента. Nginx блокирует `/internal` снаружи.

## Администрирование

Все маршруты требуют роль `admin`; изменяющие запросы требуют CSRF.

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/admin/users` | Пользователи, роль, статус, слот, `connected` |
| POST | `/api/admin/users` | Создать пользователя; вернуть временный пароль |
| PATCH | `/api/admin/users/:id` | Изменить имя/роль/блокировку |
| POST | `/api/admin/users/:id/reset-password` | Сбросить пароль и отозвать сессии |
| POST | `/api/admin/users/:id/terminate` | Завершить сеансы пользователя |
| GET | `/api/admin/connections` | Активные подключения |
| POST | `/api/admin/connections/:id/terminate` | Завершить подключение |
| POST | `/api/admin/users/:id/restart-workspace` | Перезапустить браузер пользователя |
| POST | `/api/admin/users/:id/release-workspace` | Освободить слот и очистить профиль |
| GET | `/api/admin/errors` | Технические ошибки |
| DELETE | `/api/admin/errors` | Очистить журнал ошибок |
| GET | `/api/admin/audit` | Журнал действий |
| GET | `/api/admin/status` | Слоты, подключения, метрики, состояние |

Пример создания:

```json
{
  "username": "new.employee",
  "displayName": "Новый сотрудник",
  "role": "employee",
  "password": "необязательный-временный-пароль"
}
```

Если `password` не указан, сервер сгенерирует временный пароль и вернёт его один раз.
При первом входе пользователь обязан сменить пароль.

## Ограничения и договорённости

- Схемы сообщений описаны в `packages/protocol/src/index.ts` (Zod).
- Агентские команды `init` и `workspaceToken` приходят только от app; UI их не
  отправляет.
- Содержимое страницы, буфер обмена и URL не логируются; см.
  [security.md](security.md).
- Протокол не является публичным API для сторонних интеграций и может меняться при
  обновлении UI и агента одновременно.
