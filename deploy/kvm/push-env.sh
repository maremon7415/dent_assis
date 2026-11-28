#!/usr/bin/env bash
# Upload a local env file as the server's /srv/dev/emon/<APP>/shared/.env (mode 600), then restart the app.
#   bash deploy/kvm/push-env.sh deploy/kvm/.env.production
# The file is gitignored; values never go in git, a chat or a log.
set -euo pipefail
cd "$(dirname "$0")/../.."
. deploy/kvm/deploy.conf
# Server address and key live outside git: ~/.config/emon-kvm/env (KVM_HOST, KVM_KEY, KVM_KNOWN_HOSTS).
# shellcheck source=/dev/null
. "${EMON_KVM_ENV:-$HOME/.config/emon-kvm/env}"
SRC="${1:?usage: push-env.sh <local env file>}"
[ -f "$SRC" ] || { echo "No such file: $SRC"; exit 1; }
HOST="${KVM_HOST:?KVM_HOST missing: see ~/.config/emon-kvm/env}"
SSH=(ssh -i "${KVM_KEY:-$HOME/.ssh/emon-kvm-ed25519}" -o UserKnownHostsFile="${KVM_KNOWN_HOSTS:?KVM_KNOWN_HOSTS missing: see ~/.config/emon-kvm/env}" -o BatchMode=yes "emon@$HOST")
BASE="/srv/dev/emon/$APP"
"${SSH[@]}" "mkdir -p $BASE/shared && umask 077 && cat > $BASE/shared/.env.new && mv $BASE/shared/.env.new $BASE/shared/.env && chmod 600 $BASE/shared/.env
  systemctl --user try-restart $APP 2>/dev/null || true" < "$SRC"
echo "Pushed $(grep -c -E '^[A-Za-z_][A-Za-z0-9_]*=' "$SRC") variables to $BASE/shared/.env"
