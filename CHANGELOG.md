# Changelog

Format: [Keep a Changelog](https://keepachangelog.com), versions follow [SemVer](https://semver.org).

## [Unreleased]
- Wording now matches the website: priority, full, spill, monthly cap. README leads with the flow idea and links two books on the spending side.

## [0.1.0-rc.2] - 2026-11-30
- Release candidate 2: the image builder now shares the CI host network so it can reach the registry (rc.1 built but could not push). Not for production use.

## [0.1.0-rc.1] - 2026-11-30
- Release candidate: rehearses the release pipeline (multi-arch image, provenance, release notes). Not for production use.

## [0.1.0] - first public release
- Monthly check-in: type balances, get the transfers to make, tick them off.
- Waterfall of buckets with priorities, weights, limits, monthly caps and debt payoff pots.
- Guided setup (three starting styles) that can be re-run any time; Settings for later edits.
- First-run password setup, session login, optional bearer token.
- Progress, forecast, milestones, CSV and JSON export, JSON restore.
- Docker image (amd64, arm64), read-only rootfs, health check.
