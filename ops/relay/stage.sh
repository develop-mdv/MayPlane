#!/usr/bin/env bash
# Stage just the Relay runtime from an audited checkout. No panel data or npm lifecycle scripts.
set -euo pipefail
umask 022
[[ $EUID = 0 ]] || { echo 'Run as root.' >&2; exit 1; }
cd "$(dirname "$0")/../.."
node_bin="${1:-/opt/mayplane/panel/node/bin/node}"
[[ -x "$node_bin" && -f node_modules/ws/wrapper.mjs ]]
base=/opt/mayplane-relay
install -d -o root -g root -m 0755 "$base/releases"
root=$(mktemp -d "$base/releases/build-XXXXXXXX")
install -d -m 0755 "$root"/{bin,runner,usr/lib,node_modules/ws/lib,dev,proc,sys,tmp,run,etc}
ln -s usr/lib "$root/lib"
if [[ -d /usr/lib64 ]]; then
  install -d -m 0755 "$root/usr/lib64"
  ln -s usr/lib64 "$root/lib64"
fi
install -m 0755 "$node_bin" "$root/bin/node"
install -m 0644 runner/mcp-tunnel-{relay,wire}.mjs "$root/runner/"
install -m 0644 node_modules/ws/{package.json,LICENSE,index.js,wrapper.mjs} "$root/node_modules/ws/"
install -m 0644 node_modules/ws/lib/*.js "$root/node_modules/ws/lib/"
chmod 0755 "$root"
ln -s "$root" "$base/next-$$"
mv -Tf "$base/next-$$" "$base/current"
printf 'Staged %s\n' "$root"
