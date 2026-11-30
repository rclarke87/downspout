# Self-hosting Downspout

Downspout is one container: a Bun web server, a static UI, and a SQLite file. It needs no other services and makes no outbound connections.

## Quick start

```bash
curl -O https://raw.githubusercontent.com/rclarke87/downspout/main/compose.yaml
docker compose up -d
```

Open `http://localhost:8210`. The first visit asks you to choose a password, then walks you through setup.

## Ports and networking

| What | Value |
|---|---|
| Container port | `8210` (HTTP, plain). Change the host side only: `"9000:8210"`. |
| Outbound traffic | None. No analytics, no update checks, no fonts or scripts from other sites. |
| Inbound | One HTTP port. The API and UI share it. |
| Health check | `GET /healthz` returns `{"ok":true}` without authentication. |

**On your home network only (simplest).** Publish the port as in `compose.yaml`, keep it off the internet (no router port-forward), and reach it at `http://<server-ip>:8210`. The login password still applies.

**Behind a reverse proxy (recommended for HTTPS).** Publish on loopback so only the proxy can reach it, and tell Downspout it is behind one:

```yaml
    ports:
      - "127.0.0.1:8210:8210"
    environment:
      DOWNSPOUT_TRUST_PROXY: "1"
```

`DOWNSPOUT_TRUST_PROXY=1` makes Downspout trust `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`. Do that **only** when a proxy you control is in front. Otherwise a visitor can spoof their address and dodge the login rate limit. It also marks the session cookie `Secure` when the proxy says the request was HTTPS.

Traefik (labels):

```yaml
    labels:
      - traefik.enable=true
      - traefik.http.routers.downspout.rule=Host(`money.example.com`)
      - traefik.http.routers.downspout.entrypoints=websecure
      - traefik.http.routers.downspout.tls.certresolver=letsencrypt
      - traefik.http.services.downspout.loadbalancer.server.port=8210
```

Caddy:

```
money.example.com {
    reverse_proxy downspout:8210
}
```

nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:8210;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

**Over the internet.** Always use HTTPS (a reverse proxy, or a tunnel such as Tailscale or Cloudflare Tunnel). Without TLS your password crosses the network in clear text. A private VPN such as Tailscale or WireGuard is safer than exposing it publicly, because this app holds your finances.

**Firewall.** Allow inbound only the proxy port (443) or nothing at all if you use a VPN. Do not expose 8210 directly to the internet.

## Authentication

- **First run:** the browser asks for a password (10 characters or more). It is stored as an argon2id hash in the database. Sessions are an HttpOnly, SameSite=Strict cookie, valid 30 days and extended while you use it.
- **Whoever reaches a fresh install first sets the password.** Complete setup straight away, or seed it with `DOWNSPOUT_PASSWORD` so the setup screen never appears.
- **Brute force:** 10 wrong passwords from one address lock it out for 5 minutes.
- **Forgot the password:** `docker exec -it downspout bun run src/server/cli.ts reset-password`. It signs out every browser. Your data is untouched.
- **Scripts:** set `DOWNSPOUT_TOKEN` and call the API with `Authorization: Bearer <token>`. For example, a nightly backup: `curl -H "Authorization: Bearer $T" https://money.example.com/api/export.json > backup.json`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8210` | Port inside the container. |
| `DATA_DIR` | `/data` | Folder holding `downspout.db`. |
| `DOWNSPOUT_PASSWORD` | unset | Seeds the password on first start only. Ignored once a password exists. |
| `DOWNSPOUT_TOKEN` | unset | Optional bearer token for scripts. |
| `DOWNSPOUT_TRUST_PROXY` | unset | `1` when behind a reverse proxy you control. |
| `DOWNSPOUT_TIP` | on | `off` hides the occasional "buy me a beer" card. |
| `DOWNSPOUT_INSECURE` | unset | `1` disables authentication. Local development only. |

## Your data and backups

Everything is in one SQLite database at `/data/downspout.db` (plus `-wal` and `-shm` files while it runs).

- **Easiest backup:** Settings → Download backup (JSON). It holds your plan and every check-in. Restore it from the same page.
- **Volume backup:** back up the `downspout-data` volume or the bind-mounted folder. Stop the container first, or use the JSON export, so you copy a consistent file.
- **Bind mount instead of a named volume:** `mkdir data && sudo chown 1000:1000 data`, then `- ./data:/data`. The container runs as uid 1000.

## Upgrading

```bash
docker compose pull
docker compose up -d
```

The database upgrades itself on start. Pin a version tag (`:0.1.0`) if you want to choose when. Release notes are in [CHANGELOG.md](../CHANGELOG.md). Take a JSON backup first if you like to be careful.

## Hardening already in the example compose file

Read-only root filesystem, all Linux capabilities dropped, `no-new-privileges`, non-root user, health check. A strict Content-Security-Policy is sent with every page, and cross-site write requests are refused.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `permission denied` writing `/data` | Bind mount owned by the wrong user. `sudo chown -R 1000:1000 ./data`. |
| Logged out on every refresh behind HTTPS | Set `DOWNSPOUT_TRUST_PROXY=1` and make sure the proxy sends `X-Forwarded-Proto`. |
| "cross-site request refused" | The proxy changes the `Host` header. Pass the original (`Host $host`) and set `DOWNSPOUT_TRUST_PROXY=1`. |
| Port already in use | Change the host side: `"9000:8210"`. |
| Locked out | Wait 5 minutes, or restart the container. |
