# WebRTC для Remote Browser: итоги follow-up и план интеграции

**Статус:** локальное исследование и PoC, 27.12.2026. Ветка
`feature/telegram-magic-links`, HEAD `76affa0` (production-код `5c37233`).
Production-файлы, `docker-compose*.yml`, профили, секреты, VPS и UFW **не
изменялись**; порты на VPS не открывались; коммитов и push нет. Всё запускалось
только в локальном Docker Desktop (`rb-webrtc-poc-*`), ресурсы после прогонов
удалены (см. `webrtc-poc/scripts/cleanup-followup.ps1`).

**Основание:** [`docs/webrtc-poc-notes.md`](webrtc-poc-notes.md) (первичный PoC),
[`webrtc-poc/README.md`](../webrtc-poc/README.md),
[`webrtc-poc/turn/README.md`](../webrtc-poc/turn/README.md). Новые сырые данные
и сводка: [`webrtc-poc/results/turn-followup-summary.md`](../webrtc-poc/results/turn-followup-summary.md)
(+ `turn-followup-summary.json`).

## 1. Короткий итог

Оба блокера, ради которых делался follow-up, **на локальном уровне сняты**:

1. **Захват, выровненный по странице.** В окне Chrome 1600x1000 при
   `Emulation.setDeviceMetricsOverride(1280x800, deviceScaleFactor=1, mobile=false)`
   страница занимает прямоугольник `(4, 87)–(1283, 886)` (1280x800), а не всё
   окно. Добавлен `videocrop left=4 top=87 right=316 bottom=113`; после кропа
   видео содержит только страницу, без вкладок/адресной строки и без desktop.
   Клики через CDP в точки страницы `(320,240)`, `(640,400)`, `(960,400)`,
   `(1200,700)` попадают в те же координаты на декодированном кадре с ошибкой
   **0.5 px**; кроп окна совпадает с `Page.captureScreenshot` (различие только
   в динамических часах: 0.03–0.06 % пикселей). Для viewport 1000x700 правило
   подтверждено отдельно: страница начинается там же, `(4, 87)`, размер равен
   эмулируемому viewport.
2. **TURN relay-only.** Локальный `coturn 4.7.0` с короткоживущими
   HMAC-кредами (`use-auth-secret`) и `ice-transport-policy=relay` на обеих
   сторонах пропустил H.264 и VP8 (1280x800, 15 fps, ~1.3–1.5 Мбит/с):
   выбранная ICE-пара везде **relay → relay (udp)**, не-relay кандидатов не
   было, `policyViolations` пуст, coturn зафиксировал по 2 успешных allocation
   (GStreamer + браузер). Проверены две топологии: общий bridge и **раздельные
   сети отправителя и получателя** (общий только coturn — как в production).
   Просроченные и неверные креды отклоняются (401 / `Cannot complete
   Allocation`).

**Что это не значит.** Production-развёртывание TURN (порты/UFW/TLS/`external-ip`),
реальные страницы/Cloudflare, мобильные клиенты, 5 слотов, 4 vCPU, read-only
rootfs/seccomp и динамический viewport **не проверялись**. Рекомендация:
интеграция только за флагом `WEBRTC_STREAM` (по умолчанию `off`), canary на
**одном** слоте после отдельного согласования сетевого изменения под TURN; о
полноценных 5 слотах говорить только после нагрузочного теста на VPS.

## 2. Блокер 1: захват, выровненный по viewport, и координаты ввода

### 2.1. Методика

- Sender — тот же headed Chrome 159 в Xvfb `:99` + fluxbox, окно 1600x1000,
  X11-захват только XID Chrome (`ximagesrc xid=…`), как в первичном PoC.
- После запуска Chrome применяется та же эмуляция, что в production-агенте:
  `Emulation.setDeviceMetricsOverride(width=1280, height=800,
  deviceScaleFactor=1, mobile=false)`.
- На странице `sender.html?align=1` рисуются:
  - **фидуциальные полосы** по краям viewport (сверху cyan, слева yellow, справа
    lime, снизу orange) — по ним вычисляется прямоугольник страницы в окне;
  - **сетка** 100 px и **магента-точки** в месте каждого CDP-клика
    (`pointerdown`, `clientX/clientY`) — по ним проверяется совпадение
    координат ввода и пикселей кадра.
- `scripts/cdp_control.py` (в контейнере) применяет эмуляцию, кликает через
  `Input.dispatchMouseEvent`, снимает `Page.captureScreenshot` и читает
  `innerWidth/Height`, `Page.getLayoutMetrics`, `Browser.getWindowForTarget`.
- `scripts/alignment-probe.sh` снимает root и окно Chrome через `ximagesrc`,
  затем `scripts/analyze_alignment.py` (Pillow/numpy) находит прямоугольник
  страницы, центроиды точек и сравнивает кроп окна со скриншотом CDP.
- `scripts/analyze_snapshot_alignment.py` проверяет уже **полученный по
  WebRTC** кадр (`<video>` → PNG): полосы на краях, точки в ожидаемых
  координатах, валидность точки сэмплирования маркера задержки (15 %, 35 %).

### 2.2. Измеренная геометрия

| Окно Chrome | Emulation | `innerWidth x innerHeight` | Прямоугольник страницы в окне | Crop (l,t,r,b) | Ошибка кликов (макс.) |
|---|---|---|---|---|---|
| 1600x1000 | нет (natural) | 1592x909 | (4,87)–(1595,995) | — | — |
| 1600x1000 | 1280x800 | 1280x800 | (4,87)–(1283,886) | 4, 87, 316, 113 | 0.50 px |
| 1600x1000 | 1000x700 | 1000x700 | (4,87)–(1003,786) | 4, 87, 596, 213 | 0.50 px |
| 1288x891 | 1280x800 | 1280x800 | (4,87)–(1283,886) | 4, 87, 4, 4 | 0.50 px |

Наблюдения:

- В окне 1600x1000 страница начинается в `(4, 87)`: 87 px сверху — вкладки и
  адресная строка Chrome, по 4 px — поля слева/справа/снизу.
- При эмуляции размер страницы равен эмулируемому viewport, а её левый верхний
  угол остаётся `(4, 87)` (проверено для 1280x800 и 1000x700). Формула кропа
  для окна `W x H` и viewport `w x h` (пока `w <= 1592`, `h <= 909`):
  `left=4, top=87, right=W-4-w, bottom=H-87-4-h`.
- **Важно:** `Emulation.setDeviceMetricsOverride` привязан к CDP-сессии.
  Закрытие сессии сбрасывает override: страница возвращается к 1592x909.
  В production агент держит Playwright `CDPSession` на вкладку
  (`services/browser-agent/src/browserManager.ts`: `attachPageInternal` →
  `newCDPSession`, `applyViewportToTabInternal` → `setDeviceMetricsOverride`,
  повторное применение при attach/activate/resize). В PoC для этого запущен
  долгоживущий helper-сеанс (`cdp_control.py --hold-seconds -1`). Если сессия
  агента оборвётся/пересоздастся без повторного применения viewport, кроп
  1280x800 станет неверным — это нужно проверять/восстанавливать до старта
  WebRTC.
- **Окно 1288x891** (страница + UI Chrome) даёт natural viewport 1280x800 и
  кроп всего `4,87,4,4`. Это устойчивее к потере эмуляции, но требует менять
  `--window-size` в `externalChrome` (production-флаг; в этом follow-up **не
  менялся**). Решение — отдельно, для canary можно оставить 1600x1000 и кроп
  4,87,316,113.
- Viewport больше natural-области (шире 1592 или выше 909, например 1920x1200)
  **не проверялся**. UI может присылать `resize` до 1920x1200 — см. 2.4.

### 2.3. Выравнивание координат и качество кадра

- В статичном прогоне (1600x1000, 1280x800) кроп окна против
  `Page.captureScreenshot`: `meanAbsDiff=0.029`, 0.028 % пикселей с разницей
  > 30 (остаток — тикающие часы/текст); для 1288x891 — `0.055` / 0.051 %;
  для 1000x700 — `0.085` / 0.063 %. Прямоугольник страницы стабилен до и после
  кликов.
- В четырёх WebRTC-прогонах (H.264/VP8 × общий bridge/раздельные сети) кадр
  1280x800, снятый из `<video>`, содержит фидуциальные полосы на всех краях
  (покрытие 0.99–1.0), **не содержит** UI Chrome/desktop, а 4 магента-точки
  лежат в `(320,240)`, `(640,400)`, `(960,400)`, `(1200,700)` с максимальной
  ошибкой **0.52–0.53 px** (`snapshot-alignment-*.json`). Точка сэмплирования
  маркера (192, 280) остаётся в красной/синей панели — измерение задержки
  работает.
- Ограничение методики: проверялся **mouse** через
  `Input.dispatchMouseEvent`; touch (`Input.dispatchTouchEvent`) и ввод в
  реальных полях/на реальных страницах не проверялись. Координаты CDP и
  `clientX/clientY` совпадают в CSS-пикселях, поэтому перенос на touch должен
  быть прямым, но это нужно подтвердить в canary.

### 2.4. Что это значит для интеграции

1. **Кроп должен вычисляться агентом, а не быть константой навсегда.** Для
   production-окна 1600x1000 и зафиксированного viewport 1280x800 это
   `(4, 87, 316, 113)`. Агент должен знать/проверять: XID окна, его геометрию
   (1600x1000), активный viewport (1280x800) и что CDP-сессия с эмуляцией
   жива. При неопределённости — **не запускать WebRTC** и остаться на JPEG.
2. **Динамический `resize` — важный нерешённый вопрос.** В
   `apps/web/src/pages/WorkspacePage.tsx` (`scheduleResize`) UI отправляет
   `{type:"resize", width, height}` по размеру viewport-элемента (320–1920 ×
   240–1200), а агент меняет `Emulation.setDeviceMetricsOverride`. PoC
   проверяет только статический 1280x800. При изменении viewport:
   - размер страницы и кроп меняются (формула выше), а также размер видео;
   - если viewport больше natural-области окна, XID-захват его не покроет;
   - на мобильном soft keyboard (`mobileKeyboard.ts`) viewport тоже меняется.
   Варианты для canary: (а) на время WebRTC **фиксировать** viewport 1280x800
   (не применять `resize`/игнорировать, видео масштабируется CSS; ввод уже
   привязан к viewport агента — проверить, что UI шлёт координаты относительно
   него); (б) перезапускать sidecar/пересобирать SDP при resize (дорого,
   задержка, новый ICE); (в) при resize откатываться на JPEG. Для одного слота
   проще (в) или (а); это обязательный пункт canary-чеклиста.
3. **Native popups/меню.** Захват XID видит только окно Chrome: отдельные
   X-окна (меню Chrome, `alert/confirm/prompt`, `<select>`-попапы, нативные
   диалоги) в кадр не попадут. File chooser уже перехватывается агентом через
   CDP. В этом follow-up поведение попапов **не проверялось**; в canary нужно
   проверить реальные страницы/меню и решить: не использовать нативные попапы,
   либо показывать fallback/уведомление, либо считать это ограничением.
   Текущий CDP-стрим тоже не показывает browser UI, но page-level элементы
   могут отличаться от X-попапов.
4. **Изоляция.** Захват только XID Chrome; desktop/`xlogo`/fluxbox не попадают
   (см. `capture-root*.png` vs `win-*.png`/`capture-window.png`). Root-захват
   запрещён; XID ищется по PID/`_NET_WM_PID`/заголовку и проверяется по
   видимости/геометрии; при сомнении — ошибка и JPEG-fallback.
5. **Изменения в PoC (не production):** `videocrop` в `webrtc_sender.py`
   (`crop` в `start`), `POC_CROP`, `POC_WINDOW_SIZE`,
   `POC_EMULATE_VIEWPORT`, `POC_START_PAGE`; `sender.html` режим `align=1`;
   новые `scripts/cdp_control.py`, `alignment-probe.sh`,
   `analyze_alignment.py`, `analyze_snapshot_alignment.py`; в `receiver.html`
   добавлены счётчики типов кандидатов/`policyViolations` и редактирование
   TURN-кредов в логах.

## 3. Блокер 2: TURN relay-only

### 3.1. Стенд

- `coturn/coturn:4.7.0`, конфиг
  [`webrtc-poc/turn/turnserver.local-hmac.conf`](../webrtc-poc/turn/turnserver.local-hmac.conf):
  `use-auth-secret`, `static-auth-secret` (локальный), `realm=rb-webrtc-poc`,
  UDP 3478, relay-порты 49160–49200, `no-cli`, `no-multicast-peers`,
  `no-tls`/`no-dtls`, `verbose`. Приватные peer-адреса локально разрешены
  (см. 3.5).
- Креды: `scripts/turn_creds.py`:
  `username="<unix-expiry>:<user>"`,
  `credential=base64(HMAC-SHA1(secret, username))` — та же формула, что должна
  быть в app. TTL 600–1200 с; логин/пароль в результаты не пишутся.
- Отправитель: GStreamer `webrtcbin` с `ice-transport-policy=relay` и
  `add-turn-server`; получатель: headless Chrome 159 с
  `iceTransportPolicy:"relay"` и `iceServers` из `authOk`.
- Топологии:
  - **shared** — sender и receiver в одной сети `rb-webrtc-poc-turn` вместе с
    coturn; host-кандидаты физически достижимы, но ICE relay-only их не
    использует;
  - **isolated** — sender в `rb-webrtc-poc-turn`, receiver в
    `rb-webrtc-poc-viewer`; coturn — единственный контейнер в обеих сетях;
    сигналинг идёт через опубликованный на хосте порт (`host.docker.internal:18080`),
    медиа — только через coturn. См. `results/topology-*-turn-isolated.txt`.
  - в isolated для локального эмуляция «одного публичного IP TURN» sidecar и
    viewer ходят на разные интерфейсы coturn (`POC_SIDECAR_TURN_URLS` и
    `POC_TURN_URLS`); в production оба используют одно публичное имя TURN.

### 3.2. Проверка аутентификации TURN

`results/turn-auth-negative-tests.log`:

- валидные короткоживущие HMAC-креды: `turnutils_uclient -y` (client-to-client)
  — relay работает, 0 потерянных пакетов;
- просроченные креды (`expires-at=1000`): `ERROR: Cannot complete Allocation`,
  coturn: `Cannot find credentials of user <1000:poc>`, `401 Unauthorized`;
- валидный username + неверный base64-credential: `Cannot complete Allocation`,
  coturn `401 Unauthorized`.

### 3.3. Результаты relay-only E2E

Полная таблица — в
[`turn-followup-summary.md`](../webrtc-poc/results/turn-followup-summary.md);
ключевое (локальный i5-12400F, **не VPS**):

| Метрика | shared H.264 | shared VP8 | isolated H.264 | isolated VP8 |
|---|---:|---:|---:|---:|
| ICE selected pair | relay→relay (udp) | relay→relay (udp) | relay→relay (udp) | relay→relay (udp) |
| Кандидаты receiver (local/remote) | relay / relay | relay / relay | relay / relay | relay / relay |
| Policy violations | 0 | 0 | 0 | 0 |
| Кадров декодировано / потеряно | 175 / 0 | 176 / 0 | 176 / 0 | 172 / 0 |
| Средний fps / битрейт | 14.98 / 1494.8 кбит/с | 14.95 / 1368.1 кбит/с | 14.98 / 1490.3 кбит/с | 14.91 / 1300.1 кбит/с |
| Первый кадр (от старта receiver) | 1207 мс | 1256 мс | 1221 мс | 1428 мс |
| Маркерная задержка p50 / p95, мс | 165.5 / 1032.5 | 149 / 836 | 117 / 253 | 132.5 / 685.5 |
| Маркерная задержка min / max, мс | 115.5 / 1032.5 | 100 / 836 | 82 / 253 | 100.5 / 685.5 |
| Jitter buffer avg / decode Chrome | 1.2 мс / 1.06 мс | 7.7 мс / 2.58 мс | 2.6 мс / 1.00 мс | 5.5 мс / 2.53 мс |
| Sender container CPU avg/max | 0.662 / 0.893 | 0.859 / 1.613 | 0.656 / 0.968 | 0.849 / 1.391 |
| GStreamer sidecar CPU avg/max | 0.111 / 0.209 | 0.196 / 0.409 | 0.127 / 0.239 | 0.210 / 0.509 |
| Chrome sender CPU avg | 0.430 | 0.492 | 0.428 | 0.489 |
| Sender container memory peak | 411.2 MiB | 442.0 MiB | 401.5 MiB | 446.6 MiB |
| TURN CPU avg | 0.0676 ядра | 0.0697 ядра | 0.0760 ядра | 0.0751 ядра |
| TURN memory avg / max | 17.6 / 18.7 MiB | 17.8 / 19.0 MiB | 13.6 / 15.4 MiB | 17.6 / 18.7 MiB |
| TURN eth0 RX / TX (avg за окно ~16 с) | 1.176 / 1.175 Мбит/с | 1.036 / 1.035 Мбит/с | 1.176 / 1.176 Мбит/с | 0.997 / 0.996 Мбит/с |
| Snapshot: page-only / клики | да / да (0.53 px) | да / да (0.52 px) | да / да (0.51 px) | да / да (0.56 px) |
| coturn: ALLOCATE success / 401 / permission / bind | 2 / 2 / 2 / 2 | 2 / 2 / 2 / 2 | 2 / 2 / 2 / 2 | 2 / 2 / 2 / 2 |

Примечания:

- 2 успешных `ALLOCATE` — это GStreamer и браузер; 2 `401` — штатный
  nonce-challenge coturn перед проверкой long-term credential, клиенты
  повторяют запрос с HMAC-кредом и получают success.
- `policyViolations` пуст, типы кандидатов только `relay` — host/srflx не
  собирались и не передавались. `selectedCandidatePair` берётся из
  `getStats()` (`transport.selectedCandidatePairId`).
- Задержка: в этих прогонах TURN добавляет локальный хоп с RTT ~1 мс; p50
  H.264 117–166 мс, VP8 132–149 мс — в пределах шума/разброса первичных
  direct-прогонов (p50 133/150 мс). p95 сильно зависит от первого
  перехода/keyframe и планировщика Docker Desktop (в разных прогонах
  118–1083 мс); min–max показаны отдельно. Реальная сеть/TURN/TLS/мобильный
  клиент добавят задержку — её нужно мерить в canary.
- TURN eth0 RX/TX — это одна и та же медиа-полоса в двух направлениях
  (sender→TURN и TURN→receiver). Окно сэмплера (~16 с) включает 2–3 с старта,
  поэтому средние чуть ниже битрейта; во время активного стрима это примерно
  `2 × 1.5 = 3 Мбит/с` суммарно на поток. Для 5 слотов ориентир — **~15
  Мбит/с** RX+TX на TURN-хосте (плюс служебный трафик).
- Receiver (headless Chrome) в тестовом контейнере показывает ~20–25 Мбит/с RX
  из-за собственных фоновых запросов Chrome к Google (проверено `ss`), а не
  из-за медиа; для полосы медиа используйте битрейт из отчёта и счётчики
  coturn. CPU/память receiver — цена тестового headless-клиента, не телефона.
- В `sender` окно сэмплера (`Duration+4` с) включает старт/простой; sidecar
  0.11 ядра (H.264) / 0.20 (VP8) при кропе — ниже первичных 0.19/0.26 (там
  захватывалось всё окно 1600x1000 и масштабировалось). Для оценки на Xeon
  консервативно брать диапазон 0.19–0.35 ядра/слот.

### 3.4. Найденные проблемы и исправления

1. **Формат TURN URI у GStreamer.** Браузерный URL
   `turn:host:port?transport=udp` (RFC 7065, без `//`) нельзя напрямую
   передавать в `webrtcbin`: нужен `turn(s)://user:pass@host:port?...`, причём
   `:` в username (`expiry:user`) и `=`/`+`/`/` в base64-credential должны быть
   percent-escaped (GStreamer их декодирует). Ошибка в старом
   `sidecar_turn_urls` (разбор URL без `//`) давала
   `webrtcnice nice.c:438: Turn server has no host` и отсутствие relay-кандидата;
   исправлено, покрыто тестами. В production агент/app должны собирать URI
   именно так (или передавать username/password отдельно).
2. **coturn привязывает listener'ы к интерфейсам при старте.** Если подключить
   вторую сеть к уже запущенному контейнеру через `docker network connect`,
   coturn **не** начинает слушать новый IP: первый isolated-прогон не получил
   браузерный allocation (`recv: Connection refused` на новом IP). Нужно
   создавать контейнер со всеми сетями до старта (`docker create` + `network
   connect` + `start`, либо `networks:` в compose) или перезапускать coturn
   после подключения. Harness теперь так и делает; compose с `networks:` тоже
   корректен.
3. **Некорректные опции coturn 4.7.0.** `no-loopback-peers`, `no-tlsv1`,
   `no-tlsv1_1` отсутствуют в 4.7.0 (loopback-peers запрещены по умолчанию;
   есть только `allow-loopback-peers` и `no-tlsv1_2`). Они дают
   `WARNING: Bad configuration format` и игнорируются. Локальный и
   production-примеры конфигов исправлены; решение о `no-tlsv1_2` (минимум
   TLS 1.3/DTLS 1.2) принимать после проверки матрицы клиентов.
4. **Приватные peer-адреса в локальном relay-to-relay.** При relay с обеих
   сторон каждый клиент общается только со своим TURN control-адресом, а relay
   candidates в SDP — это relay-адреса самого coturn. Локально это 172.x
   адреса, поэтому local-конфиг вынужден разрешать приватных peer'ов. В
   production coturn анонсирует публичный `external-ip`, и peer'ами становятся
   публичные relay-адреса; `denied-peer-ip` для RFC1918/metadata можно
   сохранять. Это **нужно проверить на VPS** до включения (relay-to-relay к
   своему публичному IP не должен блокироваться).
5. **TURN-креды в логах PoC.** Изначально `receiver.html` писал полный
   `RTCPeerConnection` config (включая credential) в `report.logs`. Исправлено:
   username/credential редактируются (`[redacted]`), перепрогоны сделаны после
   исправления. В production нельзя логировать SDP, ICE и TURN-креды; coturn
   на своей стороне всё равно видит username.
6. **libnice TURN refresh при остановке.** При остановке sidecar в логе
   `We still have alive TURN refreshes`; allocation освобождается по TTL.
   Нужно останавливать sidecar при disconnect и следить за allocations/квотами.
7. **TURN URL для isolated-топологии.** Для локального теста sidecar и viewer
   используют разные IP coturn; добавлен `POC_SIDECAR_TURN_URLS`. В production
   — одно публичное имя для обоих.

### 3.5. Требования к production TURN (не применены)

- **Сеть/порты:** `turn` в compose на сетях `public` + `media-1..media-5`
  (все — до старта); вход: 3478/udp (и 3478/tcp), 5349/tcp для TLS (или
  отдельно продуманный 443), relay-диапазон 49160–49200/udp; публикация на
  хосте и UFW — отдельное согласованное изменение. `external-ip=<публичный IP>`.
- **Аутентификация:** `use-auth-secret` + длинный `static-auth-secret` только в
  app/coturn; app выдаёт креды с TTL 10–15 мин, привязанные к
  пользователю/сессии/слоту; секрет не попадает в browser-контейнер/UI;
  отзыв/истечение; проверка неверных/просроченных кредов (локально проверено).
- **Relay-only:** sidecar `ice-transport-policy=relay` + `turn-server`;
  viewer `iceTransportPolicy:"relay"`; на стороне app/agent отбрасывать
  non-relay кандидатов (защита от mDNS/утечек). Не давать клиенту выбирать
  произвольные ICE-серверы.
- **Безопасность:** `denied-peer-ip` для RFC1918/link-local/metadata,
  `no-multicast-peers`, `no-cli`, loopback запрещён по умолчанию; квоты
  (`max-bps`, `user-quota`, `total-quota`) под 5 слотов и ~2× трафик; TLS с
  автопродлением сертификатов; мониторинг allocations/трафика/401; логи без
  содержимого; обновление coturn.
- **Проверка на VPS до canary:** `turnutils_uclient` с внешней машины
  (валидные/просроченные/неверные креды), relay-to-relay с `denied-peer-ip`,
  замер трафика/CPU, проверка, что TURN-порты не конфликтуют с Nginx/443 и
  что UFW закрывает лишнее.
- **Ограничения:** TURN/TLS и реальный CGNAT не проверялись; для canary
  решить, обязателен ли TLS/5349 или стартуем на UDP с fallback на JPEG.

## 4. Остаточные блокеры и риски

**P0 (без этого canary/интеграция невозможны):**

1. **Production TURN не развёрнут:** нет сервиса, портов/UFW, `external-ip`,
   TLS/сертификатов, квот; `denied-peer-ip` на реальном relay-to-relay не
   проверен. Это отдельное сетевое изменение и security review.
2. **Динамический viewport/resize и мобильная клавиатура:** UI шлёт `resize`
   по размеру области; PoC проверяет только фиксированный 1280x800 (и
   1000x700). Нужно зафиксировать viewport на время WebRTC, либо
   пересобирать поток при resize, либо откатываться на JPEG. Viewport больше
   natural-области окна (1920x1200) не проверялся.
3. **CPU/4 vCPU:** sidecar 0.11–0.21 ядра на i5 (max до 0.51 у VP8), контейнер
   целиком 0.66–0.86 ядра в среднем (включая старт/простой), TURN +0.07 ядра;
   на Xeon E5-2690 v4 (≈1.7× медленнее) и при текущей нагрузке 5 Chrome/JPEG
   (load ~12.6) **5 одновременных WebRTC-потоков не помещаются**. Canary — 1
   слот; 2–3 слота — только после замера; 5 — вероятно, 8 vCPU или снижение
   fps/разрешения/битрейта.
4. **Реальные страницы/Cloudflare/мобильные клиенты:** не проверялись;
   iOS Safari/Android Chrome, autoplay, TURN/TLS, CGNAT, decode/battery,
   нативные попапы/меню, мягкая клавиатура — в canary.

**P1:**

5. **Протокол/UI/агент не реализованы:** `webrtc.*` сообщения, выдача TURN-кред
   app, жизненный цикл sidecar, UI-переключение JPEG↔WebRTC, fallback,
   индикатор режима, проверка владельца/одного viewer'а, лимиты SDP/ICE.
   В этом follow-up production-код не менялся.
6. **Образ/эксплуатация:** +~300 МБ (GStreamer/Python/x11-утилиты), x264 GPL
   vs OpenH264, `webrtcsink` отсутствует, read-only rootfs/seccomp/`cap_drop`
   с GStreamer/Python не проверялись; `--no-sandbox` только в PoC; GStreamer
   registry/cache в `$HOME`.
7. **Надёжность:** длительные сессии, утечки, реконнекты/ICE restart, рестарт
   Chrome/агента (XID меняется), зависшие allocations, несколько viewer'ов на
   слот (не поддерживать), переключение вкладок (XID окна не меняется, но
   viewport/фокус — проверить), input во время реконнекта.
8. **Безопасность:** TURN как SSRF/DoS-прокси, XID/root-capture (только XID),
   SDP/ICE/креды в логах, доступ админа/чужих сессий, sidecar только
   stdio/loopback, валидация `webrtc.*`, ограничение размеров/частоты,
   отзыв сессии → убить sidecar/allocation, privacy: видео показывает только
   страницу (кроп) — меньше утечки, чем полное окно; но попапы/уведомления
   могут не попасть в кадр.

## 5. Feature-flag дизайн

### 5.1. Переменные

| Переменная | Значения | Смысл |
|---|---|---|
| `WEBRTC_STREAM` | `off` (default) \| `canary` \| `on` | Глобальный режим. `off` — WebRTC выключен по умолчанию; `canary` — включён только для слотов из `WEBRTC_STREAM_SLOTS`; `on` — для всех подходящих слотов. |
| `WEBRTC_STREAM_SLOTS` | `1` или `1,3` | Список слотов для `canary` (и для явного включения при `off`, если так решено). |
| `WEBRTC_STREAM_SLOT_<N>` | `off` \| `canary` \| `on` | Per-slot override; имеет наивысший приоритет. |
| `TURN_URL`, `TURN_REALM`, `TURN_STATIC_AUTH_SECRET` | — | Только app/coturn; в browser-контейнер не передавать. TTL кред 600–900 с. |
| `WEBRTC_STREAM_CODEC` | `h264` \| `vp8` | Опционально; по умолчанию `h264`, при ошибке — один повтор VP8. |

Правила вычисления `effective(slot)`:

1. Если `WEBRTC_STREAM_SLOT_<N>` задан — он и есть ответ (`off`/`canary`/`on`).
2. Иначе если слот не `chrome-headed` (headless Chromium) — `off`.
3. Иначе `off` → `off`; `on` → `on`; `canary` → `on` только если слот в
   `WEBRTC_STREAM_SLOTS`, иначе `off`.
4. `canary` и `on` включают WebRTC; разница — в области действия/процедуре
   rollout. Неизвестный номер слота в override — warning и `off`.

Флаги читаются при старте контейнера/агента; изменение требует пересоздания
затронутого слота (для canary это один контейнер), app/UI — по мере
необходимости. Схем/миграций БД не требуется. Значение по умолчанию — `off`.

### 5.2. Где проверяется

- **App:** вычисляет `effective(slot)` для bridge; не ретранслирует
  `webrtc.*` и не выдаёт TURN-креды, если `off`; выдаёт креды только
  владельцу bridge, с TTL и привязкой к сессии/слоту; лимиты размеров SDP
  (≤16 КБ) / ICE (≤512 Б) и частоты; закрывает сессию при disconnect/revoke/
  replaced; не логирует SDP/ICE/креды.
- **Agent:** при `webrtc.start` проверяет effective-флаг, `chrome-headed`,
  XID, геометрию окна, активный viewport (1280x800) и что CDP-сессия с
  эмуляцией жива; запускает sidecar с `ice-transport-policy=relay`,
  `turn-server` и кропом; следит за таймаутами/ошибками; при
  disconnect/stop/замене соединения убивает sidecar; одновременно не более
  одного viewer'а; для headless — отказ.
- **UI:** пытается WebRTC только если app/agent явно объявил
  `webrtc.available` (и effective-флаг); `RTCPeerConnection` с `iceServers` из
  `webrtc.config`, `iceTransportPolicy:"relay"`, `recvonly`; `<video muted
  playsinline autoplay>`; при первом кадре скрывает JPEG-канвас; при
  ошибке/таймауте возвращается на JPEG, **не разрывая WS**; ввод/вкладки/
  буфер/файлы остаются на WS; индикатор режима и причина fallback.
- **Протокол:** `webrtc.start/offer/answer/ice/state/error/stop` (см. эскиз в
  `docs/webrtc-poc-notes.md`), Zod-схемы, `requestId`, `sdpMid` из `a=mid`
  offer, запрет не-relay кандидатов.

### 5.3. Fallback

Триггеры: нет `webrtc.config`/offer за 2–3 с; ICE `failed`/`disconnected`
(подождать 2–3 с); нет первого кадра за 5 с после `answer`; `track ended`;
ошибка sidecar/agent; `webrtc.error`; смена viewport/`resize` (если не
поддерживается); пользовательский жест «вернуть JPEG».

Действия: закрыть PC, остановить sidecar, возобновить CDP `Page.startScreencast`
(если останавливали), оставить WS/ввод; один повтор с другим кодеком
(H.264 → VP8) при ошибке кодека/переговоров; после 2 неудач за сессию — не
пытаться снова до перезагрузки/нового подключения; индикатор + причина;
метрика `fallback_count`; не оставлять TURN allocation/процессы. Таймаут
fallback должен быть заметно меньше «зависшего» ожидания (ориентир 3–5 с).

### 5.4. Rollback

- Быстрый: `WEBRTC_STREAM_SLOT_<N>=off` (или `WEBRTC_STREAM=off`) + пересоздать
  затронутый слот; UI перестаёт предлагать WebRTC; JPEG-путь не меняется.
- Полный: выключить флаг на всех слотах, остановить `turn`-сервис, закрыть
  TURN-порты в UFW; удалить/отключить выдачу TURN-кред; sidecar при `off` не
  запускается; production-код при `off` не меняет поведение существующих
  слотов (проверяется регрессией JPEG/ввода/вкладок/файлов).
- Данные/схемы не мигрируются, поэтому откат обратимый; перед выкаткой —
  проверить, что при `off` нет новых контейнеров/процессов и TURN-трафика.

### 5.5. Наблюдаемость

Метрики/события: `webrtc_attempts`, `webrtc_first_frame_ms`, `webrtc_fallbacks`
(+причины), `webrtc_ice_state`, `webrtc_codec`, `webrtc_ice_pair_type`
(должен быть `relay/relay`), `sidecar_cpu`, `turn_cpu`, ошибки; без SDP/ICE/
кредов. Логи: `requestId`, код ошибки, причина fallback. Дашборд/алерты:
доля fallback > 20 %, TURN 401/allocations, CPU/load VPS, рост latency.

## 6. Чеклист canary на одном слоте

Перед началом: согласовать изменение production-сети под TURN (порты/UFW/
TLS/`external-ip`), security review; зафиксировать окно и ответственного;
подготовить rollback (флаг/порты); иметь доступ к логам VPS и coturn.

**A. Подготовка (до включения):**

- [ ] TURN развёрнут по `turnserver.production.example.conf` (исправленные
      опции), `external-ip` = публичный IP, сети `public`+`media-N` объявлены
      в compose (coturn стартует со всеми интерфейсами).
- [ ] UFW/облако: открыты только 3478/udp (и tcp при необходимости),
      5349/tcp (если TLS), relay-диапазон; Nginx/443 не затронуты.
- [ ] `TURN_STATIC_AUTH_SECRET` в app/coturn; в browser-контейнер/UI не
      попадает; TTL 10–15 мин; app выдаёт креды только владельцу bridge.
- [ ] Проверка с внешней машины: `turnutils_uclient` (валидные креды — успех;
      просроченные/неверные — 401); relay-to-relay с `denied-peer-ip`
      (проверить, что публичный relay-путь не блокируется); `turnutils_peer`
      или эквивалент для relay-трафика.
- [ ] Код выкачен с `WEBRTC_STREAM=off`; проверить, что 5 слотов работают как
      раньше (JPEG, ввод, вкладки, файлы, буфер, админ, latency), sidecar/
      TURN-процессы не запускаются, TURN-трафика нет.
- [ ] Образ/агент: GStreamer/Python/сайдкар в browser-образе, XID-поиск,
      кроп, проверка viewport/эмуляции, `ice-transport-policy=relay`,
      `read_only`/seccomp/`cap_drop` проверены на одном слоте (или явно
      задокументированы исключения); размер образа/диск проверены.
- [ ] UI: WebRTC-режим, `<video muted playsinline autoplay>`, индикатор,
      fallback, повтор VP8, отсутствие SDP/ICE/кредов в логах; resize-политика
      (фиксация viewport / JPEG-fallback) определена.

**B. Включение canary (1 слот):**

- [ ] `WEBRTC_STREAM=off`, `WEBRTC_STREAM_SLOT_1=canary` (или
      `WEBRTC_STREAM=canary`, `WEBRTC_STREAM_SLOTS=1`); пересоздать только слот
      1 (и app/agent при необходимости); слоты 2–5 не трогать.
- [ ] Убедиться: `GET healthz`/логи показывают `icePolicy=relay`, sidecar
      использует TURN; в отчёте/логах `selectedCandidatePair` = relay/relay,
      non-relay кандидатов нет.

**C. Функциональные проверки (реальный Claude.ai/Cloudflare):**

- [ ] Страница загружается/работает; видео показывает **только страницу**
      (нет вкладок/адресной строки/desktop), края/поля не обрезаны.
- [ ] Клики/скролл/ввод: центр, углы, поля ввода, кнопки, выделение текста,
      контекстное меню/попапы (проверить, что нативные меню/<select>/alert
      ведут себя приемлемо или есть fallback), копирование/вставка, загрузка
      файла, новая вкладка/переключение вкладок, адресная строка.
- [ ] Координаты: клик в известную точку (например, по метке/полю) попадает
      туда же на видео; проверить при разных размерах окна/панели (resize) и
      после смены вкладки.
- [ ] Кодек: H.264 (основной) и VP8 (fallback/повтор); качество текста,
      читаемость, артефакты; first frame и задержка.
- [ ] Fallback: остановить coturn/заблокировать TURN/симулировать ошибку —
      в течение 3–5 с возврат на JPEG, WS/ввод/вкладки целы, sidecar убит,
      allocation освобождён; повторное подключение; 2 ошибки → режим JPEG до
      перезагрузки.
- [ ] Disconnect/повторный вход/замена соединения/рестарт Chrome/агента:
      sidecar не остаётся, XID пересоздаётся, новый viewer получает поток.
- [ ] Отзыв сессии/админ: чужой viewer не получает поток; один viewer на слот;
      TURN-креды не выдаются посторонним.

**D. Сеть/устройства:**

- [ ] Реальный iPhone (Safari, актуальная iOS) и Android Chrome; Wi-Fi и
      мобильная сеть/CGNAT; проверить autoplay/`playsinline`, поворот,
      soft keyboard, фон/возврат; relay-only (selected pair relay/relay).
- [ ] При наличии TLS: TURN/TLS 5349; при отсутствии — решить, допустим ли
      UDP-only для canary и что происходит в сетях, блокирующих UDP.
- [ ] Замеры на реальной сети: first frame, latency p50/p95, fps, bitrate,
      потери, decode; сравнить с JPEG-режимом на том же слоте/устройстве.

**E. Нагрузка/эксплуатация:**

- [ ] До/во время canary: load average, CPU по контейнерам (browser-1,
      sidecar, coturn), память, TURN RX/TX, conntrack, ошибки; убедиться, что
      слоты 2–5 не деградировали.
- [ ] Понаблюдать ≥30–60 мин (или согласованное окно); отсутствие утечек
      sidecar/TURN allocations, рост latency, 401/ошибок.
- [ ] Собрать артефакты: отчёты/метрики, snapshot, coturn stats; без SDP/
      кредов в логах; зафиксировать выводы.

**F. Критерии отката:**

- [ ] > 20 % попыток заканчиваются fallback; first frame > 5 с; ICE relay/relay
      не устанавливается; TURN 401/ошибки; заметная деградация CPU/load или
      слотов 2–5; сломанный ввод/попапы/мобильный клиент.
- [ ] Откат: `WEBRTC_STREAM_SLOT_1=off`/`WEBRTC_STREAM=off` + пересоздать слот;
      при необходимости остановить TURN и закрыть порты; проверить JPEG-режим
      и отсутствие sidecar/TURN-трафика.

**G. Решение о расширении:** только после успешного canary и нагрузочного
теста: 2–3 слота → замер; 5 слотов — только при подтверждённом CPU/сети
(вероятно, 8 vCPU или снижение fps/разрешения); иначе оставить WebRTC как
экспериментальный режим для 1–2 слотов/особых случаев.

## 7. Воспроизведение и доказательства

Сборка и прогоны — только локальный Docker; после завершения:
`cleanup-followup.ps1 -RemoveImages` (удаляет `rb-webrtc-poc-*` контейнеры/сети
и образы PoC/coturn; production-ресурсы не затрагивает).

```powershell
# 1. Сборка PoC-образа (Chrome 159 + GStreamer + Python)
docker build -t remote-browser-webrtc-poc:local -f webrtc-poc/Dockerfile webrtc-poc

# 2. TURN E2E (shared bridge и isolated-топология) + метрики + snapshot
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec h264
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec vp8
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec h264 `
  -Label 'h264-15fps-1280x800-turn-isolated' -ViewerNetwork 'rb-webrtc-poc-viewer' `
  -SignalHost 'host.docker.internal:18080' -SenderPublish '18080:8080' `
  -TurnUrls 'turn:172.19.0.2:3478?transport=udp' -SidecarTurnUrls 'turn:172.18.0.2:3478?transport=udp'

# 3. Анализ snapshot и сводка
& $py webrtc-poc\scripts\analyze_snapshot_alignment.py --label <label>
& $py webrtc-poc\scripts\summarize_followup.py

# 4. Уборка
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\cleanup-followup.ps1 -RemoveImages
```

Ключевые файлы:

- `webrtc-poc/results/turn-followup-summary.md` / `.json` — сводка замеров;
- `webrtc-poc/results/alignment-analysis-align-*.json`,
  `snapshot-alignment-*.json` — выравнивание/координаты;
- `webrtc-poc/results/report-*-turn*.json`, `session-*-turn*.json`,
  `sdp-*-turn*.txt`, `sidecar-*-turn*.log`, `snapshot-*-turn*.png`;
- `webrtc-poc/results/metrics-*-turn*.json` (sender CPU/RSS),
  `turn-metrics-*.json`, `receiver-metrics-*.json`, `coturn-*-turn*.log`,
  `topology-*-turn-isolated.txt`;
- `webrtc-poc/results/turn-auth-negative-tests.log`;
- `webrtc-poc/results/capture-root-align-*.png`, `win-align-*.png`,
  `cdp-page-align-*.png` — изоляция/выравнивание.

Стенд: Windows 11, Docker Desktop 29.10.1/WSL2, i5-12400F (12 потоков),
Ubuntu 24.04, Google Chrome 159.0.8154.112-1, GStreamer 1.24.2, libnice
0.1.21, coturn 4.7.0. **Это не production VPS**; цифры нужны для сравнения и
планирования, а не как гарантия на VPS.

## 8. Ссылки

- [`webrtc-poc-notes.md`](webrtc-poc-notes.md) — первичный PoC, архитектура,
  протокол, оценка CPU/безопасности.
- [`../webrtc-poc/README.md`](../webrtc-poc/README.md) — запуск, карта файлов,
  найденные грабли.
- [`../webrtc-poc/results/turn-followup-summary.md`](../webrtc-poc/results/turn-followup-summary.md)
  — сводные результаты follow-up.
- [`../webrtc-poc/turn/README.md`](../webrtc-poc/turn/README.md) — TURN:
  результаты, воспроизведение, production-чеклист.
- [`headed-google-chrome.md`](headed-google-chrome.md) — headed Chrome/Xvfb,
  текущий CDP-стрим.
- [`architecture.md`](architecture.md), [`security.md`](security.md),
  [`operations.md`](operations.md) — WS/bridge, лимиты, сеть/UFW/секреты.
- [`../webrtc-poc/results/summary.md`](../webrtc-poc/results/summary.md) —
  первичные direct-замеры (без TURN).
- RFC 7742 (VP8 + H.264 Constrained Baseline), RFC 7065 (TURN URI),
  GStreamer `webrtcbin`/`ximagesrc`, coturn docs.
