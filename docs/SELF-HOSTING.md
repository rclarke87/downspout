# Self-hosting Downspout

Downspout is one container: a Bun web server, a static UI, and a SQLite file. It needs no other services and makes no outbound connections, unless you turn on [single sign-on](#single-sign-on-with-authentik).

## Quick start

```bash
curl -O https://raw.githubusercontent.com/rclarke87/downspout/main/compose.yaml
docker compose up -d
```

Open `http://localhost:8210`. The first visit asks you to choose a username and password, then walks you through setup.

## Ports and networking

| What | Value |
|---|---|
| Container port | `8210` (HTTP, plain). Change the host side only: `"9000:8210"`. |
| Outbound traffic | None by default. With single sign-on, the server calls your sign-in provider and nothing else. No analytics, no update checks, no fonts or scripts from other sites. |
| Inbound | One HTTP port. The API and UI share it. |
| Health check | `GET /healthz` returns `{"ok":true}` without authentication. |

**On your home network only (simplest).** Publish the port as in `compose.yaml`, keep it off the internet (no router port-forward), and reach it at `http://<server-ip>:8210`. You still have to sign in.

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

- **First run:** the browser asks for a username and a password (10 characters or more). The password is stored as an argon2id hash in the database. Sessions are an HttpOnly, SameSite=Strict cookie, valid 30 days and extended while you use it.
- **Whoever reaches a fresh install first chooses the sign-in.** Complete setup straight away, or seed it with `DOWNSPOUT_USERNAME` and `DOWNSPOUT_PASSWORD` so the setup screen never appears.
- **Upgrading from 0.1:** your password keeps working on its own. Add a username under Settings → Sign-in and you will be asked for both from then on.
- **Brute force:** 10 failed sign-ins from one address lock it out for 5 minutes.
- **Forgot the password:** `docker exec -it downspout bun run src/server/cli.ts reset-password`. It shows your username and signs out every browser. Your data is untouched.
- **Scripted backups:** `docker exec downspout bun run src/server/cli.ts export > backup.json` prints the same file as Settings → Download backup. It is safe while the app runs. The file holds your finances, so keep it private. There is no API token.

### Single sign-on with Authentik

Optional. It adds a "Sign in with Authentik" button next to the username and password. Any OpenID Connect provider that signs with RS256 or ES256 should work; Authentik is the one described here.

1. In Authentik, create an **application** with an **OAuth2/OpenID provider**:
   - Client type: **Confidential**.
   - Grant types, if your version shows them: **Authorization Code**.
   - Redirect URI (strict): `https://money.example.com/api/auth/oidc/callback`
   - Signing key: choose one, for example the built-in self-signed certificate.
   - Under the application's bindings, choose who may open it. Without a binding, every Authentik user can.
2. Give Downspout the details. The issuer is the "OpenID Configuration Issuer" on the provider's page:

```yaml
    environment:
      DOWNSPOUT_URL: "https://money.example.com"
      DOWNSPOUT_OIDC_ISSUER: "https://auth.example.com/application/o/downspout/"
      DOWNSPOUT_OIDC_CLIENT_ID: "..."
      DOWNSPOUT_OIDC_CLIENT_SECRET: "..."
      DOWNSPOUT_OIDC_USERS: "sam"
```

3. Restart. Downspout refuses to start if a setting is missing, and names it.

**Who may sign in.** Downspout has one set of data, so everyone who signs in sees and edits the same plan. `DOWNSPOUT_OIDC_USERS` is a comma-separated list:

| Entry | Matches |
|---|---|
| `sam` | The provider's username. |
| `sub:abc123` | The provider's permanent user id. Use this if people can change their own username. The server log shows it when someone is refused. |
| `email:sam@example.com` | An email address the provider marks as verified. Authentik does not do that unless you add a scope mapping for it. |
| `*` | Anyone the provider lets through. Only use this if you restricted the application in step 1. |

**Good to know**

- The username and password keep working, so you are not locked out if Authentik is down. They do not go through Authentik's two-factor checks.
- On a fresh install with single sign-on, nobody can choose a password until someone has signed in through Authentik. Add one later under Settings → Sign-in if you want it.
- A sign-in lasts 30 days in Downspout and is extended while you use it, even if the account is later disabled in Authentik. To cut someone off, take them out of `DOWNSPOUT_OIDC_USERS` and restart: any change to the list, issuer or client id signs everyone out.
- Signing out of Downspout does not sign you out of Authentik.
- If Authentik uses a certificate from your own authority, mount it and set `NODE_EXTRA_CA_CERTS` to its path.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8210` | Port inside the container. |
| `DATA_DIR` | `/data` | Folder holding `downspout.db`. |
| `DOWNSPOUT_USERNAME`, `DOWNSPOUT_PASSWORD` | unset | Seed the sign-in on first start only. Ignored once a password exists. |
| `DOWNSPOUT_URL` | unset | The address you open Downspout at. Needed for single sign-on. |
| `DOWNSPOUT_OIDC_ISSUER`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_USERS` | unset | Turn on [single sign-on](#single-sign-on-with-authentik). Set all four. |
| `DOWNSPOUT_OIDC_NAME` | `Authentik` | The name on the sign-in button. |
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
| "That sign-in took too long" every time | Open Downspout at exactly the address in `DOWNSPOUT_URL`. |
| "The sign-in did not work" | `docker logs downspout` gives the reason. Often the redirect URI or the client secret. |
| Port already in use | Change the host side: `"9000:8210"`. |
| Locked out | Wait 5 minutes, or restart the container. |
