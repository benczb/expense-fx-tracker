# Expense FX Tracker

A private, multi-user expense tracker you host yourself on your own
Cloudflare account: daily spend tracking, shared household wallets,
recurring bills that post themselves, markdown export/import, and an
API + MCP endpoint so your AI agent can log expenses for you.

No subscription, no ads, no trackers, no third-party requests. Your
financial data lives in your own D1 database.

![Stack](https://img.shields.io/badge/Astro-Cloudflare%20Workers-orange)
![License](https://img.shields.io/badge/license-MIT-green)

**Live view-only demo:** [demo.courseoss.com/expense](https://demo.courseoss.com/expense)
(no login, synthetic data for a full year, nothing can be added or changed)

<p align="center">
  <img src="docs/screenshot.png" alt="Expense FX Tracker homepage with synthetic data" width="360">
</p>

<p align="center">
  <img src="docs/demo.gif" alt="Recording: Expense FX Tracker, add an expense, expenses by category, charts" width="360">
</p>

<p align="center"><a href="https://demo.courseoss.com/expense/demo.mp4">Watch the recording (MP4)</a> ·
all data shown is synthetic.</p>

## What it does

- **Daily spend tracking**: mobile-first timeline grouped by day,
  one-tap quick add (amounts accept arithmetic, e.g. `31+7.5`),
  categories, wallets, monthly overview with spending by category.
- **Multi-currency entries**: each transaction carries its own
  currency. Monthly totals are kept in the base currency (SGD by
  default, see Limitations); other currencies are reported
  separately, never silently mixed in. FX conversion of totals is
  the next step for this repo.
- **Scheduled expenses**: rent, subscriptions, salary. Set them up
  once and a daily cron posts them on the due date (daily, weekly,
  monthly or yearly).
- **Household accounts**: each person has their own password and
  private data. Share a household wallet as editor or viewer. The
  first account created becomes admin; everyone after that joins
  with a single-use invite code.
- **No secret variables**: no Worker secrets to set up. Access is
  the normal login (invite-only after the first account) plus
  per-user API tokens.
- **Agent friendly**: per-user API tokens (read or write scope,
  stored hashed, revocable), an OpenAPI description at
  `/api/openapi.json`, `/llms.txt`, and an MCP endpoint at `/mcp`
  (`add_expense`, `list_transactions`, `monthly_summary`,
  `list_scheduled`, `list_wallets`).
- **Markdown friendly**: export any month as an Obsidian-ready
  markdown file, or paste lines like
  `- 2026-01-15 Food & Drink 12.30 lunch` to import.
- **Backups**: daily cron writes a JSON backup to your R2 bucket
  (daily kept 30 days, monthly 12 months, annual forever), with
  re-read verification before it counts. Download one any time from
  the app.

Money is integer cents everywhere; the sign lives in the transaction
type (`expense | income | transfer`). Every query is scoped to the
signed-in user; shared wallets are the one deliberate exception.

## Deploy your own

You need a Cloudflare account (the free plan is enough) and Node 22+.

1. **Create the database and bucket** in the Cloudflare dashboard
   (or with wrangler):
   - D1 database named `expense-fx-tracker`
   - R2 bucket named `expense-fx-tracker-backups` (optional; backups
     skip cleanly without it)
2. **Apply the schema** to the fresh database, either the one-file
   way or migrations in order (not both):

   ```sh
   npx wrangler d1 execute expense-fx-tracker --remote --file=schema.sql
   # or: apply migrations/0001_init.sql .. 0005_dedupe_categories.sql in order
   ```

3. **Configure**: in `cloudflare.config.ts`, paste your D1 database
   id over `REPLACE_WITH_YOUR_D1_DATABASE_ID`. Optionally add your
   own domain to `domains`, and adjust the cron schedule to just
   after midnight in your timezone.
4. **Install, test, build, deploy**:

   ```sh
   npm install
   npm test
   SITE_URL=https://your-domain.example npm run deploy
   ```

5. **First sign-up**: open your site and create the first account
   immediately after deploying. It becomes admin, and sign-up is
   invite-only from then on. Invite everyone else from inside the
   app.

### Subpath hosting (e.g. example.com/expense)

Build and deploy with the same `BASE_PATH` so asset URLs and the
Worker routing agree, then point a Workers route for that
hostname/path at the Worker:

```sh
BASE_PATH=/expense SITE_URL=https://example.com/expense \
  WORKER_NAME=demo D1_DATABASE_ID=<your-d1-id> npm run deploy
# then add a Workers route: example.com/expense* -> demo
```

The host root redirects to the tracker root. A live example runs
at [demo.courseoss.com/expense](https://demo.courseoss.com/expense).

### View-only demo mode

Deploy with `DEMO_MODE=1` for a public demo: visitors land on the
dashboard with no login, see synthetic data for a full year
(generated in code, `src/lib/demo-data.js`), and every write is
rejected server-side with 403: no sign-up, login, adding, editing,
imports, tokens, backups or MCP `add_expense`. The cron also
writes nothing in demo mode.

## Local development

```sh
npm install
npm run dev     # Astro dev server
npm test        # node --test, real schema + real API code on node:sqlite
npm run check   # syntax-check every lib/script file
npm run build   # production build into dist/
```

## Importing existing data

- **CSV**: `scripts/import-csv.mjs` converts a CSV export (columns
  like Date, Wallet, Type, Category, Amount, Currency, Note, Labels;
  header aliases are matched case-insensitively) into D1-ready SQL
  for one user account. Generated SQL contains personal data: keep
  it in `data/` (gitignored) and never commit it.
- **Recurring items**: copy `scheduled.example.json` (fake example
  rows) to `data/scheduled.json`, replace with your own, then
  `node scripts/import-scheduled.mjs data/scheduled.json --user-id 1`.
- **Markdown**: paste into the app, or `POST /api/import/markdown`.

## Limitations / defaults to know

- Base currency for totals is **SGD** and "today" is
  **Asia/Singapore** (see `todayInSingapore` in
  `src/lib/recurrence.js` and the `SGD` defaults in `src/lib/api.js`
  / `src/pages/app.astro`). Other currencies can be recorded and are
  totalled separately. Making the base currency and timezone
  configurable, plus FX-converted totals, is planned.
- The daily cron in `cloudflare.config.ts` runs 16:05 UTC
  (00:05 Asia/Singapore). Change it to your timezone.
- No email sending: password recovery uses single-use recovery codes
  generated in the app (admins can generate one for a member).

## Privacy and security notes

- No secret values in this repo, and no Worker secrets to set.
- Passwords (PBKDF2), sessions, invite codes, recovery codes and API
  tokens are stored only as hashes in D1.
- API/MCP responses are `private, no-store` + `noindex`; source
  maps and env/key/sql files are never served.
- Another user's rows behave as if they do not exist (404).

## License

MIT. See [LICENSE](LICENSE).
