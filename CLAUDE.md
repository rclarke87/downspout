# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Downspout

A free, open-source (AGPL-3.0), self-hosted **surplus allocator**: each month it tells you which transfers send your spare money into buckets in priority order (buffer, debt, emergency fund, Freedom fund). **It is not a budgeting app**, and no copy, issue or feature should drift into transaction tracking or budgeting. Bun + TypeScript, SQLite, no runtime dependencies, no framework.

Canonical repo: the maintainer's self-hosted GitLab. Public mirror: `github.com/rclarke87/downspout` (one-way push mirror from GitLab). Landing page and demo live in a **separate repo**, `downspout-landing`.

## Rules
- **No personal data, ever.** No real salary, balances, employer, lender names or addresses in code, tests, fixtures, docs, commits or screenshots. Samples use `SAMPLE_ANSWERS` in `src/shared/templates.ts` (pay 3000, needs 1500). The maintainer's own private instance and data are separate and must never be imported here. Outreach copy (Reddit etc.) lives outside the repo and is never committed.
- **Pushing:** commit locally. Push `main` or tags only when Rutger asks in that message. A tag starts the release pipeline.
- **No outbound requests from the app**, except server calls to the user's own sign-in provider when single sign-on is configured (`src/server/oidc.ts`). Fonts and scripts are self-hosted; the CSP enforces it. The only external link is the user-clicked Ko-fi link in the tip card.
- **Plain language in the UI and docs.** Say "cash cover", "limit", "buffer". Avoid jargon, and never describe the app as a budgeting tool.
- `pkill -f` with a pattern that appears in the command kills the shell running it. Use `pgrep` and kill by PID.
- Bun and `bun`/`bunx` only; never npm.

## Commands
- `bun test` (all); one file `bun test tests/model.test.ts`; one test `bun test -t "tiers fill in priority order"`.
- `bun run typecheck`, `bun run build` (bundles `src/web/app.ts` into `dist/`; rebuild after any UI change).
- `bun run dev`: builds, serves :8210 with **no login** (`DOWNSPOUT_INSECURE=1`), data in `./data`.
- `bun run scripts/smoke.ts [screenshot-dir]`: real UI in headless Chromium against a temp DB (password setup, onboarding, check-in, editor); fails on any console error. Not in CI. Run it for any UI change, then look at the screenshots.
- `bun run reset-password`: sets a new password in `DATA_DIR` (also `docker exec -it downspout bun run src/server/cli.ts reset-password`).
- Docker: `docker build -t downspout .`. The CI job `container_smoke` runs it read-only with all capabilities dropped.

## Architecture
- `src/shared/model.ts`: the whole money engine. Pure, no DOM or I/O, imported by the server, the browser bundle and the tests. `buildModel` then `allocate` / `step` / `runSim`; `compute` and `effective` turn typed check-in values into results. `setCurrency` sets the symbol used in the engine's own sentences. Change a rule here and the UI, forecast and tests all follow.
- `src/shared/templates.ts`: `planFromAnswers` turns onboarding answers into a `Plan` for the Lean, Balanced or Comfortable style. `defaultPlan()` is the sample plan used by tests.
- `src/shared/plan.ts`: validates and sanitises a `Plan`; the browser runs the same validator before saving.
- `src/server/index.ts`: `createServer()` (also used by tests and smoke). One `Bun.serve`: static files from `dist/`, `/healthz`, JSON API under `/api/`. Auth in `src/server/auth.ts` (argon2id, session cookie, failure limiter), optional OpenID Connect sign-in in `src/server/oidc.ts` (no library, WebCrypto; `tests/mock-oidc.ts` is the test provider); no API tokens; storage in `src/server/db.ts` (`Store`). State lives in `plan_*` tables, check-ins as JSON per month, plus `auth`, `sessions`, `meta`.
- `src/web/app.ts` is rendering and I/O only. `src/web/onboarding.ts` is the guided setup (one question per screen, preview from the real engine), reused for "Run the setup again" (history is kept: buckets history uses are archived, not deleted).
- Tip card: the server decides `tip.due` (after the 3rd done check-in, then at most every 60 days; later/thanks/never recorded in `meta`). `DOWNSPOUT_TIP=off` disables it.
- A bucket or debt that a saved check-in references cannot be deleted (409); archive it. JSON export (`version: 2`) is also the restore path.

## Release strategy

**Principles:** trunk-based, `main` is always releasable, releases are cut by tagging, and everything a user pulls is built by CI from a tag, never from a laptop.

**Versioning (SemVer).** `MAJOR.MINOR.PATCH`, source of truth is `package.json` `version`. Pre-1.0: a MINOR may change behaviour but must never lose data. Breaking changes (API shape, env var names, the backup format `version`, any change that requires manual migration) bump MAJOR once at 1.0+, and are called out first in the changelog.

**Data safety rules (most important).** The SQLite schema only moves forward and only additively within a MINOR: `CREATE TABLE IF NOT EXISTS`, new nullable columns, new JSON fields with defaults. Never drop or rewrite user data silently. A release that must change data adds a documented step, a test that opens an old database fixture, and a JSON export reminder in the release notes. The JSON backup `version` increments only with an importer for the old one.

**Cutting a release.**
1. `main` is green (`bun test`, `bun run typecheck`, `bun run build`, `bun run scripts/smoke.ts` locally).
2. Move `[Unreleased]` in `CHANGELOG.md` to `## [X.Y.Z] - YYYY-MM-DD`; keep a fresh empty `[Unreleased]`. The release job fails if the section is missing.
3. Set `package.json` `version` to `X.Y.Z`. The release job fails if the tag and the version differ.
4. Commit `release: vX.Y.Z`, then tag `vX.Y.Z` (annotated) and, **when Rutger says so**, push `main` and the tag to GitLab.
5. The tag pipeline (`.gitlab-ci.yml`): test, then `publish_image` builds `linux/amd64` + `linux/arm64` with provenance and an SBOM and pushes `X.Y.Z`, `X.Y`, `X`, `latest` to the GitLab registry, `ghcr.io/rclarke87/downspout` (needs `GHCR_TOKEN`) and Docker Hub (needs `DOCKERHUB_TOKEN`); `release_notes` creates the GitLab Release from the changelog and, with `GITHUB_RELEASE_TOKEN`, the GitHub Release. A registry whose variable is unset is skipped, not failed.
6. The push mirror carries `main` and tags to GitHub. Check the GitHub release page and `docker pull ghcr.io/rclarke87/downspout:X.Y.Z` run and show the setup screen.

**Tags.** A tag with a suffix (`v1.2.0-rc.1`) publishes only the exact version tag and creates a GitHub *pre-release*: no `latest`, no `X.Y`, no `X`. Never move or delete a published tag; ship a new patch instead. `:latest` is for people who accept updates, so documentation tells production users to pin `:X.Y.Z`.

**Hotfix.** Branch from the tag, fix with a test, bump PATCH, tag, merge back to `main`. Do not rebuild an old tag.

**Rollback.** Users: pin the previous tag and `docker compose up -d`; because schema changes are additive, the older image reads the newer database. Maintainer: if a bad image is out, publish a fixed patch immediately and mark the bad release as such in the changelog (do not delete it).

**Supply chain.** Images are built in CI from a tag, carry provenance and an SBOM, run as non-root on a read-only rootfs, and have no runtime dependencies to audit. Dependabot-style updates: review `bun update` for dev dependencies monthly. When on GitHub Actions or a keyless-signing setup is justified, add cosign signatures.

**Landing page and demo** release separately from `downspout-landing` (its own pipeline, deploy to downspout.spinstate.dev). The demo bundles `src/shared/model.ts` from this repo: after an engine change, run `bun run sync-engine` in the landing repo and redeploy.

**Announcing.** After a stable release: update the GitHub release notes, and post only for MINOR or MAJOR releases (r/selfhosted release thread, the changelog link). Never post for patch releases.
