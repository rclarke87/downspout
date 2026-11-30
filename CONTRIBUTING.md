# Contributing

Thanks for looking. Downspout is deliberately small, and the aim is to keep it that way.

## Before you start

- **Open an issue first** for anything bigger than a fix, so we can agree it fits. The project is a *surplus allocator*, not a budgeting app: transaction tracking, bank connections and multi-user accounts are out of scope.
- Bugs are welcome with steps to reproduce. For security problems use [SECURITY.md](SECURITY.md), not a public issue.

## Setting up

```bash
bun install
bun test && bun run typecheck && bun run build
bun run dev      # http://localhost:8210, no login, data in ./data
```

For anything that touches the UI also run `bun run scripts/smoke.ts` (needs Chromium). It fails on any console error.

## What a good change looks like

- The money rules live only in `src/shared/model.ts` and are covered by `tests/model.test.ts`. Change a rule, change its test.
- No new runtime dependencies without a strong reason. The server has none.
- No external requests from the app: fonts and scripts are self-hosted, and the Content-Security-Policy enforces it.
- User-facing words are plain: say "cash cover", not jargon. Prefer a short sentence over a clever one.
- Keep commits focused. Update `CHANGELOG.md` under `[Unreleased]`.

## Licence

By contributing you agree your work is licensed under AGPL-3.0-or-later, the same as the project.
