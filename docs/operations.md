# Эксплуатация

## 1. Ежедневные проверки

```bash
cd /opt/remote-browser
sudo docker compose ps
curl -fsS http://127.0.0.1:3000/healthz
sudo docker system df
df -h /
free -h
```

Админ-панель `/admin/status` показывает слоты, пользователей, подключения, CPU/RAM
агентов, ошибки и трафик. Дополнительно:

```bash
sudo docker stats --no-stream
sudo docker compose logs app --tail=100
sudo docker compose logs bot --tail=100
sudo journalctl -u nginx --since "1 day ago" --no-pager
sudo fail2ban-client status sshd
sudo ufw status
```

## 2. Пользователи и администраторы

### Создание администратора

```bash
sudo docker compose exec app node apps/server/dist/cli.js create-admin --username admin
```

Пароль печатается один раз. Если нужно задать пароль явно, не передавайте его
аргументом (он попадёт в `ps`/историю): используйте `--password-stdin`:

```bash
read -r -s PASSWORD
printf '%s' "$PASSWORD" | sudo docker compose exec -T app \
  node apps/server/dist/cli.js create-admin --username admin --password-stdin
unset PASSWORD
```

### Сброс пароля из CLI (аварийный вариант)

```bash
sudo docker compose exec app node apps/server/dist/cli.js reset-password --username alice
```

CLI отзывает все сессии пользователя. После сброса пользователь меняет временный
пароль при входе.

### Штатное управление

В `/admin/users`:

- «Создать пользователя» — логин, имя, роль; временный пароль показывается один раз;
- «Управление» — смена имени/роли, блокировка, сброс пароля, завершение сеансов,
  перезапуск/освобождение/переназначение рабочего места;
- блокировка отзывает сессии и освобождает рабочее место;
- освобождение места удаляет закрепление слота и очищает профиль;
- «Пригласить в Telegram» создаёт одноразовую ссылку-приглашение; её получает
  сотрудник, а Telegram User ID привязывается только после `/start <код>`;
- «Разрешить/запретить вход через Telegram» управляет отдельным флагом. Запрет
  немедленно отзывает все сеансы и активные WebSocket сотрудника;
- «Отозвать выданные ссылки» аннулирует непогашенные Magic Link и приглашения, не
  завершая уже открытые сеансы;
- «Переназначить рабочее место» останавливает браузер, очищает профиль, завершает
  сеансы и закрепляет слот заново (по возможности другой свободный);
- сам себя и последнего активного администратора система защищает от блокировки.

## 3. Журналы и ошибки

- `docker compose logs app` — авторизация, ошибки API, внутренние события.
- `docker compose logs bot` — старт long polling, ошибки Telegram API без токена.
- `docker compose logs browser-N` — запуск/остановка/ошибки Chromium и агента.
- `docker compose logs egress-proxy` — только запуск/ошибки Squid; access log
  отключён.
- `/var/log/nginx/remote-browser.*.log` — HTTP-запросы к нашему сервису.
  В логах видны только пути; фрагмент `#t=…` с токеном Magic Link в браузер не
  отправляется на сервер и не может попасть в access log.
- Админ-панель `/admin/status` — ошибки приложения/агентов с редакцией URL и
  токенов, аудит, подключения.

Ротация: Docker-логи ограничены 10 MB × 3 файла; для Nginx используется штатный
`logrotate` Ubuntu. Следите за свободным местом на диске: профили Chromium, файлы
пользователей, бэкапы и образы занимают место.

```bash
sudo docker compose exec app sh -c 'du -sh /app/data/* 2>/dev/null'
sudo docker system prune
sudo ls -lah /opt/remote-browser/backups
```

`docker system prune` безопасен для запущенных контейнеров, но удаляет неиспользуемые
образы/сети/кэш; делайте это осознанно. Не используйте `--volumes`, иначе пропадут
профили и данные.

## 4. Бэкап

Штатный запуск:

```bash
sudo systemctl start remote-browser-backup.service
sudo journalctl -u remote-browser-backup.service --no-pager -n 50
sudo ls -lah /opt/remote-browser/backups
```

Что создаётся:

- `db-*.sqlite.gz` — согласованный снимок SQLite;
- `files-*.tar.gz` — содержимое `/app/data/files` (metadata в БД);
- `config-*.tar.gz` — `.env`, `docker-compose.yml`, каталог `deploy/`;
- через 14 дней (`KEEP_DAYS`) старые файлы удаляются.

Важно:

- бэкап запускается от root и пишет в `backups` с правами 600/700;
- снимок БД и архив файлов создаются без остановки сервиса, поэтому идеальная
  атомарность между ними не гарантируется: файлы, созданные в момент бэкапа, могут
  появиться/отсутствовать в паре. При строгих требованиях к согласованности
  используйте отдельную процедуру резервного копирования тома с остановкой записи;
  штатный скрипт требует запущенный `app`;
- **профили Chromium не входят в бэкап** — они содержат сессии сайтов и при
  восстановлении, как правило, не нужны; пользователи войдут заново;
- TLS-сертификаты Let's Encrypt не входят в архив конфигурации, но легко
  перевыпускаются; храните их отдельно, если это требуется регламентом;
- архивы конфигурации содержат `.env` и секреты. Копируйте их только в зашифрованном
  виде и не кладите в публичные/общие хранилища.

Тест восстановления на стенде/копии обязателен. Пример:

```bash
sudo bash scripts/restore.sh \
  backups/db-20261217T033000Z.sqlite.gz \
  backups/files-20261217T033000Z.tar.gz
```

Без второго аргумента восстанавливается только БД, текущие файлы остаются на месте.
Используйте пару с одинаковой меткой времени, если она есть.

## 5. Обновления и сертификаты

Let's Encrypt (IP-сертификат `shortlived` или доменный запасной вариант):

```bash
sudo certbot certificates
sudo systemctl list-timers remote-browser-certbot-renew.timer
sudo systemctl status remote-browser-certbot-renew.timer
sudo certbot renew --dry-run
```

Продление проверяет `remote-browser-certbot-renew.timer` (несколько раз в сутки).
Hook `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh` проверяет конфигурацию
и перезагружает Nginx после успешного продления. IP-сертификат действует 160 часов,
поэтому суточная проверка обязательна. Если сертификат перевыпускался вне обычного
механизма, выполните:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

Обновление приложения:

```bash
sudo bash scripts/backup.sh
# обновить исходники/образы
cd /opt/remote-browser
sudo docker compose build --pull
sudo docker compose up -d
sudo docker compose ps
curl -fsS http://127.0.0.1:3000/healthz
```

Перед обновлением зафиксируйте текущий тег/коммит. Автоматического отката схемы БД
нет: см. раздел «Откат» в [deployment.md](deployment.md).

## 6. Изменение числа слотов

```bash
cd /opt/remote-browser
node scripts/render-compose.mjs --slots 5
sudo docker compose up -d --build
```

Увеличение:

- добавляет новые сервисы, сети и тома;
- существующие закрепления пользователей сохраняются;
- свободные новые слоты начнут выдаваться автоматически.

Уменьшение:

- не продолжайте, если у пользователей есть закрепления на удаляемых номерах;
- сначала освободите/переназначьте эти рабочие места через админку;
- при уменьшении `BROWSER_SLOTS` свободные слоты просто перестают существовать.

На 4 vCPU 5 браузеров при непрерывной анимации уже упираются в лимиты CPU
(подробности — [testing.md](testing.md)). Для 10+ пользователей сначала увеличьте
vCPU/RAM и лимиты, затем проведите повторный нагрузочный тест.

## 7. Мониторинг ресурсов

```bash
sudo docker stats --no-stream
sudo docker compose ps
sudo systemctl status remote-browser-backup.timer
sudo systemctl status remote-browser-certbot-renew.timer
```

На что обращать внимание:

- `egress-proxy`: лимит 512 MB, фактически около 155 MB; при стабильном росте
  проверьте трафик и конфигурацию Squid;
- каждый browser: лимит 1 GB и 0.75 CPU; при 5 активных анимированных страницах
  каждый упирается в ~72–76% CPU;
- `app`: лимит 512 MB и 0.75 CPU; в тесте 5 потоков — около 52 MB и 2% CPU;
- `bot`: лимит 256 MB и 0.25 CPU; локально в простое — около 34 MB и 0.1% CPU;
- диск: профили Chromium, скачанные/загруженные файлы, бэкапы, образы;
- количество ошибок/подключений в `/admin/status`.

Порог для вмешательства: устойчивый рост памяти контейнера к лимиту, регулярные
OOM-kill (`docker inspect`), рост load average на VPS, заполнение диска >80%,
увеличение задержек UI.

## 8. Инциденты и компрометация

1. **Сохраните доказательства.** Не удаляйте контейнеры/логи немедленно; сделайте
   копию логов, аудита, `docker compose ps`, `ss -lntup`.
2. **Остановите доступ.** Через админку заблокируйте подозрительных пользователей,
   завершите все их сессии и подключения, освободите рабочие места.
3. **При подозрении на компрометацию хоста:** отключите публичный доступ (Nginx/UFW),
   остановите стек (`docker compose down`, без `-v` до выяснения), проверьте
   автозапуск/SSH-ключи/задачи cron.
4. **Ротация секретов:** замените `AGENT_SHARED_SECRET`, `INTERNAL_API_SECRET` и
   `BOT_INTERNAL_SECRET` в `.env`, перезапустите app, bot и browser-контейнеры;
   при необходимости перевыпустите Telegram Bot Token через @BotFather и обновите
   `TELEGRAM_BOT_TOKEN`. Ротируйте пароли администраторов и сертификаты.
5. **Обновление.** Обновите образы/зависимости/систему, исправьте причину.
6. **Восстановление.** При повреждении БД восстановите её из проверенного снимка;
   помните о возможной потере данных после снимка.
7. **Уведомления.** Соблюдайте внутренние и юридические требования по уведомлению
   пользователей/регуляторов.

Не пересылайте пароли и токены в чатах. Все сбросы паролей выполняйте через
админ-панель/CLI, а не через пересылку временных паролей в открытом виде.

## 9. Ротация секретов

```bash
cd /opt/remote-browser
sudo nano .env
# заменить AGENT_SHARED_SECRET, INTERNAL_API_SECRET и BOT_INTERNAL_SECRET:
# openssl rand -hex 32; обновить TELEGRAM_BOT_TOKEN, если он ротируется
sudo docker compose up -d
```

После смены секретов агенты, app и bot должны перезапуститься. Проверьте healthcheck
и вход. Сессии пользователей в БД не зависят от этих секретов; рабочие места
продолжают работать после переподключения, но токены рабочих мест пересоздаются.

При смене `PUBLIC_ORIGIN`/публичного IP или домена обновите `.env`,
Nginx-сертификат и конфигурацию сайта; старые cookie будут недействительны для
нового origin. Токены и приглашения Telegram, выписанные на старый origin, нужно
аннулировать в админке.

## 10. Частые проблемы

| Симптом | Где смотреть | Действие |
|---|---|---|
| Все слоты заняты | `/admin/status` | Освободить/перезапустить рабочие места, увеличить число слотов после оценки CPU/RAM |
| `browser-N` не становится healthy | `docker compose logs browser-N` | Проверить образ, профиль, egress-proxy; при необходимости пересоздать контейнер |
| Egress-прокси unhealthy | `docker compose logs egress-proxy` | Проверить конфиг Squid (`-k parse`), память, лимиты |
| UI переподключается по кругу | `docker compose logs app` | Проверить сессии/слот/агента; при переполнении мест освободить слот |
| Nginx 502 | `nginx -t`, `docker compose ps`, `curl 127.0.0.1:3000/healthz` | Проверить app/health, upstream-порт, SELinux/UFW |
| Не выпускается сертификат | `dig`, `nginx -T`, логи certbot | DNS, порт 80, webroot, отсутствие CDN-прокси |
| IP-сертификат не выпускается через webroot | `certbot --version`, `nginx -T`, логи certbot | Нужен Certbot 5.4+; проверить порт 80 и `/var/www/html`; при стабильном IP использовать `shortlived` |
| Bot unhealthy после старта | `docker compose logs bot` | Проверить `TELEGRAM_BOT_TOKEN`, интернет из сети `public`, `TELEGRAM_API_ROOT` |
| Бот не отвечает на `/start` | `docker compose logs bot`, `docker compose logs app` | Проверить long polling (нет webhook), `TELEGRAM_BOT_USERNAME`, внутренний секрет |
| Не приходит Magic Link | Админка: статус Telegram/приглашения; логи bot/app | Привязка и вход через Telegram — разные флаги; проверить `BOT_INTERNAL_SECRET`, `PUBLIC_ORIGIN`, срок ссылки |
| Magic Link отклонён | `docs/api.md`, логи Nginx | Ссылка уже использована, истекла, заменена новой или запрещён вход |
| Нет места на диске | `df -h`, `docker system df` | Очистить старые бэкапы/образы (без `--volumes`), увеличить диск |
| Файлы пропали после восстановления | `backups/files-*.tar.gz` | Восстановить соответствующий архив файлов вместе с БД |
