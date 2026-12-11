#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
unset NODE_OPTIONS NODE_PATH

PREFIX=/opt/mayplane/panel
DATA=/var/lib/mayplane
CONFIG=/etc/mayplane
PROXY_UNIT=/etc/systemd/system/mayplane-proxy.service
PROXY_BACKUPS=/var/backups/mayplane-proxy
PROXY_HOME=/var/lib/mayplane-proxy
ROUTES="$CONFIG/routes.d"
LEGACY_ROUTE_HOOK="$PROXY_UNIT.d/local-ai-route.conf"
LEGACY_ROUTE_SCRIPT="$CONFIG/ensure-local-ai-route.py"
CADDY_VERSION=2.11.8
CADDY="$PREFIX/tools/caddy-$CADDY_VERSION/caddy"
REPO=https://github.com/develop-mdv/MayPlane.git
MODE='' ADDRESS='' EMAIL='' LOGIN=admin PLAN=0 PRINT_CADDY=0 UPDATE=0 REVISION='' PROXY_ONLY=0
fail() { printf 'MayPlane: %s\n' "$*" >&2; exit 1; }
while (($#)); do
  case "$1" in
    --mode|--address|--email|--username) (($# >= 2)) || fail "Нет значения $1"; case "$1" in --mode) MODE=$2;; --address) ADDRESS=$2;; --email) EMAIL=$2;; --username) LOGIN=$2;; esac; shift 2;;
    --plan) PLAN=1; shift;;
    --print-caddy) PRINT_CADDY=1; shift;;
    --apply-proxy) PROXY_ONLY=1; shift;;
    --update) UPDATE=1; shift;;
    --revision) (($# >= 2)) && [[ "$2" =~ ^[0-9a-f]{40}$ ]] || fail 'Для --revision нужен полный SHA коммита'; REVISION=$2; shift 2;;
    --help) printf 'sudo bash scripts/install.sh [--mode local|ip|domain] [--address ADDRESS] [--email EMAIL] [--username LOGIN] [--update [--revision SHA]]\n--plan / --print-caddy: только показать конфигурацию, без установки\n--apply-proxy: проверить и применить маршруты установленного HTTPS-прокси\n'; exit 0;;
    *) fail "Неизвестный параметр: $1";;
  esac
done
if ((PROXY_ONLY)); then
  [[ -z "$MODE$ADDRESS$EMAIL$REVISION" && $LOGIN = admin && $UPDATE = 0 && $PLAN = 0 && $PRINT_CADDY = 0 ]] || fail 'Используйте --apply-proxy отдельно'
  [[ -s "$CONFIG/mayplane.env" ]] || fail 'Для --apply-proxy нужна существующая HTTPS-установка'
  UPDATE=1
fi
[[ -z "$REVISION" || $UPDATE = 1 ]] || fail 'Параметр --revision требует --update'
[[ -z "$REVISION" || -s "$CONFIG/mayplane.env" ]] || fail 'Для обновления из CI нужна существующая установка MayPlane'
has_terminal() { (: </dev/tty) 2>/dev/null; }
prompt() { has_terminal || fail 'Укажите --mode и --address для установки без терминала'; read -r -p "$1" "$2" </dev/tty; }
if [[ -z "$MODE" && $UPDATE = 1 && -r "$CONFIG/mayplane.env" ]]; then
  MODE=$(sed -n 's/^MAYPLANE_ACCESS_MODE=//p' "$CONFIG/mayplane.env")
  prior_url=$(sed -n 's/^MAYPLANE_PUBLIC_URL=//p' "$CONFIG/mayplane.env")
  ADDRESS=${prior_url#https://}; ADDRESS=${ADDRESS#[}; ADDRESS=${ADDRESS%]}
  EMAIL=$(sed -n 's/^MAYPLANE_ACME_EMAIL=//p' "$CONFIG/mayplane.env")
fi
if [[ -z "$MODE" ]]; then
  (( ! PROXY_ONLY )) || fail 'В установленной панели не указан режим HTTPS'
  if ((PLAN || PRINT_CADDY)); then MODE=local; else
    printf 'MayPlane: выберите доступ\n1) Только локально (сеть не открывается)\n2) Публичный IP + HTTPS\n3) Домен + HTTPS\n'
    prompt 'Режим [1]: ' choice
    case "${choice:-1}" in 1) MODE=local;; 2) MODE=ip;; 3) MODE=domain;; *) fail 'Выберите 1, 2 или 3';; esac
  fi
fi
[[ "$MODE" =~ ^(local|ip|domain)$ ]] || fail 'Режим должен быть local, ip или domain'
if ((PROXY_ONLY)) && [[ "$MODE" = local || -z "$ADDRESS" ]]; then fail 'Для --apply-proxy нужна существующая HTTPS-установка'; fi
[[ "$LOGIN" =~ ^[a-zA-Z0-9_.@-]{3,64}$ ]] || fail 'Некорректный логин'
if [[ "$MODE" = ip && -z "$ADDRESS" ]]; then
  default_ip=''
  if command -v curl >/dev/null; then
    default_ip=$(curl --disable --noproxy '*' -fsS --proto '=https' --max-time 5 https://api64.ipify.org) || default_ip=''
    if [[ ! "$default_ip" =~ ^[a-fA-F0-9:.]+$ || "$default_ip" != *[.:]* || ${#default_ip} -gt 45 ]]; then default_ip=''; fi
  fi
  if [[ -n "$default_ip" ]]; then
    if has_terminal; then
      prompt "Публичный IP [$default_ip]. Нажмите Enter, чтобы использовать этот адрес: " ADDRESS
    fi
    ADDRESS=${ADDRESS:-$default_ip}
  elif has_terminal; then
    prompt 'Введите публичный IP сервера без https:// и порта: ' ADDRESS
  else
    fail 'Не удалось определить публичный IP. Укажите --address.'
  fi
elif [[ "$MODE" = domain && -z "$ADDRESS" ]]; then
  prompt 'Введите домен без https:// и порта: ' ADDRESS
fi
if [[ "$MODE" = domain ]]; then
  [[ "$ADDRESS" =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ && "$ADDRESS" == *.* && "$ADDRESS" != *..* && ${#ADDRESS} -le 253 ]] || fail 'Некорректный домен'
elif [[ "$MODE" = ip ]]; then
  [[ "$ADDRESS" =~ ^[a-fA-F0-9:.]+$ && "$ADDRESS" == *[.:]* && ${#ADDRESS} -le 45 ]] || fail 'Некорректный IP'
fi
[[ -z "$EMAIL" || "$EMAIL" =~ ^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,63}$ ]] || fail 'Некорректный email ACME'
PUBLIC_URL=http://127.0.0.1:8788
SITE=$ADDRESS
if [[ "$MODE" != local ]]; then
  [[ "$ADDRESS" == *:* ]] && SITE="[$ADDRESS]"
  PUBLIC_URL="https://$SITE"
fi
install_openssh_for_host() (
  local unit
  local -a masked=()
  trap 'if (("${#masked[@]}")); then systemctl unmask --runtime "${masked[@]}"; fi' EXIT
  for unit in ssh.service ssh.socket; do
    case "$(systemctl is-enabled "$unit" 2>/dev/null || true)" in
      masked|masked-runtime) ;;
      *) systemctl mask --runtime "$unit"; masked+=("$unit");;
    esac
  done
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server
  systemctl disable ssh.service ssh.socket
)

install_host_ssh() (
  local port=8791 unit=mayplane-host-ssh dir="$CONFIG/host-ssh"
  local unit_file="/etc/systemd/system/$unit.service"
  local shell fingerprint new_unit=0
  if [[ -e "$unit_file" ]]; then
    grep -qx '# Managed by MayPlane installer' "$unit_file" || fail "Служба $unit уже существует и не принадлежит установщику"
  else
    new_unit=1
  fi
  check_port "$port" "$unit"
  if [[ ! -x /usr/sbin/sshd ]]; then install_openssh_for_host; fi
  install -d -o root -g root -m 0755 "$dir"
  for key in host client; do
    if [[ ! -s "$dir/$key" ]]; then
      ssh-keygen -q -t ed25519 -N '' -f "$WORK/$key"
      install -o root -g root -m 0600 "$WORK/$key" "$dir/$key"
    fi
  done
  ssh-keygen -y -f "$dir/client" > "$WORK/host-authorized-keys"
  install -o root -g root -m 0644 "$WORK/host-authorized-keys" "$dir/authorized_keys"
  ssh-keygen -y -f "$dir/host" > "$WORK/host.pub"
  fingerprint=$(ssh-keygen -lf "$WORK/host.pub" | awk '{ print $2 }')

  shell=$(getent passwd mayplane | cut -d: -f7)
  case "$shell" in
    */nologin|*/false) usermod --shell /bin/bash mayplane;;
  esac

  cat > "$WORK/host-sshd.conf" <<EOF
ListenAddress 127.0.0.1:$port
HostKey $dir/host
PidFile none
AllowUsers mayplane
PermitRootLogin no
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthorizedKeysFile $dir/authorized_keys
DisableForwarding yes
UsePAM yes
Subsystem sftp internal-sftp
EOF
  install -o root -g root -m 0600 "$WORK/host-sshd.conf" "$dir/sshd_config"
  trap '
    status=$?
    if ((status && new_unit)); then
      systemctl disable --now "$unit" || true
      if [[ -f "$unit_file" ]]; then rm -f -- "$unit_file"; fi
      systemctl daemon-reload || true
    fi
    exit "$status"
  ' EXIT
  cat > "$WORK/host-ssh.service" <<EOF
# Managed by MayPlane installer
[Unit]
Description=MayPlane loopback SSH
[Service]
Type=exec
ExecStartPre=/usr/bin/install -d -o root -g root -m 0755 /run/sshd
ExecStartPre=/usr/sbin/sshd -t -f $dir/sshd_config
ExecStart=/usr/sbin/sshd -D -e -f $dir/sshd_config
Restart=on-failure
[Install]
WantedBy=multi-user.target
EOF
  install -o root -g root -m 0644 "$WORK/host-ssh.service" "$unit_file"
  systemctl daemon-reload
  systemctl enable "$unit"
  systemctl restart "$unit"
  (
    cd "$release"
    runuser -u "$STATE_USER" -- env -i HOME="$STATE_HOME" USER="$STATE_USER" PATH="$PATH" \
      MAYPLANE_ENV_FILE="$CONFIG/mayplane.env" "$NODE" runner/register-host-ssh.mjs "$port" "$fingerprint" < "$dir/client"
  )
)

caddyfile() {
  [[ "$MODE" != local ]] || return 0
  local routes=${1-"$ROUTES/*.caddy"}
  printf '{\n  admin off\n'
  [[ -z "$EMAIL" ]] || printf '  email %s\n' "$EMAIL"
  [[ "$MODE" != ip ]] || printf '  default_sni %s\n' "$ADDRESS"
  printf '}\n%s {\n' "$PUBLIC_URL"
  if [[ "$MODE" = ip ]]; then
    printf '  tls {\n    issuer acme {\n      dir https://acme-v02.api.letsencrypt.org/directory\n      profile shortlived\n    }\n  }\n'
  fi
  printf '  route {\n'
  [[ -z "$routes" ]] || printf '    import "%s"\n' "$routes"
  cat <<'EOF'
    handle {
      encode zstd gzip
      @chat_message {
        method POST
        path_regexp ^/api/hub/sessions/[a-f0-9-]+/message$
      }
      request_body @chat_message {
        max_size 22MB
      }
      @other_requests not path_regexp ^/api/hub/sessions/[a-f0-9-]+/message$
      request_body @other_requests {
        max_size 1MB
      }
      reverse_proxy 127.0.0.1:8788
    }
  }
}
EOF
}

adapt_proxy() {
  systemd-run --quiet --pipe --wait --collect --uid=mayplane-proxy --gid=mayplane-proxy \
    --setenv="HOME=$PROXY_HOME" -p NoNewPrivileges=true -p PrivateTmp=true \
    -p ProtectSystem=strict -p ProtectHome=true -p "ReadWritePaths=$PROXY_HOME" -p UMask=0077 \
    "$CADDY" adapt --validate --adapter caddyfile --config "$1"
}

prepare_proxy() {
  [[ -x "$CADDY" ]] || fail "Не найден Caddy: $CADDY"
  if ! id mayplane-proxy >/dev/null 2>&1; then useradd --system --user-group --home-dir "$PROXY_HOME" --shell /usr/sbin/nologin mayplane-proxy; fi
  [[ "$(getent passwd mayplane-proxy | cut -d: -f6)" = "$PROXY_HOME" && $(id -u mayplane-proxy) != 0 ]] || fail 'Пользователь mayplane-proxy уже существует с несовместимой конфигурацией'
  install -d -o mayplane-proxy -g mayplane-proxy -m 0700 "$PROXY_HOME"
  [[ -d "$ROUTES" ]] || install -d -o root -g root -m 0755 "$ROUTES"
  PROXY_STAGE=$(mktemp -d "$CONFIG/.proxy-next.XXXXXXXX")
  chgrp mayplane-proxy "$PROXY_STAGE"
  chmod 0750 "$PROXY_STAGE"

  if [[ -f "$LEGACY_ROUTE_HOOK" ]]; then
    [[ $(cat "$LEGACY_ROUTE_HOOK") = $'[Service]\nReadWritePaths=/etc/mayplane\nExecStartPre=+/usr/bin/python3 /etc/mayplane/ensure-local-ai-route.py' ]] ||
      fail "Не удалось безопасно заменить изменённый drop-in $LEGACY_ROUTE_HOOK"
    legacy_route=1
  fi
  if [[ -f "$CONFIG/Caddyfile" ]] && grep -qx '  # Local model provider route' "$CONFIG/Caddyfile"; then
    legacy_route=1
    if [[ ! -e "$ROUTES/local-ai.caddy" ]]; then
      awk '
        $0 == "  # Local model provider route" { route = 1 }
        route && $0 == "  handle {" { complete = 1; exit }
        route { sub(/^  /, ""); print }
        END { if (!complete) exit 1 }
      ' "$CONFIG/Caddyfile" > "$WORK/local-ai.caddy" ||
        fail "Не удалось выделить маршрут Local AI из $CONFIG/Caddyfile"
      install -o root -g mayplane-proxy -m 0640 "$WORK/local-ai.caddy" "$ROUTES/local-ai.caddy"
    fi
  fi
  if ((legacy_route)); then
    [[ -s "$ROUTES/local-ai.caddy" ]] || fail "Не найден маршрут Local AI для переноса в $ROUTES/local-ai.caddy"
  fi

  caddyfile > "$PROXY_STAGE/Caddyfile"
  chmod 0644 "$PROXY_STAGE/Caddyfile"
  if ! adapt_proxy "$PROXY_STAGE/Caddyfile" > "$PROXY_STAGE/caddy.json" 2> "$WORK/caddy-check.log"; then
    cat "$WORK/caddy-check.log" >&2
    # Provisioning errors in adapted JSON can omit the source filename.
    local file
    local -a files=()
    for file in "$ROUTES"/*.caddy; do
      [[ -f "$file" ]] || continue
      files+=("$file")
      if grep -Fq -- "$file" "$WORK/caddy-check.log"; then
        fail "Конфигурация Caddy не применена. Проверьте $file"
      fi
    done
    if ((${#files[@]})); then
      caddyfile '' > "$PROXY_STAGE/Caddyfile"
      if adapt_proxy "$PROXY_STAGE/Caddyfile" >/dev/null 2>&1; then
        for file in "${files[@]}"; do
          caddyfile "$file" > "$PROXY_STAGE/Caddyfile"
          if ! adapt_proxy "$PROXY_STAGE/Caddyfile" >/dev/null 2>&1; then
            fail "Конфигурация Caddy не применена. Проверьте $file"
          fi
        done
        printf 'Конфликт подключённых маршрутов:\n' >&2
        printf '  %s\n' "${files[@]}" >&2
      fi
    fi
    fail 'Конфигурация Caddy не применена'
  fi
  chgrp mayplane-proxy "$PROXY_STAGE/caddy.json"
  chmod 0640 "$PROXY_STAGE/caddy.json"
}

replace_file() (
  local candidate
  candidate=$(mktemp -- "${2%/*}/.mayplane.XXXXXXXX") || exit
  trap 'rm -f -- "$candidate"' EXIT
  cp -aT -- "$1" "$candidate" && mv -fT -- "$candidate" "$2"
)

wait_for_panel() {
  local url=$1 attempt
  shift
  for ((attempt=0; attempt<60; attempt++)); do
    if curl --disable --noproxy '*' -fsS --max-time 4 "$@" "$url/healthz" >/dev/null 2>&1; then return 0; fi
    sleep 3
  done
  return 1
}

apply_proxy() (
  local previous="$WORK/proxy-previous" drop_in="$PROXY_UNIT.d/10-mayplane-config.conf"
  local file archive changed=0 restart=0 restarted=0 was_running=0 enabled_here=0
  local start_command="$CADDY run --config $CONFIG/caddy.json"
  local -a destinations=("$CONFIG/caddy.json" "$drop_in")
  local -a sources=("$PROXY_STAGE/caddy.json" "$WORK/proxy-config.conf")
  local -a archive_paths=(-C "$CONFIG" "${ROUTES##*/}")
  if ((!PROXY_ONLY)); then
    sources+=("$WORK/mayplane-proxy.service")
    destinations+=("$PROXY_UNIT")
  fi
  local -a managed_files=("$CONFIG/Caddyfile" "${destinations[@]}" "$LEGACY_ROUTE_HOOK" "$LEGACY_ROUTE_SCRIPT")
  mkdir "$previous"
  for file in "${managed_files[@]}"; do
    if [[ -f "$file" ]]; then
      cp -a -- "$file" "$previous/"
      archive_paths+=(-C "${file%/*}" "${file##*/}")
    fi
  done
  install -d -o root -g root -m 0700 "$PROXY_BACKUPS"
  archive=$(mktemp "$PROXY_BACKUPS/before-proxy-$(date -u +%Y%m%dT%H%M%SZ).XXXXXXXX.tar.gz")
  if ! tar -czf "$archive" "${archive_paths[@]}"; then
    rm -f -- "$archive"
    fail 'Не удалось создать резервную копию маршрутов Caddy'
  fi
  if systemctl is-active --quiet mayplane-proxy; then was_running=1; fi

  restore_proxy() {
    local result=$? target saved restore_failed=0
    if ((result && changed)); then
      set +e
      if ((restarted && ! was_running)); then systemctl stop mayplane-proxy || restore_failed=1; fi
      if ((enabled_here)); then systemctl disable mayplane-proxy || restore_failed=1; fi
      for target in "${managed_files[@]}"; do
        saved="$previous/${target##*/}"
        if [[ -f "$saved" ]]; then
          replace_file "$saved" "$target" || restore_failed=1
        else
          rm -f -- "$target" || restore_failed=1
        fi
      done
      systemctl daemon-reload || restore_failed=1
      if ((restarted && was_running)); then systemctl restart mayplane-proxy || restore_failed=1; fi
      if ((restore_failed)); then
        printf 'Не удалось полностью восстановить прокси. Резервная копия: %s\n' "$archive" >&2
      else
        printf 'Восстановлена предыдущая конфигурация прокси. Маршруты сохранены в %s.\n' "$ROUTES" >&2
      fi
    fi
    exit "$result"
  }
  trap restore_proxy EXIT

  # This override also keeps the validated config in use if an older release rewrites the base unit.
  printf '# Managed by MayPlane installer\n[Service]\nExecStart=\nExecStart=%s\nTimeoutStopSec=15s\n' "$start_command" > "$WORK/proxy-config.conf"
  chmod 0644 "$WORK/proxy-config.conf"
  install -d -o root -g root -m 0755 "$PROXY_UNIT.d"
  local index destination
  for index in "${!sources[@]}"; do
    destination=${destinations[index]}
    if ! cmp -s "${sources[index]}" "$destination"; then
      changed=1
      if [[ "$destination" != "$drop_in" ]] || ! grep -Fxq -- "ExecStart=$start_command" "$drop_in" 2>/dev/null; then restart=1; fi
      replace_file "${sources[index]}" "$destination"
    fi
  done
  if ((legacy_route)) && [[ -f "$LEGACY_ROUTE_HOOK" ]]; then
    changed=1
    restart=1
    # Retain the legacy hook in the transaction backup until the new routes work.
    rm -f -- "$LEGACY_ROUTE_HOOK"
  fi
  if ((changed || ! was_running)); then systemctl daemon-reload; fi
  if ((restart || ! was_running)); then
    restarted=1
    changed=1
    if ((!PROXY_ONLY)) && ! systemctl is-enabled --quiet mayplane-proxy.service; then
      enabled_here=1
      systemctl enable mayplane-proxy.service
    fi
    systemctl restart mayplane-proxy.service
  fi
  wait_for_panel "$PUBLIC_URL" --connect-to ::127.0.0.1:443 ||
    fail 'Не удалось подтвердить готовность HTTPS. Проверьте доступность 80/443 и записи A/AAAA'
  if ((legacy_route)); then
    local admin models
    admin=$(curl --disable --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 5 --connect-to ::127.0.0.1:443 "$PUBLIC_URL/local-ai/admin")
    models=$(curl --disable --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 5 --connect-to ::127.0.0.1:443 "$PUBLIC_URL/local-ai/v1/models")
    [[ "$admin" = 200 && "$models" = 401 ]] || fail "Проверка Local AI не прошла (admin: $admin, models без ключа: $models)"
    if [[ -f "$previous/local-ai-route.conf" ]]; then rm -f -- "$LEGACY_ROUTE_SCRIPT"; fi
  fi
  if ! cmp -s "$PROXY_STAGE/Caddyfile" "$CONFIG/Caddyfile"; then
    changed=1
    replace_file "$PROXY_STAGE/Caddyfile" "$CONFIG/Caddyfile"
  fi
)
if ((PRINT_CADDY)); then caddyfile; exit 0; fi
if ((PLAN)); then printf '{"mode":"%s","address":"%s","url":"%s","bind":"127.0.0.1","port":8788,"frontendPort":8789,"automaticTls":%s,"service":"mayplane.service","data":"%s"}\n' "$MODE" "$ADDRESS" "$PUBLIC_URL" "$([[ "$MODE" = local ]] && echo false || echo true)" "$DATA"; exit 0; fi
[[ $(uname -s) = Linux && -d /run/systemd/system ]] || fail 'Установщик рассчитан на Linux с systemd. Для локального запуска используйте npm ci && npm run runner:setup && npm run build && npm start.'
[[ $EUID = 0 ]] || fail 'Запустите установщик через sudo'
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
source /etc/os-release
[[ "${ID:-}" =~ ^(ubuntu|debian)$ || " ${ID_LIKE:-} " == *' debian '* ]] || fail 'Поддерживаются Ubuntu и Debian'
for unit in mayplane mayplane-proxy; do
  if [[ -f "/etc/systemd/system/$unit.service" ]]; then grep -qF '# Managed by MayPlane installer' "/etc/systemd/system/$unit.service" || fail "Служба $unit уже существует и не принадлежит установщику"; fi
done
install -d -o root -g root -m 0700 /run/mayplane-maintenance
exec 9>/run/mayplane-maintenance/lock
flock -n 9 || fail 'MayPlane уже обновляется или переключает пользователя'
WORK=$(mktemp -d /tmp/mayplane-install.XXXXXXXX)
CREDENTIALS='' PROXY_STAGE=''
old_current=''; old_node=''; was_active=0; config_changed=0
legacy_route=0
finish() {
  result=$?
  set +e
  if ((result && was_active && config_changed)) && [[ -f "$WORK/previous.env" && "$old_current" == "$PREFIX/releases/"* ]]; then
    install -o root -g "$STATE_USER" -m "$CONFIG_MODE" "$WORK/previous.env" "$CONFIG/mayplane.env"
    ln -sfn "$old_current" "$PREFIX/current"
    [[ "$old_node" != "$PREFIX/runtime/"* ]] || ln -sfn "$old_node" "$PREFIX/node"
    [[ ! -f "$WORK/mayplane.service" ]] || install -m 0644 "$WORK/mayplane.service" /etc/systemd/system/mayplane.service
    systemctl daemon-reload
    systemctl restart mayplane || true
    printf 'Возвращена предыдущая версия панели. База не откатывалась; резервная копия сохранена.\n' >&2
  fi
  if [[ -z "$REVISION" && -n "$CREDENTIALS" ]]; then printf '%s\n' "$CREDENTIALS"; fi
  if ((result && ! PROXY_ONLY)); then printf 'Установка не завершена. Диагностика: journalctl -u mayplane -u mayplane-proxy -n 80. Ключ базы не сбрасывался.\n' >&2; fi
  case "$PROXY_STAGE" in "$CONFIG"/.proxy-next.*) rm -rf -- "$PROXY_STAGE";; esac
  case "$WORK" in /tmp/mayplane-install.*) rm -rf -- "$WORK";; esac
  exit "$result"
}
trap finish EXIT

if ((PROXY_ONLY)); then
  [[ -f "$PROXY_UNIT" ]] || fail 'Служба mayplane-proxy не установлена'
  prepare_proxy
  apply_proxy
  printf 'Маршруты Caddy применены. Резервные копии: %s\n' "$PROXY_BACKUPS"
  exit 0
fi

STATE=$DATA STATE_USER=mayplane STATE_HOME=$DATA CONFIG_MODE=0640
BACKUPS=$DATA/backups
if [[ -f "$CONFIG/mayplane.env" ]] && grep -qx 'MAYPLANE_DATA_DIR=/var/lib/mayplane-state' "$CONFIG/mayplane.env"; then
  STATE=/var/lib/mayplane-state
  [[ -f "$STATE/mayplane.sqlite" && ! -L "$STATE" ]] || fail "Не найдена база MayPlane в $STATE"
  STATE_USER=$(systemctl show -p User --value mayplane.service)
  [[ "$STATE_USER" =~ ^(root|mayplane)$ ]] || fail 'Неизвестный пользователь службы'
  if [[ "$STATE_USER" == root ]]; then
    STATE_HOME=/root CONFIG_MODE=0600 BACKUPS=/var/backups/mayplane-root
  fi
fi
[[ -z "$REVISION" || -f "$STATE/mayplane.sqlite" ]] || fail 'Для обновления из CI нужна существующая база MayPlane'
check_port() {
  if command -v ss >/dev/null && [[ -n $(ss -H -ltn "sport = :$1") ]]; then
    systemctl is-active --quiet "$2" && [[ -f "/etc/systemd/system/$2.service" ]] && grep -qF '# Managed by MayPlane installer' "/etc/systemd/system/$2.service" || fail "Порт $1 уже занят. Другие службы не остановлены. Освободите порт или используйте локальный режим со своим HTTPS-прокси."
  fi
}
check_port 8788 mayplane; check_port 8789 mayplane
if [[ "$MODE" != local ]]; then check_port 80 mayplane-proxy; check_port 443 mayplane-proxy; fi
printf 'Подготовка MayPlane (%s). Посторонние сайты и настройки SSH не изменяются.\n' "$MODE"
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl git xz-utils tar iproute2
check_port 8788 mayplane; check_port 8789 mayplane
if [[ "$MODE" != local ]]; then check_port 80 mayplane-proxy; check_port 443 mayplane-proxy; fi
case "$(uname -m)" in x86_64) NODE_ARCH=x64; CADDY_ARCH=amd64;; aarch64|arm64) NODE_ARCH=arm64; CADDY_ARCH=arm64;; *) fail 'Поддерживаются amd64 и arm64';; esac
install_root=${PREFIX%/*}
if [[ ! -e "$install_root" ]]; then
  # Some implementations of install -d apply umask 077 to implicit parents.
  install -d -o root -g root -m 0755 "$install_root"
elif [[ ! -L "$install_root" && -d "$PREFIX/releases" && $(stat -c '%u:%g:%a' -- "$install_root") == 0:0:700 ]]; then
  # Restore traversal for a parent left private by an earlier install attempt.
  chmod go+x -- "$install_root"
fi
install -d -o root -g root -m 0755 "$PREFIX" "$PREFIX/releases" "$PREFIX/runtime" "$PREFIX/tools" "$CONFIG"
[[ ! -L "$PREFIX/current" ]] || old_current=$(readlink "$PREFIX/current")
[[ ! -L "$PREFIX/node" ]] || old_node=$(readlink "$PREFIX/node")
[[ ! -f "$CONFIG/mayplane.env" ]] || cp -p "$CONFIG/mayplane.env" "$WORK/previous.env"
[[ ! -f /etc/systemd/system/mayplane.service ]] || cp -p /etc/systemd/system/mayplane.service "$WORK/mayplane.service"
systemctl is-active --quiet mayplane && was_active=1 || true
fetch() { curl --proto '=https' --tlsv1.2 --fail --location --retry 3 --connect-timeout 15 "$1" -o "$2"; }
fetch https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt "$WORK/node-checksums"
NODE_FILE=$(awk -v arch="$NODE_ARCH" '$2 ~ ("^node-v24\\.[0-9]+\\.[0-9]+-linux-" arch "\\.tar\\.xz$") {print $2;exit}' "$WORK/node-checksums")
[[ "$NODE_FILE" =~ ^node-v24\.[0-9]+\.[0-9]+-linux-(x64|arm64)\.tar\.xz$ ]] || fail 'Не удалось определить официальный Node.js 24'
NODE_DIR="$PREFIX/runtime/${NODE_FILE%.tar.xz}"
if [[ ! -x "$NODE_DIR/bin/node" ]]; then
  fetch "https://nodejs.org/dist/latest-v24.x/$NODE_FILE" "$WORK/$NODE_FILE"
  (cd "$WORK"; grep -F " $NODE_FILE" node-checksums | sha256sum --check --status) || fail 'Контрольная сумма Node.js не совпала'
  install -d -m 0755 "$NODE_DIR"
  tar -xJf "$WORK/$NODE_FILE" --strip-components=1 --no-same-owner -C "$NODE_DIR"
fi
NODE="$NODE_DIR/bin/node"
export PATH="$NODE_DIR/bin:/usr/sbin:/usr/bin:/sbin:/bin"
if [[ "$MODE" != local ]]; then
  "$NODE" --input-type=module -e '
    import {isIP} from "node:net"; import {lookup} from "node:dns/promises";
    const [mode,address]=process.argv.slice(1);
    const publicIp = ip => {if(isIP(ip)===4) {const [a,b,c]=ip.split(".").map(Number);return a>0&&a<224&&a!==10&&a!==127&&!(a===169&&b===254)&&!(a===172&&b>=16&&b<=31)&&!(a===192&&(b===168||b===0))&&!(a===192&&b===0&&c===2)&&!(a===203&&b===0&&c===113)&&!(a===100&&b>=64&&b<=127)&&!(a===198&&(b===18||b===19||b===51&&c===100));}return isIP(ip)===6&&/^[23]/.test(ip)&&!/^2001:db8:/i.test(ip);};
    if(mode==="ip"&&!publicIp(address)) throw new Error("Для публичного IP нужен глобально доступный IPv4/IPv6. Для локальных адресов выберите local.");
    if(mode==="domain") {if(address.split(".").some(l=>!l||l.length>63||l.startsWith("-")||l.endsWith("-"))) throw new Error("Некорректные метки домена");const records=await lookup(address,{all:true});if(!records.length||records.some(r=>!publicIp(r.address)))throw new Error("Настройте публичные A/AAAA записи домена перед установкой.");}
  ' "$MODE" "$ADDRESS"
fi
if ! id mayplane >/dev/null 2>&1; then useradd --system --user-group --home-dir "$DATA" --shell /usr/sbin/nologin mayplane; fi
[[ "$(getent passwd mayplane | cut -d: -f6)" = "$DATA" ]] || fail 'Пользователь mayplane уже существует с другим домашним каталогом'
[[ $(id -u mayplane) != 0 ]] || fail 'Пользователь mayplane не должен иметь UID root'
install -d -o mayplane -g mayplane -m 0700 "$DATA" "$DATA/projects" "$DATA/backups" /var/cache/mayplane
install -d -o "$STATE_USER" -g "$STATE_USER" -m 0700 "$STATE" "$BACKUPS"
BUILD_USER=mayplane BUILD_HOME=$DATA BUILD_CACHE=/var/cache/mayplane
if [[ "$STATE_USER" == root ]]; then
  BUILD_USER=mayplane-build BUILD_HOME=/var/lib/mayplane-build BUILD_CACHE=/var/cache/mayplane-build
  if ! id "$BUILD_USER" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$BUILD_HOME" --shell /usr/sbin/nologin "$BUILD_USER"
  fi
  [[ $(id -u "$BUILD_USER") != 0 && $(getent passwd "$BUILD_USER" | cut -d: -f6) == "$BUILD_HOME" ]] || fail 'Пользователь сборки имеет несовместимую конфигурацию'
  install -d -o "$BUILD_USER" -g "$BUILD_USER" -m 0700 "$BUILD_HOME" "$BUILD_CACHE"
fi
release="$PREFIX/releases/$(date -u +%Y%m%dT%H%M%S)-$RANDOM"
install -d -o "$BUILD_USER" -g "$BUILD_USER" -m 0755 "$release"
source_root=''
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then source_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); fi
if [[ -n "$source_root" && -d "$source_root/.git" && $UPDATE = 0 ]]; then
  git -c safe.directory="$source_root" -c core.fsmonitor=false -C "$source_root" archive --format=tar HEAD | runuser -u "$BUILD_USER" -- env -i HOME="$BUILD_HOME" USER="$BUILD_USER" PATH="$PATH" tar -xf - --no-same-owner -C "$release"
else
  release_git=(runuser -u "$BUILD_USER" -- env -i HOME="$BUILD_HOME" USER="$BUILD_USER" PATH="$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null)
  "${release_git[@]}" clone --depth 1 --branch main -- "$REPO" "$release"
  if [[ -n "$REVISION" ]]; then
    main_sha=$("${release_git[@]}" -C "$release" rev-parse HEAD)
    [[ "$main_sha" == "$REVISION" ]] || fail "main уже указывает на $main_sha вместо проверенного $REVISION"
    printf 'Обновление MayPlane до %s\n' "$REVISION"
  fi
fi
[[ -f "$release/runner/owner-auth.mjs" && -f "$release/runner/start.mjs" ]] || fail 'В выбранной версии нет self-hosted установки. Сначала опубликуйте изменения в репозитории.'
runuser -u "$BUILD_USER" -- env -i HOME="$BUILD_HOME" USER="$BUILD_USER" PATH="$PATH" XDG_CACHE_HOME="$BUILD_CACHE" npm --prefix "$release" ci --include=dev --no-audit --no-fund
(cd "$release"; runuser -u "$BUILD_USER" -- env -i HOME="$BUILD_HOME" USER="$BUILD_USER" PATH="$PATH" XDG_CACHE_HOME="$BUILD_CACHE" npm run build)
chown -hR root:root "$release"
find "$release" -type d -exec chmod 0755 {} +
find "$release" -type f -exec chmod a+rX {} +
if [[ "$MODE" != local ]]; then
  if [[ ! -x "$CADDY" ]]; then
    caddy_file="caddy_${CADDY_VERSION}_linux_${CADDY_ARCH}.tar.gz"
    fetch "https://github.com/caddyserver/caddy/releases/download/v$CADDY_VERSION/caddy_${CADDY_VERSION}_checksums.txt" "$WORK/caddy-checksums"
    fetch "https://github.com/caddyserver/caddy/releases/download/v$CADDY_VERSION/$caddy_file" "$WORK/$caddy_file"
    (cd "$WORK"; grep -F " $caddy_file" caddy-checksums | sha512sum --check --status) || fail 'Контрольная сумма SHA-512 Caddy не совпала'
    install -d -m 0755 "${CADDY%/*}"
    tar -xzf "$WORK/$caddy_file" --no-same-owner -C "${CADDY%/*}" caddy
    chmod 0755 "$CADDY"
  fi
  prepare_proxy
  cat > "$WORK/mayplane-proxy.service" <<EOF
# Managed by MayPlane installer
[Unit]
Description=MayPlane HTTPS and automatic certificate renewal
After=network-online.target mayplane.service
Wants=network-online.target
[Service]
User=mayplane-proxy
Group=mayplane-proxy
Environment=HOME=$PROXY_HOME
ExecStart=$CADDY run --config $CONFIG/caddy.json
Restart=on-failure
RestartSec=5
UMask=0077
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$PROXY_HOME
[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$WORK/mayplane-proxy.service"
fi
key=''
if [[ -f "$CONFIG/mayplane.env" ]]; then key=$(sed -n 's/^MAYPLANE_ENCRYPTION_KEY=//p' "$CONFIG/mayplane.env"); fi
if [[ -z "$key" && -e "$STATE/mayplane.sqlite" ]]; then fail 'Есть база без сохранённого ключа. Восстановите конфигурацию; новый ключ не создан.'; fi
[[ -n "$key" ]] || key=$("$NODE" -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')
[[ "$key" =~ ^[a-fA-F0-9]{64}$ ]] || fail 'Некорректный существующий ключ шифрования'
if [[ -e "$STATE/mayplane.sqlite" ]]; then
  runuser -u "$STATE_USER" -- "$NODE" --input-type=module -e 'import {DatabaseSync,backup} from "node:sqlite";import {chmodSync} from "node:fs";const db=new DatabaseSync(process.argv[1],{readOnly:true});const out=process.argv[2];await backup(db,out);db.close();chmodSync(out,0o600);' "$STATE/mayplane.sqlite" "$BACKUPS/before-install-$(date -u +%Y%m%dT%H%M%S).sqlite"
fi
if [[ -f "$CONFIG/mayplane.env" ]]; then
  sed -E '/^(MAYPLANE_(ENCRYPTION_KEY|DATA_DIR|ACCESS_MODE|PUBLIC_URL|ACME_EMAIL|TLS_MANAGED|TRUST_PROXY)|HOST|PORT|MAYPLANE_WEB_PORT)=/d' "$CONFIG/mayplane.env" > "$WORK/mayplane.env"
fi
cat >> "$WORK/mayplane.env" <<EOF
MAYPLANE_ENCRYPTION_KEY=$key
MAYPLANE_DATA_DIR=$STATE
MAYPLANE_ACCESS_MODE=$MODE
MAYPLANE_PUBLIC_URL=$PUBLIC_URL
MAYPLANE_ACME_EMAIL=$EMAIL
MAYPLANE_TLS_MANAGED=$([[ "$MODE" = local ]] && echo false || echo true)
MAYPLANE_TRUST_PROXY=$([[ "$MODE" = local ]] && echo false || echo true)
HOST=127.0.0.1
PORT=8788
MAYPLANE_WEB_PORT=8789
EOF
config_changed=1
install -o root -g "$STATE_USER" -m "$CONFIG_MODE" "$WORK/mayplane.env" "$CONFIG/mayplane.env"
setup_args=(--username "$LOGIN")
[[ -z "$REVISION" ]] || setup_args+=(--require-existing-owner)
CREDENTIALS=$(cd "$release"; runuser -u "$STATE_USER" -- env -i HOME="$STATE_HOME" USER="$STATE_USER" PATH="$PATH" MAYPLANE_ENV_FILE="$CONFIG/mayplane.env" "$NODE" runner/setup.mjs "${setup_args[@]}")
[[ ! -e "$PREFIX/current" || -L "$PREFIX/current" ]] || fail 'Путь current уже занят обычным каталогом'
ln -sfn "$release" "$PREFIX/current"
ln -sfn "$NODE_DIR" "$PREFIX/node"
cat > /etc/systemd/system/mayplane.service <<EOF
# Managed by MayPlane installer
[Unit]
Description=MayPlane personal server panel
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=mayplane
Group=mayplane
WorkingDirectory=$PREFIX/current
EnvironmentFile=$CONFIG/mayplane.env
Environment=NODE_ENV=production
Environment=MAYPLANE_SYSTEMD_MANAGED=1
Environment=HOME=$DATA
Environment=PATH=$PREFIX/node/bin:/usr/local/bin:/usr/bin:/bin
Environment=XDG_CACHE_HOME=/var/cache/mayplane
ExecStart=$PREFIX/node/bin/node runner/start.mjs
Restart=on-failure
RestartSec=5
TimeoutStopSec=45
KillMode=mixed
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA /var/cache/mayplane $STATE
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable mayplane.service
systemctl restart mayplane.service
printf 'Ожидаем готовность панели…\n'
wait_for_panel http://127.0.0.1:8788 || fail 'Не удалось подтвердить готовность панели на порту 8788'
install_host_ssh
if [[ "$MODE" != local ]]; then
  if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then ufw allow 80/tcp comment 'MayPlane ACME'; ufw allow 443/tcp comment 'MayPlane HTTPS'; fi
  printf 'Ожидаем готовность HTTPS…\n'
  apply_proxy
elif [[ -f "$PROXY_UNIT" ]]; then
  proxy_was_running=0
  if systemctl is-active --quiet mayplane-proxy; then proxy_was_running=1; fi
  if ! systemctl disable --now mayplane-proxy.service; then
    if ((proxy_was_running)); then systemctl enable --now mayplane-proxy.service || true; fi
    fail 'Не удалось отключить HTTPS-прокси при переходе в локальный режим'
  fi
fi
printf '\nMayPlane готов: %s\n' "$PUBLIC_URL"
[[ "$MODE" = local ]] || printf 'Caddy автоматически получает и продлевает сертификаты. Хранилище: /var/lib/mayplane-proxy.\n'
printf 'Обновление: sudo bash %s/current/scripts/install.sh --update\nДиагностика: sudo -u %s env MAYPLANE_ENV_FILE=%s/mayplane.env %s/node/bin/node %s/current/runner/doctor.mjs\n' "$PREFIX" "$STATE_USER" "$CONFIG" "$PREFIX" "$PREFIX"
