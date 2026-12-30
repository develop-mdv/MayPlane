#!/bin/bash
# Opt-in only. Install from a trusted checkout on the official production host.
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $EUID = 0 && -x /usr/bin/python3 && -x /usr/bin/curl && -f /opt/mayplane/panel/current/scripts/install.sh ]] ||
  { echo 'Requires root, Python 3, curl and an installed MayPlane panel.' >&2; exit 1; }
/usr/bin/python3 -I poll.py --dry-run
install -d -o root -g root -m 0755 /usr/local/libexec
install -o root -g root -m 0644 poll.py /usr/local/libexec/mayplane-deploy-poll.py
install -o root -g root -m 0644 mayplane-deploy-poll.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mayplane-deploy-poll.timer
