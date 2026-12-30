// One Cloudflare Worker for the whole tracker: landing page, /app,
// /api/* and /mcp, plus the daily cron.
//
// Before your first deploy (see README):
//   1. Create a D1 database named "expense-fx-tracker" and paste its
//      id below (replacing the placeholder).
//   2. Create an R2 bucket named "expense-fx-tracker-backups"
//      (daily backups; the app runs without it, backups just skip).
//   3. Optionally add your own domain to `domains` below; without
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
    },
    assets: {
      // API/MCP and the app shell hit the Worker first so auth
      // and private cache headers always apply.
      runWorkerFirst: [
        '/', '/index.html', '/api/*', '/mcp', '/favicon.ico',
        '/app', '/app/*',
        '/llms.txt', '/robots.txt', '/sitemap.xml', '/_astro/*',
        '/manifest.webmanifest', '/favicon.svg',
      ],
    },
  },
});
