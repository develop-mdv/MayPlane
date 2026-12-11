#!/bin/bash
set -euo pipefail

if ! IFS= read -r -t 10 revision || [[ ! "$revision" =~ ^[0-9a-f]{40}$ ]]; then
  printf 'Для деплоя нужен полный SHA проверенного коммита.\n' >&2
  exit 1
fi

exec /bin/bash /opt/mayplane/panel/current/scripts/install.sh --update --revision "$revision"
