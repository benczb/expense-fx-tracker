// Site lock (EXPENSE_LOCK_SECRET): fail-closed gate in front of the
// whole tracker, API-token bypass for /api/* + /mcp only, and the
// 3-strikes / 1-hour brute-force guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  siteLockGate, handleUnlock, hasTokenBypass, isLeakFile,
  lockCookieValue, UNLOCK_PATH, LOCK_SECRET_NAME,
} from '../src/lib/site-lock.js';

const SECRET = 'test-lock-passphrase';

// Minimal D1 stand-in for lock_attempts.
function fakeDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      return {
        bind(...args) { this.args = args; return this; },
        async first() { return rows.get(this.args[0]) || null; },
        async run() {
          if (sql.startsWith('INSERT INTO lock_attempts')) {
            const [ip_hash, failures, locked_until, updated_at] = this.args;
            rows.set(ip_hash, { failures, locked_until, updated_at });
          } else if (sql.startsWith('DELETE FROM lock_attempts')) {
            rows.delete(this.args[0]);
          }
          return {};
        },
      };
    },
  };
}

const req = (path, headers = {}) => new Request(`https://tracker.example.com${path}`, { headers });
const url = (path) => new URL(`https://tracker.example.com${path}`);
const env = () => ({ [LOCK_SECRET_NAME]: SECRET, DB: fakeDb() });

test('fail-closed: no secret set, unlock page names the secret', async () => {
  const res = await siteLockGate(req('/app'), {}, url('/app'));
  assert.equal(res.status, 401);
  assert.match(await res.text(), /EXPENSE_LOCK_SECRET/);
});

test('locked without cookie; unlocked with the right cookie', async () => {
  const e = env();
  assert.equal((await siteLockGate(req('/'), e, url('/'))).status, 401);
  const value = await lockCookieValue(SECRET);
  const ok = await siteLockGate(req('/', { cookie: `expense_lock=${value}` }), e, url('/'));
  assert.equal(ok, null);
});

test('API-token bearer bypasses gate on /api/* and /mcp only', async () => {
  const e = env();
  const auth = { authorization: 'Bearer some-token' };
  assert.equal(await siteLockGate(req('/api/transactions', auth), e, url('/api/transactions')), null);
  assert.equal(await siteLockGate(req('/mcp', auth), e, url('/mcp')), null);
  // Public auth endpoints and OpenAPI never bypass.
  for (const p of ['/api/login', '/api/signup', '/api/openapi.json', '/api/reset-password', '/app', '/llms.txt']) {
    assert.equal(hasTokenBypass(req(p, auth), url(p)), false, p);
    assert.equal((await siteLockGate(req(p, auth), e, url(p))).status, 401, p);
  }
});

test('unlock: wrong password counts, correct password sets cookie + redirects', async () => {
  const e = env();
  const post = (password, next = '/app') => new Request(`https://tracker.example.com${UNLOCK_PATH}`, {
    method: 'POST',
    body: new URLSearchParams({ password, next }),
    headers: { 'cf-connecting-ip': '203.0.113.7' },
  });
  const wrong = await handleUnlock(post('nope'), e);
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /2 attempts left/);
  const right = await handleUnlock(post(SECRET), e);
  assert.equal(right.status, 303);
  assert.equal(right.headers.get('location'), '/app');
  assert.match(right.headers.get('set-cookie'), /expense_lock=[a-f0-9]{64}/);
  assert.equal(e.DB.rows.size, 0, 'failure count cleared');
});

test('3 wrong passwords lock unlock for 1 hour', async () => {
  const e = env();
  const post = () => new Request(`https://tracker.example.com${UNLOCK_PATH}`, {
    method: 'POST',
    body: new URLSearchParams({ password: 'nope', next: '/' }),
    headers: { 'cf-connecting-ip': '203.0.113.8' },
  });
  const now = Date.now();
  await handleUnlock(post(), e, now);
  await handleUnlock(post(), e, now);
  assert.equal((await handleUnlock(post(), e, now)).status, 429);
  // Even the correct password is refused during lockout.
  const right = new Request(`https://tracker.example.com${UNLOCK_PATH}`, {
    method: 'POST',
    body: new URLSearchParams({ password: SECRET, next: '/' }),
    headers: { 'cf-connecting-ip': '203.0.113.8' },
  });
  assert.equal((await handleUnlock(right, e, now + 1000)).status, 429);
});

test('leak files are never served', () => {
  for (const p of ['/_astro/app.js.map', '/.env', '/.dev.vars', '/dump.sql', '/key.pem', '/.git/config']) {
    assert.equal(isLeakFile(p), true, p);
  }
  for (const p of ['/app', '/api/transactions', '/favicon.svg']) {
    assert.equal(isLeakFile(p), false, p);
  }
});

test('cloudflare.config.ts: secret by name only, placeholder D1 id, gated paths run Worker first', () => {
  const cfg = readFileSync(new URL('../cloudflare.config.ts', import.meta.url), 'utf8');
  assert.match(cfg, /EXPENSE_LOCK_SECRET: bindings\.secret\(\)/);
  assert.match(cfg, /REPLACE_WITH_YOUR_D1_DATABASE_ID/);
  assert.match(cfg, /runWorkerFirst: \[[\s\S]*'\/api\/\*', '\/mcp'/);
  assert.doesNotMatch(cfg, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
});
