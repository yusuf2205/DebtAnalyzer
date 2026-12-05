#!/bin/sh
# Однократная установка на NAS: задание cron (root), которое раз в 5 минут запускает deploy/auto-update.sh.
#   sudo sh deploy/install-auto-update.sh          — установить
#   sudo sh deploy/install-auto-update.sh remove   — удалить
set -eu
cd "$(dirname "$0")/.."
DIR=$(pwd)
LINE="*/5 * * * * sh $DIR/deploy/auto-update.sh >> $DIR/ops/auto-update.log 2>&1"
mkdir -p ops && chmod 777 ops
CUR=$(crontab -l 2>/dev/null | grep -v "deploy/auto-update.sh" || true)
if [ "${1:-}" = remove ]; then printf '%s\n' "$CUR" | crontab -; echo "удалено"; exit 0; fi
printf '%s\n%s\n' "$CUR" "$LINE" | sed '/^$/d' | crontab -
echo "установлено: $LINE"
grep -qE '^AUTO_UPDATE=' .env || echo "Режим по умолчанию — только по кнопке. Чтобы обновлялось само: AUTO_UPDATE=auto в .env"
