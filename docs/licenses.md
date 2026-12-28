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
- кода yvonuk/remotebrowser, Neko, Browservice, Surf или Syntropika;
- протоколов/библиотек для обхода антибот-защиты или неофициальных API Claude.

Исследованные проекты использовались только для сравнения архитектуры и лицензий;
см. [research.md](research.md).

## Проверка перед коммерческим распространением

1. Определить, будете ли вы передавать клиентам Docker-образы или только
   предоставлять сервис по сети.
2. Для GPL-компонентов (Squid и др.) проверить обязанности по предоставлению
   исходного кода и уведомлений.
3. Сформировать перечень версий/лицензий контейнеров и npm-пакетов.
4. Проверить условия Anthropic отдельно — см.
   [claude-compliance.md](claude-compliance.md).

Перечень обновлён 28.12.2026. Для юридической оценки конкретной поставки
обратитесь к специалисту.
