#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

fail() { printf 'MayPlane: %s\n' "$*" >&2; exit 1; }
target=${1:-}
[[ $# = 1 && "$target" =~ ^(root|mayplane)$ ]] || fail 'Укажите root или mayplane'
[[ $EUID = 0 ]] || fail 'Запустите команду от root'

unit=mayplane.service
config=/etc/mayplane/mayplane.env
override=/etc/systemd/system/mayplane.service.d/90-mayplane-service-user.conf
state=/var/lib/mayplane-state
legacy=/var/lib/mayplane
install -d -o root -g root -m 0700 /run/mayplane-maintenance
exec 9>/run/mayplane-maintenance/lock
flock -n 9 || fail 'MayPlane уже обновляется или переключает пользователя'

fragment=$(systemctl show -p FragmentPath --value "$unit")
[[ "$fragment" == /etc/systemd/system/mayplane.service ]] &&
  grep -qx '# Managed by MayPlane installer' "$fragment" || fail 'Служба не управляется установщиком MayPlane'
current=$(systemctl show -p User --value "$unit")
[[ "$current" =~ ^(root|mayplane)$ ]] || fail 'Неизвестный пользователь службы'
[[ "$current" != "$target" ]] || exit 0
source_dir=$(sed -n 's/^MAYPLANE_DATA_DIR=//p' "$config")
[[ "$source_dir" == "$state" || "$source_dir" == "$legacy" ]] || fail 'Неизвестный каталог данных MayPlane'
[[ ! -L "$source_dir" && ! -L "$state" ]] || fail 'Каталог данных не должен быть символической ссылкой'
[[ "$source_dir" == "$state" || ! -e "$state" ]] || fail "Каталог $state уже существует"

work=$(mktemp -d /var/lib/mayplane-switch.XXXXXXXX)
stopping=0
placed=0
committed=0
cleanup() {
  result=$?
  trap - EXIT
  set +e
  if ((stopping && !committed)); then
    systemctl stop "$unit"
    restored=1
    if ((placed)); then mv -T -- "$state" "$work/failed" || restored=0; fi
    if [[ -d "$work/previous" ]]; then mv -T -- "$work/previous" "$state" || restored=0; fi
    cp -pT -- "$work/previous.env" "$config" || restored=0
    if [[ -f "$work/previous.conf" ]]; then
      cp -pT -- "$work/previous.conf" "$override" || restored=0
    else
      rm -f -- "$override" || restored=0
    fi
    if ((restored)) && systemctl daemon-reload && systemctl start "$unit"; then
      printf 'Предыдущий пользователь службы восстановлен: %s\n' "$current" >&2
    else
      printf 'Автоматическое восстановление не удалось. Файлы сохранены в %s\n' "$work" >&2
      exit 1
    fi
  fi
  case "$work" in /var/lib/mayplane-switch.*) rm -rf -- "$work";; esac
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
cp -pT -- "$config" "$work/previous.env"
[[ ! -f "$override" ]] || cp -pT -- "$override" "$work/previous.conf"
mkdir -- "$work/next"

stopping=1
systemctl stop "$unit"
[[ -f "$source_dir/mayplane.sqlite" && ! -L "$source_dir/mayplane.sqlite" ]] || fail 'Основная база MayPlane не найдена'
for file in mayplane.sqlite mayplane.sqlite-wal mayplane.sqlite-journal; do
  src="$source_dir/$file"
  [[ ! -e "$src" && ! -L "$src" ]] && continue
  [[ -f "$src" && ! -L "$src" ]] || fail "Некорректный файл базы: $src"
  # Read as the old service user, without following a link with root privileges.
  runuser -u "$current" -- cat -- "$src" > "$work/next/$file"
done
chown "$target:$target" -- "$work/next" "$work/next/"*
if [[ "$source_dir" == "$state" ]]; then mv -T -- "$state" "$work/previous"; fi
mv -T -- "$work/next" "$state"
placed=1

sed "s|^MAYPLANE_DATA_DIR=.*|MAYPLANE_DATA_DIR=$state|" "$config" > "$work/mayplane.env"
config_mode=0640
[[ "$target" != root ]] || config_mode=0600
install -o root -g "$target" -m "$config_mode" "$work/mayplane.env" "$config"
mkdir -p -- "${override%/*}"
{
  printf '# Managed by MayPlane installer\n[Service]\nUser=%s\nGroup=%s\n' "$target" "$target"
  printf 'ReadWritePaths=%s\n' "$state"
  if [[ "$target" == root ]]; then
    printf 'Environment=HOME=/root\nEnvironment=XDG_CACHE_HOME=/root/.cache\nProtectHome=false\nProtectSystem=false\nPrivateTmp=false\n'
  fi
} > "$work/user.conf"
install -o root -g root -m 0644 "$work/user.conf" "$override"
systemctl daemon-reload
[[ $(systemctl show -p User --value "$unit") == "$target" ]] || fail 'Другой systemd drop-in переопределяет пользователя службы'
systemctl start "$unit"
for ((attempt=0; attempt<30; attempt++)); do
  if curl --fail --silent --max-time 1 http://127.0.0.1:8788/healthz >/dev/null; then
    committed=1
    break
  fi
  sleep 1
done
((committed)) || fail 'Панель не запустилась после смены пользователя'

if [[ "$source_dir" == "$legacy" ]]; then
  rm -f -- "$legacy/mayplane.sqlite" "$legacy/mayplane.sqlite-wal" \
    "$legacy/mayplane.sqlite-shm" "$legacy/mayplane.sqlite-journal"
fi
printf 'Пользователь службы MayPlane: %s\n' "$target"
