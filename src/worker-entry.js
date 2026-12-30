// Deploy entrypoint: Astro fetch + scheduled() cron.
// No site password and no Worker secrets: access control is the
// tracker's own login (first account is admin, later sign-ups are
// invite-only) plus per-user API tokens for /api/* and /mcp.
import { handle } from '@astrojs/cloudflare/handler';
import { scheduledHandler } from './lib/api.js';

const NOINDEX = 'noindex, nofollow, noarchive';

// Files that must never be served: source maps hand devtools the
// original source, and env/key/sql files are secrets or data dumps
// if a build ever bundles one.
const LEAK_FILE = /(?:\.map|\.sql|\.pem|\.key)$/i;
const LEAK_PATH = /(?:^|\/)(?:\.env(?:\..*)?|\.dev\.vars(?:\..*)?|\.git)(?:\/|$)/i;
export function isLeakFile(pathname) {
  return LEAK_FILE.test(pathname) || LEAK_PATH.test(pathname);
}

// Static files served through the Worker so their cache/robots
// headers are set here (they are in runWorkerFirst in
// cloudflare.config.ts).
const PUBLIC_FILES = new Set([
  '/llms.txt', '/manifest.webmanifest', '/favicon.svg',
]);

async function servePublicFile(request, env, url) {
  const res = await env.ASSETS.fetch(request);
  const h = new Headers(res.headers);
  if (url.pathname.startsWith('/_astro/')) {
    h.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (url.pathname === '/llms.txt' || url.pathname === '/manifest.webmanifest') {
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
