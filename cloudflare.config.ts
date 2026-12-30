// One Cloudflare Worker for the whole tracker: landing page, /app,
// /api/* and /mcp, plus the daily cron.
//
// Before your first deploy (see README):
//   1. Create a D1 database named "expense-fx-tracker" and paste its
//      id below (replacing the placeholder).
//   2. Create an R2 bucket named "expense-fx-tracker-backups"
//      (daily backups; the app runs without it, backups just skip).
//   3. Set the EXPENSE_LOCK_SECRET secret on the Worker in the
//      Cloudflare dashboard. Its value never goes in this repo.
//      Until it is set the site stays locked (fail-closed).
//   4. Optionally add your own domain to `domains` below; without
//      one the Worker serves on its workers.dev address.
import { bindings, defineConfig, triggers } from 'cf/config';
import * as entrypoint from './src/worker-entry.js' with { type: 'cf-worker' };

export default defineConfig({
  worker: {
    name: 'expense-fx-tracker',
    compatibilityDate: '2025-01-01',
    entrypoint,
    domains: [],
    triggers: [
      // Daily cron: 16:05 UTC = 00:05 Asia/Singapore. Posts due
      // scheduled transactions, then writes the R2 backup. Adjust
      // the schedule to just after midnight in your timezone.
      triggers.scheduled({ schedule: '5 16 * * *' }),
    ],
    env: {
      DB: bindings.d1({ name: 'expense-fx-tracker', id: 'REPLACE_WITH_YOUR_D1_DATABASE_ID' }),
      BACKUPS: bindings.r2({ name: 'expense-fx-tracker-backups' }),
      // Site password gate; value set in the Cloudflare dashboard,
      // declared here by name only so deploys keep it.
      EXPENSE_LOCK_SECRET: bindings.secret(),
    },
    assets: {
      // Everything lock-gated, plus API/MCP, must hit the Worker
      // first, or the asset server would serve it without the
      // password gate.
      runWorkerFirst: [
        '/', '/index.html', '/api/*', '/mcp', '/favicon.ico',
        '/__unlock', '/app', '/app/*',
        '/llms.txt', '/robots.txt', '/sitemap.xml', '/_astro/*',
        '/manifest.webmanifest', '/favicon.svg',
      ],
    },
  },
});
