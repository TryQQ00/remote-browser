# Развёртывание на Ubuntu VPS

> **Статус.** Настоящая инструкция подготовлена, но ещё не применена к реальному
> серверу: SSH-учётные данные и домен заказчиком пока не переданы. Все проверки,
> требующие VPS, нужно выполнить при развёртывании.

Целевой сервер: Ubuntu 22.04/24.04 x86_64, 4 vCPU, 8 GB RAM, 80 GB SSD. Сервис
рассчитан на один хост. Перед изменениями обязательно выполните аудит, чтобы не
затронуть уже работающие сервисы.

## 0. Что понадобится

- root/sudo-доступ по SSH;
- A/AAAA-запись домена на публичный IP VPS;
- адрес электронной почты для Let's Encrypt;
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
добавляется отдельным `server`-блоком для конкретного домена. Если порт 80/443 уже
занят другим веб-сервером, нужно сначала согласовать схему портов/проксирования.

## 2. DNS

До выпуска сертификата:

```bash
dig +short "$DOMAIN"
```

Должен вернуться публичный IP VPS. Если используется Cloudflare/CDN, HTTP-01 через
webroot может не работать; для первичного выпуска используйте DNS-only либо
настройте проксирование отдельно. Учитывайте лимиты Let's Encrypt.

## 3. Пакеты

Если Docker ещё не установлен, установите его по официальной инструкции
[Docker Engine для Ubuntu](https://docs.docker.com/engine/install/ubuntu/) (пакеты
`docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin`,
`docker-compose-plugin`). Не запускайте непроверенные сторонние установочные скрипты.

Пакеты, нужные для Nginx/TLS/защиты:

```bash
sudo apt-get update
sudo apt-get install -y openssl nginx certbot python3-certbot-nginx ufw fail2ban
```

Проверка:

```bash
docker version
docker compose version
nginx -v
certbot --version
```

## 4. Файлы проекта и `.env`

Рекомендуемый каталог — `/opt/remote-browser` (от него зависят systemd-юниты для
бэкапа). Владелец — root, режим каталога — `0755`; `.env` — `0600`.

```bash
sudo mkdir -p /opt/remote-browser
sudo chown root:root /opt/remote-browser
# скопируйте/распакуйте исходники в /opt/remote-browser
cd /opt/remote-browser
sudo chmod +x scripts/*.sh deploy/letsencrypt/reload-nginx.sh
sudo bash scripts/init-env.sh browser.example.com
```

`init-env.sh` отказывается перезаписывать существующий `.env` и генерирует два
случайных 256-битных секрета, не печатая их. Замените `browser.example.com` на ваш
домен.

Проверьте:

```bash
sudo grep -E '^(PUBLIC_ORIGIN|COOKIE_SECURE|APP_NODE_ENV|START_URL|BROWSER_LOCALE|BROWSER_TIMEZONE)=' .env
```

- `PUBLIC_ORIGIN` должен быть ровно `https://<ваш-домен>`;
- `COOKIE_SECURE=true`;
- `APP_NODE_ENV=production`;
- `START_URL` — например, `https://claude.ai/` (при условии соблюдения правил
  Anthropic, см. [claude-compliance.md](claude-compliance.md));
- при желании задайте `BROWSER_LOCALE=ru-RU` и `BROWSER_TIMEZONE=Europe/Moscow`.

Не копируйте в production локальный тестовый `.env` с `COOKIE_SECURE=false`.

## 5. Запуск контейнеров

```bash
cd /opt/remote-browser
sudo docker compose up -d --build
sudo docker compose ps
```

Ожидаемо: `app`, `egress-proxy` и все `browser-1…5` — `healthy`.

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

## 6. Nginx: HTTP-bootstrap и Let's Encrypt

Установите сниппет и временный HTTP-конфиг:

```bash
cd /opt/remote-browser
DOMAIN=browser.example.com
sudo install -d -m 0755 /var/www/html
sudo install -m 0644 deploy/nginx/remote-browser-proxy.conf /etc/nginx/snippets/remote-browser-proxy.conf
sudo sed "s|__DOMAIN__|${DOMAIN}|g" deploy/nginx/remote-browser-http.conf.template \
  | sudo tee /etc/nginx/sites-available/remote-browser >/dev/null
sudo ln -sfn /etc/nginx/sites-available/remote-browser /etc/nginx/sites-enabled/remote-browser
sudo nginx -t
sudo systemctl reload nginx
```

Выпуск сертификата (укажите реальный e-mail):

```bash
sudo certbot certonly --webroot -w /var/www/html \
  -d "$DOMAIN" --non-interactive --agree-tos -m admin@example.com
```

Проверьте, что сертификат создан:

```bash
sudo certbot certificates
```

Установите hook перезагрузки Nginx при продлении:

```bash
sudo install -m 0755 deploy/letsencrypt/reload-nginx.sh \
  /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
```

Установите финальный TLS-конфиг:

```bash
sudo sed "s|__DOMAIN__|${DOMAIN}|g" deploy/nginx/remote-browser.conf.template \
  | sudo tee /etc/nginx/sites-available/remote-browser >/dev/null
sudo nginx -t
sudo systemctl reload nginx
```

Проверка TLS и редиректа:

```bash
curl -I "http://${DOMAIN}"
curl -I "https://${DOMAIN}"
curl -sI "https://${DOMAIN}/healthz" | grep -Ei 'strict-transport|permissions-policy'
```

Ожидаемо: HTTP → 301 на HTTPS; HTTPS отвечает 200; HSTS присутствует. Nginx должен
быть включён в автозапуск (`systemctl enable --now nginx` обычно уже сделано пакетом).

Проверка закрытого internal-контура:

```bash
curl -s -o /dev/null -w '%{http_code}\n' "https://${DOMAIN}/internal/status"
```

Ожидаемо `404`.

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
- конфигурация (`.env`, compose, Nginx/Squid/systemd-шаблоны) архивируется рядом;
- пользовательские файлы сохраняются отдельным архивом `files-*.tar.gz`;
- файлы старше 14 дней удаляются (`KEEP_DAYS` можно изменить);
- права: каталог `backups` — 700, файлы — 600, владелец root;
- временный снимок внутри контейнера удаляется.

Проверка и восстановление:

```bash
sudo ls -lah backups
sudo bash scripts/restore.sh \
  backups/db-YYYYMMDDTHHMMSSZ.sqlite.gz \
  backups/files-YYYYMMDDTHHMMSSZ.tar.gz
```

`restore.sh` останавливает `app`, сверяет SHA-256 распакованного файла, заменяет БД
атомарным `mv`, при наличии второго аргумента восстанавливает файлы и запускает
`app`. Он **не** восстанавливает `.env`, Nginx и TLS — для этого используйте архив
конфигурации и отдельное резервное копирование сертификатов/настроек. Профили
Chromium в бэкап не входят.

Обязательно настройте зашифрованную копию вне VPS (например, `gpg`/`age` + объектное
хранилище). Архив `config-*.tar.gz` содержит `.env` с секретами.

## 9. Проверка после развёртывания

1. `sudo docker compose ps` — все сервисы `healthy`.
2. `curl -fsS https://<домен>/healthz` — `{"status":"ok",...}`.
3. HTTP перенаправляется на HTTPS; сертификат валиден; HSTS присутствует.
4. `/internal/status` снаружи возвращает 404.
5. Администратор входит, меняет временный пароль, создаёт двух сотрудников.
6. Два сотрудника одновременно входят; у каждого свой Chromium, свои вкладки и
   страницы; ввод и прокрутка одного не видны второму.
7. Перезапуск рабочего места из админки: UI переподключается, браузер стартует
   заново.
8. Файл, загруженный сотрудником A, не отображается у B и недоступен B по прямому
   URL.
9. Из удалённого браузера запрос к `http://169.254.169.254` и к внутренним адресам
   не проходит.
10. `sudo ufw status`, `fail2ban-client status sshd`, `systemctl list-timers
    certbot.timer remote-browser-backup.timer`.
11. Бэкап создаётся, восстановление на тестовой копии/стенде проверено, копия
    сохранена вне сервера в зашифрованном виде.
12. В логах нет паролей, URL посещённых страниц, содержимого страниц и буфера обмена.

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

Проверьте `docker compose logs app --tail=100` и админ-панель. Обновляйте базовые
образы и зависимости регулярно: Chromium — основная поверхность атаки.

## 11. Откат

- Храните предыдущие версии исходников/образов (например, через тег `IMAGE_TAG`).
- При проблеме после обновления: вернуть предыдущий тег/коммит, пересобрать и
  запустить контейнеры.
- **Миграции БД необратимы автоматически.** Откат кода на старую версию при уже
  применённой миграции может быть несовместим; в этом случае восстанавливайте БД из
  снимка, сделанного до обновления, и предупреждайте пользователей о потере данных,
  изменившихся после снимка.
- После отката проверьте healthcheck, вход администратора и вход сотрудника.
