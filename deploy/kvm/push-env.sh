#!/usr/bin/env bash
# Make the server's env identical to the local one: uploads .env.local (plus the non-secret,
# server-only lines of deploy/kvm/server.env when present) as /srv/dev/emon/<APP>/shared/.env
# (mode 600), then restarts the app.
#   bash deploy/kvm/push-env.sh            uses .env.local
#   bash deploy/kvm/push-env.sh <file>     uses another file
# Values never go in git, a chat or a log.
set -euo pipefail
cd "$(dirname "$0")/../.."
. deploy/kvm/deploy.conf
# Server address and key live outside git: ~/.config/emon-kvm/env (KVM_HOST, KVM_KEY, KVM_KNOWN_HOSTS).
# shellcheck source=/dev/null
. "${EMON_KVM_ENV:-$HOME/.config/emon-kvm/env}"
SRC="${1:-.env.local}"
[ -f "$SRC" ] || { echo "No such file: $SRC"; exit 1; }
HOST="${KVM_HOST:?KVM_HOST missing: see ~/.config/emon-kvm/env}"
SSH=(ssh -i "${KVM_KEY:?}" -o UserKnownHostsFile="${KVM_KNOWN_HOSTS:?}" -o BatchMode=yes "emon@$HOST")
BASE="/srv/dev/emon/$APP"
{ cat "$SRC"; if [ -f deploy/kvm/server.env ]; then echo; cat deploy/kvm/server.env; fi; } |
  "${SSH[@]}" "mkdir -p $BASE/shared && umask 077 && cat > $BASE/shared/.env.new && mv $BASE/shared/.env.new $BASE/shared/.env && chmod 600 $BASE/shared/.env
  systemctl --user try-restart $APP 2>/dev/null || true"
echo "Pushed $(cat "$SRC" deploy/kvm/server.env 2>/dev/null | grep -c -E '^[A-Za-z_][A-Za-z0-9_]*=') variables to $BASE/shared/.env"
