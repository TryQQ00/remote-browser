# Развёртывание на Ubuntu VPS

> **Статус.** Инструкция применена к production VPS 22.12.2026: Docker/Compose,
> Nginx с реальным Let's Encrypt IP-сертификатом, пять browser-слотов, Telegram-бот,
> UFW, fail2ban, таймеры продления сертификата и бэкапа, первичный администратор.
> Публичный IP, токены и пароли намеренно не хранятся в репозитории. Оставшиеся
> операционные шаги (реальный Telegram deep-link пользователя, offsite-бэкап,
> SSH-hardening после проверки ключа) перечислены в
> [security.md](security.md#11-что-уже-проверено-а-что-нет).

Целевой сервер: Ubuntu 22.04/24.04 x86_64, 4 vCPU, 8 GB RAM, 80 GB SSD. Сервис
рассчитан на один хост. Перед изменениями обязательно выполните аудит, чтобы не
затронуть уже работающие сервисы.

## 0. Что понадобится

- root/sudo-доступ по SSH;
- статический публичный IPv4-адрес VPS (покупка домена не требуется);
- Telegram Bot Token и имя бота от @BotFather;
- Telegram User ID администратора для контактной ссылки в боте (необязательно);
- адрес электронной почты для Let's Encrypt (необязательно: можно зарегистрировать
  ACME-аккаунт без e-mail);
- доступ к портам 22 (или вашему SSH-порту), 80/tcp, 443/tcp из интернета;
- исходники проекта на сервере (например, в `/opt/remote-browser`).

Сервис использует порт `127.0.0.1:3000`. Убедитесь, что он и порты 80/443 свободны
или освободите/переназначьте их после аудита.

## 1. Аудит сервера (ничего не меняет)

Загрузите проект на сервер и выполните:

```bash
cd /opt/remote-browser
sudo bash scripts/audit-vps.sh | tee /root/remote-browser-audit.txt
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

Если IP-сертификат выпустить невозможно (например, IP не статический или 80/443
закрыты), используйте постоянный бесплатный поддомен DuckDNS:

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
sudo apt-get install -y openssl nginx python3 python3-venv python3-pip ufw fail2ban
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

Для такого хоста используйте явные пулы из шаблона
[`deploy/host/docker-daemon.json`](../deploy/host/docker-daemon.json):

```bash
sudo install -m 0644 deploy/host/docker-daemon.json /etc/docker/daemon.json
sudo systemctl reset-failed docker.service docker.socket 2>/dev/null || true
sudo systemctl restart docker
docker network ls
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

Для существующей установки после обновления кода выполните
`sudo bash scripts/render-slot-secrets.sh` (скрипт читает master-секреты из `.env`
и пересоздаёт `.secrets/`), затем пересоздайте browser-контейнеры. Каталог `.secrets`
не попадает в Git/Docker build и не должен быть доступен пользователям.

Проверьте:

```bash
sudo grep -E '^(PUBLIC_ORIGIN|COOKIE_SECURE|APP_NODE_ENV|START_URL|BROWSER_LOCALE|BROWSER_TIMEZONE|TELEGRAM_BOT_USERNAME|TELEGRAM_ADMIN_ID|MAGIC_LINK_TTL_MINUTES|TELEGRAM_INVITE_TTL_MINUTES|SESSION_TTL_HOURS|IDLE_UNLOAD_MINUTES|SHARED_QUOTA_BYTES|SHARED_FILE_RETENTION_DAYS)=' .env
```

- `PUBLIC_ORIGIN` должен быть ровно `https://<ваш-публичный-IP>` (или HTTPS-домен);
- `COOKIE_SECURE=true`;
- `APP_NODE_ENV=production`;
- `START_URL` — например, `https://claude.ai/` (при условии соблюдения правил
  Anthropic, см. [claude-compliance.md](claude-compliance.md));
- при желании задайте `BROWSER_LOCALE=ru-RU` и `BROWSER_TIMEZONE=Europe/Moscow`.
- `IDLE_UNLOAD_MINUTES` — минуты без подключённого клиента до выгрузки Chromium
  (по умолчанию 120; `0` отключает выгрузку). Бездействие ввода и длительные
  вычисления при подключённом клиенте таймер не запускают.
- `SHARED_QUOTA_BYTES` (1 GB) и `SHARED_FILE_RETENTION_DAYS` (365 дней) ограничивают
  общую папку документов; личные файлы используют `USER_QUOTA_BYTES` и
  `FILE_RETENTION_DAYS`.

Заполните Telegram-параметры:

```bash
# Токен от @BotFather; его видит только контейнер bot.
TELEGRAM_BOT_TOKEN=...
# Имя бота без @; используется в ссылках-приглашениях.
TELEGRAM_BOT_USERNAME=my_bot
# Необязательно: Telegram User ID администратора для ссылки «Написать администратору».
TELEGRAM_ADMIN_ID=123456789
```

`TELEGRAM_BOT_TOKEN` не передаётся в контейнер `app`, а `BOT_INTERNAL_SECRET` — общий
секрет только для внутренней сети `bot-ctl`. Не добавляйте бота в Nginx и не
настраивайте webhook: сервис работает через long polling.

Значения по умолчанию: `MAGIC_LINK_TTL_MINUTES=5`, `SESSION_TTL_HOURS=168` (7 дней),
`TELEGRAM_INVITE_TTL_MINUTES=1440` (24 часа). Их можно изменить в `.env`.

Не копируйте в production локальный тестовый `.env` с `COOKIE_SECURE=false`.

## 5. Запуск контейнеров

```bash
cd /opt/remote-browser
sudo docker compose up -d --build
sudo docker compose ps
```

Ожидаемо: `app`, `egress-proxy` и все `browser-1…5` — `healthy`. Контейнер `bot`
тоже запускается, но до заполнения `TELEGRAM_BOT_TOKEN` его healthcheck остаётся
`unhealthy`: это ожидаемое состояние «бот ещё не настроен». После заполнения токена
выполните `sudo docker compose up -d bot` и проверьте `docker compose ps`.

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

Если SSH слушает нестандартный порт, замените `OpenSSH` на `allow <порт>/tcp`.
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

Что делает бэкап:

- `VACUUM INTO` даёт согласованный снимок SQLite;
- снимок копируется из контейнера в `backups/` на хосте;
- конфигурация (`.env`, `.secrets`, compose, Nginx/Squid/systemd-шаблоны) архивируется рядом;
- личные файлы (`/app/data/files`) и общая папка (`/app/data/shared-files`)
  сохраняются одним архивом `files-*.tar.gz`;
- файлы старше 14 дней удаляются (`KEEP_DAYS` можно изменить);
- права: каталог `backups` — 700, файлы — 600, владелец root;
- временный снимок внутри контейнера удаляется.

В снимок уже входят новые таблицы `magic_links` и `telegram_invites` (в них хранятся
только SHA-256-хеши) и поле `auth_sessions.auth_method`. Архив конфигурации содержит
`.env` с `TELEGRAM_BOT_TOKEN` и `BOT_INTERNAL_SECRET` — обращайтесь с ним как с
секретом.

Проверка и восстановление:

```bash
sudo ls -lah backups
sudo bash scripts/restore.sh \
  backups/db-YYYYMMDDTHHMMSSZ.sqlite.gz \
  backups/files-YYYYMMDDTHHMMSSZ.tar.gz
```

`restore.sh` останавливает `app`, сверяет SHA-256 распакованного файла, заменяет БД
атомарным `mv`, при наличии второго аргумента восстанавливает личные и общие файлы и
запускает `app`. Он **не** восстанавливает `.env`, Nginx и TLS — для этого используйте архив
конфигурации и отдельное резервное копирование сертификатов/настроек. Профили
Chromium в бэкап не входят.

Обязательно настройте зашифрованную копию вне VPS (например, `gpg`/`age` + объектное
хранилище). Архив `config-*.tar.gz` содержит `.env` с секретами.

## 9. Проверка после развёртывания

1. `sudo docker compose ps` — все сервисы `healthy` (после заполнения токена бота).
2. `curl -fsS https://<PUBLIC_HOST>/healthz` — `{"status":"ok",...}`.
3. HTTP перенаправляется на HTTPS; сертификат валиден; HSTS присутствует.
4. `/internal/status` снаружи возвращает 404.
5. Администратор входит, меняет временный пароль, создаёт двух сотрудников.
6. Два сотрудника одновременно входят; у каждого свой Chromium, свои вкладки и
   страницы; ввод и прокрутка одного не видны второму.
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
19. После перезапуска браузера из админки открытые вкладки восстанавливаются, а
    сотрудник не вводит сторонние пароли заново.

Подробные сценарии и ожидаемые результаты — в
[testing.md](testing.md). Операционные процедуры — в [operations.md](operations.md).

## 10. Обновление

Перед обновлением:

```bash
cd /opt/remote-browser
sudo bash scripts/backup.sh
```

Обновите исходники, затем:

```bash
sudo docker compose build --pull
sudo docker compose up -d
sudo docker compose ps
curl -fsS http://127.0.0.1:3000/healthz
```

Проверьте `docker compose logs app --tail=100`, `docker compose logs bot --tail=100` и
админ-панель. Обновляйте базовые образы и зависимости регулярно: Chromium — основная
поверхность атаки. При первом запуске новой версии БД автоматически мигрирует
(актуальная `PRAGMA user_version` — 4) без потери пользователей, сессий и назначенных
workspace.

## 11. Откат

- Храните предыдущие версии исходников/образов (например, через тег `IMAGE_TAG`).
- При проблеме после обновления: вернуть предыдущий тег/коммит, пересобрать и
  запустить контейнеры.
- **Миграции БД необратимы автоматически.** Откат кода на старую версию после
  миграций 2–4 (Telegram/Magic Link, общие файлы, подготовка workspace) несовместим
  со схемой; восстанавливайте БД из
  снимка, сделанного до обновления, и предупреждайте пользователей о потере данных,
  изменившихся после снимка.
- После отката проверьте healthcheck, вход администратора и вход сотрудника.
