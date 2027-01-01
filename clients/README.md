# Приложения Procurement Finance

Все приложения — «окно» с сайтом https://finance.toppro.uz: интерфейс и данные приходят с сервера,
поэтому при обновлении сайта приложения переустанавливать не нужно. Пересобирать — только если меняется
сама обёртка (адрес, значок, название). Страница для пользователей: https://finance.toppro.uz/install

## Обновление и уведомления

- **Сайт** сам узнаёт о новой версии на сервере (`/build-id`) и переходит на неё незаметно: при следующем переходе
  по ссылке или сразу, если окно свёрнуто (`apps/web/src/lib/app-update.tsx`). Данные на экранах обновляются без
  перезагрузки (поток событий `/api/sheet-sync/stream`).
- **Windows / Linux (AppImage)** — приложение обновляется само (electron-updater): раз в 4 часа проверяет
  `latest.yml` / `latest-linux.yml` в релизе `apps`, скачивает новую версию в фоне и ставит при закрытии.
  Версия 1.0.0 (до автообновления) видит на сайте плашку «Скачать» — один раз поставить новую поверх.
- **Android** — APK не может заменить себя сам: при устаревшем приложении сайт показывает плашку «Обновить»
  (номер версии приходит в адресе запуска `?app=android&v=N`; последняя — `ANDROID_LATEST` в `app-update.tsx`).
- **Push-уведомления** (Web Push, ключи VAPID — в .env `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` или создаются сами):
  Android-приложение, Chrome/Edge/Firefox, iPhone с сайтом на экране «Домой». Приложение для компьютера
  показывает уведомления всплывающими окнами, пока оно открыто или свёрнуто. Включает сотрудник: колокольчик →
  «Включить уведомления на этом устройстве».
- **«Поделиться» → Procurement Finance** (Android): файл из Telegram, WhatsApp, почты уходит на `/share-target`,
  служебный скрипт (`apps/web/public/sw.js`) сохраняет его и открывает «Загрузить договор».

| Платформа | Что это | Где берётся файл |
|---|---|---|
| Android | Trusted Web Activity (Chrome без адресной строки), `clients/android` | `apps/web/public/downloads/ProcurementFinance.apk` (собирается локально) |
| Windows | Electron, установщик NSIS, `clients/desktop` | GitHub Release `apps` → `ProcurementFinance-Setup.exe` (GitHub Actions `apps.yml`) |
| Linux | Electron, AppImage и .deb, `clients/desktop` | GitHub Release `apps` → `ProcurementFinance.AppImage`, `ProcurementFinance.deb` |
| iPhone/iPad | PWA: Safari → «Поделиться» → «На экран „Домой“» | — (App Store требует аккаунт разработчика Apple) |

## Android

Ключ подписи **не хранится в репозитории**: `%USERPROFILE%\procurement-signing\android-release.jks` и
`keystore.properties` рядом (пароль). Сохраните копию папки в надёжном месте: без этого ключа обновлённый APK
не установится поверх старого (придётся удалить и поставить заново). Отпечаток ключа (SHA-256) записан в
`apps/web/public/.well-known/assetlinks.json` — если ключ сменится, обновите и этот файл, иначе в приложении
появится адресная строка.

Сборка (нужны JDK 17+ и Android SDK):

```sh
cp %USERPROFILE%/procurement-signing/keystore.properties clients/android/
cd clients/android && ./gradlew assembleRelease
cp app/build/outputs/apk/release/app-release.apk ../../apps/web/public/downloads/ProcurementFinance.apk
```
Перед новой сборкой увеличьте версию: `APP_VERSION_CODE=3 APP_VERSION_NAME=1.2 ./gradlew assembleRelease`, а также
`v=` в `launch_url` (`app/src/main/res/values/strings.xml`) и `ANDROID_LATEST` в `apps/web/src/lib/app-update.tsx` —
тогда у тех, кто на старой версии, сайт покажет «Обновить». Текущая версия: 2 (1.1). Gradle — 8.14 (плагин Android 8.13
не работает с Gradle 9.6+).

## Windows и Linux

`cd clients/desktop && npm ci && npm start` — запуск для проверки; `npm run dist:win` — установщик для Windows
(Linux собирается в GitHub Actions на Ubuntu). При изменении `clients/desktop/**` GitHub Actions сам собирает
обе версии и заменяет файлы в релизе `apps`. Установщик не подписан сертификатом: Windows SmartScreen при первом
запуске предупреждает («Подробнее» → «Выполнить в любом случае»).
