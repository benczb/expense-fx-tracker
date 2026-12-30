// Deploy entrypoint: Astro fetch + scheduled() cron.
// No site password and no Worker secrets: access control is the
// tracker's own login (first account is admin, later sign-ups are
// invite-only) plus per-user API tokens for api/* and mcp.
//
// Optional subpath hosting: set the BASE_PATH binding (e.g.
// "/expense") and build with the same BASE_PATH so Astro routes and
// asset URLs carry the prefix. The API/MCP wrappers strip it before
// the API core, and the frontend uses relative links/fetches, so
// the same code also works at a domain root with BASE_PATH unset.
import { handle } from '@astrojs/cloudflare/handler';
import { scheduledHandler } from './lib/api.js';
import { normaliseBasePath, stripBasePath } from './lib/base-path.js';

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

async function servePublicFile(request, env, pathname) {
  const res = await env.ASSETS.fetch(request);
  const h = new Headers(res.headers);
  if (pathname.startsWith('/_astro/')) {
    h.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (pathname === '/llms.txt' || pathname === '/manifest.webmanifest') {
    h.set('Cache-Control', 'private, no-store');
    h.set('X-Robots-Tag', NOINDEX);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

function withSecurityHeaders(res, gaNonce) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) h.set(k, v);
  if (gaNonce) {
    h.set('Content-Security-Policy',
      `default-src 'self'; script-src 'self' 'nonce-${gaNonce}' https://www.googletagmanager.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://www.google-analytics.com; connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

// Optional Google Analytics, only when the GA_MEASUREMENT_ID binding
// is set at deploy time (never committed). Consent Mode v2 starts
// denied; the banner stores cookie_consent on the root domain for
// 12 months, matching the owner's other sites.
export function gaSnippet(id, nonce) {
  return `<script nonce="${nonce}">`
    + `window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}`
    + `gtag('consent','default',{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied',analytics_storage:'denied'});`
    + `var cc=(document.cookie.match(/(?:^|; )cookie_consent=([^;]*)/)||[])[1];`
    + `if(cc==='accepted')gtag('consent','update',{analytics_storage:'granted'});`
    + `gtag('js',new Date());gtag('config','${id}');`
    + `if(!cc){document.addEventListener('DOMContentLoaded',function(){`
    + `var b=document.createElement('div');b.id='cookie-banner';`
    + `b.style.cssText='position:fixed;left:12px;right:12px;bottom:96px;z-index:9999;background:#1c1e24;color:#e8eaed;border:1px solid #34373f;border-radius:16px;padding:14px 16px;font:14px system-ui;display:flex;gap:10px;align-items:center;flex-wrap:wrap';`
    + `b.innerHTML='<span style="flex:1;min-width:180px">We use cookies for analytics.</span>';`
    + `function btn(t,v){var x=document.createElement('button');x.textContent=t;x.style.cssText='border:0;border-radius:999px;padding:8px 16px;font:600 14px system-ui;cursor:pointer;'+(v==='accepted'?'background:#2fbf71;color:#06281a':'background:#34373f;color:#e8eaed');`
    + `x.onclick=function(){var h=location.hostname.split('.');var d=h.length>2?'; Domain=.'+h.slice(-2).join('.'):'';`
    + `document.cookie='cookie_consent='+v+'; Path=/; Max-Age=31536000; SameSite=Lax'+d;`
    + `if(v==='accepted')gtag('consent','update',{analytics_storage:'granted'});b.remove()};return x}`
    + `b.appendChild(btn('Reject','rejected'));b.appendChild(btn('Accept','accepted'));document.body.appendChild(b)})}`
    + `</script>`
    + `<script nonce="${nonce}" async src="https://www.googletagmanager.com/gtag/js?id=${id}"></script>`;
}

async function withAnalytics(res, env) {
  const id = env.GA_MEASUREMENT_ID || '';
  if (!/^G-[A-Z0-9]+$/.test(id)) return withSecurityHeaders(res);
  if (!(res.headers.get('content-type') || '').includes('text/html')) {
    return withSecurityHeaders(res);
  }
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const html = (await res.text()).replace('</head>', `${gaSnippet(id, nonce)}</head>`);
  const h = new Headers(res.headers);
  h.delete('content-length');
  h.set('cache-control', 'private, no-store');
  return withSecurityHeaders(
    new Response(html, { status: res.status, statusText: res.statusText, headers: h }), nonce);
}

export default {
  async fetch(request, env, ctx) {
    return withAnalytics(await route(request, env, ctx), env);
  },
  scheduled: scheduledHandler,
};

async function route(request, env, ctx) {
    const url = new URL(request.url);
    const base = normaliseBasePath(env.BASE_PATH);
    // Host root of a subpath deploy goes to the tracker.
    if (base && url.pathname === '/') {
      return new Response(null, {
        status: 303,
        headers: { location: `${base}/`, 'cache-control': 'no-store' },
      });
    }
    const pathname = stripBasePath(url.pathname, base);
    if (pathname === null) {
      return new Response('Not found', {
        status: 404,
        headers: { 'X-Robots-Tag': NOINDEX, 'Cache-Control': 'no-store' },
      });
    }
    if (isLeakFile(url.pathname)) {
      return new Response('Not found', {
        status: 404,
        headers: { 'X-Robots-Tag': NOINDEX, 'Cache-Control': 'no-store' },
      });
    }
    // Astro routes/assets carry the base prefix themselves, so the
    // original request passes through; only the API/MCP wrappers
    // strip the prefix for the API core.
    if (pathname === '/favicon.ico') {
      const target = new URL(request.url);
      target.pathname = `${base}/favicon.svg`;
      target.search = '';
      return env.ASSETS.fetch(new Request(target, request));
    }
    if (PUBLIC_FILES.has(pathname) || pathname.startsWith('/_astro/')) {
      return servePublicFile(request, env, pathname);
    }
    // Tracker root: signed-in visitors go straight to the app,
    // decided server-side from the session cookie so the landing
    // page never renders-then-redirects. ?about=1 always shows the
    // landing page. Cookie presence only: an expired session lands
    // on the app's login form.
    if (pathname === '/') {
      const hasSession = /(?:^|;\s*)session=[^;]+/.test(request.headers.get('cookie') || '');
      // View-only demo lands straight on the dashboard homepage,
      // no login. ?about=1 still shows the landing page.
      if ((env.DEMO_MODE === '1' || hasSession) && !url.searchParams.has('about')) {
        return new Response(null, {
          status: 303,
          headers: { location: `${base}/app`, 'cache-control': 'no-store' },
        });
      }
      // No session (or ?about=1): serve the prerendered landing
      // asset directly (Astro's handler 404s the base root).
      return env.ASSETS.fetch(request);
    }
    return handle(request, env, ctx);
}
