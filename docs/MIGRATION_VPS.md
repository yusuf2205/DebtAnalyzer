# Перенос с NAS на VPS — пошагово

Инструкция переносит работающую систему (база, загруженные файлы, настройки, боты, Google, туннель Cloudflare) с NAS на VPS **без смены адреса сайта**. Пользователи, пароли, договоры, платежи и история переезжают как есть.

Время: подготовка — 1–2 часа (можно заранее), сам переезд — 30–60 минут простоя. Переезд делайте **вне рабочего времени**: всё, что сотрудники внесут на NAS после последней копии, на VPS не попадёт.

Обозначения: `NAS` — старый сервер (папка проекта `/volume1/docker/procurement-finance`), `VPS` — новый, `<IP-VPS>` — его адрес. Команды на VPS выполняются от пользователя с `sudo`.

---

## 0. Что должно быть на руках

| Что | Где взять | Зачем |
|---|---|---|
| Файл `.env` с NAS | папка проекта на NAS | все секреты: пароль БД, ключ шифрования, токены туннеля и ботов, Google, SMTP |
| Свежая резервная копия: `pf-ДАТА.dump`, `pf-ДАТА.dump.sha256`, `uploads-ДАТА.tgz` | делается в шаге 5 | база данных и загруженные файлы |
| Доступ к Cloudflare Zero Trust | ваш аккаунт Cloudflare | только если нужно выпустить новый токен туннеля |
| Доступ к VPS по SSH | панель хостинга | |

> **Сохраните копию `.env` в менеджере паролей до начала.** Без `POSTGRES_PASSWORD` и `TOKEN_ENCRYPTION_KEY` копию базы восстановить можно, но подключение к Google придётся делать заново. `.env` никогда не кладите в GitHub.

## 1. Выбор VPS

- ОС: **Ubuntu 24.04 LTS** (или 22.04).
- Минимум: **2 vCPU, 4 ГБ RAM, 40 ГБ SSD**. При 2 ГБ RAM сборка сайта может упасть без памяти — тогда обязателен swap (шаг 2).
- Желательно **второй диск** (или отдельный том) под резервные копии.
- Открытые порты наружу **не нужны**: сайт выходит в интернет через туннель Cloudflare (исходящее соединение). Нужен только SSH.
- Дата-центр — ближе к офису (меньше задержка), но для туннеля Cloudflare это не критично.

## 2. Подготовка VPS

```sh
ssh root@<IP-VPS>

# обновления и часовой пояс
apt update && apt -y upgrade
timedatectl set-timezone Asia/Tashkent

# отдельный пользователь вместо root
adduser deploy && usermod -aG sudo deploy
# скопируйте свой SSH-ключ: на своём компьютере  ssh-copy-id deploy@<IP-VPS>

# запретить вход по паролю и под root (после того как вход по ключу проверен!)
sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/; s/^#\?PermitRootLogin .*/PermitRootLogin no/' /etc/ssh/sshd_config
systemctl restart ssh

# межсетевой экран: наружу открыт только SSH
ufw allow OpenSSH && ufw --force enable

# swap 4 ГБ (обязательно при 2–4 ГБ RAM)
fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab

# Docker и Docker Compose
curl -fsSL https://get.docker.com | sh
usermod -aG docker deploy
```

Перезайдите как `deploy` и проверьте: `docker compose version` — версия 2.x.

> Docker публикует порты в обход `ufw`. В этом проекте порты не публикуются (`docker-compose.yml` без `ports:`) — **не добавляйте** `docker-compose.override.yml` с портами на VPS.

## 3. Код и папка для копий

```sh
sudo mkdir -p /opt/procurement-finance /srv/backups/procurement
sudo chown deploy:deploy /opt/procurement-finance /srv/backups/procurement
git clone https://github.com/yusuf2205/DebtAnalyzer.git /opt/procurement-finance
cd /opt/procurement-finance
```

`/srv/backups/procurement` лучше разместить на втором диске (смонтируйте его, например, в `/srv/backups`).

## 4. Перенос `.env` и пробная сборка (заранее, NAS продолжает работать)

1. Скопируйте `.env` с NAS на VPS (через свой компьютер):
   ```sh
   scp <пользователь-NAS>@<IP-NAS>:/volume1/docker/procurement-finance/.env ./nas.env
   scp ./nas.env deploy@<IP-VPS>:/opt/procurement-finance/.env
   rm ./nas.env
   ```
2. На VPS:
   ```sh
   cd /opt/procurement-finance && chmod 600 .env
   nano .env
   ```
   Измените **только**:
   - `BACKUP_DIR=/srv/backups/procurement`
   - `INITIAL_ADMIN_PASSWORD=` — оставьте пустым (пользователи придут из копии).

   Не меняйте: `COMPOSE_PROJECT_NAME=procurement`, `POSTGRES_PASSWORD`, `TOKEN_ENCRYPTION_KEY`, `CLOUDFLARE_TUNNEL_TOKEN`, `GOOGLE_*`, токены ботов.
3. Проверка и сборка образов (ничего не запускает, на NAS не влияет):
   ```sh
   sh deploy/preflight.sh          # без ошибок
   docker compose build            # 5–15 минут
   ```

## 5. Переезд: остановка NAS и последняя копия

С этого момента сайт недоступен.

На NAS (в папке проекта):
```sh
cd /volume1/docker/procurement-finance
sudo docker compose -p procurement stop api worker web cloudflared   # postgres и backup остаются
sudo docker compose -p procurement run --rm --entrypoint sh backup /backup.sh
ls -t /volume3/backups/procurement | head -5                        # имена свежих файлов
```

Обязательно остановите `cloudflared` и `api`/`worker` на NAS: иначе
- туннель с тем же токеном будет делить посетителей между NAS и VPS;
- два экземпляра ботов Telegram с одним токеном мешают друг другу (бот перестаёт получать сообщения).

Скопируйте три свежих файла на VPS (через свой компьютер или напрямую):
```sh
scp <пользователь-NAS>@<IP-NAS>:/volume3/backups/procurement/{pf-ДАТА.dump,pf-ДАТА.dump.sha256,uploads-ДАТА.tgz} .
ssh deploy@<IP-VPS> mkdir -p /opt/procurement-finance/restore
scp pf-ДАТА.dump pf-ДАТА.dump.sha256 uploads-ДАТА.tgz deploy@<IP-VPS>:/opt/procurement-finance/restore/
```

На VPS проверьте, что файл не повреждён:
```sh
cd /opt/procurement-finance/restore && sha256sum -c pf-ДАТА.dump.sha256    # «OK»
```

## 6. Восстановление на VPS

```sh
cd /opt/procurement-finance

# 1) только база (пустая)
docker compose up -d postgres
docker compose ps postgres                    # дождитесь (healthy)

# 2) восстановить базу из копии
docker compose exec -T postgres pg_restore -U pf -d pf --no-owner < restore/pf-ДАТА.dump

# 3) восстановить загруженные файлы (договоры, доп. соглашения) в том uploads
docker compose run --rm --no-deps --entrypoint sh \
  -v "$PWD/restore:/restore:ro" api -c 'tar xzf /restore/uploads-ДАТА.tgz -C /data/uploads && ls /data/uploads | head'

# 4) запустить всё
docker compose up -d
docker compose ps                             # api, web, postgres — healthy; cloudflared — Up
docker compose logs --tail=30 api             # без ошибок, миграции применены
```

`pg_restore` не должен вывести ни одной ошибки. Если ошибки есть — не запускайте шаг 4, сделайте откат (в конце) и разберитесь.

## 7. Cloudflare

Ничего менять не нужно, если взят старый `CLOUDFLARE_TUNNEL_TOKEN`: тот же туннель теперь подключён с VPS, адрес сайта прежний.

Проверьте: Cloudflare Zero Trust → Networks → Tunnels → туннель `procurement` → **Healthy**, в списке Connectors — только адрес VPS.

Если хотите новый токен (например, старый мог утечь): там же → Refresh token → на VPS `sh deploy/rotate-secrets.sh tunnel-token`.

## 8. Проверка после переезда

- [ ] `curl -s -o /dev/null -w '%{http_code}\n' https://<ваш-домен>/api/health` → `200`.
- [ ] Вход прежним логином и паролем.
- [ ] Число договоров и платежей совпадает с NAS (дашборд, списки).
- [ ] Открывается файл старого договора и PDF служебной записки (значит, `uploads` на месте).
- [ ] «Система»: все проверки OK; «Прокси (IP клиента)» — OK; «Резервные копии» — свежая копия в новой папке.
- [ ] Бот документов: отправить ему `/start` или файл договора — отвечает.
- [ ] Бот уведомлений: «Уведомления» → тестовое сообщение.
- [ ] «Google Sheets» — синхронизация проходит; «Система» → «Копия вне NAS: Google Drive» — OK.
- [ ] Перезагрузка VPS (`sudo reboot`) → через 2–3 минуты сайт снова работает сам.

После проверки удалите временные файлы копии: `rm -rf /opt/procurement-finance/restore` (копии остаются в `BACKUP_DIR`).

## 9. После переезда

1. **Обновления из GitHub** (кнопка «Обновить» в «Системе»):
   ```sh
   cd /opt/procurement-finance && sudo sh deploy/install-auto-update.sh
   ```
   Ручное обновление: `sudo sh deploy/update.sh`.
2. **Копия вне VPS.** VPS — тоже один сервер. Оставьте включённой копию в Google Drive («Система») и/или настройте rclone (`docs/RUNBOOK.md`, «Копия вне NAS»). Можно настроить NAS забирать копии с VPS — он станет хранилищем копий.
3. **Снимки VPS** в панели хостинга (если есть) — раз в неделю, как дополнительная защита.
4. **Мониторинг**: внешний сервис (Uptime Kuma, UptimeRobot) проверяет `https://<ваш-домен>/api/health`.
5. Слова «NAS» в интерфейсе («Копия вне NAS») — просто названия, на работу не влияют.

## 10. Старый NAS

- **Не запускайте** на NAS `api`, `worker`, `web`, `cloudflared`, пока работает VPS (см. шаг 5).
- Оставьте NAS выключенным из работы 1–2 недели как запасной вариант, затем:
  ```sh
  sudo docker compose -p procurement down        # без -v: данные на дисках остаются
  ```
- Тома `procurement_pgdata`, `procurement_uploads` и копии в `/volume3/backups/procurement` удаляйте, только когда уверены, что VPS работает и копии с него делаются.

## Откат (если на VPS что-то не так)

1. На VPS: `docker compose stop`.
2. На NAS: `sudo docker compose -p procurement start` — сайт снова работает с NAS, на прежних данных.
3. Всё, что успели внести на VPS, при этом не переносится назад — поэтому решайте об откате сразу после проверки (шаг 8).
