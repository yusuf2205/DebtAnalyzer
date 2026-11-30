# Вход на finance.toppro.uz без кода на почту

Экран «Log in to finance» с кодом на почту показывает **Cloudflare Access**, а не приложение. Он настраивается в кабинете
Cloudflare: <https://one.dash.cloudflare.com> → ваш аккаунт → **Zero Trust**. Защита при этом остаётся, просто входить проще.

## 1. Реже спрашивать: длинная сессия

1. **Access → Applications** → приложение `finance` (finance.toppro.uz) → **Configure / Edit**.
2. Вкладка **Basic information** (или **Overview**) → **Session Duration** → **1 month**.
3. **Save application**.

После этого код спрашивается раз в месяц на каждом устройстве (а не каждый день).

## 2. Входить одной кнопкой: вход через Google

1. **Settings → Authentication → Login methods → Add new → Google**.
2. Cloudflare покажет инструкцию: в Google Cloud Console (тот же проект, что уже используется для Google Sheets) создайте
   **OAuth client ID** типа *Web application*, в **Authorized redirect URIs** вставьте адрес, который показывает Cloudflare
   (вида `https://<команда>.cloudflareaccess.com/cdn-cgi/access/callback`).
3. Вставьте **Client ID** и **Client secret** в Cloudflare → **Save** → **Test** (должно написать «Your connection works»).
4. **Access → Applications → finance → Login methods**: включите **Google**; при желании выключите **One-time PIN** —
   тогда кода на почту не будет совсем. Включите **Instant Auth**, если оставили только Google: экран выбора способа
   пропускается, сразу открывается окно Google.
5. **Policies**: правило *Allow* должно пускать ваши адреса (Include → Emails или Emails ending in `@ваш-домен`).
   Вход через Google проверяет те же адреса.

## 3. Сигнал из Google Sheets (мгновенная синхронизация)

Скрипт в таблице (Apps Script) обращается к приложению без входа — Access его не пропустит. Добавьте исключение только для
этого адреса:

1. **Access → Applications → Add an application → Self-hosted**.
2. Name: `finance-sheet-hook`; Domain: `finance.toppro.uz`, **Path**: `api/sheet-sync/hook/*`.
3. Policy: **Action = Bypass**, Include → **Everyone**.
4. Save.

Это безопасно: адрес только просит приложение синхронизировать таблицу, ничего не читает и не меняет напрямую; без
правильного ключа (выдаётся на странице «Google Sheets») отвечает 404; ключ можно отозвать.

## Если убрать Access совсем

Можно удалить приложение `finance` в Access (или поставить Bypass для всего сайта). Тогда останется только вход самого
приложения (пароль, ограничение попыток, блокировка учётной записи), но страница входа будет открыта всему интернету.
Рекомендуется вариант 1 + 2.
