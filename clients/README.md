# Приложения Procurement Finance

Все приложения — «окно» с сайтом https://finance.toppro.uz: интерфейс и данные приходят с сервера,
поэтому при обновлении сайта приложения переустанавливать не нужно. Пересобирать — только если меняется
сама обёртка (адрес, значок, название). Страница для пользователей: https://finance.toppro.uz/install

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
Перед новой сборкой увеличьте версию: `APP_VERSION_CODE=2 APP_VERSION_NAME=1.1 ./gradlew assembleRelease`.

## Windows и Linux

`cd clients/desktop && npm ci && npm start` — запуск для проверки; `npm run dist:win` — установщик для Windows
(Linux собирается в GitHub Actions на Ubuntu). При изменении `clients/desktop/**` GitHub Actions сам собирает
обе версии и заменяет файлы в релизе `apps`. Установщик не подписан сертификатом: Windows SmartScreen при первом
запуске предупреждает («Подробнее» → «Выполнить в любом случае»).
