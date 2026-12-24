# Design

## The question it answers

Once a month: *given what is in my accounts now, which transfers do I make, and am I on track?* Everything you can reason about is data you edit: income and costs, **buckets**, **debts** and planned **one-offs**. The starting styles are only default plans.

## The waterfall (`src/shared/model.ts`)

Each payday, free cash is poured into the buckets by one rule:

1. Buckets are grouped into **tiers** and filled in ascending order. Tier 1 fills first.
2. Inside a tier, buckets fill together, split by **weight** (weights 1 and 3 give 25% and 75%). When one fills, its unused share goes to the others.
3. A bucket stops at its **limit**: the *largest* of its thresholds. It can also have a **monthly cap**, the most it takes in one month. Whatever it does not take flows to the next tier.
4. A bucket with no thresholds never fills. It is a **sink** and takes whatever reaches it.

**Free cash** = take-home pay, minus essential costs, minus the minimum payment on every debt, minus spending money, minus the yearly-bills set-aside. It never goes below zero.

### Thresholds

| Kind | Meaning |
|---|---|
| fixed amount | stop at N |
| months of take-home / of essentials | stop at N times take-home pay, or N times monthly essentials |
| balance of a debt | stop at what a debt currently owes (a payoff pot) |
| cash cover | keep filling until the buckets marked "counts towards cash cover" hold N months of essentials |

**Essentials** = essential costs + the minimum payment on every debt still open.

### The current-account buffer

Exactly one bucket is the current account (`kind: "float"`). Its balance in a check-in is the whole account. The model tracks the **buffer level**, which excludes cash held back for debt payments that have not left yet ("still to leave before payday"). That held cash is never counted as buffer and never moved.

### Debts and payoff pots

A debt has a balance, an APR and a minimum payment. Interest accrues monthly and the minimum leaves each payday. When a debt clears, its minimum is **freed** into free cash. A bucket linked to a debt is a **payoff pot**: it only takes what the debt still needs. When its balance covers the debt, the debt is paid in one payment and the surplus flows on **in the same month**. A pot that still holds money after its debt cleared is released.

### Balances go down as well as up

- **Spending:** type a lower balance in a check-in. The same rules refill it from new money, highest tier first.
- **One-offs:** an expense paid from any bucket in a given month, or a one-off income. Applied in the forecast and the expected balances. An expense larger than the bucket takes only what is there.
- Net worth can fall in a month. Nothing assumes it only grows.

### Check-ins

A check-in stores what you typed, what was assumed (an empty box means "as the plan expected"), the allocation, the balances after, and net worth. A **draft** has unconfirmed transfers and is ignored by the plan. A **done** check-in is the new starting point; later months re-plan from it. Buckets that saved check-ins refer to can be archived but not deleted.

### The starting styles

`src/shared/templates.ts` turns the setup answers into a plan. Lean, Balanced and Comfortable differ only in numbers: buffer months, emergency months, goals target and weight, and whether every debt goes first or only those above 8% APR.

## Server

- **Storage:** SQLite (`bun:sqlite`). The plan is in `plan_*` tables, each check-in is a JSON document keyed by month, and `auth`, `sessions` and `meta` hold the password hash, sessions and small settings. WAL mode.
- **API** (all JSON; everything except `/healthz` and `/api/auth/*` needs a session cookie):

| Route | Purpose |
|---|---|
| `GET /healthz` | liveness |
| `GET /api/auth/status`, `POST /api/auth/setup|login|logout|password` | the username and password flow |
| `GET /api/auth/oidc/login`, `GET /api/auth/oidc/callback` | single sign-on, only when configured |
| `GET /api/state` | plan, check-ins, version, whether the tip card is due |
| `PUT /api/plan` | replace the plan (validated; 409 if it would delete a bucket history uses) |
| `PUT|DELETE /api/checkins/:month` | save or delete a month |
| `POST /api/tip` | `later`, `thanks` or `never` |
| `GET /api/export.json|csv`, `POST /api/import` | backup, spreadsheet export, restore |

- **Authentication:** argon2id hash, 256-bit random session token stored hashed, HttpOnly SameSite=Strict cookie (Secure over HTTPS), 30-day sliding expiry, 10-failure lockout per address, Origin check on writes.
- **Single sign-on** (`src/server/oidc.ts`, optional): authorisation code flow with PKCE, state and nonce, ID token signature and claims checked with WebCrypto, then an ordinary Downspout session. It is the only outbound traffic, and goes only to the configured provider.
- **Everything is validated** before it is stored (`src/shared/plan.ts`, `src/server/validate.ts`), and the same validator runs in the browser.

## Assumptions and limits

- One household, one user, one currency. The symbol is a label; nothing is converted.
- Net worth is buckets minus debts. Pensions and property count only if you add them as buckets.
- Monthly granularity. No transactions, no bank sync.
- The market bucket's drift is recorded as market movement, not saving.
