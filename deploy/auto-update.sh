#!/bin/sh
# Обновление из GitHub на NAS (запускается cron раз в 5 минут, см. deploy/install-auto-update.sh).
#  • Выкладывается ТОЛЬКО коммит ветки main, у которого проверка GitHub Actions (CI: все тесты) зелёная.
#  • Режим — AUTO_UPDATE в .env:  button (по умолчанию) — только по кнопке «Обновить» в «Системе»;
#                                 auto — сам, как только на GitHub появился новый зелёный коммит;  off — выключено.
#  • Само обновление — deploy/update.sh: резервная копия → сборка → перезапуск по одному → при сбое откат образов.
#  • Коммит, который не удалось выложить, автоматически повторно не выкладывается (только по кнопке).
#  • Приложение только оставляет заявку (ops/update-request.json) и читает состояние (ops/update-state.json);
#    запускать что-либо на NAS у него права нет.
set -u
cd "$(dirname "$0")/.." || exit 1
OPS=./ops
mkdir -p "$OPS" && chmod 777 "$OPS" 2>/dev/null
exec 9>"$OPS/.auto-update.lock"
flock -n 9 || exit 0   # предыдущий запуск ещё идёт

val() { grep -E "^$1=" .env 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '"' ; }
MODE=$(val AUTO_UPDATE); MODE=${MODE:-button}
REPO=$(val AUTO_UPDATE_REPO); REPO=${REPO:-yusuf2205/DebtAnalyzer}
BRANCH=$(val AUTO_UPDATE_BRANCH); BRANCH=${BRANCH:-main}
CURRENT=$(cat "$OPS/deployed-commit" 2>/dev/null || echo "")
REQ="$OPS/update-request.json"

state() { # state <status> <available> <detail>
  jq -n --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg s "$1" --arg cur "$CURRENT" --arg av "$2" --arg d "$3" --arg m "$MODE" \
    '{at:$at,status:$s,current:($cur|if .=="" then null else . end),available:($av|if .=="" then null else . end),detail:$d,mode:$m}' > "$OPS/update-state.json.tmp" \
    && mv "$OPS/update-state.json.tmp" "$OPS/update-state.json" && chmod 644 "$OPS/update-state.json"
}

[ "$MODE" = off ] && { [ -f "$REQ" ] && { rm -f "$REQ"; state idle "" "обновление из приложения выключено (AUTO_UPDATE=off в .env)"; }; exit 0; }

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }
# Журнал cron (ops/auto-update.log) не растёт бесконечно: оставляем последние 500 строк
[ -f "$OPS/auto-update.log" ] && [ "$(wc -l < "$OPS/auto-update.log")" -gt 1000 ] && { tail -n 500 "$OPS/auto-update.log" > "$OPS/auto-update.log.tmp" && mv "$OPS/auto-update.log.tmp" "$OPS/auto-update.log"; }

# Последний коммит ветки — через git-протокол (info/refs), как это делает «git ls-remote»: на него НЕ действует
# лимит API GitHub (60 запросов в час на внешний IP без входа, общий для всего офиса). git на NAS не нужен.
SHA=$(curl -fsS --max-time 20 -H 'User-Agent: git/2.40 pf-auto-update' "https://github.com/$REPO.git/info/refs?service=git-upload-pack" 2>/dev/null \
  | tr -d '\000' | sed -nE "s#.*([0-9a-f]{40}) refs/heads/$BRANCH\$#\\1#p" | head -n1)
if [ -z "$SHA" ]; then log "GitHub недоступен"; [ -f "$REQ" ] && state failed "" "GitHub недоступен — повторю через 5 минут"; exit 0; fi
# API GitHub нужен только для результата тестов и только когда действительно обновляемся.
# Необязательный AUTO_UPDATE_TOKEN в .env (токен GitHub только с правом чтения) снимает лимит 60 запросов в час.
TOKEN=$(val AUTO_UPDATE_TOKEN)
gh_api() {
  if [ -n "$TOKEN" ]; then curl -fsS --max-time 20 -H 'Accept: application/vnd.github+json' -H 'User-Agent: pf-auto-update' -H "Authorization: Bearer $TOKEN" "$1"
  else curl -fsS --max-time 20 -H 'Accept: application/vnd.github+json' -H 'User-Agent: pf-auto-update' "$1"; fi
}
SHORT=$(echo "$SHA" | cut -c1-7)

WANT=0
[ -f "$REQ" ] && WANT=1
if [ "$MODE" = auto ] && [ "$SHA" != "$CURRENT" ] && [ "$(cat "$OPS/failed-commit" 2>/dev/null)" != "$SHA" ]; then WANT=1; fi
if [ "$WANT" = 0 ]; then
  if [ "$SHA" = "$CURRENT" ]; then state idle "$SHA" "установлена последняя версия"; else state idle "$SHA" "есть новая версия $SHORT — нажмите «Обновить»"; fi
  exit 0
fi
if [ "$SHA" = "$CURRENT" ]; then rm -f "$REQ"; state ok "$SHA" "уже установлена последняя версия ($SHORT)"; exit 0; fi

# Проверка GitHub Actions для этого коммита: все проверки завершены и успешны
RUNS=$(gh_api "https://api.github.com/repos/$REPO/commits/$SHA/check-runs?per_page=50" 2>&1) || { log "check-runs: $RUNS"; state waiting-ci "$SHA" "не удалось узнать результат тестов на GitHub (возможно, лимит запросов — повторю через 5 минут)"; exit 0; }
TOTAL=$(echo "$RUNS" | jq '.check_runs | length')
PENDING=$(echo "$RUNS" | jq '[.check_runs[] | select(.status != "completed")] | length')
BAD=$(echo "$RUNS" | jq '[.check_runs[] | select(.status == "completed" and (.conclusion | IN("success","skipped","neutral") | not))] | length')
if [ "$TOTAL" = 0 ] || [ "$PENDING" != 0 ]; then state waiting-ci "$SHA" "версия $SHORT ещё проверяется на GitHub (тесты) — обновление начнётся, когда они пройдут"; exit 0; fi
if [ "$BAD" != 0 ]; then rm -f "$REQ"; state failed "$SHA" "тесты версии $SHORT на GitHub не прошли — не выкладываю"; exit 0; fi

log "обновление до $SHORT"; state running "$SHA" "обновление до $SHORT: копия, сборка, перезапуск (5–15 минут)"
rm -f "$REQ"
TMP=$(mktemp -d)
if ! curl -fsSL --max-time 300 "https://codeload.github.com/$REPO/tar.gz/$SHA" -o "$TMP/src.tgz" || ! tar xzf "$TMP/src.tgz" -C "$TMP"; then
  rm -rf "$TMP"; log "не удалось скачать $SHORT"; state failed "$SHA" "не удалось скачать версию $SHORT с GitHub"; exit 0
fi
SRC=$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -n1)
# код поверх текущего (секреты .env, копии, ops и данные в архиве GitHub отсутствуют и не затрагиваются)
cp -a "$SRC"/. ./ && rm -rf "$TMP"
LOG="$OPS/update-$SHORT.log"
if SKIP_PULL=1 sh deploy/update.sh > "$LOG" 2>&1; then
  echo "$SHA" > "$OPS/deployed-commit"; CURRENT=$SHA; rm -f "$OPS/failed-commit"
  log "обновлено до $SHORT"; state ok "$SHA" "обновлено до $SHORT"
else
  echo "$SHA" > "$OPS/failed-commit"
  state failed "$SHA" "обновление до $SHORT не удалось, работает прежняя версия: $(tail -n 3 "$LOG" | tr '\n' ' ' | cut -c1-300)"
fi
ls -1t "$OPS"/update-*.log 2>/dev/null | tail -n +11 | xargs -r rm -f   # храним 10 последних журналов
