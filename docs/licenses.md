# Сторонние компоненты и лицензии

## Код проекта

Владелец определяет условия передачи собственного кода с учётом лицензий
включённых компонентов. Перед распространением согласуйте лицензию или договор.

## Основные сторонние компоненты

| Компонент | Назначение | Лицензия |
|---|---|---|
| Node.js | среда выполнения | MIT |
| Fastify и плагины `@fastify/*` | HTTP/WebSocket-сервер | MIT |
| TypeScript | компилятор | Apache-2.0 |
| React, React DOM | UI | MIT |
| Vite | сборка UI | MIT |
| Zod | валидация схем | MIT |
| `ws` | WebSocket | MIT |
| `mime-types` | определение MIME | MIT |
| `@node-rs/argon2` | Argon2id для паролей | MIT |
| Playwright | управление Chromium | Apache-2.0 |
| grammY | Telegram Bot API-клиент и long polling | MIT |
| Chromium (в образе Playwright) | браузер | BSD-style и сторонние лицензии внутри Chromium |
| [Google Chrome](https://www.google.com/chrome/terms/) | headed-браузер | условия Google Chrome |
| [Pion WebRTC v4](https://github.com/pion/webrtc/blob/main/LICENSE) | ICE, DTLS, SRTP, RTCP | MIT |
| [X.Org](https://www.x.org/releases/current/doc/xorg-docs/License.html) | Xvfb, Xlib, Composite, Damage | преимущественно MIT/X11, проверять по пакетам |
| [GStreamer](https://gstreamer.freedesktop.org/documentation/frequently-asked-questions/licensing.html) | обработка видео | LGPL для ядра, внешние библиотеки лицензируются отдельно |
| [libx264](https://github.com/mirror/x264/blob/master/x264.h) | H.264 через [x264enc](https://gstreamer.freedesktop.org/documentation/x264/index.html) | GPL-2.0-or-later в данной сборке |
| [coturn](https://github.com/coturn/coturn/blob/master/LICENSE) | собственный TURN | BSD-3-Clause |
| Squid | egress-прокси | GPL-2.0-or-later |
| Nginx | TLS-терминация и reverse proxy на хосте | BSD-2-Clause |
| Certbot | сертификаты Let's Encrypt | Apache-2.0 |
| Docker Engine/Compose | контейнеры | Apache-2.0 |
| Ubuntu 24.04 / Debian bookworm slim | базовые образы | различные открытые лицензии |
| UFW, fail2ban | firewall и защита SSH на хосте | GPL/свободные лицензии |

## Передача медиастека

При работе через веб-интерфейс сотрудники получают поток. Бинарные файлы
`rb-media`, GStreamer и x264 остаются на VPS. Передача образа заказчику —
отдельный сценарий распространения. Различие разбирает
[разработчик x264](https://mailman.videolan.org/pipermail/x264-devel/2011-September/008832.html).

### Проверки перед передачей образов третьим лицам

1. Приложите лицензии и copyright-уведомления Pion, зависимостей из
   [go.mod](../services/media/go.mod) и системных пакетов. Для coturn сохраните
   условия и отказ от гарантий. Не используйте название или имена авторов для
   продвижения продукта без разрешения.
2. Уточните применимость GPL к связке `rb-media`, GStreamer и libx264.
   Подготовьте соответствующие исходники, инструкции сборки и тексты лицензий
   для компонентов под GPL. Проверьте возможность замены библиотек под LGPL.
   Если эти условия несовместимы с моделью поставки, рассмотрите
   [коммерческую лицензию x264](https://mailman.videolan.org/pipermail/x264-devel/2010-July/007508.html).
3. Отдельно проверьте право распространять Google Chrome и применимые
   патентные требования H.264 для территории и способа использования.

## Что важно учитывать

- **Squid** распространяется под GPL-2.0-or-later. В нашем проекте он используется
  как отдельная программа в отдельном контейнере; исходный код Squid не менялся,
  менялась только конфигурация. При распространении Docker-образа третьим лицам
  необходимо соблюдать GPL-обязательства для Squid (предоставить исходники/условия
  лицензии). Внутреннее использование на собственном VPS не является публичной
  дистрибуцией, но политику стоит согласовать с юристом.
- **Chromium** содержит множество сторонних компонентов; полный список доступен в
  самом Chromium/образе. Это самая быстро обновляемая часть системы.
- **npm-зависимости** поставляются с собственными `LICENSE` в `node_modules`. При
  публикации продукта нужно сформировать `NOTICE`/SBOM и приложить лицензии.
- **Пакеты Ubuntu/Debian**, входящие в образы, имеют собственные copyright-файлы
  (`/usr/share/doc/<package>/copyright`).

## Чего в проекте нет

- кода BrowserBox (проприетарный);
- кода Kasm Workspaces;
- AGPL-кода `remotebrowser/remotebrowser`;
- кода yvonuk/remotebrowser, Browservice, Surf или Syntropika;
- протоколов/библиотек для обхода антибот-защиты или неофициальных API Claude.

Сравнение архитектуры этих проектов приведено в [research.md](research.md).
Адаптации Neko и источники изменений Astra перечислены ниже.

## Проверка перед коммерческим распространением

1. Определить, будете ли вы передавать клиентам Docker-образы или только
   предоставлять сервис по сети.
2. Для GPL-компонентов (Squid и др.) проверить обязанности по предоставлению
   исходного кода и уведомлений.
3. Сформировать перечень версий/лицензий контейнеров и npm-пакетов.
4. Проверить условия Anthropic отдельно — см.
   [claude-compliance.md](claude-compliance.md).

Перечень обновлён 01.01.2027. Для юридической оценки конкретной поставки
обратитесь к специалисту.

## Media recovery • ревизии для релиза Astra, 01.01.2027

Исходники и тесты сверяли в указанных ревизиях. В корнях Neko, Selkies,
Pion WebRTC и interceptor отдельного файла NOTICE в просмотренных ревизиях
нет. Путь каждой ссылки фиксирует версию. Старт приложения не скачивает
код из этих репозиториев.

| Донор и ревизия | Файл и участок | Код проекта | Что использовано | Лицензия и уведомления |
|---|---|---|---|---|
| Neko 8b1cebb6a15001f40748206a413976b4273461ab | [webrtc.ts](https://github.com/m1k1o/neko/blob/8b1cebb6a15001f40748206a413976b4273461ab/client/core/src/transport/webrtc.ts#L55-L174), requestPeer, closePeer, onOffer, onPeerState и [тесты](https://github.com/m1k1o/neko/blob/8b1cebb6a15001f40748206a413976b4273461ab/client/core/src/transport/webrtc.test.ts#L228-L335) | [streamPlayer.ts](../apps/web/src/media/streamPlayer.ts), [streamPlayer.test.ts](../apps/web/test/streamPlayer.test.ts) | Адаптация жизненного цикла peer и сценариев повторного согласования. Роль offer сохраняет Pion. Изменены API, таймеры, очередь ранних кандидатов, поколения, обработка H.264, JPEG и формат тестов | [Apache-2.0](https://github.com/m1k1o/neko/blob/8b1cebb6a15001f40748206a413976b4273461ab/LICENSE). Изменения отмечены в заголовках и [уведомлении клиента](../apps/web/public/THIRD-PARTY-NOTICES.txt), которое Vite копирует в сборку. В файлах нет дополнительных условий |
| Neko 8b1cebb6 | [streamsink.go](https://github.com/m1k1o/neko/blob/8b1cebb6a15001f40748206a413976b4273461ab/server/internal/capture/streamsink.go#L273-L295), addSubscriptionToMaps | [encoder.go](../services/media/encoder.go), decodableStart | Идея допуска первого ключевого кадра. Собственный контроль SPS/PPS перед IDR в Annex B одного отправителя | Apache-2.0, код пакета internal не включали |
| Selkies 9c4761d2b5da00fa27e77a24f04bf8d8ae92c163 | [resumed-frame.ts](https://github.com/selkies-project/selkies/blob/9c4761d2b5da00fa27e77a24f04bf8d8ae92c163/web/selkies-web-core/lib/resumed-frame.ts#L38-L93), createResumedFrame | [resumedFrame.ts](../apps/web/src/media/resumedFrame.ts), watchFrames, [тесты](../apps/web/test/resumedFrame.test.ts) | Независимая реализация по браузерным API и тестам. Отдельный наблюдатель на поток, отмена, проверка шкалы времени, при отсутствии метаданных требуется продвижение показа | [MPL-2.0](https://www.mozilla.org/en-US/MPL/2.0/FAQ/). В поставляемый JS не включали исходный код либо переработанный файл Selkies |
| Selkies 9c4761d2 | [x11/mod.rs](https://github.com/selkies-project/selkies/blob/9c4761d2b5da00fa27e77a24f04bf8d8ae92c163/crates/pixelflux/src/x11/mod.rs#L178-L272), ShmSurface, wait_for_frame, grab_frame и пул, [pace.rs](https://github.com/selkies-project/selkies/blob/9c4761d2b5da00fa27e77a24f04bf8d8ae92c163/crates/pixelflux/src/pace.rs#L178-L224), FramePace::windowed | [capture.c](../services/media/capture.c), [main.go](../services/media/main.go), encoder.go | Идея ожидания изменений с ограничением частоты. Собственный poll с eventfd и единственным владельцем кадра, проверка PID и области окна | MPL-2.0, без Rust-исходников |
| Selkies 9c4761d2 | [pipeline.rs](https://github.com/selkies-project/selkies/blob/9c4761d2b5da00fa27e77a24f04bf8d8ae92c163/crates/pixelflux/src/pipeline.rs#L793-L832), cleanup_frames, paint_over_improves | [quality.go](../services/media/quality.go) | Сравнение подходов. После остановки восстанавливаем собственный профиль разрешения, отдельного слоя уточнения нет | MPL-2.0, без переноса |
| GStreamer 566b2b2ea3e588e1bd7266d122d9457e1c705bad | [ximageutil.c](https://github.com/GStreamer/gstreamer/blob/566b2b2ea3e588e1bd7266d122d9457e1c705bad/subprojects/gst-plugins-good/sys/ximage/ximageutil.c#L369-L485) и [gstximagesrc.c](https://github.com/GStreamer/gstreamer/blob/566b2b2ea3e588e1bd7266d122d9457e1c705bad/subprojects/gst-plugins-good/sys/ximage/gstximagesrc.c#L731-L746) | capture.c, try_shared, read_pixels, detach_shared | Сверка жизненного цикла XImage. Написано на публичном API [MIT-SHM](https://www.x.org/releases/current/doc/xextproto/shm.html) для разрешённого pixmap, локальные ссылки GstMemory и запасной XGetImage | В заголовках проверенных файлов LGPL v2+, исходные фрагменты не переносили. Динамические библиотеки остаются в серверном образе |
| Pion webrtc v4.2.30, interceptor v0.1.53 и Neko 8b1cebb6 | [пример WebRTC](https://github.com/pion/webrtc/blob/v4.2.30/examples/bandwidth-estimation-from-disk/main.go#L65-L94), [interceptor.go](https://github.com/pion/webrtc/blob/v4.2.30/interceptor.go#L33-L74), [GCC](https://github.com/pion/interceptor/blob/v0.1.53/pkg/gcc/send_side_bwe.go#L113-L145), [pacer](https://github.com/pion/interceptor/blob/v0.1.53/pkg/gcc/leaky_bucket_pacer.go#L103-L155), [manager.go](https://github.com/m1k1o/neko/blob/8b1cebb6a15001f40748206a413976b4273461ab/server/internal/webrtc/manager.go#L239-L277), [peer.go](https://github.com/m1k1o/neko/blob/8b1cebb6a15001f40748206a413976b4273461ab/server/internal/webrtc/peer.go#L125-L246) | [bwe_test.go](../services/media/bwe_test.go), TestPassiveTWCC | Публичный API Pion и идея пассивного NoOpPacer. Только тест. Одна регистрация стандартных обработчиков. Рабочий отправитель без дополнительной очереди | Pion MIT, Copyright (c) 2026 The Pion community, Neko Apache-2.0. Собственный тест, версии зависимостей закреплены в go.mod и go.sum |
| KasmVNC 680256ead9d24b429529c22d63879bd96ead8e43 | [ComparingUpdateTracker.cxx](https://github.com/kasmtech/KasmVNC/blob/680256ead9d24b429529c22d63879bd96ead8e43/common/rfb/ComparingUpdateTracker.cxx#L693) | Нет включённых файлов | Рассмотрена идея сравнения областей. Оставили XDamage | GPL v2+, исходники и транспорт не включались |

Для передачи серверных образов применим отдельный перечень выше. Веб-клиент
отдаёт текст [лицензии Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0)
по пути `/THIRD-PARTY-NOTICES.txt`.
