#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ ${MAYPLANE_PAIR_CODE:-} =~ ^[a-zA-Z0-9_-]{32}$ ]] || { echo 'Скопируйте команду подключения из панели.' >&2; exit 1; }
panel=${1:?Нужен адрес панели}
connector_dir="$HOME/.mayplane-connector"
mkdir -p "$connector_dir"
work=$(mktemp -d "$connector_dir/.setup-XXXXXXXX")
runtime_lock=''
cleanup() {
  if [[ -n "$runtime_lock" ]]; then rmdir "$runtime_lock"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
runtime="$connector_dir/node24"
node="$runtime/bin/node"
if [[ ! -x "$node" ]]; then
  if command -v node >/dev/null && command -v npm >/dev/null && [[ $(node -p 'Number(process.versions.node.split(".")[0])') -ge 24 ]]; then
    node=$(command -v node)
  else
    printf '%s\n' 'Загружаем Node.js 24 для текущего пользователя…'
    case $(uname -s) in Darwin) platform=darwin ;; Linux) platform=linux ;; *) exit 1 ;; esac
    case $(uname -m) in arm64|aarch64) arch=arm64 ;; x86_64) arch=x64 ;; *) echo 'Поддерживаются x64 и ARM64.' >&2; exit 1 ;; esac
    origin=https://nodejs.org/dist/latest-v24.x
    curl --disable -fsS --connect-timeout 10 --max-time 120 --proto '=https' "$origin/SHASUMS256.txt" -o "$work/checksums"
    read -r hash file < <(awk -v suffix="-$platform-$arch.tar.gz" 'length($1)==64 && $1 !~ /[^0-9a-f]/ && $2 ~ /^node-v24\.[0-9]+\.[0-9]+-/ && substr($2,length($2)-length(suffix)+1)==suffix { print $1, $2; exit }' "$work/checksums")
    curl --disable -fsS --connect-timeout 10 --max-time 120 --proto '=https' "$origin/$file" -o "$work/$file"
    if command -v sha256sum >/dev/null; then
      (cd "$work" && printf '%s  %s\n' "$hash" "$file" | sha256sum -c -)
    else
      (cd "$work" && printf '%s  %s\n' "$hash" "$file" | shasum -a 256 -c -)
    fi
    tar -xzf "$work/$file" -C "$work"
    if ! mkdir "$runtime.installing" 2>/dev/null; then
      echo 'Дождитесь завершения другой установки коннектора.' >&2; exit 1
    fi
    runtime_lock="$runtime.installing"
    if [[ ! -x "$node" ]]; then mv "$work/${file%.tar.gz}" "$runtime"; fi
    rmdir "$runtime_lock"
    runtime_lock=''
  fi
fi
if [[ $(uname -s) == Darwin ]]; then decode=(-D); else decode=(-d); fi
printf '%s' '__MAYPLANE_INSTALLER__' | base64 "${decode[@]}" > "$work/install.mjs"
"$node" "$work/install.mjs" "$panel"
