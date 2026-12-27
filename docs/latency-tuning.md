# Тюнинг пресетов, качества JPEG и CPU-квоты

Дополнение к [latency-measurement.md](latency-measurement.md) и
[performance-optimization.md](performance-optimization.md): свип пресетов
`low`/`balanced`/`high`, чувствительности к CPU-квоте браузерного контейнера и
контролируемых tradeoff'ов «качество JPEG ↔ интервал кадров».

Измерения выполнены **27.12.2026** на локальном E2E-стенде
(`docker-compose.e2e.yml`, проект `remote-browser-e2e`, один слот) на коде
**`5c37233`**. На момент старта работ HEAD ветки был `87762a2`, по ходу работы
ветка ушла на `91bd7ce`; оба коммита не меняют app/services/packages/compose
(только docs/CI/security/результаты), поэтому код стенда остался `5c37233`.
Production, общий `docker-compose.yml`, production-профили и общие пресеты
**не изменялись**; коммитов и push не было.

> **TL;DR**
>
> 1. **Пресеты менять не нужно.** При квоте `0.75 CPU` все три пресета упираются
>    в квоту (`browser-1` 74,7–75,1 % CPU, **100 % периодов throttled**).
>    `low` (45/160) даёт 5,06 FPS и худшую анимационную задержку (p50 214,45 мс),
>    `high` (84/40) — те же ~10 FPS, но +39 % к размеру кадра и +42 % к битрейту
>    (10,20 Мбит/с) и худший p99. `balanced` (68/70) — разумный компромисс
>    по умолчанию.
> 2. **Снижение качества и укорочение интервала при 0.75 CPU не помогают
>    задержке/FPS.** `52/70`: кадр −18,7 %, битрейт −18,7 %, FPS 9,93 (как у
>    balanced), p50 192,85 мс (в пределах шума). `60/55` и `68/50`: FPS 10,0,
>    p50 205,65 / 221,15 мс; минимальный интервал между кадрами 81–83 мс, то есть
>    порог 55/50 мс вообще не срабатывает — Chrome при 0.75 CPU просто не отдаёт
>    кадры чаще ~10 Гц.
> 3. **Узкое место — CPU-квота, но с порогом.** `1.0 CPU` (два прогона):
>    10,02–10,32 FPS, p50 156,70–162,05 мс, `browser-1` 99,7–100,0 % CPU и
>    98–100 % throttled — выигрыш на грани межпрогонного шума. `1.5 CPU`:
>    **11,79 FPS**, p50 **92,30 мс**, p95 143,75, p99 150,71 мс, `browser-1`
>    139,3 % CPU, throttled 43,4 % — вот здесь появляется запас. Но даже 1,5 CPU
>    на один браузер не даёт 20–30 FPS (потолок balanced — 14,3 FPS по интервалу
>    70 мс).
> 4. **Для 5 пользователей на 4 vCPU** 5 × 0.75 = 3,75 ядра — это уже предел
>    хоста; 5 × 1.0 = 5 ядер и 5 × 1.5 = 7,5 ядра не помещаются. Настройкой
>    пресетов/качества цель «5 × 20–30 FPS» на текущей инфраструктуре не
>    достигается. Рекомендация: оставить `0.75 CPU` и `balanced` по умолчанию,
>    а для плавной анимации — либо временно повышать квоту активным сессиям
>    (1–2 пользователя, 1.5 CPU), либо менять транспорт/разрешение/сложность
>    анимации; адаптивный авто-выбор качества по данным не оправдан.
> 5. **Статичные страницы не затронуты:** p50 27,35–32,10 мс во всех 10 прогонах,
>    `browser-1` на статике 6–7 % CPU. Проблема только у непрерывно
>    анимированных страниц (синтетическая latency-страница — худший случай).
> 6. **Уменьшение viewport (1280×900 локально) не помогло:** animated p50 203,45 мс,
>    FPS 10,02, кадр 84,99 KiB (−3,8 %), CPU по-прежнему 75 % / 100 % throttled;
>    выигрыш только в единицах процентов трафика, не в задержке. См. §3.4.

## 1. Стенд и методика

Использован существующий harness (`scripts/testing/latency/`):
50 измеряемых нажатий на сценарий, 3 прогрева, окно анимации 10 с, интервал
750 мс, 1440×804 remote viewport, `docker-compose.e2e.yml`, 50/50 успешных проб
в каждом прогоне. Метрики — те же, что в
[latency-measurement.md](latency-measurement.md): input→display (client
`WebSocket.send()` → первый `drawImage()` с ожидаемым цветом центрального
тайла), FPS доставленных кадров, размер кадра, битрейт, cgroup CPU/RAM и
`nr_throttled`, серверный `frameStats`, HTTP RTT и WS ping/pong.

Локальный хост: Windows 11, i5-12400F (12 логических CPU), Docker Desktop
29.10.1 / Compose 5.8.1, Playwright Chromium 160.0.8195.19. Браузерный контейнер
`browser-1` — E2E-образ (`BROWSER_ENGINE=chromium`), лимиты `mem_limit=1g`,
`cpus=0.75` в общем compose. Все прогоны выполнялись **последовательно**, один
стек за раз (`run-latency.mjs` сам делает `down -v` до и после).

### Что именно менялось (и где)

Общий worktree не трогали: созданы два временных worktree от `5c37233`:

- `D:\rb-tuning-base` — чистый, для прогонов пресетов на уже собранных образах
  `:e2e` (`--no-build`);
- `D:\rb-tuning` — копия для экспериментов, в ней:
  - `docker-compose.e2e.yml`: `image: remote-browser-agent:tuning`,
    `cpus: ${TUNING_BROWSER_CPUS:-0.75}` у `browser-1` и
    `STREAM_PRESET_OVERRIDE: "${TUNING_STREAM_PRESET:-}"`;
  - `services/browser-agent/src/browserManager.ts`: добавлена только
    экспериментальная функция `streamPresetFor()` — при
    `STREAM_PRESET_OVERRIDE="<jpeg>,<interval>"` она подменяет эффективный
    пресет; без переменной возвращается штатный `STREAM_PRESETS[quality]`.
    **Общий `packages/protocol/src/index.ts` не менялся**;
  - `scripts/testing/latency/measure-latency.mjs`: сохранение PNG-снимка
    декодированного remote-canvas (native 1440×804) и метаданных
    `settings.tuning` в отчёт; сам harness в основном checkout не менялся.

Полный diff временного worktree сохранён:
[`tuning-patch.diff`](../scripts/testing/latency/results/tuning/tuning-patch.diff);
статус — [`tuning-worktree-status.txt`](../scripts/testing/latency/results/tuning/tuning-worktree-status.txt).
Отчёты прогонов из `D:\rb-tuning` поэтому имеют `git.clean=false` и
`trackedChanges` с этими тремя файлами; отчёты пресетов из `D:\rb-tuning-base`
чистые (`5c37233 clean`).

### Образы

- Пресеты `low`/`balanced`/`high` гонялись через `--repo-dir D:\rb-tuning-base
  --no-build` на текущих `:e2e` образах. Перед этим проверено, что образ
  `remote-browser-agent:e2e` (`0cb5feede920…`, создан 11:34) содержит код
  `5c37233`: `STREAM_PRESETS` в `/app/packages/protocol/dist/index.js` —
  `low 45/160, balanced 68/70, high 84/40`; в
  `/app/services/browser-agent/dist/browserManager.js` есть
  `FRAME_QUIET_MS = 200` и `queuePendingScreencastFrame` (фикс `5c37233`).
- Для экспериментов с квотой и пресетами один раз собран
  `remote-browser-agent:tuning` (ID `sha256:2288741434a3…`, 08:53:34Z) из
  `D:\rb-tuning`; при пустом `STREAM_PRESET_OVERRIDE` поведение идентично
  `5c37233`. ID образов — в
  [`images.json`](../scripts/testing/latency/results/tuning/images.json);
  `app`/`egress` использовались из `:e2e` без пересборки.

## 2. Точные команды

Создание worktree и сборка (из `D:\claude remote`):

```powershell
git worktree add --detach D:\rb-tuning-base 5c37233
git worktree add --detach D:\rb-tuning 5c37233
New-Item -ItemType Junction -Path D:\rb-tuning\node_modules -Target 'D:\claude remote\node_modules'
# правки docker-compose.e2e.yml, browserManager.ts, measure-latency.mjs в D:\rb-tuning
docker compose -f D:\rb-tuning\docker-compose.e2e.yml build browser-1
```

Пресеты (чистый base-worktree, существующие `:e2e` образы):

```powershell
$env:TUNING_VARIANT='low-075'; $env:TUNING_BROWSER_CPUS='0.75'
Remove-Item Env:TUNING_STREAM_PRESET -ErrorAction SilentlyContinue
node D:\rb-tuning\scripts\testing\latency\run-latency.mjs `
  --repo-dir D:\rb-tuning-base --no-build --quality low `
  --label tuning-low-075 `
  --out 'D:\claude remote\scripts\testing\latency\results\tuning\low-075.json' `
  --probes 50 --probe-interval-ms 750 --animation-window-ms 10000 `
  --screenshots-dir 'D:\claude remote\scripts\testing\latency\results\tuning\screenshots'
```

Аналогично `--quality balanced` → `balanced-075.json` и `--quality high` →
`high-075.json` (метки `tuning-balanced-075`, `tuning-high-075`).

Квота CPU (tuning-worktree, `--no-build`, пресет не переопределяется):

```powershell
$env:TUNING_VARIANT='balanced-100'; $env:TUNING_BROWSER_CPUS='1.0'
Remove-Item Env:TUNING_STREAM_PRESET -ErrorAction SilentlyContinue
node D:\rb-tuning\scripts\testing\latency\run-latency.mjs `
  --repo-dir D:\rb-tuning --no-build --quality balanced `
  --label tuning-balanced-100 `
  --out 'D:\claude remote\scripts\testing\latency\results\tuning\balanced-100.json' `
  --probes 50 --probe-interval-ms 750 --animation-window-ms 10000 `
  --screenshots-dir 'D:\claude remote\scripts\testing\latency\results\tuning\screenshots'
```

`balanced-100-r2` — повтор того же с `TUNING_BROWSER_CPUS='1.0'`;
`balanced-150` — с `TUNING_BROWSER_CPUS='1.5'`.

Tradeoff'ы качества/интервала (tuning-worktree, `TUNING_BROWSER_CPUS='0.75'`):

```powershell
$env:TUNING_VARIANT='jpeg52-70-075'; $env:TUNING_BROWSER_CPUS='0.75'; $env:TUNING_STREAM_PRESET='52,70'
node D:\rb-tuning\scripts\testing\latency\run-latency.mjs `
  --repo-dir D:\rb-tuning --no-build --quality balanced `
  --label tuning-q52-70-075 `
  --out 'D:\claude remote\scripts\testing\latency\results\tuning\q52-70-075.json' `
  --probes 50 --probe-interval-ms 750 --animation-window-ms 10000 `
  --screenshots-dir 'D:\claude remote\scripts\testing\latency\results\tuning\screenshots'
```

Так же выполнены `TUNING_STREAM_PRESET='60,55'` → `q60-55-075.json` и
`'68,50'` → `q68-50-075.json`.

Сводка и сравнение читаемости:

```powershell
node scripts/testing/latency/results/tuning/summarize-tuning.mjs
& 'C:\Users\11111\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe' `
  scripts/testing/latency/results/tuning/make-readability.py
```

Проверка, что переопределение применилось: размер кадра `q52/70` — 71,83 KiB
против 88,35 KiB у balanced (тот же интервал 70 мс); статичный снимок `q68/50`
**побайтно совпадает** с balanced (546 359 байт, тот же JPEG 68); в `high`
(интервал 40 мс) минимальный зазор между кадрами 40,3 мс, тогда как при 0.75 CPU
у balanced/q60/q68 минимальный зазор 81–84 мс. Для `q60/55` и `q68/50` интервал
55/50 мс так и не стал активным ограничением — кадры физически не успевают
приходить чаще ~80 мс. Квота подтверждается cgroup-метриками: `browser-1`
99,7–100,0 % при 1.0 CPU и 139,3 % при 1.5 CPU (при 0.75 — 74,7–75,1 %).

## 3. Результаты

Полные данные — в [`summary.md`](../scripts/testing/latency/results/tuning/summary.md),
[`summary.json`](../scripts/testing/latency/results/tuning/summary.json) и
исходных JSON-отчётах. В таблицах ниже: animated и static — input→display
p50/p95/p99; FPS и кадр/битрейт — фаза анимации 10 с; CPU/throttled — cgroup
`browser-1` за фазу; gap p50/min — интервал между доставленными кадрами.

### 3.1 Пресеты при квоте 0.75 CPU (текущий код)

| Пресет | Animated p50/p95/p99, мс | Static p50/p95/p99, мс | FPS | Кадр avg/max, KiB | Мбит/с | browser CPU / throttled | browser / app RAM, MiB |
|---|---:|---:|---:|---:|---:|---:|---:|
| `low` 45/160 | 214,45 / 348,82 / 384,92 | 27,35 / 36,15 / 43,82 | 5,06 | 66,42 / 67,47 | 2,75 | 74,75 % / 100 % | 246,3 / 99,9 |
| `balanced` 68/70 | 187,80 / 270,55 / 286,55 | 29,80 / 34,38 / 49,45 | 9,93 | 88,35 / 90,37 | 7,19 | 75,14 % / 100 % | 199,9 / 49,4 |
| `high` 84/40 | 185,55 / 283,32 / 345,11 | 29,45 / 36,11 / 39,20 | 10,13 | 122,87 / 125,75 | 10,20 | 74,72 % / 100 % | 195,1 / 50,2 |

- `low` экономит 62 % битрейта (2,75 против 7,19 Мбит/с), но интервал 160 мс
  режет поток до ~5 FPS и ухудшает анимационную задержку; CPU при этом всё равно
  100 % throttled — качество не освобождает квоту.
- `high` даёт +39 % к размеру кадра и +42 % к битрейту при том же FPS; p95/p99
  хуже balanced (345 против 287 мс по p99). Заметный выигрыш качества на этом
  стенде не окупается трафиком и CPU.
- Все прогоны: `coalesced=0`, `dropped=0`, client buffer ≤ 131 B.
  HTTP RTT p50 1,90–2,65 мс, WS ping/pong p50 2,10–2,30 мс (p95 периодически
  шумит до 26–54 мс). App CPU 3,75–4,59 %, egress 0,89–1,02 %; память — в
  пределах лимитов. Транспорт и буферы не являются ограничением.

### 3.2 Чувствительность к CPU-квоте (balanced)

| Квота | Прогон | Animated p50/p95/p99, мс | Static p50, мс | FPS | Кадр avg, KiB | Мбит/с | browser CPU / throttled | gap p50/min, мс |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 0.75 | `tuning-balanced-075` | 187,80 / 270,55 / 286,55 | 29,80 | 9,93 | 88,35 | 7,19 | 75,14 % / 100 % | 99,8 / 84,0 |
| 1.0 | `tuning-balanced-100` | 156,70 / 268,54 / 367,31 | 30,45 | 10,32 | 88,41 | 7,47 | 99,72 % / 98 % | 99,0 / 68,9 |
| 1.0 | `tuning-balanced-100-r2` | 162,05 / 236,81 / 260,49 | 32,10 | 10,02 | 88,40 | 7,26 | 100,02 % / 100 % | 100,5 / 82,6 |
| 1.5 | `tuning-balanced-150` | 92,30 / 143,75 / 150,71 | 30,60 | 11,79 | 88,38 | 8,54 | 139,31 % / 43,4 % | 82,7 / 68,0 |

- При 0.75 CPU квота насыщена на 100 %. При 1.0 CPU браузер по-прежнему
  упирается в квоту (98–100 % throttled): FPS почти не растёт (10,02–10,32),
  p50 снижается до 156,70–162,05 мс, но исторический разброс balanced при 0.75
  CPU в предыдущих сессиях — 164,5–199,2 мс (baseline 164,50/178,25, after
  199,15, этот свип 187,80), так что выигрыш 1.0 CPU на грани шума.
- При 1.5 CPU появляется реальный запас: 11,79 FPS, p50 92,30 мс, p95 143,75,
  p99 150,71; `browser-1` использует 139–142 % CPU, throttled падает до 43–54 %;
  gap p50 82,7 мс. Потолок balanced по интервалу — 14,3 FPS, то есть даже 1.5 CPU
  не выбирает его полностью.
- Статика не зависит от квоты: p50 29,8–32,1 мс, `browser-1` на статике ~6–7 % CPU.
  Значит, ограничение — производство/рендер/кодирование кадров при непрерывной
  анимации, а не путь ввода, app или сеть.
- Память: `browser-1` 195–204 MiB в анимации (лимит 1 GiB), app ~47–52 MiB;
  узким местом память не является.

### 3.3 Контролируемые tradeoff'ы качества/интервала при 0.75 CPU

| Вариант | Animated p50/p95/p99, мс | Static p50/p95, мс | FPS | Кадр avg/max, KiB | Мбит/с | browser CPU / throttled | gap p50/min, мс | PSNR static vs q84 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `balanced` 68/70 | 187,80 / 270,55 / 286,55 | 29,80 / 34,38 | 9,93 | 88,35 / 90,37 | 7,19 | 75,14 % / 100 % | 99,8 / 84,0 | 34,04 дБ |
| 52/70 | 192,85 / 271,59 / 320,30 | 30,20 / 36,48 | 9,93 | 71,83 / 73,16 | 5,84 | 75,06 % / 100 % | 100,6 / 82,1 | 33,32 дБ |
| 60/55 | 205,65 / 285,55 / 339,23 | 31,30 / 45,66 | 10,03 | 78,89 / 80,38 | 6,48 | 74,71 % / 100 % | 99,7 / 83,4 | 33,35 дБ |
| 68/50 | 221,15 / 282,60 / 339,09 | 31,40 / 37,02 | 10,03 | 88,40 / 90,52 | 7,26 | 74,96 % / 100 % | 101,8 / 81,4 | 34,04 дБ |
| `high` 84/40 (для PSNR) | — | — | — | — | — | — | — | опорный |

- Единственный измеримый эффект снижения качества при 0.75 CPU — экономия
  трафика: `52/70` даёт −18,7 % к размеру кадра и битрейту (5,84 против
  7,19 Мбит/с), FPS и p50 не меняются. `60/55` и `68/50` не дают ни роста FPS,
  ни снижения задержки: интервал 55/50 мс не является ограничителем, пока
  браузер отдаёт кадры раз в ~100 мс; p50 в пределах шума/хуже.
- `q68/50` статичный снимок побайтно совпадает с balanced (тот же JPEG 68),
  а animated-кадр отличается только фазой анимации — контроль корректности
  подмены качества.
- Читаемость (PNG-снимки декодированного canvas 1440×804, 1:1):
  [`readability-comparison.png`](../scripts/testing/latency/results/tuning/readability-comparison.png)
  и [`readability-metrics.json`](../scripts/testing/latency/results/tuning/readability-metrics.json).
  PSNR относительно `high` (q84): `low` 32,32 дБ, `q52` 33,32, `q60` 33,35,
  `balanced` 34,04. Визуально на 1:1 `low`/q52 дают заметные артефакты вокруг
  мелкого текста (ореолы/блочность), но текст остаётся читаемым; `balanced`/q68
  выглядят чисто; `high` — эталон. Для делового текста безопасная зона — q60–68;
  q45 — только как аварийный режим экономии трафика.

### 3.4 Уменьшение viewport (1280×900)

Дополнительный прогон `viewport-1280x900.json` (тот же код `5c37233`, balanced,
`0.75 CPU`; локальный viewport 1280×900, remote viewport стал ~1280×770):
animated **203,45 / 282,55 / 313,32 мс**, static 29,85 / 39,60 мс, FPS 10,02,
кадр 84,99 KiB (−3,8 % к 88,35), битрейт 6,97 Мбит/с, browser CPU 75,07 % /
100 % throttled. Улучшения задержки нет (p50 в пределах/хуже шума), экономия
трафика единичные проценты — уменьшение разрешения не является рычагом для
latency-цели при текущей квоте. Один прогон, control RTT p95 62 мс (шумный).

## 4. Выводы и рекомендация

### Пресеты

**Оставить текущие пресеты без изменений:** `low 45/160`, `balanced 68/70`,
`high 84/40`; по умолчанию — `balanced`.

- `balanced` — единственный пресет, который при 0.75 CPU даёт одновременно
  ~10 FPS и приемлемые p50/p95/p99 при разумном трафике 7,2 Мбит/с. `low`
  ухудшает анимационную задержку и FPS; `high` не даёт FPS и увеличивает
  трафик/нагрузку.
- **Адаптивный/авто-выбор качества по данным не оправдан.** Снижение JPEG
  (45–60) при 0.75 CPU не снижает throttling и не улучшает latency/FPS
  (проверено на 45, 52, 60, 68); уменьшение интервала (55/50) тоже не помогает,
  пока кадры не успевают производиться. Единственный полезный адаптивный
  сценарий — экономия трафика на слабых каналах (тогда это выбор `low`/52 по
  сети, а не по задержке); для latency-цели адаптация качества не даёт эффекта
  без снижения стоимости рендера/захвата.
- Если продукту нужен именно меньший трафик при сохранении ~10 FPS, `JPEG 52/70`
  — разумный компромисс (−19 % трафика, PSNR −0,72 дБ, текст читаем), но это
  решение по bandwidth, а не по latency; менять default без продуктового
  требования не рекомендуется.

### CPU и 5 пользователей

- На текущем 4-vCPU VPS при 5 слотах квота `0.75 CPU` — это 3,75 ядра из 4,
  то есть максимум справедливого дележа (плюс app/egress ~0,2–0,3 ядра).
  Квоты 1.0 и 1.5 на все 5 браузеров требуют 5 и 7,5 ядер соответственно и
  физически не помещаются на хост; production-стресс из
  [performance-optimization.md](performance-optimization.md) уже показывает
  насыщение хоста при 4–5 активных сессиях.
- Повышение квоты помогает только при наличии запаса: `1.0 CPU` практически
  не выводит из throttling (98–100 %), а `1.5 CPU` даёт 11,79 FPS и p50 92,3 мс
  на одном браузере. Даже 1.5 CPU не достигает 20–30 FPS (потолок balanced
  14,3 FPS). Для цели «5 × 20–30 FPS» потребуются одновременно больше CPU
  (существенно больше 1,5 ядра на браузер), меньший интервал/другой транспорт
  или существенно более лёгкая страница; на текущей инфраструктуре это
  недостижимо.
- Практическая рекомендация: **оставить `0.75 CPU` и `balanced` для 5
  одновременных пользователей** и честно ожидать ~10 FPS на непрерывно
  анимированных страницах и ~30 мс на статичных/формах. Если одновременно
  активны 1–2 пользователя с тяжёлой анимацией, операционно можно временно
  поднимать квоту их браузерам до ~1.5 CPU (2 × 1.5 = 3 ядра, остаётся запас
  app/egress) вручную через `docker update --cpus` (см. [operations.md](operations.md),
  §7.1); compose-квота вернётся при пересоздании контейнера. Массово поднимать
  квоту всем пяти слотам нельзя.
- Для дальнейшего снижения анимационной задержки при том же CPU более
  перспективны уменьшение числа пикселей/разрешения remote viewport, упрощение
  непрерывной анимации на стороне контента или WebRTC (см.
  [webrtc-poc-notes.md](webrtc-poc-notes.md)); тюнинг JPEG/интервала в текущем
  транспорте исчерпан. Вариант с viewport 1280×800 в этот свип не входил
  (см. ограничения).

## 5. Ограничения

- **Один локальный хост, один слот.** Замеры сделаны на i5-12400F (12 логических
  CPU), а не на 4-vCPU VPS; квота контейнера соблюдается, но абсолютные значения
  и планировщик Docker Desktop/WSL2 могут отличаться от VPS. Многозапускового
  свипа с 5 одновременными браузерами не было; выводы для 5 пользователей
  опираются на арифметику квот и single-slot измерения.
- **Шум стенда.** 50 проб на сценарий и 10-секундное окно FPS дают ограниченную
  выборку для p95/p99; межпрогонный разброс p50 при 0.75 CPU — десятки мс
  (164,5–199,2 мс по историческим прогонам), p95/p99 и WS ping p95 заметно
  шумят. Хост не изолировался от фоновой нагрузки ОС/Docker Desktop (кроме
  последовательных прогонов и удалённых временных контейнеров). Поэтому выигрыш
  1.0 CPU по p50 трактуется как пограничный; 1.0 CPU повторён дважды, 1.5 CPU —
  один раз. `q68/50` один раз был прерван внешним `down` E2E-стека (по событиям
  Docker контейнеры остановлены через ~0,4 с после старта замера;
  `ECONNREFUSED` на логине) и успешно повторён; сохранён только успешный отчёт.
  Других внешних помех в остальных прогонах не зафиксировано.
- **RAM — грубая оценка.** На фазу берётся один `docker stats --no-stream` сэмпл
  плюс cgroup `memory.current`; значения `browser-1` 191–264 MiB и app 47–110 MiB
  не показывают тренда от пресета/квоты (например, app в `low` дал 99,9 MiB против
  ~49 MiB в остальных) и трактуются как шум сэмпла. Лимиты не достигались
  (1 GiB у browser-1, 512 MiB у app), OOM не было; память не является узким
  местом.
- **Синтетическая latency-страница — худший случай.** Непрерывный `rAF`-цикл
  (движущиеся scanline/runner/ring) на плотном дашборде заставляет Chrome
  постоянно перерисовывать 1440×804; это не типичная статичная форма/документ.
  Статичный сценарий (p50 27–32 мс, браузер ~6–7 % CPU) показывает, что путь
  ввода/отображения в порядке; ограничение относится к непрерывной анимации.
- **Движок браузера.** E2E использует Playwright Chromium 160
  (`BROWSER_ENGINE=chromium`), production — `chrome-headed` Google Chrome.
  Относительные сравнения пресетов/квот внутри одного движка корректны, но
  абсолютные FPS/CPU в production могут отличаться; headed Chrome в этом свипе
  не измерялся.
- **Экспериментальная обвязка.** Снимки и `settings.tuning` добавлены в
  временную копию harness; `STREAM_PRESET_OVERRIDE` — только временный hook в
  `D:\rb-tuning` (в общем коде и `STREAM_PRESETS` его нет). Отчёты tuning-прогонов
  имеют `git.clean=false` и перечисляют изменённые файлы. Tuning-образ
  `remote-browser-agent:tuning` не попадает в `environment.images` отчёта
  (harness фиксирует только теги `:e2e`), поэтому его ID сохранён отдельно в
  `images.json`; при пустом override поведение совпадает с `5c37233`.
- **Читаемость.** Снимки — это декодированный canvas (native 1440×804),
  сохранённый как lossless PNG, а не физический скан-аут и не скриншот всего
  рабочего стола. PSNR относительно q84 — грубый прокси; субъективная оценка
  «читаемо/нечитаемо» сделана по 1:1-кропам, без пользовательского
  исследования. Для анимированных кадров PSNR не используется (разные фазы
  анимации).
- **Проверено частично:** viewport 1280×900 — один прогон (§3.4), без выигрыша;
  production `chrome-headed`, 5 одновременных сессий с разными квотами,
  длительные прогоны/утечки и adaptive-политика в коде не проверялись. Production не
  изменялся и не перезапускался; его состояние на момент отчёта — вне рамок
  этого свипа.

## 6. Артефакты

Все новые файлы — под `scripts/testing/latency/results/tuning/`:

- `low-075.json`, `balanced-075.json`, `high-075.json` — пресеты при 0.75 CPU
  (5c37233, чистый base-worktree, `:e2e` образы);
- `balanced-100.json`, `balanced-100-r2.json`, `balanced-150.json` — квота CPU
  при balanced;
- `q52-70-075.json`, `q60-55-075.json`, `q68-50-075.json` — tradeoff'ы
  качества/интервала;
- `viewport-1280x900.json` — дополнительный прогон с уменьшенным локальным
  viewport;
- `summary.md`, `summary.json` — сводные таблицы и метаданные (генерируются
  `summarize-tuning.mjs`);
- `screenshots/` — 18 PNG-снимков canvas (animated + static для каждого прогона;
  включая `balanced-100-r2`), native 1440×804;
- `readability-comparison.png`, `readability-metrics.json`,
  `make-readability.py` — сравнение читаемости и PSNR;
- `logs/` — полные логи прогонов и сборки образа;
- `tuning-patch.diff`, `tuning-worktree-status.txt`,
  `base-worktree-status.txt`, `images.json` — воспроизводимость и провенанс.

Временные worktree `D:\rb-tuning-base`, `D:\rb-tuning`, tuning-образ
`remote-browser-agent:tuning`, контейнеры/volumes `remote-browser-e2e*` после
работ удалены; общий worktree содержит только новые файлы в этих результатах и
`docs/latency-tuning.md`. Коммитов/push не было.
