# API и WebSocket-протокол

Базовый URL — `https://<публичный-IP-или-домен>`. Все ответы — JSON, кроме бинарных кадров и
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
{ "user": null, "csrfToken": null, "telegramBotUsername": "my_bot" }
```

Для активной сессии — объект пользователя и CSRF. Это позволяет странице входа не
получать 401 при первой загрузке. `telegramBotUsername` (или `null`) показывает
имя бота в интерфейсе входа и на странице Magic Link.

У Telegram-сессии сотрудника `mustChangePassword` равен `false`: первичная смена
временного пароля относится только к парольному входу. У администратора,
вошедшего по специальной Telegram-ссылке, флаг сохраняется и требует смены
временного пароля. Для парольной сессии флаг остаётся прежним и блокирует доступ
к рабочему месту до смены пароля.

### `POST /api/auth/logout`

Требует сессию и CSRF. Отзывает текущую сессию, возвращает `204`.

### `POST /api/auth/change-password`

```json
{ "currentPassword": "...", "newPassword": "..." }
```

Требует сессию и CSRF. Проверяет текущий пароль, политику и запрет повторного
использования; отзывает остальные сессии. Возвращает `204`. Текущая сессия остаётся.

### `POST /api/auth/magic-link/consume`

Публичное погашение одноразовой ссылки. CSRF-заголовок не требуется: запрос
аутентифицируется самим токеном. Проверяется `Origin` (если он есть), действуют
ограничители частоты Nginx и приложения.

```json
{ "token": "raw-one-time-token-from-URL-fragment" }
```

Успешный ответ:

```json
{
  "user": { "id": "...", "username": "alice", "mustChangePassword": false },
  "csrfToken": "..."
}
```

Токен передаётся только в теле POST; страница `/magic` удаляет его из адресной
строки до подтверждения. При истечении, повторном использовании, отзыве ссылки или
запрете входа возвращается `400 invalid_magic_link` (без раскрытия причины).
Сессия создаётся с обычными cookie, CSRF и сроком `SESSION_TTL_HOURS`.

Если все одновременные подключения заняты, сотрудник получает `503 no_capacity`.
Сервис откатывает погашение. Повторить вход по этой же ссылке можно до истечения
её срока или отзыва. При успешном входе место резервируется на 30 секунд для
подключения к WebSocket. У администратора сохраняется доступ к панели даже
при исчерпании лимита. Поле `openAdminStatus: true` в ответе направляет его
сразу на страницу состояния.

## Telegram-бот

Бот — отдельный сервис с long polling и внутренним API, не доступным через Nginx.
Все его запросы к app идут с заголовком `x-bot-secret` (`BOT_INTERNAL_SECRET`) по
сети `bot-ctl`.

| Метод | Внутренний путь | Назначение |
|---|---|---|
| POST | `/internal/bot/status` | Статус привязки/доступа по `telegramId` |
| POST | `/internal/bot/login-link` | Проверить доступ и выдать новый Magic Link |
| POST | `/internal/bot/admin-login-link` | Выдать Magic Link администратору из `TELEGRAM_ADMIN_ID` |
| POST | `/internal/bot/claim-invite` | Принять одноразовое приглашение `/start <код>` |
| POST | `/internal/bot/sessions/terminate` | Завершить все сеансы сотрудника |

Бот передаёт только числовой Telegram User ID (строкой) и username как справочное
поле. Username не используется для авторизации. `login-link` и
`admin-login-link` возвращают:

```json
{
  "url": "https://<host>/magic#t=<raw-token>",
  "expiresAt": "2026-12-18T10:30:00.000Z",
  "displayName": "Сотрудник",
  "ttlMinutes": 5
}
```

При отказе доступа возвращаются `403`/`404` с кодами
`telegram_login_disabled`, `telegram_access_revoked`, `telegram_not_linked` и
другими. Исходный код приглашения и токен Magic Link в БД не сохраняются — только
их SHA-256-хеши.

В ответе `/internal/bot/status` поля `workspaceAssigned` (назначен постоянный
профиль) и `workspaceAvailable` (можно войти сейчас) независимы. При отсутствии
мест `login-link` возвращает `503 no_capacity`. Выдача ссылки закрепляет профиль,
резерв одновременного подключения начинается при погашении ссылки.

## Рабочее место и WebSocket

### `POST /api/workspace/ws-ticket`

Требует сессию и CSRF. При необходимости закрепляет пользователю слот; если нет
свободного — `503 no_capacity`. Возвращает:

```json
{ "ticket": "opaque-one-time-ticket", "expiresInMs": 30000 }
```

Тикет одноразовый, живёт 30 секунд и привязан к текущей сессии и пользователю.
Тело запроса необязательно. Администратор может передать
`{ "preparationSlotId": "slot-1" }`, чтобы получить тикет на конкретный
`preparation`-workspace, который он создал; тикет остаётся привязанным к этому
workspace и сессии администратора. Для остальных пользователей такой запрос — 403.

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
| 4007 | подготовка слота завершена/отменена |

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
| `visibility` | `hidden` (boolean) | Скрыта ли вкладка локального UI; при `true` агент приостанавливает screencast, не закрывая страницу |
| `ping` | `nonce` | Проверка соединения |

`fileName` для выбора файла заполняет доверенный app, а не UI. UI не может подменить
внутренний workspace token.

### События сервера

| Тип | Поля | Назначение |
|---|---|---|
| `ready` | — | Агент готов, браузер запущен |
| `tabs` | `tabs: [{id,title,url,active}]` | Список вкладок |
| `viewport` | `width`, `height` | Применённый viewport |
| `focusState` | `tabId`, `revision`, `focusId`, `kind`, `editable`, `multiline`, `inputMode?`, `enterKeyHint?`, `sensitive?` | Структурные метаданные элемента в фокусе для мобильной клавиатуры; значения полей и URL не передаются |
| `clipboardResult` | `requestId`, `action`, `ok`, `text` | Результат копирования/вырезания |
| `clipboardPush` | `text` | Страница скопировала текст; UI предлагает положить его в локальный буфер |
| `filechooser` | `chooserId`, `multiple` | Страница запросила файл |
| `pong` | `nonce` | Ответ на ping |
| `error` | `code`, `message` | Ошибка команды/агента |
| `fileAdded` | `file: FileInfo` | App сохранил файл (upload/download); UI обновляет список |

Бинарные сообщения — кадры JPEG. Первый байт — тип кадра (`0x01` — JPEG), далее идут
данные изображения. Бинарные сообщения от UI не принимаются.

Кадры независимы, поэтому при перегрузке применяется latest-frame-wins. Агент хранит
не более одного пропущенного/неотправленного кадра; rate limit применяется к сырому
CDP-кадру до base64-декодирования, поэтому пропущенные кадры не тратят CPU на decode.
Кадр, пропущенный по минимальному интервалу, отправляется как trailing только после
короткой паузы без новых кадров (200 мс); если поток продолжается, следующий кадр после
интервала заменяет его, чтобы не повышать устойчивый FPS на CPU-ограниченном
контейнере. При освобождении сокета
отправляется самый свежий кадр. App-мост применяет latest-frame-wins для сокета
клиента, рассчитывая бюджет из размера кадра и скорости отправки. При скрытии
вкладки, переключении вкладки и закрытии соединения ожидающий кадр отбрасывается.
Управляющие события (клики, клавиши, границы жестов) не объединяются и не теряются;
объединяются только последовательные `mouse`/`touch` move.

Событие `focusState` содержит `sensitive: true` для полей пароля, чтобы UI отключил
автокоррекцию и подсказки; само значение пароля никогда не сериализуется.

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
`FileInfo` теперь включает поле `scope` (`private`/`shared`); у общих файлов также
присутствуют `ownerId` и `ownerDisplayName`.

### `GET /api/files`

Возвращает список файлов текущего пользователя:

```json
{ "files": [ { "id": "...", "name": "report.pdf", "size": 1234, "kind": "upload", "scope": "private", "createdAt": "...", "expiresAt": "..." } ] }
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

### Общая папка

Доступна всем аутентифицированным сотрудникам и администраторам. Чтение и загрузка
разрешены всем, удаление — только автору файла или администратору.

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/shared-files` | Список общих файлов, владелец и квота `SHARED_QUOTA_BYTES` |
| POST | `/api/shared-files` | Загрузить файл (`multipart/form-data`, поле `file`, CSRF) |
| GET | `/api/shared-files/:id/content` | Скачать общий файл (только с сессией) |
| DELETE | `/api/shared-files/:id` | Удалить свой файл или любой файл администратором |

Загрузка подчиняется ограничениям `MAX_UPLOAD_BYTES`, `SHARED_QUOTA_BYTES` и
`SHARED_FILE_RETENTION_DAYS`. Файлы хранятся отдельно от профилей браузеров и от
личных каталогов. При превышении квоты — `413 quota_exceeded`; чужое удаление — `403
file_forbidden`. Общие файлы никогда не отдаются по частному маршруту `/api/files`.

### Внутренние файловые маршруты (не публичные)

- `GET /internal/files/:id/content`
- `POST /internal/files`

Требуют производный для слота `x-internal-secret`, `x-workspace-id` и
`x-workspace-token`; предназначены только для агента. Nginx блокирует `/internal`
снаружи.

## Администрирование

Все маршруты требуют роль `admin`; изменяющие запросы требуют CSRF.

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/admin/users` | Пользователи, роль, статус, слот, `connected` |
| POST | `/api/admin/users` | Создать пользователя; вернуть временный пароль |
| PATCH | `/api/admin/users/:id` | Изменить имя/роль/блокировку, `telegramLoginEnabled` |
| POST | `/api/admin/users/:id/reset-password` | Сбросить пароль и отозвать сессии |
| POST | `/api/admin/users/:id/terminate` | Завершить сеансы пользователя |
| POST | `/api/admin/users/:id/telegram/invite` | Создать одноразовое приглашение |
| DELETE | `/api/admin/users/:id/telegram` | Отвязать Telegram и отозвать сеансы |
| POST | `/api/admin/users/:id/telegram/revoke-links` | Аннулировать Magic Link и приглашения |
| POST | `/api/admin/users/:id/reassign-workspace` | Очистить профиль и назначить слот заново |
| POST | `/api/admin/users/:id/prepare-workspace` | Создать/продолжить подготовку слота для сотрудника |
| GET | `/api/admin/slots/:slotId/preparation` | Информация о подготовке и целевом сотруднике |
| POST | `/api/admin/slots/:slotId/preparation/finish` | Передать подготовленный профиль сотруднику и сохранить вкладки |
| DELETE | `/api/admin/slots/:slotId/preparation` | Отменить подготовку, выгрузить браузер и очистить профиль |
| PATCH | `/api/admin/users/:id/workspace-status` | Установить `ready` или `reauth_required` (кроме занятого слота) |
| GET | `/api/admin/connections` | Активные подключения |
| POST | `/api/admin/connections/:id/terminate` | Завершить подключение |
| POST | `/api/admin/users/:id/restart-workspace` | Перезапустить браузер пользователя |
| POST | `/api/admin/users/:id/release-workspace` | Освободить слот и очистить профиль |
| GET | `/api/admin/errors` | Технические ошибки |
| DELETE | `/api/admin/errors` | Очистить журнал ошибок |
| GET | `/api/admin/audit` | Журнал действий |
| GET | `/api/admin/status` | Слоты, подключения, метрики, состояние |

`GET /api/admin/connections` возвращает для каждого подключения `frameStats`:
`received`, `sent`, `coalesced`, `dropped`, `bytesReceived`, `bytesSent`,
`lastFrameBytes`, `lastSentAt`, `bufferedBytes`. Это счётчики app-моста, а не
сквозная диагностика браузера. В аудит пишутся события `workspace_connected` и
`workspace_disconnected` (слот, причина, код отключения; без токенов и содержимого).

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

`GET /api/admin/users` для каждого пользователя дополнительно отдаёт:

```json
{
  "activeSessions": 2,
  "telegram": {
    "userId": "777000111",
    "username": "employee_tg",
    "linkedAt": "2026-12-18T10:00:00.000Z",
    "loginEnabled": true,
    "pendingInviteExpiresAt": null
  }
}
```

`pendingInviteExpiresAt` заполняется, пока есть действующее непогашенное
приглашение. Ответ на создание приглашения содержит одноразовые `code` и
`invitationUrl`; повторно получить их нельзя — можно только создать новое
приглашение (старое аннулируется). `telegramLoginEnabled=true` допустим только для
привязанного сотрудника и запрещён для администраторов. При запрете
Telegram-входа, отвязке, блокировке или переназначении рабочие места и активные
WebSocket закрываются сервером.

`POST /api/admin/users/:id/telegram/revoke-links` возвращает количество
аннулированных Magic Link и приглашений; активные сессии при этом не закрываются.
`reassign-workspace` освобождает текущий слот, очищает профиль и закрепляет слот
заново (по возможности на другой свободный слот); если слота не было — просто
закрепляет свободный. Подготовка (`prepare-workspace`) разрешена только сотруднику
без назначенного workspace и только свободному слоту; при отсутствии ёмкости — 503.
Завершение подготовки меняет владельца того же workspace-ID, поэтому профиль и
открытые вкладки остаются. Пока слот занят, `workspace-status` возвращает 409.

`GET /api/admin/users` для пользователя отдаёт `workspace.lifecycleStatus` и объект
`preparation` (`slotId`, `preparedById`, `preparedAt`). `GET /api/admin/status`
возвращает `workspaceStatus`: `not_configured`, `ready`, `occupied` или
`requires_reauth`, а также вид назначения и целевого сотрудника подготовки.

## Ограничения и договорённости

- Схемы сообщений описаны в `packages/protocol/src/index.ts` (Zod).
- Агентские команды `init` и `workspaceToken` приходят только от app; UI их не
  отправляет.
- Содержимое страницы, буфер обмена и URL не логируются; см.
  [security.md](security.md).
- Протокол не является публичным API для сторонних интеграций и может меняться при
  обновлении UI и агента одновременно.
