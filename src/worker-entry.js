// Deploy entrypoint: Astro fetch + scheduled() cron + site lock.
// Everything sits behind the EXPENSE_LOCK_SECRET password gate
// (src/lib/site-lock.js) except per-user API-token requests to
// /api/* and /mcp, which authenticate downstream.
import { handle } from '@astrojs/cloudflare/handler';
import { scheduledHandler } from './lib/api.js';
import { siteLockGate, handleUnlock, isLeakFile, UNLOCK_PATH } from './lib/site-lock.js';

const NOINDEX = 'noindex, nofollow, noarchive';

// Static files that must pass the lock gate first (they are in
// runWorkerFirst in cloudflare.config.ts, so the Worker sees them
// before the asset server does). Served from ASSETS once unlocked.
const PUBLIC_FILES = new Set([
  '/llms.txt', '/manifest.webmanifest', '/favicon.svg',
]);

async function servePublicFile(request, env, url) {
  const res = await env.ASSETS.fetch(request);
  const h = new Headers(res.headers);
  if (url.pathname.startsWith('/_astro/')) {
    h.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (url.pathname === '/llms.txt' || url.pathname === '/manifest.webmanifest') {
    // Behind the site lock: never let a shared cache keep it.
    h.set('Cache-Control', 'private, no-store');
    h.set('X-Robots-Tag', NOINDEX);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (isLeakFile(url.pathname)) {
      return new Response('Not found', {
        status: 404,
        headers: { 'X-Robots-Tag': NOINDEX, 'Cache-Control': 'no-store' },
      });
    }
    if (url.pathname === UNLOCK_PATH) return handleUnlock(request, env);
    const locked = await siteLockGate(request, env, url);
    if (locked) return locked;
    if (url.pathname === '/favicon.ico') {
      const target = new URL(request.url);
      target.pathname = '/favicon.svg';
      target.search = '';
      return env.ASSETS.fetch(new Request(target, request));
    }
    if (PUBLIC_FILES.has(url.pathname) || url.pathname.startsWith('/_astro/')) {
      return servePublicFile(request, env, url);
    }
    // Root: signed-in visitors go straight to /app, decided
    // server-side from the session cookie so the landing page never
    // renders-then-redirects. ?about=1 always shows the landing
    // page. Cookie presence only: an expired session lands on
    // /app's login form.
    if (url.pathname === '/') {
      const hasSession = /(?:^|;\s*)session=[^;]+/.test(request.headers.get('cookie') || '');
      if (hasSession && !url.searchParams.has('about')) {
        return new Response(null, {
          status: 303,
          headers: { location: '/app', 'cache-control': 'no-store' },
        });
      }
      const target = new URL(request.url);
      target.pathname = '/index.html';
      target.search = '';
      return env.ASSETS.fetch(new Request(target, request));
    }
    return handle(request, env, ctx);
  },
  scheduled: scheduledHandler,
};
