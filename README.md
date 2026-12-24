<h1 align="center">Downspout</h1>
<p align="center"><b>Spare money runs downhill. Aim it.</b><br>A free, self-hosted tool that sends what is left after your costs into the right buckets, in the order you choose, and puts a date on each one.</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-blue"></a>
  <a href="https://github.com/rclarke87/downspout/pkgs/container/downspout"><img alt="Docker image" src="https://img.shields.io/badge/docker-ghcr.io%2Frclarke87%2Fdownspout-2496ED"></a>
  <a href="https://ko-fi.com/spinstatedev"><img alt="Buy me a beer" src="https://img.shields.io/badge/Ko--fi-buy%20me%20a%20beer-FF5E5B"></a>
</p>

<p align="center"><img src="docs/img/preview.png" alt="Downspout showing a month's surplus pouring into buckets" width="640"></p>

## What it is

Once a month you type in your balances. Downspout tells you which transfers to make, you tick them off, and the history builds into a chart against your plan. It replaces the monthly spreadsheet.

Your balance is the scoreboard. Your **flow**, what is left after costs every month, is the game, and the one number you can change if you focus. Downspout aims it with one rule: fill the first bucket, then spill into the next (a waterfall). A typical order:

1. **Current account buffer** (one month of pay, say)
2. **High-interest debt** (anything above 8% APR)
3. **Emergency fund** (3 to 9 months of essentials)
4. **Cheaper debt**
5. **Goals fund and Freedom fund**, sharing what is left by weight (say 1:3)

Every part is yours to change: add or remove buckets, change priorities, limits, monthly caps and weights.

## Who it is for

It is for you if you spend less than you earn, would rather raise that gap than chase a better fund, and like a date on every milestone: debt gone, a year of cover, freedom. It is **not** for you if nothing is left at month end. Start with the spending side, then come back.

## What it is not

**It is not a budgeting app.** It does not categorise transactions, connect to your bank or tell you off for buying coffee. It answers one question, once a month: *given what is left over, where does it go?* Cutting what you spend comes before any of this, and there are better tools and books for that: [*Your Money or Your Life*](https://yourmoneyoryourlife.com) by Vicki Robin and Joe Dominguez, and [*Early Retirement Extreme*](https://earlyretirementextreme.com) by Jacob Lund Fisker. Downspout starts where they finish. The cheapest way to reach your freedom fund is a smaller monthly bill to cover.

## Why you might want it

- You think in **priorities**, not categories: "buffer, then debt, then runway, then invest".
- You want a **rule you can follow**, not a number to feel guilty about.
- You prefer **your data on your own server**: one SQLite file, no account, no cloud, no telemetry.
- You like **simple and inspectable**. The whole money engine is one file of under 500 lines, with tests.

## Quick start

You need Docker. That is all.

```bash
curl -O https://raw.githubusercontent.com/rclarke87/downspout/main/compose.yaml
docker compose up -d
```

Open <http://localhost:8210>. It asks you to choose a username and password, then a short, guided setup (about 90 seconds): your take-home pay, essential costs, spending money, payday, balances, any debts, and a starting style. It shows you the first month's pour before you commit.

Without compose:

```bash
docker run -d --name downspout --restart unless-stopped \
  -p 8210:8210 -v downspout-data:/data ghcr.io/rclarke87/downspout:latest
```

Images are built for `amd64` and `arm64` (Raspberry Pi, Apple silicon, Synology). Release notes are on the [Releases](../../releases) page.

Prefer no Docker? You need [Bun](https://bun.sh): `bun install && bun run dev` serves on port 8210 with no login. Do not run it that way on a network.

## Using it each month

1. Open **Check-in**. Type your current account balance just after payday. Everything else defaults to what the plan expected; type over it where reality differs (a lower number where you spent from a bucket). Type your debt balances.
2. Read the verdict. Make each transfer it lists and tick it off.
3. **Mark done** once every transfer is ticked, or **Save draft**.

**Progress** shows net worth and every bucket against the plan, with milestone dates. **Forecast** runs your buckets forward. **Buckets** is the full editor. **Settings** holds income and costs, currency, payday, backup, password, and *Run the setup again*.

## Starting styles

Setup offers three. They differ only in numbers, and you can change all of them afterwards.

| Style | Buffer | Emergency fund | Debt | Goals |
|---|---|---|---|---|
| **Lean** | half a month of pay | 3 months of essentials | all debt first | none: everything to the Freedom fund |
| **Balanced** | 1 month of pay | 6 months | above 8% APR before the emergency fund, the rest after | a goals fund shares with the Freedom fund, 1:3 |
| **Comfortable** | 1.5 months | 9 months | as Balanced | goals fund and Freedom fund share 1:1 |

Whichever you choose, it works for the frugal and the not-so-frugal: the model only cares what is left over, not how you spend it.

## Configuration, networking, backups

Everything about ports, reverse proxies (Traefik, Caddy, nginx), HTTPS, sign-in (including Authentik), environment variables, backups and upgrades is in **[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)**. The short version:

- Container port **8210**. It makes **no outbound connections** unless you turn on single sign-on.
- Behind a reverse proxy: publish `127.0.0.1:8210:8210` and set `DOWNSPOUT_TRUST_PROXY=1`.
- Back up with **Settings → Download backup (JSON)**, or the `/data` volume.
- Optional [single sign-on with Authentik](docs/SELF-HOSTING.md#single-sign-on-with-authentik), next to the username and password.
- Forgot the password: `docker exec -it downspout bun run src/server/cli.ts reset-password`.
- Upgrade: `docker compose pull && docker compose up -d`.

## Privacy and security

Your numbers never leave your server. No analytics, no update check, no third-party fonts or scripts. The one external link is the optional tip card, which opens only if you click it, and can be turned off with `DOWNSPOUT_TIP=off`. Passwords are hashed with argon2id; sessions use an HttpOnly, SameSite=Strict cookie; logins are rate limited; the page ships a strict Content-Security-Policy. See [SECURITY.md](SECURITY.md) to report a problem.

Downspout is a planning aid, not financial advice, and it does not move any money. You make the transfers.

## The "buy me a beer" card

Downspout is free and always will be. After your third completed check-in it shows a small card asking whether it has been useful, and then at most once every two months. "Maybe later" snoozes it, "Don't ask again" ends it for good, and `DOWNSPOUT_TIP=off` removes it entirely. If it saved you a spreadsheet, [a beer on Ko-fi](https://ko-fi.com/spinstatedev) keeps it maintained. No features are locked behind it.

## Documentation

- [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md): ports, networking, proxies, auth, backups, upgrades.
- [docs/DESIGN.md](docs/DESIGN.md): how the waterfall model works and every rule in it.
- [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md).

## Development

```bash
bun install
bun test                 # engine and API tests
bun run typecheck
bun run dev              # builds the UI, serves :8210 with no login, data in ./data
bun run scripts/smoke.ts [screenshot-dir]   # drives the real UI in headless Chromium
```

Source layout: `src/shared/model.ts` is the whole money engine (pure, no I/O); `src/server/` is a Bun server with SQLite; `src/web/` is the UI. Contributions are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Licence

[AGPL-3.0-or-later](LICENSE). Free to use, change and self-host. If you run a modified version as a service for others, you must share your changes under the same licence.
