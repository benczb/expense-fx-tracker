// Site password lock, in front of the tracker's own login.
//
// The whole site (landing page, /app, /api/*, /mcp, /llms.txt) sits
// behind one shared password, the EXPENSE_LOCK_SECRET Worker secret
// you set in Cloudflare (never commit its value). Fail-closed: with
// no secret set, visitors see only the unlock page with setup
// instructions, so a fresh deploy can never silently expose the
// sign-up page (the first account created becomes admin).
//
// Requests carrying a per-user API token (Authorization: Bearer ...)
// to /api/* or /mcp pass the gate and are authenticated downstream,
// so agents/scripts keep working. Public auth endpoints and the
// OpenAPI doc never get that bypass: a fake bearer header must not
// become a way around the gate.
//
// Brute-force guard: 3 wrong passwords from one IP locks unlock
// attempts from that IP for 1 hour (lock_attempts in D1, hashed IP).

export const LOCK_SECRET_NAME = 'EXPENSE_LOCK_SECRET';
export const UNLOCK_PATH = '/__unlock';
const COOKIE_NAME = 'expense_lock';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days
export const MAX_UNLOCK_FAILURES = 3;
export const UNLOCK_LOCKOUT_MS = 60 * 60 * 1000; // 1 hour

// Files that must never be served, even to unlocked browsers: source
// maps hand devtools the original source, and env/key/sql files are
// secrets or data dumps if a build ever bundles one.
const LEAK_FILE = /(?:\.map|\.sql|\.pem|\.key)$/i;
const LEAK_PATH = /(?:^|\/)(?:\.env(?:\..*)?|\.dev\.vars(?:\..*)?|\.git)(?:\/|$)/i;
export function isLeakFile(pathname) {
  return LEAK_FILE.test(pathname) || LEAK_PATH.test(pathname);
}

const PUBLIC_API_PATHS = new Set([
  '/api/openapi.json', '/api/login', '/api/signup', '/api/reset-password',
]);

export function hasTokenBypass(request, url) {
  if (PUBLIC_API_PATHS.has(url.pathname)) return false;
  if (!(url.pathname.startsWith('/api/') || url.pathname === '/mcp')) return false;
  return /^Bearer\s+\S+/i.test(request.headers.get('authorization') || '');
}

const enc = new TextEncoder();

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Cookie value is a hash of the secret, never the secret itself.
// Rotating the secret invalidates every existing unlock cookie.
export async function lockCookieValue(secret) {
  return sha256Hex(`expense-lock:${secret}`);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function isUnlocked(request, secret) {
  if (!secret) return false;
  const cookie = request.headers.get('cookie') || '';
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([a-f0-9]{64})`));
  if (!match) return false;
  return timingSafeEqual(match[1], await lockCookieValue(secret));
}

export async function passwordMatches(submitted, secret) {
  if (!secret || !submitted) return false;
  // Hash both sides so the comparison is fixed-length.
  const [a, b] = await Promise.all([
    sha256Hex(`expense-lock-submit:${submitted}`),
    sha256Hex(`expense-lock-submit:${secret}`),
  ]);
  return timingSafeEqual(a, b);
}

function safeNext(next) {
  // Only same-site paths, never an open redirect.
  if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//')) return '/';
  if (next.startsWith(UNLOCK_PATH)) return '/';
  return next;
}

export function unlockPage({ next = '/', error = '', secretSet = true, status = 401, disabled = false } = {}) {
  const formDisabled = disabled || !secretSet;
  const message = !secretSet
    ? `This site is locked, but its secret is not set yet. Add ${LOCK_SECRET_NAME} as a secret on the expense-fx-tracker Worker in Cloudflare, then reload.`
    : error;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>Expense FX Tracker — locked</title>
<style>
  body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0b0c0e;color:#f2f3f5;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:20px;box-sizing:border-box}
  form{width:100%;max-width:360px;background:#15161a;border:1px solid #26282e;border-radius:18px;padding:28px;box-sizing:border-box}
  h1{font-size:24px;margin:0 0 6px}
  p{color:#9aa0aa;margin:0 0 18px;font-size:14px}
  .error{color:#ff8a8a}
  input{width:100%;box-sizing:border-box;padding:13px 16px;border-radius:12px;border:1px solid #26282e;background:#0b0c0e;color:#f2f3f5;font-size:16px;outline:none;margin-bottom:12px}
  input:focus{border-color:#1ed760}
  button{width:100%;padding:13px;border:0;border-radius:12px;background:#1ed760;color:#062b16;font:inherit;font-weight:700;font-size:16px;cursor:pointer}
</style>
</head>
<body>
<form method="post" action="${UNLOCK_PATH}">
  <h1>Expense FX Tracker</h1>
  <p class="${message ? 'error' : ''}">${message || 'This is a private site. Enter the password to continue.'}</p>
  <input type="password" name="password" autocomplete="current-password" placeholder="Password" aria-label="Password" ${formDisabled ? 'disabled' : 'autofocus'}>
  <input type="hidden" name="next" value="${safeNext(next).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}">
  <button type="submit" ${formDisabled ? 'disabled' : ''}>Unlock</button>
</form>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow, noarchive',
    },
  });
}

// Attempts live in D1, keyed by a hash of the IP (no raw IPs stored).
// Already-unlocked browsers are unaffected: the cookie check never
// touches D1.
async function attemptKey(request) {
  const ip = request.headers.get('cf-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'unknown';
  return sha256Hex(`expense-lock-ip:${ip}`);
}

async function ensureAttemptsTable(db) {
  await db.prepare(
    'CREATE TABLE IF NOT EXISTS lock_attempts ('
    + 'ip_hash TEXT PRIMARY KEY, failures INTEGER NOT NULL, '
    + 'locked_until INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)',
  ).run();
}

// POST /__unlock: check the password, set the cookie, redirect back.
export async function handleUnlock(request, env, now = Date.now()) {
  const form = request.method === 'POST'
    ? await request.formData().catch(() => null)
    : null;
  const secret = env[LOCK_SECRET_NAME];
  const page = (opts) => unlockPage({ secretSet: Boolean(secret), ...opts });
  if (request.method !== 'POST') return page({});
  const submitted = form?.get('password')?.toString() || '';
  const next = safeNext(form?.get('next')?.toString() || '/');

  // Fail closed if the attempt store is unavailable: no unlock
  // without the brute-force guard.
  let key;
  let row = null;
  try {
    if (!env.DB) throw new Error('no DB binding');
    await ensureAttemptsTable(env.DB);
    key = await attemptKey(request);
    row = await env.DB.prepare(
      'SELECT failures, locked_until, updated_at FROM lock_attempts WHERE ip_hash = ?',
    ).bind(key).first();
  } catch {
    return page({
      next, status: 503, disabled: true,
      error: 'Unlock is temporarily unavailable. Try again later.',
    });
  }

  if (row && row.locked_until > now) {
    const minutes = Math.max(1, Math.ceil((row.locked_until - now) / 60000));
    return page({
      next, status: 429, disabled: true,
      error: `Too many wrong passwords. Unlock is rate limited for this connection, try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
    });
  }

  if (!(await passwordMatches(submitted, secret))) {
    // Small fixed delay so guessing is slow; the secret should still
    // be a long passphrase.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const recent = row && now - row.updated_at < UNLOCK_LOCKOUT_MS;
    const failures = (recent ? row.failures : 0) + 1;
    const lockedUntil = failures >= MAX_UNLOCK_FAILURES ? now + UNLOCK_LOCKOUT_MS : 0;
    await env.DB.prepare(
      'INSERT INTO lock_attempts (ip_hash, failures, locked_until, updated_at) VALUES (?, ?, ?, ?) '
      + 'ON CONFLICT(ip_hash) DO UPDATE SET failures = excluded.failures, '
      + 'locked_until = excluded.locked_until, updated_at = excluded.updated_at',
    ).bind(key, failures, lockedUntil, now).run().catch(() => {});
    if (lockedUntil) {
      return page({
        next, status: 429, disabled: true,
        error: 'Too many wrong passwords. Unlock is rate limited for this connection for 1 hour.',
      });
    }
    const left = MAX_UNLOCK_FAILURES - failures;
    return page({
      next,
      error: `Wrong password. ${left} attempt${left === 1 ? '' : 's'} left before a 1-hour lockout.`,
    });
  }

  // Correct password clears this IP's failure count.
  await env.DB.prepare('DELETE FROM lock_attempts WHERE ip_hash = ?')
    .bind(key).run().catch(() => {});
  const value = await lockCookieValue(secret);
  return new Response(null, {
    status: 303,
    headers: {
      location: next,
      'set-cookie': `${COOKIE_NAME}=${value}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow, noarchive',
    },
  });
}

// Returns the unlock response when the request must be blocked,
// or null when it may proceed.
export async function siteLockGate(request, env, url) {
  if (hasTokenBypass(request, url)) return null;
  const secret = env[LOCK_SECRET_NAME];
  if (await isUnlocked(request, secret)) return null;
  return unlockPage({
    next: url.pathname + url.search, secretSet: Boolean(secret),
  });
}
