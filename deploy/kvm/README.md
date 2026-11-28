# Deploying to the KVM (personal space)

This app runs on my KVM server as the Linux user `emon`, fully apart from the other apps on the server:

- Code: `/srv/dev/emon/<APP>/releases/<time>-<sha>`, live link `/srv/dev/emon/<APP>/current`, env `/srv/dev/emon/<APP>/shared/.env` (mode 600).
- Process: a systemd **user** service `<APP>.service` (Node standalone server on `127.0.0.1:<PORT>`, never a public port).
- Limits: each app is capped by its unit (`MEM_MAX`, 50% of one core); all of `emon` together is capped at 1.2 GB RAM and one core, with a low CPU weight, so the main app on the server always wins.
- Public traffic: Cloudflare Tunnel (`cloudflared`, also a user service of `emon`) maps the domain to the port. The main app's nginx, process manager, database and firewall are never touched.
- Database: the app's own external database (the connection string in `shared/.env`). Never the server's own PostgreSQL or Redis.

## Deploy after a change (any agent)

1. Commit the change. Build and test locally (`npm run build`).
2. `bash deploy/kvm/deploy.sh`: builds on the laptop, uploads, switches, health-checks `127.0.0.1:<PORT>` and rolls back by itself if the check fails. Keeps the last 3 releases.
3. Open the public URL and check the change.

Rollback by hand: `bash deploy/kvm/deploy.sh --rollback`.

Env change: edit `.env.local` (gitignored; the same file serves local runs and the server), then `bash deploy/kvm/push-env.sh` (restarts the app). Server-only, non-secret lines go in `deploy/kvm/server.env`.

Logs: `. ~/.config/emon-kvm/env; ssh -i "$KVM_KEY" -o UserKnownHostsFile="$KVM_KNOWN_HOSTS" emon@"$KVM_HOST" 'journalctl --user -u <APP> -n 100'`.

## Rules

- Never build on the KVM (it would take the main app's CPU). Never use any other server user for this app.
- Never open a port in the firewall or edit `/etc/nginx` for this app: the tunnel is the only way in.
- Never print or commit env values, and never write the server address in this repo (it lives in `~/.config/emon-kvm/env` on the laptop).
- Settings for this app: `deploy/kvm/deploy.conf`.
