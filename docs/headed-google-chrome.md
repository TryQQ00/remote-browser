# Графический Google Chrome: вариант интеграции

Экспериментальная ветка `feature/headed-google-chrome` добавляет
альтернативный движок браузера для борьбы с Cloudflare challenge на
`claude.ai`. По умолчанию production-поведение не меняется:
`BROWSER_ENGINE=chromium` использует прежний headless Chromium из Playwright.

## Зачем это нужно

Диагностика на production VPS 24.12.2026 показала, что при одинаковом
исходящем IP и одинаковом Squid:

| Браузер | Режим | Итог Cloudflare |
|---|---|---|
| Google Chrome 159 | headed, обычный запуск + CDP | проходит, получает `cf_clearance`, `/login` |
| Google Chrome 159 | `--headless=new` | 403 `cf-mitigated: challenge` |
| Playwright Chromium 160 | headless | 403 challenge |
| Playwright Chromium 160 | headed через Playwright | challenge |
| Playwright Chromium 160 | headed, ручной запуск + CDP | challenge |

JavaScript, cookies, системное время, TLS и загрузка ресурсов Cloudflare были
в порядке. Решающим оказался runtime: обычный **headed Google Chrome**,
запущенный вне Playwright, прошёл проверку; Chromium из Playwright получал
challenge даже в headed-режиме и с `navigator.webdriver === false`.

Простого `headless: false` в текущем Playwright-запуске недостаточно: в
диагностике Playwright Chromium с headed-режимом и даже с
`navigator.webdriver === false` всё равно получил challenge. Вариант запускает
Google Chrome отдельным, не автоматизированным процессом, а Playwright
подключает к нему только для управления через `connectOverCDP`.

## Как включить

В `.env`:

```dotenv
BROWSER_ENGINE=chrome-headed
```

Остальные браузеры, app, Telegram-бот, админ-панель, Magic Links и
per-slot-секреты не меняются. Для возврата достаточно снова указать
`BROWSER_ENGINE=chromium` (или убрать строку) и пересоздать контейнеры.

Для canary только одного слота глобальный флаг можно оставить прежним, а
переопределить нужный слот:

```dotenv
BROWSER_ENGINE_SLOT_1=chrome-headed
```

После изменения окружения пересоздайте соответствующий контейнер, например
`docker compose up -d --force-recreate browser-1`.

Опционально можно указать путь к бинарнику:

```dotenv
BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome-stable
```

По умолчанию используется `/usr/bin/google-chrome-stable`.

Версия пакета Chrome задаётся отдельно и по умолчанию зафиксирована на
проверенной `159.0.8154.112-1`:

```dotenv
GOOGLE_CHROME_VERSION=159.0.8154.112-1
```

Менять её следует только после повторной проверки Cloudflare на canary.

## Что изменено в ветке

- `deploy/docker/browser-agent.Dockerfile` устанавливает
  `google-chrome-stable` (по умолчанию версия `159.0.8154.112-1`), `fluxbox` и
  `x11-utils`; Chromium Playwright остаётся в образе. Из Playwright-образа
  удалены лишние шрифтовые пакеты (`fonts-noto-color-emoji`, Thai Loma,
  `fonts-unifont`, `fonts-wqy-zenhei`) и добавлен `fonts-dejavu-extra`:
  production-проверка показала, что с полным Playwright-набором шрифтов
  Cloudflare challenge возвращается даже у headed Google Chrome с
  `webdriver=false`.
- `deploy/docker/browser-agent-entrypoint.sh` при
  `BROWSER_ENGINE=chrome-headed` поднимает `Xvfb :99` и `fluxbox`, экспортирует
  `DISPLAY` и затем запускает агент. В обычном режиме Xvfb не стартует.
- `services/browser-agent/src/externalChrome.ts` запускает Chrome с обычными
  флагами (`--no-first-run`, `--no-default-browser-check`,
  `--password-store=basic`, `--disable-dev-shm-usage`, proxy/locale), открывает
  удалённую отладку на loopback и подключается через `connectOverCDP`. Порт
  отладки фиксированный (по умолчанию `9222`): с `--remote-debugging-port=0`
  Chrome 159 выставляет `navigator.webdriver = true` даже на чистом профиле и
  без Playwright-запуска.
- В headed-режиме clipboard-binding и init-script внедряются напрямую через CDP
  (`Runtime.addBinding` и `Page.addScriptToEvaluateOnNewDocument`). Сами
  Playwright-вызовы `context.exposeBinding()` / `context.addInitScript()` в
  Chrome 159 приводят к Cloudflare challenge даже при `webdriver=false`;
  проверено на чистом профиле через production Squid. CDP-binding
  переустанавливается после навигации main-frame: он не сохраняется в новом
  документе.
- При первом запуске headed Chrome агент один раз удаляет из SQLite-базы
  профиля старые Cloudflare-cookies (`cf_clearance`, `__cf_bm`, `cf_chl_*`,
  `_cf*` для `claude.ai`/`cloudflare.com`). Cookies и данные приложения не
  затрагиваются; маркер миграции хранится в профиле и удаляется вместе с ним.
  Это исправляет профили, которые уже получили Cloudflare-cookies от прежнего
  headless Chromium.
- `BrowserManager` получил выбор движка, остановку Chrome при
  `restart`/`release`/`shutdown` и обработку неожиданного завершения процесса.
- `BROWSER_ENGINE` проброшен в compose и `.env.example`.

## Что сохраняется

- **Авторизация и профили.** Chrome использует тот же `PROFILE_DIR` и тот же
  том. Маркер workspace, cookies сторонних сервисов и `Local Storage` остаются
  в профиле. При первом headed-запуске удаляются только старые
  Cloudflare-cookies для Claude/Cloudflare; после успешной проверки Cloudflare
  выдаёт новые.
- **Вкладки.** Агент продолжает хранить `tabSession` и восстанавливать вкладки
  после перезапуска.
- **Telegram-бот, Magic Links, админ-панель.** Изменений на уровне app нет:
  они работают через тот же API и те же agent-WebSocket.
- **Секреты.** Browser-контейнер по-прежнему получает только производные
  per-slot-секреты; master-секреты в окружение не попадают.
- **Сеть.** Chrome-контейнер остаётся без прямого выхода в интернет; трафик
  идёт только через `EGRESS_PROXY`.
- **Изоляция.** Сохраняются `read_only`, `cap_drop: ALL`, `no-new-privileges`,
  seccomp-профиль и запуск под `pwuser`.

## Профиль и rollback

Перед canary нужно сделать резервную копию тома профиля слота. В тесте Chrome
159 открыл профиль, созданный Chromium 160 из Playwright. Постоянные cookies и
`localStorage`, записанные Chromium, были прочитаны Chrome (оба запуска с
`--password-store=basic`). Это хороший знак, но вход в сторонние сервисы нужно
проверить на реальном слоте.

Порядок:

1. Остановить один слот и сохранить его том профиля.
2. Запустить этот слот с `BROWSER_ENGINE_SLOT_1=chrome-headed` (глобальный
   `BROWSER_ENGINE` можно оставить `chromium`).
3. Проверить: вход в Claude, Cloudflare, сохранённые cookies, вкладки,
   скачивание/загрузку, буфер обмена, `restart`/`release`.
4. При проблеме вернуть `BROWSER_ENGINE=chromium` и восстановить том из
   резервной копии.

При откате на Chromium важно не запускать старый Chromium на профиле,
изменённом более новым Chrome: перед откатом восстановите исходный том.

## Ограничения и что проверить перед production

- Версия Chrome зафиксирована на протестированной `159.0.8154.112-1`. После
  обновления Chrome нужно повторить проверку Cloudflare.
- Headed Chrome под Xvfb расходует больше памяти и процессов. Лимиты
  контейнеров в этой ветке не менялись; перед выкаткой на все 5 слотов нужно
  измерить фактическое потребление и при необходимости поднять `mem_limit` и
  `pids_limit`, не превысив 8 GB хоста.
- Во внешнем режиме используются минимальные флаги запуска. В них намеренно нет
  `--disable-background-timer-throttling` и родственных флагов: они меняют
  поведение фоновых вкладок/таймеров. После canary нужно проверить длительные
  вычисления и восстановление вкладок; если флаги понадобятся, их влияние на
  Cloudflare надо проверить отдельно.
- В production-вариант не включён VNC: пользователь по-прежнему видит
  страницу через существующий WebSocket-стрим. Для диагностики VNC поднимался
  только во временном отдельном стеке.
- `BROWSER_EXECUTABLE_PATH` и версия Chrome — точки настройки; не ставьте
  непроверенный произвольный бинарник в production.

## Проверка

```bash
npm run build
npm run typecheck
npm test
BROWSER_ENGINE=chrome-headed bash scripts/testing/run-e2e.sh
```

E2E-стек использует тот же browser-agent-образ; при
`BROWSER_ENGINE=chrome-headed` проверяются app-интеграция, вкладки, ввод,
файлы, перезапуск и сохранение профиля. Буфер обмена и Cloudflare проверяются
отдельным canary на production VPS, потому что локальный исходящий IP может не
выдавать challenge.

На 24.12.2026 в локальной среде прошли:

- `npm run typecheck`, `npm run build`, `npm test`;
- E2E с `BROWSER_ENGINE=chrome-headed`: подготовка слота, наследование профиля и
  вкладок, длительное вычисление, перезапуск браузера с восстановлением вкладок,
  общая папка;
- проверка совместимости профиля: Chromium 160 → Google Chrome 159,
  постоянные cookies и `localStorage` сохранились.

## Результат production canary (24.12.2026)

- Слот 1: миграция удалила 4 старые Cloudflare-cookies; профиль, workspace
  marker и данные приложения сохранены. `navigator.webdriver === false`,
  страница Claude.ai открывается без Cloudflare challenge, рестарт браузера
  проходит без повторного challenge.
- Clipboard-binding и push проверены в production; файлы и общий доступ
  проверены локальным E2E на headed Chrome.
- После успеха `BROWSER_ENGINE_SLOT_1..5=chrome-headed`; все browser-контейнеры
  healthy, админ-панель отвечает HTTP 200, Telegram-бот продолжает polling.
