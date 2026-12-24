# Changelog

Format: [Keep a Changelog](https://keepachangelog.com), versions follow [SemVer](https://semver.org).

## [Unreleased]

## [0.2.0] - 2026-12-24
- **Breaking:** `DOWNSPOUT_TOKEN` and bearer-token access to the API are gone. For scripted backups use `docker exec downspout bun run src/server/cli.ts export > backup.json`.
- Optional "Sign in with Authentik" (OpenID Connect) next to the password, limited to the people you list. See docs/SELF-HOSTING.md.
- Sign-in uses a username and a password. Existing installs keep signing in with the password alone until you add a username in Settings.

## [0.1.2] - 2026-12-04
- Buckets page redesigned: one line per bucket grouped by priority, with its level and rule; select a bucket to edit it in labelled sections.

## [0.1.1] - 2026-12-04
- Buckets can be reordered by dragging them (or with the arrow keys); priorities renumber themselves.
- Setup asks how much of your savings is already for goals, and explains that buckets need not match accounts.
- Debts in setup have labelled boxes, with the minimum monthly payment explained.

## [0.1.0] - 2026-12-04
First public release.

- Monthly check-in: type balances, get the transfers to make, tick them off.
- Waterfall of buckets with priorities, weights, limits, monthly caps and debt payoff pots.
- Guided setup (three starting styles) that can be re-run any time; Settings for later edits.
- First-run password setup, session login, optional bearer token.
- Progress, forecast, milestones, CSV and JSON export, JSON restore.
- Docker image (amd64, arm64), read-only rootfs, health check.
- Plain wording throughout: priority, full, spill, monthly cap.
- Bundled fonts ship with their SIL Open Font License texts.

## [0.1.0-rc.2] - 2026-11-30
- Release candidate 2: the image builder now shares the CI host network so it can reach the registry (rc.1 built but could not push). Not for production use.

## [0.1.0-rc.1] - 2026-11-30
- Release candidate: rehearses the release pipeline (multi-arch image, provenance, release notes). Not for production use.
