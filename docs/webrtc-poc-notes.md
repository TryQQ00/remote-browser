# WebRTC для headed Chrome/Xvfb: изолированный PoC и оценка применимости

**Статус:** исследование и локальный PoC, 27.12.2026, ветка
`feature/telegram-magic-links`, HEAD `d7f2f88`. В production не
интегрировано, не задеплоено, не запушено. Production-файлы, compose,
профили, секреты и контейнеры не изменялись. PoC создаёт только ресурсы
`rb-webrtc-poc-*` на локальном Docker Desktop.

> **Follow-up 27.12.2026:** оба ключевых локальных блокера закрыты —
> выравнивание захвата по странице (кроп `4,87,316,113` для окна 1600x1000 и
> viewport 1280x800, ошибка кликов 0.5 px) и relay-only TURN (coturn 4.7.0,
> короткоживущие HMAC-креды, H.264/VP8, relay→relay, в т.ч. на раздельных
> сетях отправителя/получателя). Production-блокеры (TURN на VPS, динамический
> `resize`/мобильная клавиатура, CPU 4 vCPU, реальные страницы/клиенты,
> read-only/seccomp) остаются. Итоги, замеры, дизайн флагов и чеклист canary:
> [`webrtc-integration-plan.md`](webrtc-integration-plan.md), сырые данные:
> [`../webrtc-poc/results/turn-followup-summary.md`](../webrtc-poc/results/turn-followup-summary.md).

**Итог:** транспорт технически работает (реальный Chrome-приёмник рисует
кадры H.264 и VP8, захват только окна Chrome подтверждён), но для
production остаются три блокера: обязательный TURN для изолированной
сети браузеров, несовпадение window-capture с 1280x800 viewport/вводом и
отсутствие запаса CPU на 4 vCPU при 5 активных слотах. Рекомендация
лида: оставить WebRTC только как экспериментальный PoC. Этот документ —
техническая база для возможного canary в будущем.

## Кратко (RU)

- **Рендеринг:** да. Локально `Google Chrome 159` (headless, приёмник)
  отрисовал WebRTC-видео 1280x800@15fps: H.264 (x264 baseline,
  `profile-level-id=42e01f`, `packetization-mode=1`) — 179 кадров за 12 с,
  0 потерь, 14.98 fps, ~1.47 Мбит/с; VP8 (libvpx realtime/CBR) — 179
  кадров, 15.01 fps, ~1.40 Мбит/с. ICE: прямой `host->host` UDP на
  локальном Docker bridge (TURN не тестировался). Первый кадр ~1.0 с.
  Дополнительно H.264@30fps (target 2500 kbps) отрисовал 349 кадров за
  12 с, 29.77 fps, ~2.50 Мбит/с, 1 потерянный кадр; CPU-сэмплер для этого
  прогона не сохранился.
- **Задержка** (маркер на странице → декодированный пиксель): H.264 p50
  133 мс, p95 302 мс (первый переход — выброс; установившийся диапазон
  83–167 мс); VP8 p50 150 мс, p95 784 мс (выброс; 99–232 мс). Входит
  захват, кодирование, сеть, декодирование и jitter buffer; не входит
  вывод на экран клиента. H.264@30fps: p50 150 мс, p95 226 мс (jitter
  buffer ~41 мс).
- **Захват:** `ximagesrc xid=<Chrome>` даёт только окно Chrome
  1600x1000; X root 1920x1080 (розовый desktop, зелёный `xlogo`, toolbar
  fluxbox) в кадр не попадает. Это подтверждено PNG-снимками root vs
  window и кадрами из `<video>`.
- **Ресурсы (локально, i5-12400F, Docker Desktop; НЕ VPS):** baseline без
  WebRTC (Chrome + Xvfb + fluxbox, анимация) — контейнер 0.48 ядра в
  среднем, cgroup memory peak 316 MiB. H.264@15fps: контейнер 0.54–0.59
  ядра в установившемся режиме (0.75 в среднем по активному окну со
  стартом), GStreamer sidecar 0.19 ядра в среднем / 0.29 max, cgroup
  memory ~415 MiB avg / ~425 MiB max, sidecar RSS ~96 MiB. VP8@15fps:
  контейнер 0.72 ядра в среднем (0.63–0.73 установившийся, 0.99 на
  старте), GStreamer 0.26 / 0.36 max, cgroup memory ~441 MiB avg /
  ~445 MiB max, sidecar RSS ~116 MiB.
- **Оценка для VPS:** Xeon E5-2690 v4 по single-thread PassMark примерно в
  1.69 раза медленнее i5-12400F; sidecar ~0.3–0.35 ядра/слот на Xeon, 5
  слотов ≈ +1.5–1.8 ядра. При уже наблюдаемой нагрузке 5 Chrome/JPEG на
  4 vCPU (load ~12.6) это не помещается без снижения fps/разрешения или
  увеличения vCPU; VP8-кодер дороже H.264 (~0.26 vs ~0.19 ядра на i5).
  Память (+~0.10–0.13 GiB/слот) — не главный блокер.
- **Блокеры:** (1) TURN обязателен: у `browser-N` нет публичных портов и
  маршрута, UFW открывает только 22/80/443; (2) окно Chrome включает
  вкладки/адресную строку и не совпадает с 1280x800 страницей, на которую
  рассчитан текущий ввод; (3) CPU; (4) GStreamer/Python добавляют ~300 МБ
  и новую поверхность атаки, `webrtcsink` в Ubuntu 24.04 отсутствует;
  (5) Pion без собственного X11-XID-драйвера не умеет захват окна;
  (6) production-проверки (TURN, 5 слотов, реальные страницы, mobile,
  seccomp/read-only) не выполнялись.
- **Минимальный путь интеграции** (не начат): sidecar с `webrtcbin` в
  browser-образе; app выдаёт короткоживущие TURN-креды и ретранслирует
  `webrtc.offer/answer/ice` по существующему аутентифицированному
  WebSocket; агент определяет XID окна Chrome по PID и управляет sidecar;
  UI добавляет WebRTC-видео и автоматический fallback на текущий CDP JPEG;
  canary на одном слоте, затем замер на VPS.

---

## 1. Границы и исходные данные

### Production-ограничения (из задачи и документации репозитория)

| Параметр | Значение |
|---|---|
| VPS | 4 vCPU Intel Xeon E5-2690 v4, 8 GB RAM, без GPU/VA-API |
| Браузер | headed Google Chrome 159.0.8154.112-1 под Xvfb `:99` + fluxbox, `--window-position=0,0 --window-size=1600,1000` |
| Текущий стрим | CDP `Page.startScreencast` → JPEG → WebSocket; 5 сессий ≈ 10 кадров/с, ~0.73 Мбит/с на поток |
| Лимиты browser-N | 0.75 CPU, 1 GB, pids 400, `read_only`, `cap_drop: ALL`, seccomp Chromium |
| Сеть | browser-N только в `ctl-N` и `egress-N` (`internal: true`), публичных портов нет; UFW: только 22/80/443 |
| Фактическая нагрузка | по данным лида: 5 активных Chrome/JPEG уже дают load ~12.6 на 4 vCPU, без GPU |
| Образ браузера | `mcr.microsoft.com/playwright:v1.66.0-noble` + Chrome/fluxbox; GStreamer/FFmpeg/Go отсутствуют |
| CDP viewport | агент вызывает `Emulation.setDeviceMetricsOverride(1280x800)`; CDP-стрим отдаёт страницу 1280x800 |

### Локальная среда PoC

| Параметр | Значение |
|---|---|
| Хост | Windows 11, Docker Desktop 29.10.1 (WSL2), 12 логических потоков i5-12400F |
| CPU-сравнение | PassMark single-thread: i5-12400F 3483, Xeon E5-2690 v4 2066 (≈0.59, т.е. Xeon ~1.7× на поток) |
| Образ PoC | Ubuntu 24.04.5, Google Chrome 159.0.8154.112-1, GStreamer 1.24.2, libnice 0.1.21, Python 3.12 |
| Chrome в PoC | запускается как root с `--no-sandbox --test-type` (локальный артефакт; production сохраняет sandbox/seccomp) |
| Приёмник | headless Google Chrome 159 (не Chromium Playwright), `--disable-features=WebRtcHideLocalIpsWithMdns`; 1 CPU / 1 GB контейнер |
| Сеть PoC | один user-defined bridge `rb-webrtc-poc`; TURN не использовался; прямой host-to-host ICE |

Точные версии — в [`webrtc-poc/results/environment.txt`](../webrtc-poc/results/environment.txt).

## 2. Что именно построено

### Компоненты PoC

```text
┌──────────────────────────── sender container (PoC) ─────────────────────────────┐
│ Xvfb :99 (1920x1080) + fluxbox + xlogo (desktop-only)                           │
│ Google Chrome 159 (headed, 1600x1000) ── sender.html (маркер/часы/анимация)     │
│      │ X11 window XID (по _NET_WM_PID Chrome)                                    │
│      ▼                                                                            │
│ webrtc_sender.py (PyGObject): ximagesrc xid=… → videorate → videoconvert/scale    │
│      → x264enc/openh264enc или vp8enc → rtph264pay/rtpvp8pay → webrtcbin         │
│      │ ICE/DTLS/SRTP — GStreamer/libnice, не собственный код                      │
│ signal_server.py: WS-аутентификация по токену, ретрансляция SDP/ICE, страницы,   │
│      маркеры/отчёты для теста, spawn sidecar по stdio JSON                        │
└──────────────────────────────────────────────────────────────────────────────────┘
        ▲  WebSocket (SDP/ICE), HTTP (receiver.html, /api/report, /api/marker)
        │
┌───────┴──────────────────────── receiver container (PoC) ────────────────────────┐
│ headless Google Chrome 159: receiver.html                                        │
│  - RTCPeerConnection (recvonly answer), getStats, requestVideoFrameCallback      │
│  - маркерный детектор задержки, PNG-снимок кадра, POST отчёта                    │
└──────────────────────────────────────────────────────────────────────────────────┘
```

PoC намеренно **не** трогает `apps/server`, `apps/web`, `services/browser-agent`
и `packages/protocol`. `signal_server.py` изображает будущую связку
«app WS + browser-agent» в одном локальном процессе и добавляет тестовые
эндпоинты (`/api/report`, `/api/marker`, `/api/markers`), которых не должно
быть в production.

### Файлы

Полная карта — в [`webrtc-poc/README.md`](../webrtc-poc/README.md). Ключевые:

| Файл | Назначение |
|---|---|
| `webrtc-poc/Dockerfile` | Ubuntu 24.04 + Chrome 159 + Xvfb/fluxbox + GStreamer 1.24 + PyGObject/aiohttp |
| `webrtc-poc/webrtc_sender.py` | GStreamer sidecar: захват XID, кодирование, webrtcbin, JSON-протокол stdio |
| `webrtc-poc/signal_server.py` | Локальный signalling/тестовый harness; auth, SDP/ICE, маркеры, отчёты |
| `webrtc-poc/sender.html`, `receiver.html` | Синтетическая страница-источник и WebRTC-приёмник с метриками |
| `webrtc-poc/scripts/run-poc.ps1` | Хост-харнесс: сборка, capture-isolation, baseline, E2E, метрики, анализ |
| `webrtc-poc/scripts/sample.py` | Замер cgroup + per-process CPU/RSS (Chrome/GStreamer/Xvfb/…); `analyze.py` сводит с отчётами |
| `webrtc-poc/pion/` | Экспериментальный Pion-сайдкар + cgo X11-XID драйвер; **не собирался/не проверялся** |
| `webrtc-poc/turn/` | Локальный coturn-конфиг, production-пример, чеклист; **не тестировался** |
| `webrtc-poc/results/` | PNG-доказательства, отчёты, SDP, метрики, `summary.md` |

## 3. Захват: только окно Chrome

### Подтверждение

Локальный Xvfb `:99` — 1920x1080. Chrome открыт как в production:
`--window-position=0,0 --window-size=1600,1000`. На desktop специально
размещены отличимые объекты: розовый фон (`xsetroot -solid '#ff00ff'`),
зелёное окно `xlogo` в правом верхнем углу и toolbar fluxbox.

- `results/capture-root.png` — 1920x1080: Chrome 1600x1000, розовый
  desktop, `xlogo`, toolbar.
- `results/capture-window.png` — 1600x1000: только клиентское окно Chrome
  (вкладки, адресная строка, страница); desktop/`xlogo`/toolbar
  отсутствуют.
- `results/snapshot-*-1280x800.png` — кадры, снятые из полученного
  `<video>`; содержат окно Chrome, но не desktop.

XID определялся по `_NET_WM_PID` Chrome (PID 34 → XID 8388610), с
проверкой видимости и размеров; см. `chrome-window-candidates.json`,
`chrome-window-geometry.txt`, `window-tree.txt`.
`scripts/find_chrome_window.py` можно переиспользовать: в production агент
уже знает PID (`externalChrome.process.pid`), поэтому поиск по PID +
проверка геометрии/видимости — переносимый подход; при рестарте Chrome XID
нужно определять заново.

### Что важно для интеграции

1. **Захват окна включает UI Chrome.** В PoC viewport страницы был
   1592x909 при окне 1600x1000 (91 px на вкладки/адресную строку).
   В production CDP дополнительно выставляет viewport 1280x800 внутри окна
   1600x1000, поэтому видео окна не совпадает 1:1 со страницей, на которую
   сейчас рассчитаны координаты ввода (UI шлёт `mouse`/`touch` в
   координатах viewport 1280x800). Это главный UX-блокер window-capture.
   Варианты:
   - **Кроп до области страницы.** Нужно надёжно вычислить прямоугольник
     страницы в окне (Chrome UI + возможные поля); затем `videocrop` /
     `startx/starty/endx/endy` (у `ximagesrc` для XID-режима проверить) и
     сохранить текущую привязку ввода к video. Требует проверки на реальном
     агенте с `Emulation.setDeviceMetricsOverride`.
   - **CDP screencast → WebRTC.** Кадры `Page.startScreencast` уже
     1280x800 и только страница; их можно декодировать (`jpegdec`) и
     перекодировать в H.264/VP8 для WebRTC. Это сохраняет маппинг ввода и
     не требует XID, но добавляет JPEG-декод + повторное кодирование и
     зависит от частоты CDP-кадров. Не тестировалось; кандидат в fallback.
   - **Kiosk/`--app`/скрытие UI Chrome.** Может изменить прохождение
     Cloudflare; без canary не рекомендуется.
   - **Маппинг координат в UI** из координат видео в координаты страницы:
     требует знать прямоугольник страницы; по сложности сопоставимо с
     кропом и более хрупко.

2. **Popups/меню/нативные диалоги.** Chrome рисует меню/подсказки/диалоги
   отдельными X-окнами; захват одного XID их не покажет. Текущий CDP-стрим
   тоже не показывает browser UI, но page-level dropdown рисуется внутри
   страницы. Нужно проверить нативные диалоги (file chooser уже
   перехватывается агентом через CDP) и меню Chrome.

3. **Только `chrome-headed`.** У `chromium` (headless) нет Xvfb/XID;
   WebRTC window-capture применим только к headed-слотам. Для остальных
   возможен только CDP→WebRTC fallback.

4. **Изоляция.** Каждый слот имеет собственный Xvfb; захват XID исключает
   desktop и чужие окна. В production нельзя использовать захват root
   window (это показал бы desktop/другие окна, если они появятся).
   XID должен проверяться по PID/имени; при неопределённости — ошибка и
   fallback на CDP JPEG, а не root capture.

5. **Popups/limit:** `--no-sandbox` в PoC даёт infobar Chrome; для чистых
   снимков использован `--test-type`. В production этих флагов нет.

## 4. GStreamer vs Pion vs `webrtcsink`

### 4.1 GStreamer `webrtcbin` (выбран для PoC, проверен)

Пайплайн (H.264, 1280x800@15fps, 1500 kbps):

```text
ximagesrc xid=<XID> use-damage=true show-pointer=false
  ! videorate max-rate=15 drop-only=true
  ! video/x-raw,framerate=15/1
  ! queue leaky=downstream max-size-buffers=2
  ! videoconvert ! videoscale
  ! video/x-raw,format=I420,width=1280,height=800,pixel-aspect-ratio=1/1
  ! queue leaky=downstream max-size-buffers=2
  ! x264enc tune=zerolatency speed-preset=ultrafast bitrate=1500 key-int-max=15
            bframes=0 rc-lookahead=0 threads=1 byte-stream=true
  ! video/x-h264,profile=baseline,stream-format=byte-stream
  ! rtph264pay pt=96 mtu=1200 config-interval=-1 aggregate-mode=zero-latency
  ! application/x-rtp,media=video,encoding-name=H264,payload=96,clock-rate=90000
  ! webrtcbin bundle-policy=max-bundle latency=0
```

VP8-вариант:

```text
… ! vp8enc deadline=1 cpu-used=8 target-bitrate=1500000 keyframe-max-dist=15
         end-usage=cbr lag-in-frames=0 auto-alt-ref=false threads=1
         static-threshold=100
  ! rtpvp8pay pt=96 mtu=1200 picture-id-mode=15-bit
  ! application/x-rtp,media=video,encoding-name=VP8,payload=96,clock-rate=90000
  ! webrtcbin bundle-policy=max-bundle latency=0
```

Почему так:

- `ximagesrc` — единственный из рассмотренных вариантов с готовым
  **window XID** capture; `videorate drop-only` ограничивает fps без
  дублирования кадров на статичной странице.
- `x264enc` + `baseline` + `zerolatency` даёт совместимый с мобильными
  устройствами H.264 Constrained Baseline; `rtph264pay` с
  `packetization-mode=1`, in-band SPS/PPS (`config-interval=-1`) и
  `aggregate-mode=zero-latency`.
- `webrtcbin` реализует ICE/DTLS/SRTP; свой ICE/DTLS/RTP не писался.
- `latency=0` у `webrtcbin` (по умолчанию 200 мс) — для минимальной
  задержки; в production можно 0–50 мс с учётом потерь.
- GStreamer 1.24.2 в Ubuntu 24.04; `webrtcbin`, `nicesrc`, `dtlsenc`,
  `srtpenc` присутствуют. `webrtcsink`/`webrtcsrc`/`whipclientsink`/
  `whepserversrc` — **отсутствуют** (пакета `gstreamer1.0-plugins-rs` нет).

### 4.2 `webrtcsink` (не выбран)

- В Ubuntu 24.04 нет пакета с Rust-плагинами GStreamer; нужен
  `gst-plugins-rs` (Rust toolchain, сборка/поддержка бинарника в образе,
  подбор версии под GStreamer 1.24). Это дополнительная цепочка поставки и
  attack surface в browser-образе.
- Встроенный signaller `webrtcsink` предполагает собственный signaling-
  сервер (или приложение), что не ложится на уже существующий
  аутентифицированный app WebSocket (тикеты, Origin, один владелец
  workspace, привязка к слоту).
- `webrtcsink` полезен для быстрых демо (WHIP/WHEP), но для нашей модели
  «один пользователь — один слот — один viewer» выигрыша нет; `webrtcbin`
  даёт явный контроль SDP/ICE и меньше зависимостей.

### 4.3 Pion (альтернатива; сравнение по исходникам, PoC не собран)

Что проверено по исходникам Pion/mediadevices (Go 1.25, `pion/webrtc/v4`
v4.2.30):

- Плюсы: один Go-бинарник, меньше памяти/зависимостей, чем GStreamer;
  ICE/DTLS/SRTP и RTP-пакетизация — в Pion; `mediadevices` умеет
  OpenH264/VP8/x264 через cgo.
- **Ключевой минус:** штатный screen-драйвер `mediadevices`
  (`pkg/driver/screen/x11_linux.go` / `x11capture_linux.go`) делает
  `XShmGetImage` от `XDefaultRootWindow` и не принимает XID. Захват только
  окна Chrome требует либо kiosk/fullscreen (Chrome на весь Xvfb, без
  desktop), либо собственного X11-драйвера. В `webrtc-poc/pion/` положен
  набросок такого драйвера (`XGetImage` по XID + nearest-neighbor масштаб
  в RGBA) и Pion-sidecar с тем же JSON-протоколом; он **не компилировался и
  не измерялся**.
- Для H.264 Pion/mediadevices использует OpenH264 (vendored static) —
  baseline; для VP8 — libvpx; оба требуют cgo и dev-заголовков при сборке.
- Итог: Pion имеет смысл только если приемлема своя нативная
  capture-реализация (cgo X11) или kiosk-режим. Без этого он не выполняет
  требование «только окно Chrome, без desktop». Сборка/бенчмарк Pion —
  следующий шаг, если GStreamer-образ окажется неприемлем по размеру или
  лицензиям.

### 4.4 Гибрид CDP→WebRTC

Как отмечено в разделе 3, CDP-кадры страницы 1280x800 можно подавать в
GStreamer (`jpegdec ! videoconvert ! x264enc/vp8enc ! … ! webrtcbin`) или в
Pion. Плюсы: страница без UI, идеальное совпадение с вводом, работает и для
headless Chromium; не нужен XID. Минусы: дополнительный JPEG-декод и
повторное кодирование, зависимость от CDP-частоты, CPU. Это естественный
fallback, если кроп окна окажется нестабильным. Не тестировалось.

## 5. Signaling через существующий app WebSocket: эскиз

Сейчас: UI → `POST /api/workspace/ws-ticket` → `/ws` (cookie+Origin, первый
кадр `{type:"auth",ticket}`) → `ConnectionManager` (bridge user↔slot) →
agent WS `/ws` (per-slot derived secret) → `BrowserManager`. Один
контролирующий клиент на пользователя, тикет одноразовый, привязан к
сессии; бинарные кадры — JPEG.

WebRTC добавляет только **сигнальные** JSON-сообщения по тому же
аутентифицированному WS; медиа идёт напрямую/через TURN и через app не
проходит. Агент и app не видят RTP.

### Предлагаемые сообщения (черновик, не реализовано)

UI → app → agent:

| Сообщение | Поля | Смысл |
|---|---|---|
| `webrtc.start` | `requestId`, `codec` (`h264`/`vp8`), `width`, `height`, `fps`, `bitrateKbps` | Начать сессию; app добавляет TURN-креды и лимиты |
| `webrtc.answer` | `requestId`, `sdp` | Ответ браузера (recvonly) |
| `webrtc.ice` | `requestId`, `candidate` | Trickle ICE от браузера |
| `webrtc.stop` | `requestId` | Завершить/освободить sidecar |

agent → app → UI:

| Сообщение | Поля | Смысл |
|---|---|---|
| `webrtc.config` | `requestId`, `iceServers` (TURN URL/username/credential), `iceTransportPolicy` (`relay`), `codecs` | Конфиг ICE; TURN-секрет подписывает только app |
| `webrtc.offer` | `requestId`, `sdp` | Offer GStreamer/Pion |
| `webrtc.ice` | `requestId`, `candidate` | Локальный кандидат (sdpMid = `a=mid` из offer!) |
| `webrtc.state` | `requestId`, `state` | `connecting/connected/failed/…` |
| `webrtc.error` | `requestId`, `code`, `message` | Ошибка без SDP/секретов |
| `webrtc.stopped` | `requestId` | Sidecar остановлен |

Правила:

- Схемы — в `packages/protocol/src/index.ts` (Zod), лимиты длины SDP
  (например ≤ 16 КБ) и ICE (≤ 512 байт), не более N сообщений/сессию.
- app: автоz на bridge (уже есть), проверка `requestId`, выдача TURN-кредов
  только владельцу bridge, запрет WebRTC для `preparation`? (решить),
  закрытие сессии при закрытии bridge/WS/отзыве сессии/замене соединения.
- agent: `webrtc.start` → определить XID (по `externalChrome.process.pid`),
  запустить sidecar (`python3 -u /opt/webrtc-poc/webrtc_sender.py` или
  аналог), пробросить JSON; `webrtc.stop`/disconnect → убить sidecar;
  одновременно не более одного viewer; не запускать sidecar для headless
  Chromium.
- UI: `RTCPeerConnection` с `iceServers` из `webrtc.config`,
  `iceTransportPolicy: relay`; `recvonly`-answer; `<video muted playsinline
  autoplay>`; при `ontrack`/первом кадре скрыть JPEG-canvas (или оставить
  как fallback); при ошибке/таймауте — вернуться к текущему CDP-стриму,
  не разрывая WS (ввод и вкладки остаются на WS).
- Первый кадр: локально ~1.0 с от загрузки страницы; таймаут fallback
  разумно 3–5 с после `answer`/ICE.
- SDP/ICE не логировать (содержат ICE ufrag/pwd, fingerprint, TURN
  username); app/agent логируют только события/коды. TURN-credential не
  должен попадать в browser-контейнер (только в sidecar и UI через
  `webrtc.config`).
- Сообщения `webrtc.*` не должны смешиваться с бинарным JPEG-каналом;
  при активном WebRTC агент может остановить CDP screencast (или
  `visibility`), чтобы не тратить CPU/трафик; при fallback — возобновить.

### Последовательность (эскиз)

```text
UI                app                    agent                 sidecar
 | webrtc.start    |                      |                     |
 |---------------->| TURN creds + validate|                     |
 |                 |---------------------->| spawn + start       |
 |                 |                      |-------------------->| (xid, codec, params)
 |                 |<---------------------| offer               |<-- offer (SDP)
 |<----------------| webrtc.offer         |                     |
 | setRemote(offer) |                     |                     |
 | createAnswer/setLocal                   |                     |
 | webrtc.answer   |                      |                     |
 |---------------->|---------------------->| remote_answer       |---> set-remote
 | webrtc.ice      |                      | remote_candidate    |---> add-ice
 |---------------->|---------------------->|                     |
 |<----------------| webrtc.ice            |<--------------------| local_candidate
 |<----------------| webrtc.state          |<--------------------| state
 |  <video> plays   |                      |                     |
```

Порядок кандидатов: локальные кандидаты GStreamer могут прийти сразу после
offer; если отправлять их раньше offer, `sdpMid` ещё неизвестен. В PoC
`signal_server.py` извлекает первый `a=mid` из offer и подставляет его в
`candidate.sdpMid`; браузер отклоняет кандидатов с `sdpMid:"0"`, если в
offer `a=mid:video0` (ошибка Chrome: «Mid 0 specified but no media section
with that mid found»). Аналогично нужно поступать в production.

### SDP-факты из PoC

Offer GStreamer:

```text
a=group:BUNDLE video0
m=video 9 UDP/TLS/RTP/SAVPF 96
a=setup:actpass
a=sendrecv
a=rtpmap:96 H264/90000          (или VP8/90000)
a=rtcp-fb:96 nack pli
a=rtcp-fb:96 ccm fir
a=rtcp-fb:96 transport-cc
a=framerate:15
a=fmtp:96 packetization-mode=1;sprop-parameter-sets=Z0LA…,aM48gA==
a=mid:video0
a=fingerprint:sha-256 …
```

Answer Chrome:

```text
a=setup:active
a=mid:video0
a=recvonly
a=rtpmap:96 H264/90000
a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f
```

Offer создаёт sender (GStreamer), браузер отвечает `recvonly`. В production
направление можно оставить тем же; при необходимости renegotiation/ICE
restart — пересоздавать sidecar/сессию.

## 6. Сеть: TURN обязателен

Подробности и конфиги — в [`webrtc-poc/turn/README.md`](../webrtc-poc/turn/README.md).
Здесь — суть и ограничения.

- `browser-N` не имеет публичных портов и маршрута в интернет; публикуется
  только `127.0.0.1:3000` (app) через Nginx. UFW открывает 22/80/443.
  Поэтому host/srflx-кандидаты контейнера недостижимы для телефона, а
  телефон за CGNAT часто недостижим для контейнера. Нужен TURN.
- Предлагаемая топология: `coturn` в сети `public` и в `media-N` (по
  одной на слот; `browser-N` добавляет `media-N`). TURN слушает 3478/udp
  (и 5349/tcp для TLS), relay-диапазон (например 49160–49200/udp)
  публикуется на хосте; UFW открывает эти порты. Nginx продолжает владеть
  443/tcp; TURN/TLS на 5349 — отдельный listener (мультиплексирование 443
  не рассматривалось).
- Sidecar: `ice-transport-policy=relay`,`turn-server` с короткоживущими
  кредами; viewer: `iceTransportPolicy:"relay"` и те же креды. STUN не
  нужен; не-relay кандидаты (в т.ч. mDNS `.local`, которые libnice не
  резолвит) следует отбрасывать на стороне сервера.
- Креды: `use-auth-secret` + `static-auth-secret`; app выдаёт
  `username=<expiry>:<userId>` и `credential=base64(HMAC-SHA1(secret,
  username))` с TTL 10–15 мин; статический секрет не уходит в browser-
  контейнер/UI. Привязка к пользователю/workspace — на стороне app.
- Безопасность TURN: открытый/слабый TURN — SSRF/DoS-прокси во внутренние
  сети и metadata; `denied-peer-ip` для RFC1918/link-local/metadata,
  `no-multicast-peers`, `no-loopback-peers`, `no-cli`, лимиты
  `max-bps`/`user-quota`/`total-quota`, TLS. Важно: в нашей схеме TURN
  отправляет медиа на peer-кандидат (публичный адрес viewer или TURN relay
  address), а к browser-контейнеру идёт как к TURN-клиенту по media-N;
  нужно проверить, что `denied-peer-ip` не блокирует relay-to-relay и не
  требует исключения для private peer. Локальный конфиг намеренно
  разрешает private peers (Docker bridge), production-пример — запрещает;
  **это не проверено на реальной сети**.
- Трафик: при relay с обеих сторон ~2× битрейта проходит через VPS
  (ingress+egress); 5 × 1.5 Мбит/с ≈ 15 Мбит/с плюс существующий трафик.
  TURN добавляет задержку (обычно десятки мс) и новый сервис/порты/лимиты.
- Альтернатива без TURN (публикация UDP-портов на слот + STUN/port
  mapping/переписывание кандидатов) не рекомендуется: 5 слотов × порты,
  сложная NAT-схема, всё равно не решает CGNAT, больше поверхности атаки.
- Локально TURN не тестировался; оба участника соединялись host→host UDP
  на Docker bridge. Это указано как отдельный блокер.

## 7. Кодеки

| Кодек | Реализация в PoC | Поддержка браузеров/устройств | CPU/задержка (локально) | Лицензии |
|---|---|---|---|---|
| H.264 Constrained Baseline 3.1 | x264enc (`gst-plugins-ugly`), OpenH264 опция | RFC 7742 требует H.264 CB; Chrome/Edge/Firefox/Safari; iOS/Safari исторически H.264-only; аппаратный декод на телефонах | x264: sidecar 0.19 ядра; первое измерение p50 133 мс; H.264 jitter buffer ~4.7 мс, decode 0.9 мс/кадр в Chrome-приёмнике | x264 GPLv2 (gst-plugins-ugly); OpenH264 BSD + патентные оговорки Cisco/Ubuntu |
| VP8 | vp8enc (libvpx), realtime/CBR | RFC 7742 mandatory-to-implement; Chrome/Firefox/Edge; Safari 12.1+ (проверить целевые iOS-версии) | VP8: sidecar 0.26 ядра; p50 150 мс; jitter buffer ~16 мс, decode 2.8 мс/кадр | BSD |
| VP9/AV1 | не тестировались | уже/слабее на iOS, выше CPU | — | — |

Практический выбор: **H.264 baseline — основной** (мобильные, аппаратный
декод, безопаснее для Safari/iOS), **VP8 — fallback** (свободная лицензия,
универсальность WebRTC). Кодек выбирает UI по
`RTCRtpReceiver.getCapabilities('video')`/`RTCPeerConnection.getCapabilities`
и передаёт в `webrtc.start`; sidecar собирает один encoder. Одновременно
отдавать оба кодека (два payloader/transceiver) нежелательно — это удвоит
кодирование; вместо этого переговоры/повтор с другим кодеком.

Ограничения: x264enc — GPL-компонент (`gst-plugins-ugly`); для внутреннего
сервиса это не «распространение» GPL-бинаря, но юридическую оценку лучше
сделать до production. OpenH264 в Ubuntu — отдельный пакет `libopenh264-7`;
в PoC H.264 проверен на x264; OpenH264-прогон не завершён. Для VP8/H.264
битрейт 1.5 Мбит/с, 1280x800@15fps; H.264@30fps (2.5 Мбит/с) проверен по
рендерингу/задержке, но его CPU-сэмплер не сохранился; VP8@30fps не
запускался (ожидаемо ~2× CPU кодера). Аудио отсутствует; ввод идёт по WS.

## 8. Измеренные результаты

Все цифры — локальный Docker Desktop/WSL2 на i5-12400F, **не production
VPS**. Сырые данные: `webrtc-poc/results/report-*.json`,
`metrics-*.json`, сводка — [`summary.md`](../webrtc-poc/results/summary.md).
Серия была прервана паузой контейнеров для независимого latency-baseline;
после возобновления успели завершиться baseline, H.264@15fps, VP8@15fps и
H.264@30fps. Для H.264@30fps сохранились отчёт/SDP/снимок, но не
CPU-сэмплер; VP8@30fps, тесты с `--cpus 0.75` и OpenH264 не запускались.

### WebRTC-сессии (12 с, 1280x800, 15 fps, target 1500 kbps)

| Метрика | H.264 (x264 baseline) | VP8 (libvpx) |
|---|---:|---:|
| Декодировано кадров / потерь | 179 / 0 | 179 / 0 |
| Средний fps | 14.98 | 15.01 |
| Средний битрейт | 1.47 Мбит/с | 1.40 Мбит/с |
| Первый кадр (от загрузки страницы) | 1006 мс | 1065 мс |
| Размер кадра | 1280x800 | 1280x800 |
| ICE pair | host→host UDP, RTT ~0 | host→host UDP, RTT ~0 |
| Jitter buffer (avg) | 4.7 мс | 16.0 мс |
| Decode time (avg, Chrome-приёмник) | 0.91 мс/кадр | 2.84 мс/кадр |
| Маркерная задержка p50 / p95 | 133.5 / 302.5 мс | 150 / 784 мс |
| Установившийся диапазон (без первого перехода) | 83–167 мс | 99–232 мс |
| Ошибки в отчёте | 0 | 0 |

Дополнительный прогон H.264@30fps (1280x800, target 2500 kbps, 12 с):
349 декодированных кадров, 1 потерян, 29.77 fps, 2.50 Мбит/с, первый кадр
1140 мс, маркерная задержка p50 150 мс / p95 226 мс, ICE host→host UDP;
CPU/RAM этого прогона не сняты.

Маркерная задержка измеряется так: страница-источник переключает большую
красную/синюю панель каждые 700 мс и после отрисовки отправляет
`Date.now()` на сервер; приёмник определяет смену цвета в декодированном
видео, записывает свой `Date.now()` и вычитает метку с поправкой на
измеренный clock offset (offset 0 мс, RTT 2 мс на одном хосте). Входит:
X11 capture, кодирование, передача, декодирование, jitter buffer; не
входит: композитинг/вывод на экран клиента. Один выброс в каждом прогоне
— первая смена маркера (старт/первый keyframe); p95 по 17–18 переходам
поэтому чувствителен к выбросу. Для production к TURN-задержке добавится
сетевая часть и, возможно, TCP/TLS TURN; на мобильных — decode/вывод.

### CPU и память (sender-контейнер, если не указано иное)

| Режим | Контейнер, ядра (avg) | Chrome, ядра (avg) | GStreamer sidecar, ядра (avg/max) | Xvfb, ядра (avg) | cgroup memory |
|---|---:|---:|---:|---:|---:|
| Baseline: анимация Chrome, без WebRTC-viewer | 0.4835 | 0.3999 | 0 | 0.033 | peak 315.6 MiB (330.96 МБ) |
| H.264@15fps, активное окно | 0.7515 (вкл. старт) | 0.4647 | 0.1921 / 0.2892 | 0.053 | avg 415 MiB, max 425 MiB; sidecar RSS ~96 MiB |
| VP8@15fps, активное окно | 0.7168 (вкл. старт; 0.63–0.73 устоявш.) | 0.3516 | 0.2610 / 0.3587 | ~0.05 | avg 441 MiB, max 444.5 MiB; sidecar RSS ~116 MiB |
| H.264@30fps, активное окно | CPU-сэмплер не сохранился | — | — | — | — (отчёт/снимок есть) |

- В установившихся сэмплах H.264: суммарно 0.54–0.59 ядра, GStreamer
  0.18–0.20, Chrome 0.31–0.36. Baseline 0.48; т.е. в этом синтетическом
  сценарии суммарный CPU вырос умеренно (кодер частично «перекрыл»
  анимацию Chrome), но **sidecar сам по себе — ~0.19 ядра** на i5.
- В установившихся сэмплах VP8: суммарно 0.62–0.73 ядра, GStreamer
  0.25–0.36, Chrome 0.31–0.39. VP8-кодер примерно на 35–40% дороже
  H.264 (0.26 vs 0.19 ядра) при том же fps/битрейте и даёт больший
  jitter buffer; для CPU-бюджета H.264 предпочтительнее.
- `chromeRssMB` в `metrics` — сумма per-process RSS (двойной счёт общих
  страниц), не бюджет; для памяти используется cgroup `memory.current`:
  ~316 MiB baseline → ~425 MiB max (H.264) / ~445 MiB max (VP8) в стриме;
  прирост ~+110–130 MiB, в основном GStreamer (~96–116 MiB RSS).
- Приёмник (headless Chrome, локальный клиент, **не VPS**): в отдельном
  проверочном прогоне `docker stats` показывал ~3.2% CPU и ~754 MiB / 1 GiB
  в контейнере. На телефоне decode/память будут другими; не измерялось.
- Лимит CPU для PoC-sender был `--cpus 2`; тест с `--cpus 0.75` не
  завершён. В production лимит 0.75/слот — отдельный риск.
- Load average на хосте во время baseline: ~0.83 (12 логических CPU), т.е.
  измерения не были сильно загрязнены параллельной работой.

### Оценка для production (4 vCPU / 5 слотов)

Допущения: Xeon E5-2690 v4 ~1.69× медленнее i5-12400F на поток (PassMark
single-thread 2066 vs 3483); кодер однопоточный; конкуренция за vCPU и
steal на VPS не учтены.

- GStreamer sidecar: H.264 0.19 ядра на i5 → ~0.32 ядра на Xeon (0.29 max →
  ~0.49); VP8 0.26 → ~0.44 (0.36 max → ~0.61). 5 слотов H.264: ~1.6 ядра
  в среднем, до ~2.4 на пиках; VP8: ~2.2 в среднем, до ~3.0 на пиках.
- С учётом Chrome/Xvfb (baseline ~0.48 на i5 → ~0.8 на Xeon) суммарно
  ~0.9–1.0 ядра на слот при активной анимации → 5 слотов ≈ 4.5–5 ядер.
  На 4 vCPU это не помещается; production уже при load ~12.6 на 5
  Chrome/JPEG.
- WebRTC **заменяет** CDP JPEG, а не добавляется к нему (если отключать
  screencast при активном WebRTC); часть CPU/CDP-трафика уходит. Но
  сколько именно экономит отказ от CDP JPEG на реальных страницах — не
  измерено; чистый прирост sidecar ~0.3–0.35 ядра/слот остаётся.
- H.264@30fps: p50 150 мс, p95 226 мс, 2.5 Мбит/с; по сравнению с 15fps
  (p50 133.5, p95 302.5 с одним выбросом) разница в пределах шума
  локального прогона, а CPU не измерен. Для canary рекомендуется 15fps;
  30fps требует отдельного замера CPU и пользы для UX.
- Вывод: **на текущем 4 vCPU 5 одновременных WebRTC-потоков, скорее
  всего, нежизнеспособны**; реалистичны canary на 1 слот, 1280x720/800,
  10–15 fps, H.264; для 5 активных слотов — 8 vCPU или снижение
  разрешения/fps/битрейта. Требуется нагрузочный тест на VPS; память
  (+~0.1 GiB/слот, ~0.5 GiB на 5) — не главный лимит (8 GB хватает с
  запасом, если headed Chrome на реальных страницах не разрастётся;
  проверить).
- TURN: ~15 Мбит/с VPS-трафика при 5 потоках × 1.5 Мбит/с и relay с двух
  сторон; CPU TURN невелик, память ~десятки МБ; нужны порты/UFW/квоты.
- Размер образа: PoC-образ 1.89 GB; близкий Chrome-only диагностический
  образ (`rb-cfdiag-chrome:local`) — 1.58 GB; добавка GStreamer/Python/
  X-apps/утилит ~0.3 GB. В production browser-образ уже ~3.8–4.7 GB;
  ориентировочно +300 МБ. Точная дельта зависит от базового образа.

## 9. Безопасность

### Что добавляется в модель угроз

- **TURN** — новый публичный сервис: при слабых кредах/открытых peer-правилах
  превращается в SSRF/DoS-прокси во внутренние сети и cloud metadata.
  Меры: `use-auth-secret`, короткий TTL, привязка к пользователю/слоту,
  `denied-peer-ip`, `no-multicast-peers`, `no-loopback-peers`, квоты,
  TLS, мониторинг; UFW открывает только необходимые порты. TURN видит
  только зашифрованный DTLS-SRTP трафик и метаданные (IP/объём), не
  содержимое экрана.
- **Signaling** идёт по уже аутентифицированному WS (Origin, cookie,
  one-time ticket, bridge user↔slot). Нельзя принимать SDP/ICE от
  произвольного UI без привязки к bridge; `webrtc.*` валидировать Zod,
  ограничивать размеры/частоту; не логировать SDP/ICE (ufrag/pwd,
  fingerprint, TURN username); TURN-креды выдаёт только app.
- **Sidecar** не должен слушать сеть: только stdio/loopback; никаких
  пользовательских строк пайплайна (собирать элементы программно);
  TURN URL — только из доверенной конфигурации; валидировать XID/PID;
  sidecar запускается под `pwuser` в том же контейнере с `read_only`,
  `cap_drop`, `no-new-privileges`, seccomp. Совместимость GStreamer/
  Python с текущим seccomp и read-only rootfs **не проверялась**;
  GStreamer пишет registry/cache в `$HOME/.cache` (в production
  `HOME=/tmp`, tmpfs 256 МБ) — проверить в canary; `PYTHONDONTWRITEBYTECODE=1`.
- **X11 capture**: только XID, валидированный по PID/имени/геометрии;
  никогда root window; при сомнении — fallback; Xvfb per-slot уже даёт
  изоляцию. Захват не даёт доступа к чужим окнам, но X11-клиент в том же
  контейнере (Chrome) и так имеет доступ к дисплею.
- **DTLS-SRTP** обязательно; fingerprint в SDP; браузер проверяет;
  собственной криптографии нет. Не отключать проверку fingerprint.
- **Клиентские кандидаты/локальные IP**: `iceTransportPolicy: relay` и
  отбрасывание non-relay кандидатов снижают утечку локальных IP и
  исключают mDNS-проблемы; не давать клиенту выбирать произвольные
  ICE-серверы (SSRF/утечки).
- **Админ/чужие сессии**: WebRTC-поток только владельцу workspace; админ
  не получает новый канал просмотра; несколько viewer на слот не
  поддерживать; при отзыве сессии/замене соединения sidecar убивать.
- **Fallback**: при ошибке WebRTC не оставлять висящий sidecar/TURN-
  allocation; возвращаться на CDP JPEG; не открывать порты/сервисы.
- **Лицензии**: x264 GPL; OpenH264/VP8 — см. раздел 7. Google Chrome
  проприетарен; TURN — проверить условия эксплуатации.

### Остаточные риски

- Скомпрометированный browser-контейнер и так может читать Xvfb/Chrome;
  sidecar добавляет процессы/библиотеки (GStreamer/Python) — обновлять
  пакеты, сканировать образ, не монтировать лишнее.
- TURN-инфраструктура — единая точка отказа/нагрузки; при недоступности
  WebRTC падает, CDP JPEG остаётся.
- Видео показывает Chrome UI; это может раскрыть заголовки вкладок/URL
  в большей степени, чем текущий CDP-стрим (только страница). Учитывать
  при выборе crop/CDP-варианта и в политике приватности.
- Wireshark/метаданные TURN: IP пользователя и объём; не контент.
- DoS: поток 1.5 Мбит/с × 5 + TURN; квоты/лимиты обязательны.

## 10. Fallback и план canary

1. **Флаг**: `WEBRTC_STREAM=off|canary|on` (per-slot env), по умолчанию
   `off`. При `off` всё как сейчас (CDP JPEG). Не менять поведение
   существующих слотов без явного canary.
2. **UI**: кнопка/авто-попытка «низкая задержка»; если WebRTC не поднялся
   за 3–5 с (нет offer/answer, ICE failed, нет первого кадра) — закрыть
   PC, вернуться к JPEG; WS не рвать. При ошибке H.264 — один повтор с
   VP8. Показывать индикатор режима.
3. **Отключение CDP на время WebRTC**: остановить `Page.startScreencast`
   (или `visibility: hidden`), чтобы не дублировать CPU/трафик; при
   fallback — возобновить. Это также снижает суммарный CPU.
4. **Lifecycle**: sidecar стартует по `webrtc.start`, живёт до
   disconnect/stop/idle; при смене активной вкладки XID не меняется; при
   рестарте Chrome/агента — пересоздать; после отключения клиента убить
   sidecar (не ждать idle unload).
5. **Метрики**: время до первого кадра, fps/битрейт/потери, ICE state,
   CPU sidecar/контейнера, число fallback; логировать события, не SDP.
6. **Canary**: 1 слот с реальным Claude.ai/Cloudflare, реальный телефон
   (iOS Safari H.264 и Android Chrome), Wi-Fi/мобильная сеть, TURN relay.
   Замерить load average/CPU/память VPS, задержку, качество текста.
   Затем 2–3 слота; решение о 5 слотах — только после нагрузочного теста
   (вероятно, нужно 8 vCPU или снижение fps/res).
7. **Rollback**: выключить флаг/пересоздать контейнер; TURN-порты закрыть
   UFW; production-код при `off` не меняет поведение.
8. **TURN ops**: сертификаты TLS, мониторинг, квоты, обновление coturn,
   проверка `turnutils_uclient`; порты и профиль UFW — отдельное изменение
   production, требующее согласования.

## 11. Блокеры и что осталось проверить

**Блокеры для production (по убыванию):**

1. **TURN/сеть**: локально relay-only TURN проверен (coturn 4.7.0, HMAC,
   relay→relay, H.264/VP8, общий bridge и раздельные сети; см. follow-up).
   Production-блокер остаётся: нет развёрнутого TURN; UFW открывает только
   22/80/443; нужны coturn + media-сети + порты/UFW + TLS/`external-ip` +
   проверка `denied-peer-ip` на реальном relay-to-relay и нагрузочный тест.
2. **Capture ↔ viewport ↔ input**: локально кроп до страницы проверен для
   фиксированного viewport 1280x800 (и геометрия 1000x700): окно 1600x1000,
   страница `(4,87)–(1283,886)`, кроп `4,87,316,113`, ошибка кликов 0.5 px.
   Остаётся production-проверка: UI шлёт динамический `resize` (320–1920 ×
   240–1200), мобильная клавиатура, viewport больше natural-области окна,
   реальные страницы/попапы/меню; нужно зафиксировать viewport, пересобирать
   поток или откатываться на JPEG.
3. **CPU**: 4 vCPU, load ~12.6 уже сейчас; 5 WebRTC-потоков, вероятно, не
   помещаются; нужен canary/нагрузочный тест и, возможно, 8 vCPU или
   снижение fps/разрешения. Лимит 0.75 CPU/слот не проверен.
4. **Образ/эксплуатация**: +~300 МБ, GStreamer/Python в browser-образе,
   x264 GPL, read-only rootfs/seccomp/`cap_drop` совместимость,
   `webrtcsink` отсутствует; `--no-sandbox` только PoC.
5. **Pion**: собственный XID-драйвер не собран/не проверен; сравнение CPU
   с GStreamer не измерено.
6. **Клиенты**: iOS Safari/Android Chrome, реальные мобильные сети,
   autoplay/background, TURN/TLS fallback, decode/battery — не проверялись.
7. **Надёжность**: длительные сессии, утечки памяти, переподключения/
   ICE restart, поведение при рестарте Chrome, 5 слотов одновременно.

**Что проверено:** захват только окна Chrome; H.264 и VP8 E2E в Chrome 159
на 1280x800@15fps; H.264@30fps — рендеринг/задержка (без CPU-сэмплера);
ICE host→host; SDP/BUNDLE/DTLS-SRTP; CPU/RAM sender для baseline,
H.264@15fps и VP8@15fps на локальном i5; базовый поиск XID по PID;
read-only analysis TURN-топологии и конфигов (не запуск).

## 12. Минимальный план интеграции (если решим продолжать)

Только эскиз; production-файлы не менялись.

1. **Протокол**: добавить `webrtc.*` схемы в `packages/protocol/src/index.ts`;
   UI/agent/app — по разделу 5. Решить, использовать ли отдельный
   `POST /api/workspace/webrtc-config` или отдавать TURN-креды в
   `webrtc.config`/`webrtc.start` (последнее проще, но креды должны
   выдаваться только после auth и привязки к bridge).
2. **App**: в `apps/server` — выпуск короткоживущих TURN-кредов (HMAC),
   ретрансляция сообщений в `bridges.ts` (без медиа), лимиты/валидация,
   закрытие при disconnect/revoke/replaced, feature flag per slot
   (`WEBRTC_STREAM`/`WEBRTC_STREAM_SLOT_N`). Секреты TURN — только в app и
   coturn.
3. **Agent**: в `services/browser-agent` — XID discovery по PID (переиспользовать
   `find_chrome_window.py`/порт на Node или вызов xdotool), spawn sidecar
   (`webrtc_sender.py`), JSON-мост, lifecycle, таймауты/fallback, только
   `chrome-headed`; `chromium`-слоты — без WebRTC (или CDP-гибрид позже).
   Добавить `xdotool`/`x11-utils`; sidecar-файлы в образ.
4. **UI**: `WorkspacePage`/`browserConnection` — WebRTC-сессия, video
   overlay вместо canvas (или поверх), переключение JPEG↔WebRTC, повтор с
   VP8, fallback; сохранить ввод/вкладки/буфер/файлы на WS; `muted`,
   `playsinline`, автозапуск после user gesture; координаты — см. блокер 2.
5. **Образ**: `deploy/docker/browser-agent.Dockerfile` — GStreamer
   (tools/base/good/bad/ugly + nice), Python/PyGObject, xdotool/x11-utils,
   sidecar-скрипты; проверить `read_only`, seccomp, `cap_drop`, размер;
   рассмотреть OpenH264 вместо x264 (GPL) и Pion как альтернативу.
6. **TURN/сеть**: `docker-compose.yml`/`scripts/render-compose.mjs` — сервис
   `turn`, сети `media-N`, порты/UFW/сертификаты, `.env` (`TURN_*`);
   security review; НЕ включать в тот же релиз без отдельного canary.
7. **Тесты/метрики**: unit-тесты Zod/валидации/лимитов; E2E canary на
   одном слоте; нагрузочный тест 5 слотов на VPS; замеры CPU/load/latency на
   реальных страницах; mobile-матрица; проверка fallback.
8. **Rollout**: флаг off → canary 1 слот → 2–3 → решение по 5; rollback
   через флаг; документация для ops.

## 13. Ссылки и доказательства

- [`webrtc-integration-plan.md`](webrtc-integration-plan.md) — **follow-up
  27.12.2026:** выравнивание захвата/кроп, relay-only TURN, остаточные
  блокеры, дизайн `WEBRTC_STREAM`, чеклист canary на одном слоте.
- [`../webrtc-poc/results/turn-followup-summary.md`](../webrtc-poc/results/turn-followup-summary.md)
  — сводные замеры follow-up (H.264/VP8 × shared/isolated TURN, CPU, TURN
  bandwidth, snapshot alignment, coturn allocations).
- [`webrtc-poc/README.md`](../webrtc-poc/README.md) — как запустить, карта
  файлов, ограничения, найденные грабли.
- [`webrtc-poc/results/summary.md`](../webrtc-poc/results/summary.md) —
  сводная таблица измерений.
- [`webrtc-poc/results/capture-root.png`](../webrtc-poc/results/capture-root.png),
  [`capture-window.png`](../webrtc-poc/results/capture-window.png) — захват
  root vs окно Chrome.
- `results/report-h264-15fps-1280x800.json`,
  `results/report-vp8-15fps-1280x800.json`, `results/sdp-*.txt`,
  `results/metrics-baseline.json`, `results/metrics-h264-15fps-1280x800.json`.
- [`webrtc-poc/turn/README.md`](../webrtc-poc/turn/README.md) — TURN-схема,
  конфиги, чеклист безопасности.
- [`webrtc-poc/pion/`](../webrtc-poc/pion/) — экспериментальный Pion-сайдкар
  и X11-XID-драйвер (не собран/не проверен).
- [`docs/headed-google-chrome.md`](headed-google-chrome.md) — headed Chrome,
  Xvfb/fluxbox, текущий CDP-стрим.
- [`docs/architecture.md`](architecture.md) — WS/bridge, лимиты, изоляция.
- [`docs/security.md`](security.md), [`docs/operations.md`](operations.md) —
  сеть/UFW/секреты/эксплуатация.
- RFC 7742 (WebRTC video codecs, VP8 + H.264 Constrained Baseline):
  <https://datatracker.ietf.org/doc/rfc7742/>
- PassMark CPU comparison (i5-12400F vs Xeon E5-2690 v4):
  <https://www.cpubenchmark.net/compare/4681vs2780>
- GStreamer `ximagesrc`: <https://gstreamer.freedesktop.org/documentation/ximagesrc/>
- GStreamer `webrtcbin`: <https://gstreamer.freedesktop.org/documentation/webrtc/index.html>
- Pion MediaDevices: <https://github.com/pion/mediadevices>
- coturn: <https://github.com/coturn/coturn>
