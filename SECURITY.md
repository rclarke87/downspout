# Security policy

Downspout stores personal financial data, so security reports are welcome.

**Please report vulnerabilities privately**, not in a public issue: use GitHub's "Report a vulnerability" (Security tab), or email the address on the maintainer's GitHub profile. You will get an acknowledgement within a few days.

The latest release is supported. Fixes ship as a new patch release and are noted in the changelog.

What the app already does: argon2id password hashing, HttpOnly SameSite=Strict session cookie, login rate limiting, optional single sign-on with PKCE and a required list of allowed people, cross-site write refusal, a strict Content-Security-Policy, no third-party requests (apart from your own sign-in provider, if configured), a non-root read-only container. Where you expose it is your call: see [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).
