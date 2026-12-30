// One Cloudflare Worker for the whole tracker: landing page, app,
// API and MCP, plus the daily cron. No Worker secrets needed.
//
// Before your first deploy (see README):
//   1. Create a D1 database named "expense-fx-tracker" and paste its
//      id below (replacing the placeholder), or pass D1_DATABASE_ID
//      in the environment when deploying.
//   2. Create an R2 bucket named "expense-fx-tracker-backups"
//      (daily backups; the app runs without it, backups just skip).
//   3. Optionally add your own domain to `domains` below; without
//      one the Worker serves on its workers.dev address. For a
//      subpath on an existing hostname, add a Workers route for
//      that hostname/path instead and set BASE_PATH (below).
//
// Deploy-time environment overrides (nothing personal is committed):
//   WORKER_NAME, D1_NAME, D1_DATABASE_ID, R2_BUCKET, BASE_PATH, DEMO_MODE,
//   GA_MEASUREMENT_ID (optional Google Analytics, consent-denied default)
//   e.g. BASE_PATH=/expense SITE_URL=https://example.com/expense \
//        WORKER_NAME=demo npm run deploy
import { bindings, defineConfig, triggers } from 'cf/config';
import * as entrypoint from './src/worker-entry.js' with { type: 'cf-worker' };

const basePath = (process.env.BASE_PATH || '').replace(/\/+$/, '');

export default defineConfig({
  worker: {
    name: process.env.WORKER_NAME || 'expense-fx-tracker',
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
      DB: bindings.d1({
        name: process.env.D1_NAME || 'expense-fx-tracker',
        id: process.env.D1_DATABASE_ID || 'REPLACE_WITH_YOUR_D1_DATABASE_ID',
      }),
      BACKUPS: bindings.r2({ name: process.env.R2_BUCKET || 'expense-fx-tracker-backups' }),
      // Subpath prefix the tracker is mounted under ("" = root).
      BASE_PATH: bindings.text(basePath),
      // "1" = view-only demo: synthetic full-year data, no login,
      // every write rejected. Leave unset for a real tracker.
      DEMO_MODE: bindings.text(process.env.DEMO_MODE || ''),
      GA_MEASUREMENT_ID: bindings.text(process.env.GA_MEASUREMENT_ID || ''),
    },
    assets: {
      // API/MCP and the app shell hit the Worker first so auth
      // and private cache headers always apply.
      runWorkerFirst: [
        '/', '/index.html', '/api/*', '/mcp', '/favicon.ico',
        '/app', '/app/*',
        '/llms.txt', '/robots.txt', '/sitemap.xml', '/_astro/*',
        '/manifest.webmanifest', '/favicon.svg',
        ...(basePath ? [basePath, `${basePath}/*`] : []),
      ],
    },
  },
});
