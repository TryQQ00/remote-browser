# Развёртывание на Ubuntu VPS

Инструкция рассчитана на один хост Ubuntu 22.04/24.04 x86_64. Базовый
Compose запускает Chromium с WebSocket/JPEG, пять слотов и лимит в три
одновременных подключения. Для WebRTC/H.264 с Google Chrome выполните
также [настройку видео](#видео-webrtc-и-turn). Перед изменениями проверьте
действующие службы, сетевые маршруты и запас CPU, памяти и диска.

Состояние базовой установки от 22.12.2026 зафиксировано в
[истории проверок](security.md#11-что-уже-проверено-а-что-нет). Настройки
отдельного VPS и результаты измерений WebRTC приведены в
[отчёте о выпуске](webrtc-release.md).

## 0. Что понадобится

- Доступ по SSH с правами root или sudo.
- Статический публичный IPv4-адрес VPS. Покупка домена не требуется.
- Telegram Bot Token и имя бота от @BotFather.
- Числовой Telegram ID основного администратора, если хотите настроить его
  вход через `.env`.
- Адрес электронной почты для Let's Encrypt по желанию.
- Доступ к портам 22 (или вашему SSH-порту), 80/tcp, 443/tcp из интернета.
- Исходники проекта на сервере, например в `/opt/remote-browser`.

Проверьте доступность локального порта `127.0.0.1:3000` для `app` и 80/443
для Nginx. Compose также резервирует по UDP-порту на слот (42001–42005 для
пяти), по умолчанию на loopback. Для локального coturn проверьте доступность
3478/UDP и 3478/TCP на публичном IPv4 и диапазона 49160–49191/UDP на хосте.

## 1. Аудит сервера (ничего не меняет)

Загрузите проект на сервер и выполните:

```bash
cd /opt/remote-browser
sudo bash scripts/audit-vps.sh
```

Проверьте:

- версию Ubuntu, ядро, CPU/RAM/диск;
- какие сервисы уже работают и какие порты слушают 80/443/3000;
- установлены ли Docker, Nginx, Certbot, UFW, fail2ban;
- текущую конфигурацию SSH и способ входа (ключ/пароль, root/sudo);
- существующие Nginx-сайты и сертификаты;
- состояние firewall.

Если на сервере уже есть Nginx-сайты, не удаляйте и не перезаписывайте их. Наш сайт
добавляется отдельным `server`-блоком для конкретного IP или домена. Если порт 80/443 уже
занят другим веб-сервером, нужно сначала согласовать схему портов/проксирования.

## 2. Публичный IP (и запасной бесплатный поддомен)

Проверьте, что VPS доступен из интернета по статическому адресу и что порты 80/443
не заняты другим сервисом. HTTP-01 проверка Let's Encrypt для IP-сертификата
подключается к `http://<IP>/.well-known/acme-challenge/...`, поэтому на время выпуска
порт 80 должен быть открыт.

Основной вариант — сертификат Let's Encrypt **непосредственно на IP-адрес**. С
января 2026 года такие сертификаты общедоступны; для них используется профиль
`shortlived` (срок действия 160 часов). Certbot должен быть версии **5.4+**:
поддержка IP через webroot появилась в этой версии, а Nginx/Apache-инсталляторы
Certbot IP пока не поддерживают. Поэтому ниже Certbot ставится в отдельный venv, а
конфигурацией Nginx управляет этот проект.

Вместо IP-сертификата можно использовать поддомен DuckDNS. Эта схема также
требует входящего HTTP для webroot и HTTPS для приложения.

1. Создайте поддомен в DuckDNS и направьте его A-записью на публичный IP.
2. В `.env` укажите `PUBLIC_ORIGIN=https://<имя>.duckdns.org`.
3. Выпустите обычный сертификат на имя: `scripts/issue-certificate.sh
   <имя>.duckdns.org` (скрипт сам выберет доменный режим вместо IP).
4. В Nginx подставьте это же имя вместо IP.

Не используйте самоподписанные сертификаты и временные туннели в production.

## 3. Пакеты

Если Docker ещё не установлен, установите его по официальной инструкции
[Docker Engine для Ubuntu](https://docs.docker.com/engine/install/ubuntu/) (пакеты
`docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin`,
`docker-compose-plugin`). Не запускайте непроверенные сторонние установочные скрипты.

Пакеты, нужные для Nginx/TLS/защиты:

```bash
sudo apt-get update
sudo apt-get install -y curl openssl nginx python3 python3-venv python3-pip ufw fail2ban
```

Установите современный Certbot в `/opt/certbot` (системный пакет Ubuntu может не
поддерживать IP через webroot):

```bash
sudo python3 -m venv /opt/certbot
sudo /opt/certbot/bin/pip install --upgrade pip
sudo /opt/certbot/bin/pip install 'certbot>=5.4'
sudo ln -sfn /opt/certbot/bin/certbot /usr/local/bin/certbot
```

Проверка:

```bash
docker version
docker compose version
nginx -v
certbot --version
/opt/certbot/bin/certbot --version
```

Версия Certbot должна быть 5.4 или новее. Пакет `python3-certbot-nginx` для IP-режима
не используется.

### Docker и VPN/раздельные маршруты

Если на VPS есть TUN/VPN-интерфейс с маршрутами `0.0.0.0/1` и `128.0.0.0/1`
(например, `rdpmres`), Docker может не запуститься с ошибкой
`all predefined address pools have been fully subnetted`. Проверьте:

```bash
sudo journalctl -u docker.service --no-pager -n 40
```

Перед изменениями проверьте пересечения пулов с действующими сетями.
Сохраните существующие параметры Docker. Пример для новой установки без
файла `/etc/docker/daemon.json` использует [шаблон проекта](../deploy/host/docker-daemon.json).
Перезапуск Docker затрагивает все контейнеры на хосте.

```bash
if sudo test ! -e /etc/docker/daemon.json
then
  sudo install -m 0644 deploy/host/docker-daemon.json /etc/docker/daemon.json
  sudo systemctl reset-failed docker.service docker.socket
  sudo systemctl restart docker
  sudo docker network ls
fi
```

Убедитесь, что выбранные пулы не пересекаются с сетями VPS; при необходимости
замените `10.200.0.0/16`/`10.201.0.0/16`. Этот шаг не нужен, если `docker network ls`
работает со стандартными пулами. Шаблон входит в `deploy/` и сохраняется в архиве
конфигурации backup.

## 4. Файлы проекта и `.env`

Рекомендуемый каталог — `/opt/remote-browser` (от него зависят systemd-юниты для
бэкапа). Владелец — root, режим каталога — `0755`; `.env` — `0600`.

```bash
sudo mkdir -p /opt/remote-browser
sudo chown root:root /opt/remote-browser
# скопируйте/распакуйте исходники в /opt/remote-browser
cd /opt/remote-browser
sudo chmod +x scripts/*.sh deploy/letsencrypt/reload-nginx.sh
sudo bash scripts/init-env.sh 203.0.113.10
```

`init-env.sh` отказывается перезаписывать существующий `.env`, принимает IPv4 или
домен и генерирует три случайных 256-битных секрета (`AGENT_SHARED_SECRET`,
`INTERNAL_API_SECRET`, `BOT_INTERNAL_SECRET`), не печатая их. Из master-секретов
каждый браузерный контейнер получает только производные секреты своего слота; они
заранее вычисляются в `.secrets/agent-slot-N.env` (`0700`/`0600`). Замените
`203.0.113.10` на публичный IP вашего VPS.

На существующей установке при отсутствии файлов слотов либо ротации
секретов выполните `sudo bash scripts/render-slot-secrets.sh`. Пересоздайте
сервисы, чьи переменные изменились. Не публикуйте содержимое `.env`,
`.secrets/` и развёрнутую конфигурацию Compose.

Сверьте значения в `.env` с параметрами вашей установки.

- `PUBLIC_ORIGIN` должен быть ровно `https://<ваш-публичный-IP>` (или HTTPS-домен);
- `COOKIE_SECURE=true`;
- `APP_NODE_ENV=production`;
- `START_URL` — например, `https://claude.ai/` (при условии соблюдения правил
  Anthropic, см. [claude-compliance.md](claude-compliance.md));
- при желании задайте `BROWSER_LOCALE=ru-RU` и `BROWSER_TIMEZONE=Europe/Moscow`.
- `MAX_ACTIVE_WORKSPACES=3` и `WORKSPACE_RECONNECT_GRACE_SECONDS=30`
  определяют лимит и резерв после обрыва. Количество слотов для профилей
  задаёт генератор Compose. См. [изменение лимита](media-admin.md#лимит-подключений).
- `BROWSER_CPUS` задаёт квоту всего контейнера браузера. По умолчанию
  в Compose она равна 1,5 CPU. Подбирайте её по результатам измерений.
- `IDLE_UNLOAD_MINUTES` — минуты без подключённого клиента до выгрузки Chromium
  (по умолчанию 120; `0` отключает выгрузку). Бездействие ввода и длительные
  вычисления при подключённом клиенте таймер не запускают.
- `SHARED_QUOTA_BYTES` (1 GB) и `SHARED_FILE_RETENTION_DAYS` (365 дней) ограничивают
  общую папку документов; личные файлы используют `USER_QUOTA_BYTES` и
  `FILE_RETENTION_DAYS`.

Заполните параметры Telegram в `.env`.

```dotenv
# Токен от @BotFather получает только контейнер bot.
TELEGRAM_BOT_TOKEN=...
# Имя бота без @ используется в приглашениях.
TELEGRAM_BOT_USERNAME=my_bot
TELEGRAM_ADMIN_ID=
TELEGRAM_ADMIN_USERNAME=admin
```

`TELEGRAM_BOT_TOKEN` получает только контейнер `bot`. Для вызовов API
через `bot-ctl` бот и `app` используют `BOT_INTERNAL_SECRET`. Бот получает
обновления через long polling. Настройка webhook и маршрута Nginx ему не нужна.

По умолчанию ссылка действует 5 минут, сеанс — 7 дней, приглашение — сутки.
Эти сроки задают `MAGIC_LINK_TTL_MINUTES`, `SESSION_TTL_HOURS` и
`TELEGRAM_INVITE_TTL_MINUTES` в `.env`.

Не копируйте в production локальный тестовый `.env` с `COOKIE_SECURE=false`.

### Telegram администратора

Для [повышенных сотрудников](../README.md#вход-администратора) вход по уже
разрешённой привязке работает и при пустом `TELEGRAM_ADMIN_ID`.

Чтобы настроить вход основного администратора напрямую, укажите в
`TELEGRAM_ADMIN_ID` его числовой Telegram ID, а в `TELEGRAM_ADMIN_USERNAME` —
логин в веб-панели (по умолчанию `admin`). Эти ID и учётная запись
зарезервированы друг за другом. Убедитесь, что ID принадлежит владельцу
учётной записи и не привязан к другому пользователю. Он также используется
для кнопки «Написать администратору». Примените изменения в `app` и `bot`.

## 5. Запуск контейнеров

```bash
cd /opt/remote-browser
sudo docker compose config --quiet
sudo docker compose up -d --build
sudo docker compose ps
```

Дождитесь `healthy` у `app`, `egress-proxy` и всех `browser-1…5`. Контейнер
`bot` без `TELEGRAM_BOT_TOKEN` останется в состоянии `unhealthy`. После
заполнения токена выполните `sudo docker compose up -d bot`
и проверьте `sudo docker compose ps`.

```bash
curl -fsS http://127.0.0.1:3000/healthz
```

Первый администратор создаётся до Nginx:

```bash
sudo docker compose exec app node apps/server/dist/cli.js create-admin --username admin
```

Команда один раз печатает временный пароль. Сохраните его в менеджере паролей; при
первом входе система потребует его сменить. Пароль не сохраняйте в shell history и не
передавайте через мессенджеры.

> Если приложение не стартует, смотрите `docker compose logs app` и
> `docker compose logs browser-1`. В production `LOG_LEVEL=info`; не включайте
> `debug` на постоянной основе.

## 6. Nginx: HTTP-bootstrap и TLS на публичный IP

Установите сниппет и временный HTTP-конфиг:

```bash
cd /opt/remote-browser
PUBLIC_HOST=203.0.113.10
sudo install -d -m 0755 /var/www/html
sudo install -m 0644 deploy/nginx/remote-browser-proxy.conf /etc/nginx/snippets/remote-browser-proxy.conf
sudo sed "s|__PUBLIC_HOST__|${PUBLIC_HOST}|g" deploy/nginx/remote-browser-http.conf.template \
  | sudo tee /etc/nginx/sites-available/remote-browser >/dev/null
sudo ln -sfn /etc/nginx/sites-available/remote-browser /etc/nginx/sites-enabled/remote-browser
sudo nginx -t
sudo systemctl reload nginx
```

Выпуск сертификата на IP (или на домен, если выбран запасной вариант):

```bash
sudo bash scripts/issue-certificate.sh "$PUBLIC_HOST"
```

Скрипт проверяет Certbot 5.4+, устанавливает deploy-hook и для IPv4 использует
`--preferred-profile shortlived --ip-address <IP>`. Без второго аргумента ACME-аккаунт
регистрируется без e-mail (`--register-unsafely-without-email`); при желании передайте
адрес вторым аргументом.

Проверьте, что сертификат создан:

```bash
sudo certbot certificates
```

Установите hook перезагрузки Nginx при продлении (это также делает
`issue-certificate.sh`; команда приведена для проверки):

```bash
sudo install -m 0755 deploy/letsencrypt/reload-nginx.sh \
  /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
```

Установите финальный TLS-конфиг:

```bash
sudo sed "s|__PUBLIC_HOST__|${PUBLIC_HOST}|g" deploy/nginx/remote-browser.conf.template \
  | sudo tee /etc/nginx/sites-available/remote-browser >/dev/null
sudo nginx -t
sudo systemctl reload nginx
```

Включите автоматическое продление. IP-сертификат живёт 160 часов, поэтому проверка
выполняется несколько раз в сутки; Certbot сам решает, пора ли продлевать:

```bash
cd /opt/remote-browser
sudo install -m 0644 deploy/systemd/remote-browser-certbot-renew.service /etc/systemd/system/
sudo install -m 0644 deploy/systemd/remote-browser-certbot-renew.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now remote-browser-certbot-renew.timer
sudo systemctl list-timers remote-browser-certbot-renew.timer
```

Проверка TLS и редиректа:

```bash
curl -I "http://${PUBLIC_HOST}"
curl -I "https://${PUBLIC_HOST}"
curl -sI "https://${PUBLIC_HOST}/healthz" | grep -Ei 'strict-transport|permissions-policy'
sudo ss -lntp | grep -E ':443|:80'
```

Ожидаемо: HTTP → 301 на HTTPS; HTTPS отвечает 200; HSTS присутствует. Nginx должен
быть включён в автозапуск (`systemctl enable --now nginx` обычно уже сделано пакетом).
Для IP-сертификата проверьте, что браузер не показывает предупреждение о сертификате
и что `openssl s_client -connect <IP>:443` возвращает сертификат с IP в SAN.

Проверка закрытого internal-контура:

```bash
curl -s -o /dev/null -w '%{http_code}\n' "https://${PUBLIC_HOST}/internal/status"
```

Ожидаемо `404`.

Опциональная проверка ограничителя частоты Magic Link (из-за него возможны ответы 429):

```bash
for i in $(seq 1 40); do
  curl -sk -o /dev/null -w '%{http_code}\n' -X POST \
    -H 'Content-Type: application/json' \
    --data '{"token":"invalidinvalidinvalidinvalidinvalidinvalidinvalid"}' \
    "https://${PUBLIC_HOST}/api/auth/magic-link/consume"
done | sort | uniq -c
```

## 7. Firewall, fail2ban, SSH

Сначала узнайте фактический SSH-порт из аудита. Не включайте firewall, пока не
убедитесь, что правило для SSH корректно (иначе можно потерять доступ).

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
sudo ufw status verbose
```

Если SSH слушает нестандартный порт, используйте `sudo ufw allow <порт>/tcp`
вместо `sudo ufw allow OpenSSH` до включения UFW.
Проверьте, что в списке нет лишних разрешений.

fail2ban:

```bash
sudo systemctl enable --now fail2ban
sudo fail2ban-client status sshd
```

SSH-hardening выполняйте только после того, как проверили вход по ключу в отдельной
сессии и убедились, что root/sudo-доступ не потерян. Пример:

```bash
sudo tee /etc/ssh/sshd_config.d/99-remote-browser-hardening.conf >/dev/null <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
X11Forwarding no
MaxAuthTries 3
LoginGraceTime 20
EOF
sudo sshd -t
sudo systemctl reload ssh
```

`PermitRootLogin prohibit-password` оставляет root-вход по ключу. Если политика
требует входить через отдельного sudo-пользователя, настройте это отдельно и не
теряйте доступ. Парольный вход по SSH следует отключить после добавления ключей.

### Видео WebRTC и TURN

1. Начните со свободного тестового слота. Для слота 2 задайте
   `BROWSER_ENGINE_SLOT_2=chrome-headed`, `STREAM_TRANSPORT_SLOT_2=webrtc`,
   `WEBRTC_FALLBACK_ENABLED=true` и `WEBRTC_PUBLIC_IP` с реальным IPv4
   интерфейса VPS. Для привязки порта используйте IP даже при HTTPS на домене.
   Подробности и порядок запуска — в [инструкции администратора](media-admin.md#настройка-webrtc-и-turn).
2. Сверьте правила хоста, Docker и провайдера. Для прямого пути нужен
   входящий UDP на порт `42000 + номер слота` у `app` (42002 для слота 2).
   Для локального coturn дополнительно нужен 3478/UDP и 3478/TCP.
   В схеме с coturn на том же VPS пакеты от 49160–49191/UDP к медиапортам
   приложения идут внутри хоста. Не публикуйте порты CDP, агентов или Squid.
3. Для TURN настройте `TURN_URLS`, отдельный `TURN_SECRET` и проект
   `rb-prod-turn` по [инструкции coturn](media-admin.md#локальный-coturn).
   Базовый `docker compose up` этот сервис не запускает.
4. [Примените настройки](media-admin.md#перезапуск-и-откат) затронутых
   агентов и приложения. Если контейнеры выходят в интернет через туннель,
   проверьте обратный маршрут до клиента и путь от coturn до приложения.
5. Проверьте **WebRTC**, **H264**, `playing` и рост счётчика кадров при
   прокрутке, затем повторите проверку через TURN на тестовом стенде.
   Только после этого расширяйте набор слотов и [проверяйте нагрузку](media-admin.md#расширение-после-апгрейда).

#### Дополнительная маршрутизация при туннеле

Для хоста с раздельной маршрутизацией в проекте есть
[сценарий](../deploy/host/media-route.sh) и
[служба systemd](../deploy/systemd/remote-browser-media.service).
Они рассчитаны на `/opt/remote-browser`, проект `remote-browser`, один
контейнер `app` и уже существующую таблицу с нужным маршрутом по умолчанию
(`MEDIA_ROUTE_TABLE`, по умолчанию 2026). До первой установки проверьте
таблицу и свободные приоритеты 92 и 121 через `ip -4 route show table 2026`
и `ip -4 rule list`. При стандартной маршрутизации этот шаг пропустите.

```bash
cd /opt/remote-browser
sudo install -m 0644 deploy/systemd/remote-browser-media.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now remote-browser-media.service
sudo systemctl status remote-browser-media.service --no-pager
```

После пересоздания `app` или изменения числа слотов на таком хосте
выполните `sudo systemctl restart remote-browser-media.service`.
Служба обновляет правила с учётом IP контейнера и диапазона UDP-портов.

## 8. Ежедневные бэкапы

```bash
cd /opt/remote-browser
sudo install -m 0644 deploy/systemd/remote-browser-backup.service /etc/systemd/system/
sudo install -m 0644 deploy/systemd/remote-browser-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now remote-browser-backup.timer
sudo systemctl start remote-browser-backup.service
sudo systemctl status remote-browser-backup.service --no-pager
```

Скрипт делает согласованный снимок SQLite через `VACUUM INTO`, копирует
его в `backups/` на хосте и удаляет временный файл внутри контейнера.

- Архив `config-*.tar.gz` содержит `.env`, `.secrets/` при наличии,
  `docker-compose.yml` и каталог `deploy/`. Отдельный `docker-compose.turn.yml`
  сохраните вместе с соответствующей версией исходников.
- Личные файлы (`/app/data/files`) и общая папка (`/app/data/shared-files`)
  сохраняются одним архивом `files-*.tar.gz`, если каталоги существуют.
- По умолчанию скрипт удаляет архивы старше 14 дней. Срок задаёт `KEEP_DAYS`.
- Каталог `backups` принадлежит root и имеет права `0700`, архивы — `0600`.

Архив конфигурации содержит секреты приложения, Telegram, агентов и,
при настройке TURN, секрет и конфигурацию coturn. Ограничьте доступ
к архивам. Тома профилей браузеров в резервную копию не входят.

Для проверки содержимого каталога достаточно `sudo ls -lah backups`.
Команда ниже заменяет текущую БД и каталоги файлов. Проверяйте восстановление
на отдельном стенде с согласованной парой архивов.

```bash
sudo bash scripts/restore.sh \
  backups/db-YYYYMMDDTHHMMSSZ.sqlite.gz \
  backups/files-YYYYMMDDTHHMMSSZ.tar.gz
```

`restore.sh` останавливает `app`, сверяет SHA-256 при копировании снимка
в том и заменяет БД. Второй аргумент запускает замену личных и общих файлов.
После успешного восстановления скрипт запускает `app`. Состояние хоста,
профили, настройки Nginx, TLS, TURN и `.env` восстанавливаются отдельно.

Обязательно настройте зашифрованную копию вне VPS (например, `gpg`/`age` + объектное
хранилище). Архив `config-*.tar.gz` содержит `.env` с секретами.

## 9. Проверка после развёртывания

Это перечень действий для проверки конкретного сервера. Зафиксируйте
результат каждого применимого пункта отдельно.

1. `sudo docker compose ps` — сервисы базового проекта `healthy` после настройки
   бота. Если включён coturn, проверьте отдельно
   `sudo docker compose -p rb-prod-turn -f docker-compose.turn.yml ps turn`.
2. `curl -fsS https://<PUBLIC_HOST>/healthz` — `{"status":"ok",...}`.
3. HTTP перенаправляется на HTTPS; сертификат валиден; HSTS присутствует.
4. `/internal/status` снаружи возвращает 404.
5. Администратор входит, меняет временный пароль, создаёт двух сотрудников.
6. Два сотрудника одновременно входят при достаточном лимите. У каждого
   свой браузер и вкладки. Ввод и прокрутка одного не видны второму.
7. Перезапуск рабочего места из админки: UI переподключается, браузер стартует
   заново, открытые вкладки восстанавливаются из профиля.
8. Файл, загруженный сотрудником A, не отображается у B и недоступен B по прямому
   URL.
9. Из удалённого браузера запрос к `http://169.254.169.254` и к внутренним адресам
   не проходит.
10. `sudo ufw status`, `fail2ban-client status sshd`, `systemctl list-timers
    remote-browser-certbot-renew.timer remote-browser-backup.timer`.
11. Бэкап создаётся, восстановление на тестовой копии/стенде проверено, копия
    сохранена вне сервера в зашифрованном виде.
12. В логах нет паролей, URL посещённых страниц, содержимого страниц и буфера обмена.
13. В браузере нет предупреждения сертификата; сертификат выписан на IP и продлевается
    таймером `remote-browser-certbot-renew.timer`.
14. Администратор создал приглашение Telegram, сотрудник привязал аккаунт, администратор
    явно разрешил вход; бот выдал ссылку, браузер открылся после подтверждения, а
    отзыв доступа закрыл активный WebSocket и показал уведомление на странице входа.
15. Токены Magic Link и приглашений отсутствуют в журналах Nginx, app и bot, в
    адресной строке после подтверждения и в `Referer`.
16. Администратор подготовил свободный слот, вручную вошёл на тестовый сайт,
    завершил подготовку и передал слот сотруднику; после входа сотрудника вход на
    сайте сохранился, повторная настройка не потребовалась.
17. Общая папка документов доступна сотрудникам, общий файл виден другому
    сотруднику, но не удаляется им; личный файл по-прежнему недоступен другому.
18. Chromium запускается с sandbox (в `docker compose exec browser-1` нет флага
    `--no-sandbox` в командной строке); при `IDLE_UNLOAD_MINUTES=0` браузер не
    выгружается после отключения клиента.
19. После перезапуска проверьте восстановление адресов вкладок и отдельно
    состояние входа в тестовый сайт. Срок входа зависит также от самого сайта.
20. На тестовом стенде при лимите 3 подключите троих пользователей.
    Четвёртый получает сообщение о занятости, остальные продолжают работу.
    Проверьте повторный вход после освобождения места и счётчики в `/admin/status`.
21. Для WebRTC проверьте воспроизведение, выбранный маршрут, точность ввода
    и переход на JPEG. Выполните [минутную проверку телефонов](media-admin.md#минутная-проверка-на-телефоне).
22. На тестовой учётной записи проверьте [вход после повышения](testing.md#11-вход-через-telegram-после-повышения).

Подробные сценарии и ожидаемые результаты — в
[testing.md](testing.md). Операционные процедуры — в [operations.md](operations.md).

## 10. Обновление

Перед обновлением:

```bash
cd /opt/remote-browser
sudo bash scripts/backup.sh
```

Сохраните предыдущий тег образов, версию исходников, конфигурацию и
перечень назначений. Проверьте, что при обновлении останутся прежние номера
слотов и имена томов. Команды для полного обновления в окно обслуживания
выполняйте после обновления исходников.

```bash
sudo docker compose config --quiet
sudo docker compose build --pull
sudo docker compose up -d
sudo docker compose ps
curl -fsS http://127.0.0.1:3000/healthz
```

Если установлена служба маршрутизации, обновите её правила после пересоздания
`app`. Проверьте состояние сервисов, вход и поток. Для обновления локального
coturn используйте отдельный проект `rb-prod-turn`. При старте `app` применяет
необходимые миграции SQLite. Сверьте пользователей, сеансы и назначения
с состоянием до обновления.

## 11. Откат

Если проблема только в видео, выполните [быстрый откат на JPEG](media-admin.md#перезапуск-и-откат).
Он меняет настройки `app` с сохранением браузерных профилей. Для полного
отключения WebRTC отдельно проверьте необходимость в coturn, публичных UDP-портах
и правилах маршрутизации.

Для отката версии верните сохранённые образы (`IMAGE_TAG`), совместимую
конфигурацию и соответствующие исходники. Пересоздайте сервисы, сохраняя
тома. Автоматического отката миграций SQLite нет. Если предыдущая версия
несовместима с текущей схемой, заранее согласуйте потерю изменений после
снимка и восстановите согласованную резервную копию. При смене движка
сверьтесь с [порядком восстановления профиля](headed-google-chrome.md#профиль-и-rollback).
Повторите [проверки](#9-проверка-после-развёртывания) для выбранного режима.
