#!/usr/bin/env bash
# Deploy this Next.js app to the personal space on the KVM (user `emon`, /srv/dev/emon).
# Builds on the laptop (never on the KVM, so the server CPU is not used), uploads a standalone release,
# switches the `current` link, restarts the user service and rolls back if the health check fails.
#
#   bash deploy/kvm/deploy.sh            build + deploy the committed HEAD
#   bash deploy/kvm/deploy.sh --rollback switch back to the previous release
#
# Settings: deploy/kvm/deploy.conf. Server env: /srv/dev/emon/<APP>/shared/.env (push-env.sh).
set -euo pipefail
cd "$(dirname "$0")/../.."
# shellcheck source=/dev/null
. deploy/kvm/deploy.conf
# Server address and key live outside git: ~/.config/emon-kvm/env (KVM_HOST, KVM_KEY, KVM_KNOWN_HOSTS).
# shellcheck source=/dev/null
. "${EMON_KVM_ENV:-$HOME/.config/emon-kvm/env}"
: "${APP:?}" "${PORT:?}" "${HEALTH_PATH:=/}" "${BUILD_CMD:=npm run build}"
HOST="${KVM_HOST:?KVM_HOST missing: see ~/.config/emon-kvm/env}"
KEY="${KVM_KEY:-$HOME/.ssh/emon-kvm-ed25519}"
KNOWN="${KVM_KNOWN_HOSTS:?KVM_KNOWN_HOSTS missing: see ~/.config/emon-kvm/env}"
SSH=(ssh -i "$KEY" -o UserKnownHostsFile="$KNOWN" -o BatchMode=yes "emon@$HOST")
BASE="/srv/dev/emon/$APP"

remote() { "${SSH[@]}" "$@"; }

if [ "${1:-}" = "--rollback" ]; then
  remote "set -e; cd $BASE/releases; prev=\$(ls -1t | sed -n 2p); [ -n \"\$prev\" ] || { echo 'no previous release'; exit 1; }
    ln -sfn $BASE/releases/\$prev $BASE/current.tmp && mv -T $BASE/current.tmp $BASE/current
    systemctl --user restart $APP && echo \"rolled back to \$prev\""
  exit 0
fi

[ -z "$(git status --porcelain --untracked-files=no)" ] || echo "WARNING: uncommitted changes are included in this build."
REL="$(date -u +%Y%m%d%H%M%S)-$(git rev-parse --short HEAD)"

avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
[ "$avail" -gt 2500 ] || { echo "Only ${avail} MB RAM free on the laptop; a Next build needs about 2.5 GB. Close something first."; exit 1; }

remote "test -f $BASE/shared/.env" || { echo "No $BASE/shared/.env on the server. Run deploy/kvm/push-env.sh first."; exit 1; }

echo "== build $APP ($REL)"
rm -rf .next/standalone
NEXT_STANDALONE=1 NODE_OPTIONS="${BUILD_NODE_OPTIONS:---max-old-space-size=3072}" bash -c "$BUILD_CMD"
[ -f .next/standalone/server.js ] || { echo "No .next/standalone/server.js: is output standalone on?"; exit 1; }

OUT="$(mktemp -d)"; trap 'rm -rf "$OUT"' EXIT
cp -a .next/standalone/. "$OUT/"
mkdir -p "$OUT/.next"; cp -a .next/static "$OUT/.next/static"
if [ -d public ]; then mkdir -p "$OUT/public"; cp -a public/. "$OUT/public/"; fi # standalone may already hold public/ (traced files): merge, never nest
# Never ship local env files: the server reads shared/.env through the service.
find "$OUT" -maxdepth 1 -name '.env*' -delete

echo "== upload ($(du -sh "$OUT" | cut -f1))"
remote "mkdir -p $BASE/releases/$REL"
tar -C "$OUT" -czf - . | remote "tar -C $BASE/releases/$REL -xzf -"

echo "== install service and switch"
UNIT="$(sed -e "s|@APP@|$APP|g" -e "s|@PORT@|$PORT|g" -e "s|@HEAP@|${HEAP_MB:-160}|g" -e "s|@MEM@|${MEM_MAX:-320M}|g" -e "s|@BIND@|${BIND:-127.0.0.1}|g" deploy/kvm/app.service)"
printf '%s\n' "$UNIT" | remote "mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/$APP.service && systemctl --user daemon-reload && systemctl --user enable $APP >/dev/null 2>&1"
# Hourly cron (only apps that ship cron.service and cron.timer): same unit names as the app, suffix -cron.
if [ -f deploy/kvm/cron.service ]; then
  for u in service timer; do
    sed -e "s|@APP@|$APP|g" -e "s|@PORT@|$PORT|g" deploy/kvm/cron.$u | remote "cat > ~/.config/systemd/user/$APP-cron.$u"
  done
  remote "systemctl --user daemon-reload && systemctl --user enable --now $APP-cron.timer >/dev/null 2>&1"
fi
remote "set -e; prev=\$(readlink $BASE/current || true); echo \"\$prev\" > $BASE/.previous
  ln -sfn $BASE/releases/$REL $BASE/current.tmp && mv -T $BASE/current.tmp $BASE/current
  systemctl --user restart $APP"

echo "== health check http://127.0.0.1:$PORT$HEALTH_PATH"
ok=""
for _ in $(seq 1 30); do
  code=$(remote "curl -s -m 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT$HEALTH_PATH" || true)
  case "$code" in 2*|3*) ok=1; break ;; esac
  sleep 2
done
if [ -z "$ok" ]; then
  echo "Health check failed (last code: ${code:-none}). Rolling back."
  remote "prev=\$(cat $BASE/.previous); if [ -n \"\$prev\" ]; then ln -sfn \"\$prev\" $BASE/current.tmp && mv -T $BASE/current.tmp $BASE/current; systemctl --user restart $APP; fi
    journalctl --user -u $APP -n 30 --no-pager || true"
  exit 1
fi

remote "cd $BASE/releases && ls -1t | tail -n +4 | while read -r old; do [ \"$BASE/releases/\$old\" = \"\$(readlink $BASE/current)\" ] || rm -rf -- \"$BASE/releases/\$old\"; done
  systemctl --user status $APP --no-pager | sed -n '1,12p'"
echo "== deployed $APP $REL"
